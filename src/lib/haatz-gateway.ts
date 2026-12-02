import { sift } from "radash";
import {
	CASTS_AND_REPLIES_DEFAULT_PAGE_SIZE,
	FARCASTER_EPOCH,
	HTTP_FAN_OUT_BATCH_SIZE,
	MAX_SYNC_MESSAGES,
} from "../constants.ts";
import type { Cast } from "../types.ts";
import { asCastTypeName, asChain, asFormatVersion } from "./cast-fields.ts";
import { collectPagedMessages } from "./paging.ts";
import { hydrateText } from "./hydration.ts";
import {
	gatewayFetch,
	hypersnapGatewayPool,
	type HypersnapNodeLease,
} from "./hypersnap-nodes.ts";
import redis, { Ttl } from "./redis.ts";
import { mapBatch, parseGatewayFid } from "./util.ts";

/*
	The haatz node serves the snapchain /v1 HTTP JSON gateway on 443 — the
	same surface snapchain exposes on 3381 (crackle.farcaster.xyz). Cast
	walks, timelines and channel feeds travel over HTTPS /v1:

	- /v1/castsByFid carries BOTH cast adds and removes, full message
	  shape (signer, mentions + positions), reverse=true newest-first,
	  stopTimestamp an inclusive upper bound in that order.
	- /v1/castsByParent answers channel feeds.
	- An unknown fid is 200 with zero messages and an empty page token —
	  a clean miss. Any non-ok answer is an outage and THROWS; cast-sync
	  wraps that as a sync/feed outage.

	Field shapes are protobuf JSON as measured live (2026-11-12): hashes
	and signers are 0x-prefixed hex strings; the mapper validates before
	trusting, same discipline as hypersnap.ts. Fids are u64 and arrive as
	JSON numbers for legacy fids but DECIMAL STRINGS for native fids
	(measured 2026-11-16, e.g. "fid":"4294967296") — every fid goes
	through parseGatewayFid, which accepts both forms; a typeof-number
	check here used to silently drop every native cast.

	Every call travels through the node pool (lib/hypersnap-nodes.ts),
	one call per node in rotation. A fid walk is the exception: it takes
	a lease and keeps one node for all its pages, because each pageToken
	is minted by the node that answered the page before. "The node" in
	this file is whichever answered.
*/

interface GatewayEmbed {
	url?: string;
	cast_id?: { fid?: unknown; hash?: string };
}

interface GatewayCastAddBody {
	text?: string;
	embeds?: GatewayEmbed[];
	mentions?: unknown[];
	mentionsPositions?: unknown[];
	parentCastId?: { fid?: unknown; hash?: string };
	parentUrl?: string | null;
	type?: string;
	formatVersion?: number;
	chain?: unknown;
}

interface GatewayMessage {
	hash?: string;
	signer?: string;
	data?: {
		type?: string;
		fid?: unknown;
		timestamp?: number;
		castAddBody?: GatewayCastAddBody;
	};
}

const with0x = (value: string): `0x${string}` =>
	`0x${value.replace(/^0x/, "").toLowerCase()}`;

/**
 * Validate and map one protobuf-JSON gateway message onto shim's canonical
 * Cast. Removes are filtered at the caller (no castAddBody); anything
 * without an author fid, hash, signer, and timestamp is unusable and
 * dropped rather than trusted. Mentions are hydrated into display text
 * exactly like the gRPC path (getCastFromAddMessage) — the JSON text
 * carries placeholders, not names.
 */
export const gatewayCastToCast = async (
	raw: unknown,
): Promise<Cast | undefined> => {
	if (typeof raw !== "object" || raw === null) return undefined;
	const message = raw as GatewayMessage;
	const fid = parseGatewayFid(message.data?.fid);
	const timestamp = message.data?.timestamp;
	const body = message.data?.castAddBody;
	if (fid === undefined) return undefined;
	if (typeof timestamp !== "number") return undefined;
	if (typeof message.hash !== "string" || message.hash === "") return undefined;
	if (typeof message.signer !== "string" || message.signer === "")
		return undefined;
	if (!body) return undefined;

	// parsed per element, order-preserving — a native mention arrives as a
	// decimal string and must survive alongside its mentionsPositions
	// entry or hydrateText's index pairing misaligns
	const mentions = (body.mentions ?? [])
		.map(parseGatewayFid)
		.filter((fid): fid is number => fid !== undefined);
	const mentionsPositions = (body.mentionsPositions ?? []).filter(
		(position): position is number => typeof position === "number",
	);
	const rawText = body.text ?? "";
	const enrichedText = await hydrateText(rawText, mentions, mentionsPositions);

	return {
		fid,
		hash: with0x(message.hash),
		text: enrichedText,
		rawText,
		embeds: (body.embeds ?? []).map((embed) => {
			const castIdFid = embed.cast_id
				? parseGatewayFid(embed.cast_id.fid)
				: undefined;
			return {
				url: embed.url,
				castId:
					castIdFid !== undefined
						? {
								fid: castIdFid,
								hash: with0x(embed.cast_id?.hash ?? ""),
							}
						: undefined,
			};
		}),
		mentions,
		mentionsPositions,
		parentCastId: (() => {
			const parentFid = body.parentCastId
				? parseGatewayFid(body.parentCastId.fid)
				: undefined;
			return parentFid !== undefined
				? {
						fid: parentFid,
						hash: with0x(body.parentCastId?.hash ?? ""),
					}
				: undefined;
		})(),
		parentUrl: body.parentUrl ?? undefined,
		// hub-time seconds since the Farcaster epoch — same as the gRPC path
		timestamp: FARCASTER_EPOCH + timestamp,
		signer: with0x(message.signer),
		type: asCastTypeName(body.type),
		formatVersion: asFormatVersion(body.formatVersion),
		chain: asChain(body.chain),
	};
};

const isCastAdd = (message: unknown): boolean =>
	(message as GatewayMessage)?.data?.type === "MESSAGE_TYPE_CAST_ADD";

// A walk's pages pass its lease so they stay on one node; a one-off
// call passes none and takes the next node in rotation. The transport
// (headers, timeout) is the shared gatewayFetch — only the error shape
// differs from hub-api's haatzGet, because sync logs the uri.
const gatewayGet = async (
	uri: string,
	lease?: HypersnapNodeLease,
): Promise<unknown> => {
	const res = await gatewayFetch(uri, lease);
	if (!res.ok) {
		throw new Error(`haatz gateway answered ${res.status} for ${uri}`);
	}
	return res.json();
};

interface GatewayPage<T> {
	messages: T[];
	nextPageToken?: string;
}

/**
 * Every message (adds and removes) of a fid, newest first, up to
 * `messageCap`. One node for the whole walk — its pageTokens are that
 * node's. Leased lazily on the first page that actually travels, so a
 * clamped walk that sends no pages never turns the rotation.
 */
const collectFidMessages = async (
	fid: number,
	messageCap: number,
): Promise<unknown[]> => {
	let lease: HypersnapNodeLease | undefined;
	return collectPagedMessages<unknown, string>(
		async ({ pageToken, pageSize }) => {
			lease ??= hypersnapGatewayPool.lease();
			const params = new URLSearchParams({
				fid: String(fid),
				pageSize: String(pageSize),
				reverse: "true",
			});
			if (pageToken) {
				params.set("pageToken", pageToken);
			}
			lease.rescued = false;
			const json = (await gatewayGet(`/v1/castsByFid?${params}`, lease)) as
				GatewayPage<unknown> | undefined;
			const page = Array.isArray(json?.messages) ? json.messages : [];
			if (page.length === 0 && lease.rescued) {
				// the answerer did not mint the pageToken — if it is still
				// catching up, its empty page is indistinguishable from the
				// walk being over. That is an outage, never a dry verdict:
				// throw so the read fails loudly instead of answering short.
				throw new Error(
					`gateway answered an empty page to a rescued walk for fid ${fid}`,
				);
			}
			return {
				messages: page,
				nextPageToken:
					typeof json?.nextPageToken === "string" && json.nextPageToken !== ""
						? json.nextPageToken
						: undefined,
			};
		},
		messageCap,
		CASTS_AND_REPLIES_DEFAULT_PAGE_SIZE,
	);
};

/**
 * The fid's casts as the Hypersnap world holds them: newest first,
 * result-capped, removes filtered. Throws on outage — an empty message
 * list is the only miss.
 */
export const getHaatzCastsByFid = async (
	fid: number,
	maxMessages = CASTS_AND_REPLIES_DEFAULT_PAGE_SIZE,
): Promise<{ casts: Cast[] }> => {
	const messageCap = Math.min(Math.max(0, maxMessages), MAX_SYNC_MESSAGES);
	const messages = await collectFidMessages(fid, messageCap);

	const adds = messages.filter(isCastAdd);
	// hydrateText fans out per mention — bound the page wave like feeds do
	const casts = sift(
		await mapBatch(adds, gatewayCastToCast, HTTP_FAN_OUT_BATCH_SIZE),
	);
	console.log(`got ${casts.length} casts from haatz gateway for fid ${fid}`);

	return { casts };
};

const HASH_PREFIX_MISS = { miss: true };

const isHashPrefixMiss = (value: unknown): boolean =>
	typeof value === "object" &&
	value !== null &&
	(value as typeof HASH_PREFIX_MISS).miss === true;

/**
 * The full hash of a fid's cast that starts with `prefix` (0x-prefixed,
 * lowercase), looking through the fid's newest `lookback` messages. No
 * network API accepts a short hash, so this walks the fid's timeline and
 * compares raw hashes — only the match is ever converted. undefined is a
 * clean miss (no such cast within the lookback); an outage THROWS.
 *
 * Cached through Redis: a resolved prefix is stable (LONG TTL), a miss is
 * cached briefly (SHORT) so a repeated bad link does not re-walk the
 * timeline. An outage is never cached; cache-leg failures degrade to a
 * live walk.
 */
export const getHaatzHashByPrefix = async (
	fid: number,
	prefix: `0x${string}`,
	lookback: number,
): Promise<`0x${string}` | undefined> => {
	const cacheKey = `hashprefix:${fid}:${prefix}`;
	try {
		const cached = await redis().get<unknown>(cacheKey);
		if (isHashPrefixMiss(cached)) {
			return undefined;
		}
		if (typeof cached === "string" && cached.startsWith(prefix)) {
			return cached as `0x${string}`;
		}
	} catch (error) {
		console.error(
			"Error reading hash prefix cache:",
			cacheKey,
			error instanceof Error ? error.message : JSON.stringify(error),
		);
	}

	const messageCap = Math.min(Math.max(0, lookback), MAX_SYNC_MESSAGES);
	const messages = (await collectFidMessages(fid, messageCap)) as GatewayMessage[];
	const match = messages.find(
		(message) =>
			isCastAdd(message) &&
			typeof message.hash === "string" &&
			with0x(message.hash).startsWith(prefix),
	);
	const hash = match?.hash === undefined ? undefined : with0x(match.hash);

	try {
		if (hash) {
			await redis().set(cacheKey, hash, { ex: Ttl.LONG });
		} else {
			await redis().set(cacheKey, HASH_PREFIX_MISS, { ex: Ttl.SHORT });
		}
	} catch (error) {
		console.error(
			"Error writing hash prefix cache:",
			cacheKey,
			error instanceof Error ? error.message : JSON.stringify(error),
		);
	}
	return hash;
};

/** One cast's place in a timeline: enough to order it and fetch it. */
export interface FeedPointer {
	fid: number;
	hash: `0x${string}`;
	timestamp: number;
}

/**
 * One fid's newest casts at or before a point in time, as pointers.
 * `oldest` is the timestamp of the oldest message the page held — removes
 * included, since they fill page slots too — and `more` says whether the
 * fid has messages beyond the page. A caller merging windows needs both
 * to know how far down each fid's timeline is fully known.
 */
export interface CastWindow {
	pointers: FeedPointer[];
	oldest?: number;
	more: boolean;
}

const isCastWindow = (value: unknown): value is CastWindow => {
	const window = value as CastWindow | null;
	return (
		typeof window === "object" &&
		window !== null &&
		Array.isArray(window.pointers) &&
		typeof window.more === "boolean"
	);
};

/**
 * The newest `count` messages of a fid (adds and removes) at or before
 * `atOrBefore` (unix seconds), as a CastWindow. One unleased page: no
 * pageToken is ever followed, so any node can answer. An unknown fid is a
 * clean empty window; a non-ok answer THROWS — an outage, never an empty
 * timeline.
 *
 * Cached through Redis (SHORT TTL), keyed by fid, count and bound. Only
 * pointers are stored — a hundred-fid feed request stays in the low
 * megabytes. Cache-leg failures degrade to a live fetch; an outage is
 * never cached.
 */
export const getHaatzCastWindow = async (
	fid: number,
	count: number,
	atOrBefore?: number,
): Promise<CastWindow> => {
	const stopTimestamp =
		atOrBefore === undefined ? undefined : atOrBefore - FARCASTER_EPOCH;
	if (stopTimestamp !== undefined && stopTimestamp < 0) {
		return { pointers: [], more: false };
	}

	const cacheKey = `castwin:${fid}:${count}:${stopTimestamp ?? "head"}`;
	try {
		const cached = await redis().get<unknown>(cacheKey);
		if (isCastWindow(cached)) {
			return cached;
		}
	} catch (error) {
		console.error(
			"Error reading cast window cache:",
			cacheKey,
			error instanceof Error ? error.message : JSON.stringify(error),
		);
	}

	const params = new URLSearchParams({
		fid: String(fid),
		pageSize: String(count),
		reverse: "true",
	});
	if (stopTimestamp !== undefined) {
		params.set("stopTimestamp", String(stopTimestamp));
	}
	const json = (await gatewayGet(`/v1/castsByFid?${params}`)) as
		| GatewayPage<unknown>
		| undefined;
	const messages = Array.isArray(json?.messages) ? json.messages : [];

	const pointers: FeedPointer[] = [];
	let oldest: number | undefined;
	for (const message of messages as GatewayMessage[]) {
		const timestamp = message?.data?.timestamp;
		if (typeof timestamp !== "number") continue;
		oldest = oldest === undefined ? timestamp : Math.min(oldest, timestamp);
		if (isCastAdd(message) && typeof message.hash === "string") {
			pointers.push({
				fid,
				hash: with0x(message.hash),
				timestamp: FARCASTER_EPOCH + timestamp,
			});
		}
	}
	const window: CastWindow = {
		pointers,
		oldest: oldest === undefined ? undefined : FARCASTER_EPOCH + oldest,
		more:
			messages.length >= count ||
			(typeof json?.nextPageToken === "string" && json.nextPageToken !== ""),
	};

	try {
		await redis().set(cacheKey, window, { ex: Ttl.SHORT });
	} catch (error) {
		console.error(
			"Error writing cast window cache:",
			cacheKey,
			error instanceof Error ? error.message : JSON.stringify(error),
		);
	}
	return window;
};

/**
 * The channel feed as the Hypersnap world holds it. One page of `limit`.
 * Throws on outage.
 */
export const getHaatzChannelFeed = async (
	parentUrl: string,
	limit = 25,
): Promise<{ casts: Cast[] }> => {
	const params = new URLSearchParams({
		url: parentUrl,
		pageSize: String(limit),
		reverse: "true",
	});
	const json = (await gatewayGet(`/v1/castsByParent?${params}`)) as
		GatewayPage<unknown> | undefined;

	const messages = Array.isArray(json?.messages) ? json.messages : [];
	const adds = messages.filter(isCastAdd);
	const casts = sift(
		await mapBatch(adds, gatewayCastToCast, HTTP_FAN_OUT_BATCH_SIZE),
	);
	console.log(
		`got ${casts.length} casts from haatz gateway for parentUrl ${parentUrl}`,
	);

	return { casts };
};
