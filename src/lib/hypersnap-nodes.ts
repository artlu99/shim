import {
	HAATZ_GATEWAY_ENDPOINT,
	HAATZ_GATEWAY_TIMEOUT_MS,
	HYPERSNAP_API_ENDPOINT,
} from "../constants.ts";

/*
	Hypersnap is one chain served by many nodes: every node holds the
	whole index and answers the same /v1 gateway and /v2 client API, so
	any node can answer any call. Which one does is decided here, DNS
	round-robin style.

	One limit on that premise: the API surface belongs to the host, not
	the chain. A node's HTTPS front can route /v1 and not /v2, and this
	pool cannot tell such a 404 from an on-chain miss — the hash-only
	index one is even negatively cached. Pool membership is a trust
	decision: probe a host's whole surface before adding it. The
	README's Hypersnap-nodes section keeps the dated observation.

	A round-robin hostname lists several addresses and hands them out in
	rotating order — no health score, no weights, the list just advances
	— so callers spread across the addresses evenly and every resolver
	keeps its own place in it. HYPERSNAP_NODES is that list (comma-
	separated base URLs): every call takes the next node and wraps, and
	every process — every box — keeps its own cursor. Answers are cached
	under their uri, not their node, because the nodes' answers are
	interchangeable.

	Rotation is per call, not per page. A paged walk carries a pageToken
	minted by the node that answered the page before, and a walk that
	changed nodes mid-flight could land on one still catching up: the
	token would point past its head, the page would come back empty, and
	the walk would end early believing it had run dry — for corpus sync
	that silently seals the watermark short. So a walk takes a lease on
	one node and keeps it; the next walk takes the next node.

	Rotation alone would make one sick node fail one call in the
	pool's length. A
	resolver answers with the whole address list so its client can walk
	on to the next address (curl and browsers do), and the pool does the
	same: a call that fails without an answer — transport failure,
	timeout, 5xx — is retried on the next node, each node at most once,
	before the failure stands. So are 429 and 408: they beg a retry, and
	elsewhere is exactly what the pool is. A 4xx answer (404 is the
	authoritative miss, 400 the name-proof miss) is never second-guessed
	on another node.

	Failover inside a lease carries one obligation the walker owes: the
	rescuer did not mint the walk's pageToken, so an empty page answered
	by a lease that was rescued during that page cannot be told apart
	from a walk that is over. The lease records the rescue (rescued);
	walkers reset it per page and treat an empty rescued page as the
	outage it may be — throw, never seal a short watermark.
*/

/**
 * Parse HYPERSNAP_NODES: comma-separated base URLs. Surrounding
 * whitespace, trailing slashes, duplicates, and empty entries are
 * dropped — duplicates by host, so case differences do not smuggle the
 * same node in twice. Entries that are not http(s) URLs, or that carry
 * a query or fragment, are rejected and reported apart, so startup can
 * name them instead of failing a call later: the pool composes paths by
 * concatenation, so a query would swallow the path and the host's 4xx
 * would then be read as the chain's authoritative answer.
 */
export const parseHypersnapNodes = (
	raw: string | undefined,
): { nodes: string[]; rejected: string[] } => {
	const nodes: string[] = [];
	const seen = new Set<string>();
	const rejected: string[] = [];
	for (const entry of (raw ?? "").split(",")) {
		const node = entry.trim().replace(/\/+$/, "");
		if (node === "") continue;
		let parsed: URL;
		try {
			parsed = new URL(node);
		} catch {
			rejected.push(node);
			continue;
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			rejected.push(node);
			continue;
		}
		if (parsed.search !== "" || parsed.hash !== "") {
			rejected.push(node);
			continue;
		}
		const key = `${parsed.protocol}//${parsed.host.toLowerCase()}${parsed.pathname}`;
		if (!seen.has(key)) {
			seen.add(key);
			nodes.push(node);
		}
	}
	return { nodes, rejected };
};

/**
 * A node URL as it may appear in a log: credentials stripped. The pool
 * logs nodes on every failover and at startup, and a URL can carry
 * basic-auth userinfo — that never belongs in docker logs.
 */
export const redactNode = (node: string): string => {
	try {
		const parsed = new URL(node);
		if (parsed.username === "" && parsed.password === "") return node;
		parsed.username = "";
		parsed.password = "";
		return parsed.toString().replace(/\/+$/, "");
	} catch {
		return node;
	}
};

/**
 * A walk's node. Opened by `lease()` and handed to every call of the
 * walk. It moves only when its node fails and the pool answers from the
 * next one — a walk that had to fail over stays on the node that
 * rescued it. One lease belongs to one sequential walk.
 */
export interface HypersnapNodeLease {
	node: string;
	/**
	 * Set when a call of this walk failed over to the node that answered
	 * it — the answerer did not mint the walk's pageTokens. Walkers reset
	 * this before each page and read it after, so `rescued` always means
	 * "rescued during the page just fetched".
	 */
	rescued?: boolean;
}

export interface HypersnapFetchInit {
	headers?: HeadersInit;
	/**
	 * Deadline for ONE attempt. Every node tried gets its own, so a hung
	 * node costs one timeout and the call moves on; a call that has to
	 * fail over through every node takes at most nodes × timeoutMs.
	 */
	timeoutMs: number;
}

export interface HypersnapNodePool {
	/** the nodes, in rotation order */
	readonly nodes: readonly string[];
	/** Advance the rotation and open a lease on the node it hands out. */
	lease(): HypersnapNodeLease;
	/**
	 * GET `uri` — a path on the node — through the pool. Without a lease
	 * the call takes the next node in rotation; with one it starts from
	 * the lease's node. Resolves with the first answer that is not worth
	 * retrying elsewhere (5xx, 429, and 408 move on) and rejects only
	 * when every node failed to answer at all; see the header for which
	 * failures move on to the next node.
	 */
	fetch(
		uri: string,
		init: HypersnapFetchInit,
		lease?: HypersnapNodeLease,
	): Promise<Response>;
}

export const createHypersnapNodePool = (
	configured: readonly string[],
): HypersnapNodePool => {
	const nodes = configured.map((node) => node.replace(/\/+$/, ""));
	if (nodes.length === 0) {
		throw new Error("a Hypersnap node pool needs at least one node");
	}

	// this process's place in the rotation — the resolver's rotating
	// answer, in miniature
	let cursor = 0;

	const take = (): number => {
		const index = cursor;
		cursor = (cursor + 1) % nodes.length;
		return index;
	};

	const fetchFromNodes = async (
		uri: string,
		init: HypersnapFetchInit,
		held?: HypersnapNodeLease,
	): Promise<Response> => {
		if (!uri.startsWith("/")) {
			throw new TypeError(`a Hypersnap uri is a path on the node, got ${uri}`);
		}
		// an unleased call turns the rotation; a leased one starts from
		// its node and leaves the rotation alone
		let start: number;
		if (held === undefined) {
			start = take();
		} else {
			start = nodes.indexOf(held.node);
			if (start < 0) {
				throw new Error(`${held.node} is not in the Hypersnap node pool`);
			}
		}

		for (let attempt = 0; attempt < nodes.length; attempt++) {
			const node = nodes[(start + attempt) % nodes.length]!;
			// the lease follows the walk: it names the node being tried,
			// and marks the rescue when that node is not the one the walk
			// started the call on
			if (held !== undefined) {
				held.node = node;
				if (attempt > 0) held.rescued = true;
			}
			const last = attempt === nodes.length - 1;
			const named = redactNode(node);

			let res: Response;
			try {
				res = await fetch(`${node}${uri}`, {
					headers: init.headers,
					signal: AbortSignal.timeout(init.timeoutMs),
				});
			} catch (error) {
				// the cause rides along; the message names the node so a
				// total outage reads as one failure per node
				const failure = new Error(
					`Hypersnap node ${named} failed for ${uri}: ${
						error instanceof Error ? error.message : String(error)
					}`,
					{ cause: error },
				);
				if (last) throw failure;
				console.error(
					"Hypersnap node did not answer, trying the next:",
					failure.message,
				);
				continue;
			}

			// 429 and 408 beg a retry, and elsewhere is what the pool is;
			// any other 4xx is the chain's verdict on this uri — return it
			const hop = res.status >= 500 || res.status === 429 || res.status === 408;
			if (!hop || last) return res;
			// release the body so the connection can go back to the pool
			await res.body?.cancel().catch(() => undefined);
			console.error(
				`Hypersnap node answered ${res.status}, trying the next: ${named}${uri}`,
			);
		}
		// every iteration returns or throws on its last pass
		throw new Error(`Hypersnap node pool exhausted for ${uri}`);
	};

	return {
		nodes,
		lease: () => ({ node: nodes[take()]! }),
		fetch: fetchFromNodes,
	};
};

const configured = parseHypersnapNodes(process.env.HYPERSNAP_NODES);
if (configured.rejected.length > 0) {
	console.error(
		"HYPERSNAP_NODES: ignoring unusable entries:",
		configured.rejected.map(redactNode).join(", "),
	);
}
if (
	configured.nodes.length === 0 &&
	(process.env.HYPERSNAP_NODES ?? "").trim() !== ""
) {
	console.error(
		"HYPERSNAP_NODES names no usable node — falling back to the single-endpoint defaults",
	);
}

// HYPERSNAP_NODES is one pool for both surfaces. Unset, each surface
// keeps the single endpoint it had.
const poolFor = (fallback: string): HypersnapNodePool =>
	createHypersnapNodePool(
		configured.nodes.length > 0 ? configured.nodes : [fallback],
	);

/** /v2 — the Warpcast-client-shaped API: hash-only casts, fork profiles */
export const hypersnapClientPool: HypersnapNodePool = poolFor(
	HYPERSNAP_API_ENDPOINT,
);

/** /v1 — the snapchain HTTP JSON gateway: corpus sync, users, graph, proofs */
export const hypersnapGatewayPool: HypersnapNodePool = poolFor(
	HAATZ_GATEWAY_ENDPOINT,
);

/**
 * One /v1 gateway GET through the gateway pool — the transport both
 * lib/hub-api (haatzGet) and lib/haatz-gateway (gatewayGet) share, so
 * its headers and timeout cannot drift between them. The callers keep
 * their own response handling, because their error shapes serve
 * different readers (isNameProofMiss sniffs .status; sync logs the uri).
 */
export const gatewayFetch = (
	uri: string,
	lease?: HypersnapNodeLease,
): Promise<Response> =>
	hypersnapGatewayPool.fetch(
		uri,
		{
			headers: { accept: "application/json" },
			timeoutMs: HAATZ_GATEWAY_TIMEOUT_MS,
		},
		lease,
	);
