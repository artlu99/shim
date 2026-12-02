import { Elysia, t } from "elysia";
import { getCastInEitherWorld } from "../lib/cast-lookup.ts";
import { getHypersnapCastByHash } from "../lib/hypersnap.ts";
import { getUserByFid } from "../lib/hydration.ts";
import { getChannel, getChannelIdFromUrl } from "../lib/warpcast.ts";
import { type Cast, CastSchema } from "../types.ts";

/*
	/h answers cast lookups that carry only a hash — no fid, no username.

	Resolution: Hypersnap's hash-only index (/v2/farcaster/cast?type=hash),
	the only hash-only source. A clean 404 is a miss; a transport failure
	answers 503 — an outage, never a verdict. The answer is Redis-cached
	(misses too), so repeat lookups cost no network.

	Only full hashes resolve: no network API accepts a short hash, and /h
	carries no fid to walk.

	The index answer names the fid, so the cast is then read through the
	fid-keyed /v1 path, which carries the signer and raw mention
	placeholders the client-API shape lacks. If that second read comes back
	empty or fails, the index answer itself stands: it already proved the
	cast exists.
*/

// 0x + 40 hex chars. Short hashes cannot traverse the network path.
const isFullHash = (hash: string): hash is `0x${string}` =>
	/^0x[0-9a-f]{40}$/.test(hash);

const hydrateChannel = async (cast: Cast) => {
	const channelId = cast.parentUrl
		? getChannelIdFromUrl(cast.parentUrl)
		: undefined;
	return channelId ? await getChannel(channelId) : undefined;
};

const outage = (
	set: { status?: number | string },
	where: string,
	error: unknown,
) => {
	console.error(
		`${where}: cast lookup outage:`,
		error instanceof Error ? error.message : JSON.stringify(error),
	);
	set.status = 503;
	return {
		success: false,
		error: `${where}: cast lookup outage`,
	};
};

export const getCastByHash = new Elysia().get(
	"/h/:castHash",
	async ({ params: { castHash }, set }) => {
		const hash: `0x${string}` = `0x${castHash
			.replace(/^0x/, "")
			.toLowerCase()}`;

		if (!isFullHash(hash)) {
			return {
				success: false,
				error: "getCastByHash: Cast not found",
			};
		}

		let indexed: Cast;
		try {
			const found = await getHypersnapCastByHash(hash);
			if (!found) {
				return {
					success: false,
					error: "getCastByHash: Cast not found",
				};
			}
			indexed = found;
		} catch (error) {
			return outage(set, "getCastByHash: hash-only index", error);
		}

		const fid = indexed.fid;

		let cast = indexed;
		try {
			cast = (await getCastInEitherWorld(fid, hash))?.cast ?? indexed;
		} catch (error) {
			console.error(
				"getCastByHash: fid read failed, answering from the index:",
				error instanceof Error ? error.message : JSON.stringify(error),
			);
		}

		const user = await getUserByFid(fid);
		const channel = await hydrateChannel(cast);

		return {
			success: true,
			cast: { ...cast, user, channel },
		};
	},
	{
		params: t.Object({ castHash: t.String() }),
		detail: {
			tags: ["Cast"],
			summary: "Get cast by hash",
			description:
				"Resolves a full hash against Hypersnap's hash-only index. " +
				"Short hashes are not resolved here (use /wc/:username/:shortHash). " +
				"An upstream outage answers 503, not a false miss.",
			responses: {
				200: {
					description: "Returns cast by hash",
					content: {
						"application/json": {
							schema: t.Object({
								success: t.Boolean(),
								cast: CastSchema,
							}),
						},
					},
				},
				503: {
					description:
						"Hypersnap is unreachable without answering — an outage, not a miss",
				},
			},
		},
	},
);
