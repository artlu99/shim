import { HYPERSNAP_TIMEOUT_MS } from "../constants.ts";
import type { Cast } from "../types.ts";
import { asChain, asFormatVersion } from "./cast-fields.ts";
import { hypersnapClientPool } from "./hypersnap-nodes.ts";
import redis, { Ttl } from "./redis.ts";
import { parseGatewayFid } from "./util.ts";

/*
	Hypersnap (Quilibrium's Snapchain fork) serves a Warpcast-client-shaped
	HTTP API on the node itself. Its /v2/farcaster/cast?type=hash endpoint is
	the only open network source of hash-only cast resolution: canonical
	Snapchain (HTTP gateway and gRPC) is keyed fid + hash everywhere, because
	the protocol's message key is (fid, hash) — the 20-byte hash is unique
	per fid, not globally. This client is shim's bridge from "only a hash"
	to "fid + hash", which the hub can then answer canonically.

	The node indexes the chain, so its 404 is an authoritative miss; a
	transport failure or malformed 200 is an outage, never a verdict — those
	throw, and the route answers 503.

	Every call travels through the node pool (lib/hypersnap-nodes.ts): one
	call, one node, the next one in rotation. "The node" here is whichever
	answered; its verdict means the same from any of them.
*/

interface HypersnapEmbed {
	url?: string;
	cast_id?: { fid?: unknown; hash?: string };
}

interface HypersnapMentionProfile {
	fid?: unknown;
	username?: string;
}

interface HypersnapMentionRange {
	start?: number;
	end?: number;
}

interface HypersnapCast {
	hash?: string;
	text?: string;
	timestamp?: string;
	embeds?: HypersnapEmbed[];
	mentioned_profiles?: HypersnapMentionProfile[];
	mentioned_profiles_ranges?: HypersnapMentionRange[];
	parent_hash?: string;
	parent_url?: string | null;
	parent_author?: { fid?: unknown };
	// native fids arrive as decimal strings on this API (measured
	// 2026-11-16: "author":{"fid":"4294967296"}) — parseGatewayFid, always
	author?: { fid?: unknown };
	// Articles: snake_case on the client API. `type` here is cast /
	// cast-reply, not protocol CastType — do not map it onto Cast.type.
	format_version?: number;
	chain?: unknown;
}

const with0x = (hash: string): `0x${string}` =>
	`0x${hash.replace(/^0x/, "").toLowerCase()}`;

// Redis cannot distinguish an absent key from a cached null (both read
// back null — same lesson as warpcast.ts's not-found sentinel), so an
// authoritative 404 caches as a sentinel object.
const HYPERSNAP_404 = { hypersnap404: true } as const;
const isHypersnap404 = (value: unknown): boolean =>
	typeof value === "object" && value !== null && "hypersnap404" in value;

/**
 * Splice @username into UTF-8 text at each mentioned_profiles_ranges entry.
 * Offsets are byte indexes (same as protocol mentionsPositions). Pair
 * profile i with range i; replace the [start, end) byte span. A
 * zero-width range inserts without consuming. Apply highest offset first
 * so earlier offsets stay valid regardless of the order the API lists
 * ranges in. Invalid or out-of-bounds ranges are skipped.
 */
const spliceMentionUsernames = (
	text: string,
	profiles: HypersnapMentionProfile[],
	ranges: HypersnapMentionRange[],
): { text: string; mentionsPositions: number[] } => {
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();
	let bytes = encoder.encode(text);
	const mentionsPositions: number[] = [];
	const splices: Array<{ start: number; end: number; handle: string }> = [];

	const pairCount = Math.min(profiles.length, ranges.length);
	for (let i = 0; i < pairCount; i++) {
		const start = ranges[i]?.start;
		const end = ranges[i]?.end;
		if (typeof start !== "number" || typeof end !== "number") continue;
		if (!Number.isInteger(start) || !Number.isInteger(end)) continue;
		if (start < 0 || end < start || end > bytes.length) continue;

		const username = profiles[i]?.username;
		const handle =
			typeof username === "string" && username !== "" ? username : "<unknown>";
		mentionsPositions.push(start);
		splices.push({ start, end, handle });
	}

	// walk the highest offset first so earlier offsets stay valid — reverse
	// array order only guaranteed that when the API listed ranges in text order
	splices.sort((a, b) => b.start - a.start || b.end - a.end);
	for (let i = 0; i < splices.length; i++) {
		const { start, end, handle } = splices[i]!;
		const insertion = encoder.encode(`@${handle}`);
		const next = new Uint8Array(
			bytes.length - (end - start) + insertion.length,
		);
		next.set(bytes.subarray(0, start), 0);
		next.set(insertion, start);
		next.set(bytes.subarray(end), start + insertion.length);
		bytes = next;
	}

	return { text: decoder.decode(bytes), mentionsPositions };
};

/**
 * Map the Warpcast-client-shaped cast to shim's canonical Cast.
 *
 * The shape is lossy versus the protocol: no signer pubkey, no raw
 * mention-placeholder text. Haatz sometimes returns text with mentions
 * already inlined, and sometimes returns unresolved text plus
 * mentioned_profiles_ranges — in the latter case usernames are spliced
 * in here at those UTF-8 byte offsets, and mentionsPositions records the
 * range starts. Callers should prefer re-fetching the canonical cast from
 * the hub once the fid is known — this mapping exists for the fallback
 * answer and for upserting the hash → fid row into SQLite.
 */
export const hypersnapCastToCast = (raw: unknown): Cast | undefined => {
	if (typeof raw !== "object" || raw === null) return undefined;
	const cast = raw as HypersnapCast;
	const fid = parseGatewayFid(cast.author?.fid);
	if (fid === undefined) return undefined;
	if (typeof cast.hash !== "string" || cast.hash === "") return undefined;
	const timestamp = cast.timestamp
		? Math.floor(Date.parse(cast.timestamp) / 1000)
		: Number.NaN;
	if (Number.isNaN(timestamp)) return undefined;

	const profiles = cast.mentioned_profiles ?? [];
	const ranges = cast.mentioned_profiles_ranges;
	let text: string | null = cast.text ?? null;
	let mentionsPositions: number[] = [];
	if (text != null && ranges != null && ranges.length > 0) {
		const spliced = spliceMentionUsernames(text, profiles, ranges);
		text = spliced.text;
		mentionsPositions = spliced.mentionsPositions;
	}

	return {
		fid,
		hash: with0x(cast.hash),
		text,
		// no protocol-raw mention-placeholder form is available from this API
		rawText: null,
		embeds: (cast.embeds ?? []).map((embed) => {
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
		// order-preserving: mention i pairs with range i in the splice above
		mentions: profiles
			.map((profile) => parseGatewayFid(profile.fid))
			.filter((fid): fid is number => fid !== undefined),
		mentionsPositions,
		parentCastId: (() => {
			const parentFid = parseGatewayFid(cast.parent_author?.fid);
			return cast.parent_hash && parentFid !== undefined
				? {
						fid: parentFid,
						hash: with0x(cast.parent_hash),
					}
				: undefined;
		})(),
		parentUrl: cast.parent_url ?? undefined,
		timestamp,
		// not exposed by the client API; not stored and not in CastSchema
		signer: "" as `0x${string}`,
		// protocol CastType is not on this API (its `type` is cast/cast-reply)
		formatVersion: asFormatVersion(cast.format_version),
		chain: asChain(cast.chain),
	};
};

/**
 * Resolve a cast by full hash alone against the node's hash-only index.
 *
 * Resolves undefined on an authoritative miss (HTTP 404) and throws on a
 * transport failure or a malformed answer — callers must treat a throw as
 * an outage (503), never as "cast not found".
 *
 * Cached through Redis under hyp:cast:<hash> (SHORT TTL) — this is the
 * PRIMARY cast leg and it used to bypass the cache entirely, so every
 * warm /h lookup and every /reverse-chron item paid a live HTTPS call,
 * forever. 404s are negatively cached the way the Warpcast client caches
 * its 404s (sentinel object — Redis cannot store a bare null): a
 * Snapchain-world hash absent from the local corpus is unresolvable by
 * hash alone and would otherwise re-hit the live index on every request,
 * indefinitely. An outage or a malformed answer is never cached — the
 * throw stands, and the next caller retries the network. Cache-leg
 * failures degrade to uncached (log + live fetch): a cache error can
 * neither soften an outage into a miss nor the reverse.
 */
export const getHypersnapCastByHash = async (
	rawHash: `0x${string}`,
): Promise<Cast | undefined> => {
	// normalize at the boundary — the route lowercases too, but this
	// client must not depend on every caller having done it
	const hash = with0x(rawHash);
	const cacheKey = `hyp:cast:${hash}`;

	let cached: unknown = null;
	try {
		cached = await redis().get(cacheKey);
	} catch (error) {
		console.error(
			"Error reading hypersnap cast cache:",
			hash,
			error instanceof Error ? error.message : JSON.stringify(error),
		);
	}
	if (cached !== null && cached !== undefined) {
		if (isHypersnap404(cached)) {
			return undefined;
		}
		// A hit stands in for the live answer only if it is still the cast
		// this key names — a corrupt or foreign entry degrades to uncached.
		const hit = cached as Cast;
		if (typeof hit.hash === "string" && hit.hash === hash) {
			return hit;
		}
		console.error("Ignoring a poisoned hypersnap cast cache entry:", hash);
	}

	const res = await hypersnapClientPool.fetch(
		`/v2/farcaster/cast?identifier=${hash}&type=hash`,
		{ timeoutMs: HYPERSNAP_TIMEOUT_MS },
	);
	if (res.status === 404) {
		try {
			await redis().set(cacheKey, HYPERSNAP_404, { ex: Ttl.SHORT });
		} catch (error) {
			console.error(
				"Error writing hypersnap cast negative cache:",
				hash,
				error instanceof Error ? error.message : JSON.stringify(error),
			);
		}
		return undefined;
	}
	if (!res.ok) {
		throw new Error(`Hypersnap answered ${res.status}`);
	}

	const data = (await res.json().catch(() => undefined)) as
		{ cast?: unknown } | undefined;
	if (!data) {
		throw new Error("Hypersnap answer did not parse");
	}

	const cast = hypersnapCastToCast(data.cast);
	if (!cast) {
		throw new Error("Hypersnap answer was malformed");
	}
	if (cast.hash !== hash) {
		throw new Error(
			`Hypersnap answered a different cast: ${cast.hash} != ${hash}`,
		);
	}
	try {
		await redis().set(cacheKey, cast, { ex: Ttl.SHORT });
	} catch (error) {
		console.error(
			"Error writing hypersnap cast cache:",
			hash,
			error instanceof Error ? error.message : JSON.stringify(error),
		);
	}
	return cast;
};

/**
 * Resolve by fid + full hash against the node's hash-only index — the
 * Hypersnap-world leg of the fork-aware lookup. The index is globally
 * keyed by hash, so a hit naming a different author means the hash
 * belongs to another fid's cast: a clean miss for this lookup, not an
 * error. Propagates getHypersnapCastByHash's contract — undefined on an
 * authoritative 404, throw on outage or malformed answer.
 */
export const getHypersnapCastByFidAndHash = async (
	fid: number,
	rawHash: `0x${string}`,
): Promise<Cast | undefined> => {
	const cast = await getHypersnapCastByHash(rawHash);
	if (!cast) return undefined;
	return cast.fid === fid ? cast : undefined;
};

export interface HaatzProfile {
	username: string | null;
	displayName: string | null;
	pfpUrl: string | null;
	bio: string | null;
	followerCount: number | null;
}

/**
 * The fork profile as the node's Warpcast-client-shaped /v2 API holds it
 * — the only surface exposing the social-standing signals (follower
 * count, preferred username) that decide contested names in Hypersnap
 * world. Measured 2026-11-16: the node answers EVERY fid, synthesizing a
 * placeholder (custody_address "", username "fid:<n>", follower_count 0)
 * for unknown ones — so a 200 never proves existence, and callers judge
 * by the fields. fid arrives as a decimal string for native fids; throws
 * on transport failure or a malformed answer (an outage, never a miss).
 */
export const getHaatzProfileByFid = async (
	fid: number,
): Promise<HaatzProfile> => {
	// The node answers EVERY fid here (placeholder profiles for unknown
	// ones), so every answer is cacheable — no negative form. Same SHORT
	// TTL and fail-soft cache leg as the cast cache above.
	const cacheKey = `hyp:profile:${fid}`;
	let cached: unknown = null;
	try {
		cached = await redis().get(cacheKey);
	} catch (error) {
		console.error(
			"Error reading hypersnap profile cache:",
			fid,
			error instanceof Error ? error.message : JSON.stringify(error),
		);
	}
	if (cached !== null && cached !== undefined) {
		const hit = cached as HaatzProfile;
		if (
			typeof hit === "object" &&
			!isHypersnap404(hit) &&
			("followerCount" in hit || "username" in hit)
		) {
			return hit;
		}
	}

	const res = await hypersnapClientPool.fetch(`/v2/farcaster/user?fid=${fid}`, {
		timeoutMs: HYPERSNAP_TIMEOUT_MS,
	});
	if (!res.ok) {
		throw new Error(`Hypersnap answered ${res.status} for user ${fid}`);
	}

	const data = (await res.json().catch(() => undefined)) as
		{ user?: Record<string, unknown> } | undefined;
	const user = data?.user;
	if (typeof user !== "object" || user === null) {
		throw new Error("Hypersnap user answer did not parse");
	}

	const profile = user.profile as { bio?: { text?: unknown } } | undefined;

	const answer: HaatzProfile = {
		username: typeof user.username === "string" ? user.username : null,
		displayName:
			typeof user.display_name === "string" ? user.display_name : null,
		// measured 2026-11-16: pfp_url sits on the user object, not in
		// profile (profile carries the bio object)
		pfpUrl: typeof user.pfp_url === "string" ? user.pfp_url : null,
		bio: typeof profile?.bio?.text === "string" ? profile.bio.text : null,
		// u64-adjacent: measured as a number (9), could be a string —
		// parseGatewayFid's exactness applies to counts the same way
		followerCount: parseGatewayFid(user.follower_count) ?? null,
	};
	try {
		await redis().set(cacheKey, answer, { ex: Ttl.SHORT });
	} catch (error) {
		console.error(
			"Error writing hypersnap profile cache:",
			fid,
			error instanceof Error ? error.message : JSON.stringify(error),
		);
	}
	return answer;
};
