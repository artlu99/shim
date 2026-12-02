import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, vi, test } from "vitest";
import {
	createHypersnapNodePool,
	gatewayFetch,
	hypersnapClientPool,
	hypersnapGatewayPool,
	parseHypersnapNodes,
} from "../../lib/hypersnap-nodes.ts";

// ten nodes, as the fleet will run them
const TEN = Array.from({ length: 10 }, (_, i) => `https://n${i + 1}.example`);
const host = (node: string) => new URL(node).host;
const TEN_HOSTS = TEN.map(host);

const originalFetch = globalThis.fetch;

interface Attempt {
	url: string;
	headers: Headers;
	signal: AbortSignal | undefined;
	// read at call time: an attempt born into an already-fired deadline
	// shows up here, while a signal read later has simply expired
	abortedAtCall: boolean;
}

// answer every attempt from a url-keyed responder and record the attempts
const stubFetch = (
	respond: (attempt: Attempt) => Response | Promise<Response>,
) => {
	const attempts: Attempt[] = [];
	globalThis.fetch = Object.assign(async (url: any, init?: any) => {
		const attempt: Attempt = {
			url: String(url),
			headers: new Headers(init?.headers),
			signal: init?.signal,
			abortedAtCall: init?.signal?.aborted ?? false,
		};
		attempts.push(attempt);
		return respond(attempt);
	}) as unknown as typeof fetch;
	return attempts;
};

const hosts = (attempts: Attempt[]) => attempts.map((a) => host(a.url));
const isNode = (attempt: Attempt, node: string) =>
	attempt.url.startsWith(`${node}/`);
const ok = () => Response.json({ ok: true });
const refused = () => {
	throw new Error("connect ECONNREFUSED");
};

// a failover is logged; keep it out of the test output except in the
// test that asserts on it
const quietly = async <T>(run: () => Promise<T>): Promise<T> => {
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		return await run();
	} finally {
		log.mockRestore();
	}
};

// The configured pools are built from the environment once, at module
// load — and this module is already loaded in the test process. Probe
// them the honest way: a child bun with exactly the variables under test.
// import.meta.dir is Bun-only; the URL resolves to the same directory on
// any runtime
const POOL_MODULE = fileURLToPath(
	new URL("../../lib/hypersnap-nodes.ts", import.meta.url),
);
const poolsIn = (env: Record<string, string>) => {
	const childEnv: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined) childEnv[key] = value;
	}
	// "" is the pool module's "unset" — and, being set, a .env cannot
	// quietly refill it in the child
	childEnv.HYPERSNAP_NODES = "";
	childEnv.HYPERSNAP_API_ENDPOINT = "";
	childEnv.HAATZ_GATEWAY_ENDPOINT = "";
	Object.assign(childEnv, env);
	const proc = spawnSync(
		process.execPath,
		[
			"-e",
			`const m = await import(${JSON.stringify(POOL_MODULE)}); console.log(JSON.stringify({ client: m.hypersnapClientPool.nodes, gateway: m.hypersnapGatewayPool.nodes }));`,
		],
		{ env: childEnv, stdio: "pipe" },
	);
	const stderr = proc.stderr.toString();
	// spawnSync reports the exit code itself: null when a signal ended it
	if (proc.status !== 0) throw new Error(`pool probe failed: ${stderr}`);
	return {
		...(JSON.parse(proc.stdout.toString()) as {
			client: string[];
			gateway: string[];
		}),
		stderr,
	};
};

afterEach(() => {
	globalThis.fetch = originalFetch;
});

describe("parseHypersnapNodes", () => {
	test("unset is no pool — the single-endpoint fallbacks apply", () => {
		expect(parseHypersnapNodes(undefined)).toEqual({
			nodes: [],
			rejected: [],
		});
		expect(parseHypersnapNodes("")).toEqual({ nodes: [], rejected: [] });
		expect(parseHypersnapNodes(" , ,")).toEqual({ nodes: [], rejected: [] });
	});

	test("splits on commas; trims whitespace and trailing slashes", () => {
		expect(
			parseHypersnapNodes(
				" https://a.example , https://b.example/ ,https://c.example/// ",
			).nodes,
		).toEqual(["https://a.example", "https://b.example", "https://c.example"]);
	});

	test("keeps ten nodes in configured order — that order is the rotation", () => {
		expect(parseHypersnapNodes(TEN.join(",")).nodes).toEqual(TEN);
	});

	test("drops duplicates and empty entries", () => {
		expect(
			parseHypersnapNodes(
				"https://a.example,, https://a.example/ ,https://a.example",
			).nodes,
		).toEqual(["https://a.example"]);
	});

	test("rejects entries that are not http(s) URLs and reports them apart", () => {
		const { nodes, rejected } = parseHypersnapNodes(
			"https://a.example, no-scheme.example, ftp://b.example",
		);
		expect(nodes).toEqual(["https://a.example"]);
		expect(rejected).toEqual(["no-scheme.example", "ftp://b.example"]);
	});

	test("rejects entries carrying a query or fragment — the pool composes by concatenation, so the path would land inside the query", () => {
		const { nodes, rejected } = parseHypersnapNodes(
			"https://a.example?token=abc,https://b.example#frag",
		);
		expect(nodes).toEqual([]);
		expect(rejected).toEqual([
			"https://a.example?token=abc",
			"https://b.example#frag",
		]);
	});

	test("duplicates are by host — a case difference is the same node, not a second rotation slot", () => {
		expect(
			parseHypersnapNodes("https://Node.example, https://NODE.example").nodes,
		).toEqual(["https://Node.example"]);
	});
});

describe("the configured pools", () => {
	test("with nothing set, each surface is the single default node", () => {
		const pools = poolsIn({});
		expect(pools.client).toEqual(["https://haatz.quilibrium.com"]);
		expect(pools.gateway).toEqual(["https://haatz.quilibrium.com"]);
		expect(pools.stderr).toBe("");
	});

	test("HYPERSNAP_NODES is one pool for both surfaces", () => {
		const pools = poolsIn({ HYPERSNAP_NODES: TEN.join(",") });
		expect(pools.client).toEqual(TEN);
		expect(pools.gateway).toEqual(TEN);
	});

	test("HYPERSNAP_NODES replaces the single-endpoint variables", () => {
		const pools = poolsIn({
			HYPERSNAP_NODES: TEN.join(","),
			HYPERSNAP_API_ENDPOINT: "https://old-v2.example",
			HAATZ_GATEWAY_ENDPOINT: "https://old-v1.example",
		});
		expect(pools.client).toEqual(TEN);
		expect(pools.gateway).toEqual(TEN);
	});

	test("without HYPERSNAP_NODES the single-endpoint variables still apply", () => {
		const pools = poolsIn({
			HYPERSNAP_API_ENDPOINT: "https://v2.example",
			HAATZ_GATEWAY_ENDPOINT: "https://v1.example",
		});
		expect(pools.client).toEqual(["https://v2.example"]);
		expect(pools.gateway).toEqual(["https://v1.example"]);
	});

	test("a usable node survives a bad neighbour, which is named at startup", () => {
		const pools = poolsIn({
			HYPERSNAP_NODES: "https://a.example, not-a-url",
		});
		expect(pools.client).toEqual(["https://a.example"]);
		expect(pools.gateway).toEqual(["https://a.example"]);
		expect(pools.stderr).toContain("not-a-url");
		expect(pools.stderr).not.toContain("no usable node");
	});

	test("HYPERSNAP_NODES naming no usable node falls back to the defaults, loudly", () => {
		const pools = poolsIn({ HYPERSNAP_NODES: "not-a-url, ,ftp://x" });
		expect(pools.client).toEqual(["https://haatz.quilibrium.com"]);
		expect(pools.gateway).toEqual(["https://haatz.quilibrium.com"]);
		expect(pools.stderr).toContain("no usable node");
	});
});

describe("createHypersnapNodePool: rotation", () => {
	test("refuses an empty pool", () => {
		expect(() => createHypersnapNodePool([])).toThrow(/at least one node/);
	});

	test("hands the nodes out in order and wraps — the round robin", async () => {
		const pool = createHypersnapNodePool(TEN);
		const attempts = stubFetch(ok);
		for (let i = 0; i < 21; i++) {
			await pool.fetch("/v1/x", { timeoutMs: 1000 });
		}
		expect(hosts(attempts)).toEqual([
			...TEN_HOSTS,
			...TEN_HOSTS,
			TEN_HOSTS[0],
		]);
	});

	test("two pools keep separate rotations", async () => {
		const a = createHypersnapNodePool(TEN);
		const b = createHypersnapNodePool(TEN);
		const attempts = stubFetch(ok);
		await a.fetch("/v1/a", { timeoutMs: 1000 });
		await b.fetch("/v1/b", { timeoutMs: 1000 });
		await a.fetch("/v1/a", { timeoutMs: 1000 });
		expect(hosts(attempts)).toEqual(["n1.example", "n1.example", "n2.example"]);
	});

	test("each call sends its uri to its node, with the caller's headers and a deadline", async () => {
		const pool = createHypersnapNodePool(TEN);
		const attempts = stubFetch(ok);
		await pool.fetch("/v1/castsByFid?fid=3&pageSize=500", {
			headers: { accept: "application/json" },
			timeoutMs: 1234,
		});
		expect(attempts).toHaveLength(1);
		expect(attempts[0]!.url).toBe(
			"https://n1.example/v1/castsByFid?fid=3&pageSize=500",
		);
		expect(attempts[0]!.headers.get("accept")).toBe("application/json");
		expect(attempts[0]!.signal).toBeInstanceOf(AbortSignal);
	});

	test("a uri is a path on the node — never a URL of its own", async () => {
		const pool = createHypersnapNodePool(TEN);
		const attempts = stubFetch(ok);
		await expect(
			pool.fetch("https://elsewhere.example/v1/x", { timeoutMs: 1000 }),
		).rejects.toThrow(TypeError);
		expect(attempts).toEqual([]);
	});

	test("the singletons expose what they rotate through", () => {
		// the singletons froze whatever this process was started with —
		// .env included — so the expectation is derived from the same
		// input the module saw. The child-probe tests above pin the exact
		// configured shapes; this one pins the wiring itself.
		const parsed = parseHypersnapNodes(process.env.HYPERSNAP_NODES);
		const expected =
			parsed.nodes.length > 0 ? parsed.nodes : ["https://haatz.quilibrium.com"];
		expect(hypersnapClientPool.nodes).toEqual(expected);
		expect(hypersnapGatewayPool.nodes).toEqual(expected);
	});
});

describe("gatewayFetch", () => {
	test("sends the gateway's accept header through the gateway pool", async () => {
		const attempts = stubFetch(ok);
		const res = await gatewayFetch("/v1/x");
		expect(res.status).toBe(200);
		expect(attempts).toHaveLength(1);
		expect(attempts[0]!.headers.get("accept")).toBe("application/json");
	});
});

describe("createHypersnapNodePool: failover", () => {
	test("a transport failure is retried on the next node", async () => {
		const pool = createHypersnapNodePool(TEN);
		const attempts = stubFetch((attempt) =>
			isNode(attempt, TEN[0]!) ? refused() : ok(),
		);
		await quietly(async () => {
			const res = await pool.fetch("/v1/x", { timeoutMs: 1000 });
			expect(res.status).toBe(200);
		});
		expect(hosts(attempts)).toEqual(["n1.example", "n2.example"]);
	});

	test("a failover does not turn the rotation", async () => {
		const pool = createHypersnapNodePool(TEN);
		let sick = true;
		const attempts = stubFetch((attempt) =>
			sick && isNode(attempt, TEN[0]!) ? refused() : ok(),
		);
		await quietly(async () => {
			await pool.fetch("/v1/x", { timeoutMs: 1000 });
		});
		sick = false;
		await pool.fetch("/v1/x", { timeoutMs: 1000 });
		// the second call starts on n2 — the node after the one the
		// first call STARTED on, not the one it ended on
		expect(hosts(attempts)).toEqual(["n1.example", "n2.example", "n2.example"]);
	});

	test("a 5xx is retried on the next node, releasing the failed body", async () => {
		const pool = createHypersnapNodePool(TEN);
		let released = false;
		const attempts = stubFetch((attempt) => {
			if (!isNode(attempt, TEN[0]!)) return ok();
			return new Response(
				new ReadableStream({
					pull: (controller) =>
						controller.enqueue(new TextEncoder().encode("x")),
					cancel: () => {
						released = true;
					},
				}),
				{ status: 503 },
			);
		});
		await quietly(async () => {
			const res = await pool.fetch("/v1/x", { timeoutMs: 1000 });
			expect(res.status).toBe(200);
		});
		expect(hosts(attempts)).toEqual(["n1.example", "n2.example"]);
		expect(released).toBe(true);
	});

	test("a 4xx is an answer — no other node is asked", async () => {
		const pool = createHypersnapNodePool(TEN);
		const attempts = stubFetch(() =>
			Response.json({ error: "not found" }, { status: 404 }),
		);
		const res = await pool.fetch("/v1/x", { timeoutMs: 1000 });
		expect(res.status).toBe(404);
		expect(hosts(attempts)).toEqual(["n1.example"]);
	});

	test("429 and 408 beg a retry — the next node is asked", async () => {
		for (const status of [429, 408]) {
			const pool = createHypersnapNodePool(TEN);
			const attempts = stubFetch((attempt) =>
				isNode(attempt, TEN[0]!)
					? new Response("slow down", { status })
					: ok(),
			);
			await quietly(async () => {
				const res = await pool.fetch("/v1/x", { timeoutMs: 1000 });
				expect(res.status).toBe(200);
			});
			expect(hosts(attempts)).toEqual(["n1.example", "n2.example"]);
		}
	});

	test("a node's userinfo credentials never reach the log or the thrown failure", async () => {
		// not `quietly`: its own console spy would detach this one
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const secret = "https://ops:hunter2@secret.example";
			stubFetch((attempt) => (isNode(attempt, secret) ? refused() : ok()));
			const failover = createHypersnapNodePool([secret, TEN[1]!]);
			await failover.fetch("/v1/x", { timeoutMs: 1000 });
			const printed = log.mock.calls.map((c) => c.join(" ")).join("\n");
			expect(printed).toContain("https://secret.example");
			expect(printed).not.toContain("hunter2");

			log.mockClear();
			const alone = createHypersnapNodePool([secret]);
			const error = await alone
				.fetch("/v1/x", { timeoutMs: 1000 })
				.catch((e: unknown) => e);
			const message = (error as Error).message;
			expect(message).toContain("https://secret.example");
			expect(message).not.toContain("hunter2");
		} finally {
			log.mockRestore();
		}
	});

	test("every node failing by transport rejects with the last failure", async () => {
		const pool = createHypersnapNodePool(TEN);
		const attempts = stubFetch(refused);
		const error = await quietly(() =>
			pool.fetch("/v1/x", { timeoutMs: 1000 }).catch((e: unknown) => e),
		);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toBe(
			"Hypersnap node https://n10.example failed for /v1/x: connect ECONNREFUSED",
		);
		expect((error as Error & { cause?: unknown }).cause).toBeInstanceOf(Error);
		expect(hosts(attempts)).toEqual(TEN_HOSTS);
	});

	test("every node answering 5xx resolves with the last answer, for the caller to map", async () => {
		const pool = createHypersnapNodePool(TEN);
		const attempts = stubFetch(
			() => new Response("bad gateway", { status: 502 }),
		);
		const res = await quietly(() => pool.fetch("/v1/x", { timeoutMs: 1000 }));
		expect(res.status).toBe(502);
		// the last body is left intact for the caller
		expect(await res.text()).toBe("bad gateway");
		expect(hosts(attempts)).toEqual(TEN_HOSTS);
	});

	test("a hung node costs one timeout, then the call moves on", async () => {
		const pool = createHypersnapNodePool(TEN);
		const attempts = stubFetch(({ url, signal }) => {
			if (!url.startsWith(`${TEN[0]!}/`)) return ok();
			// a node that accepts the connection and never answers
			return new Promise((_, reject) => {
				signal?.addEventListener("abort", () => reject(signal.reason));
			});
		});
		const res = await quietly(() => pool.fetch("/v1/x", { timeoutMs: 20 }));
		expect(res.status).toBe(200);
		expect(hosts(attempts)).toEqual(["n1.example", "n2.example"]);
		// each attempt carries its own deadline: the second was not born
		// into the first one's, already-fired timeout
		expect(attempts.map((a) => a.abortedAtCall)).toEqual([false, false]);
	});

	test("moving on is logged with the node that failed; a lone node has nowhere to move and stays quiet", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const pool = createHypersnapNodePool(TEN);
			stubFetch((attempt) =>
				isNode(attempt, TEN[0]!)
					? new Response("unavailable", { status: 503 })
					: ok(),
			);
			await pool.fetch("/v1/x", { timeoutMs: 1000 });
			expect(log).toHaveBeenCalledTimes(1);
			expect(log.mock.calls[0]?.join(" ")).toContain(
				"Hypersnap node answered 503, trying the next: https://n1.example/v1/x",
			);

			log.mockClear();
			const alone = createHypersnapNodePool([TEN[0]!]);
			stubFetch(() => new Response("unavailable", { status: 503 }));
			expect((await alone.fetch("/v1/x", { timeoutMs: 1000 })).status).toBe(
				503,
			);
			expect(log).not.toHaveBeenCalled();
		} finally {
			log.mockRestore();
		}
	});
});

describe("createHypersnapNodePool: leases", () => {
	test("walks take the nodes in turn", () => {
		const pool = createHypersnapNodePool(TEN);
		const leases = Array.from({ length: 11 }, () => pool.lease());
		expect(leases.map((lease) => lease.node)).toEqual([...TEN, TEN[0]]);
	});

	test("a lease holds one node for every call and turns the rotation once", async () => {
		const pool = createHypersnapNodePool(TEN);
		const attempts = stubFetch(ok);
		const lease = pool.lease();
		for (let i = 0; i < 3; i++) {
			await pool.fetch(`/v1/page${i}`, { timeoutMs: 1000 }, lease);
		}
		// the walk's pages did not turn the rotation: the next call
		// takes the node after the leased one
		await pool.fetch("/v1/unleased", { timeoutMs: 1000 });
		expect(hosts(attempts)).toEqual([
			"n1.example",
			"n1.example",
			"n1.example",
			"n2.example",
		]);
	});

	test("a lease follows a failed node over to the one that answered", async () => {
		const pool = createHypersnapNodePool(TEN);
		const attempts = stubFetch((attempt) =>
			isNode(attempt, TEN[0]!) ? refused() : ok(),
		);
		const lease = pool.lease();
		await quietly(() => pool.fetch("/v1/page1", { timeoutMs: 1000 }, lease));
		expect(lease.node).toBe(TEN[1]);
		// the rest of the walk goes straight to the node that rescued it
		await pool.fetch("/v1/page2", { timeoutMs: 1000 }, lease);
		expect(hosts(attempts)).toEqual(["n1.example", "n2.example", "n2.example"]);
	});

	test("a rescue marks the lease — the walker resets it per page and reads it after", async () => {
		const pool = createHypersnapNodePool(TEN);
		let sick = true;
		const attempts = stubFetch((attempt) =>
			sick && isNode(attempt, TEN[0]!) ? refused() : ok(),
		);
		const lease = pool.lease();
		expect(lease.rescued).toBeUndefined();
		await quietly(() => pool.fetch("/v1/page1", { timeoutMs: 1000 }, lease));
		expect(lease.rescued).toBe(true);
		// a page that needed no rescue leaves the flag alone — the walker
		// resets it before fetching, so it only ever means "rescued
		// during the page just fetched"
		sick = false;
		await pool.fetch("/v1/page2", { timeoutMs: 1000 }, lease);
		expect(lease.rescued).toBe(true);
		// a lease whose node never failed carries no rescue
		const fresh = pool.lease();
		await pool.fetch("/v1/other", { timeoutMs: 1000 }, fresh);
		expect(fresh.rescued).toBeUndefined();
	});

	test("a lease from another pool is refused", async () => {
		const pool = createHypersnapNodePool(TEN);
		const attempts = stubFetch(ok);
		const foreign = createHypersnapNodePool(["https://other.example"]).lease();
		await expect(
			pool.fetch("/v1/x", { timeoutMs: 1000 }, foreign),
		).rejects.toThrow(/not in the Hypersnap node pool/);
		expect(attempts).toEqual([]);
	});
});
