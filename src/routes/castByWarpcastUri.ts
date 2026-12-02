import { Elysia, t } from "elysia";
import { URI_SEARCH_LOOKBACK } from "../constants.ts";
import { getCastInEitherWorld } from "../lib/cast-lookup.ts";
import { getHaatzHashByPrefix } from "../lib/haatz-gateway.ts";
import { getHubFidByUsername } from "../lib/hub-api.ts";
import { getUserByFid } from "../lib/hydration.ts";
import { getChannel, getChannelIdFromUrl } from "../lib/warpcast.ts";
import { CastSchema } from "../types.ts";

/*
	/wc resolves a Warpcast-style link: author username plus a short hash.
	No network API accepts a short hash, so the author's newest
	URI_SEARCH_LOOKBACK messages are searched for the prefix (cached), and
	the full hash then reads like any other fid-keyed cast. A clean miss is
	"not found"; a Hypersnap failure answers 503, never a false miss.
*/

const notFound = (error: string) => ({ success: false, error });

export const getCastByWarpcastUri = new Elysia().get(
	"/wc/:username/:shortHash",
	async ({ params: { username, shortHash }, set }) => {
		const fid = await getHubFidByUsername(username);
		if (!fid) {
			return notFound("getHubFidByUsername: Username not found");
		}

		const prefix = `0x${shortHash.replace(/^0x/i, "").toLowerCase()}`;
		if (!/^0x[0-9a-f]{1,40}$/.test(prefix)) {
			return notFound("getCastFromUri: Cast not found");
		}

		let cast;
		try {
			const hash = await getHaatzHashByPrefix(
				fid,
				prefix as `0x${string}`,
				URI_SEARCH_LOOKBACK,
			);
			if (!hash) {
				return notFound("getCastFromUri: Cast not found");
			}
			cast = (await getCastInEitherWorld(fid, hash))?.cast;
		} catch (error) {
			console.error(
				"getCastFromUri: cast lookup outage:",
				error instanceof Error ? error.message : JSON.stringify(error),
			);
			set.status = 503;
			return {
				success: false,
				error: "getCastFromUri: cast lookup outage",
			};
		}
		if (!cast) {
			return notFound("getCastFromUri: Cast not found");
		}

		const user = await getUserByFid(fid);
		const channelId = cast.parentUrl
			? getChannelIdFromUrl(cast.parentUrl)
			: undefined;
		const channel = channelId ? await getChannel(channelId) : undefined;

		return {
			success: true,
			cast: { ...cast, user, channel },
		};
	},
	{
		params: t.Object({
			username: t.String(),
			shortHash: t.String(),
		}),
		detail: {
			tags: ["Cast"],
			summary: "Get a cast by username and short hash",
			description:
				"Searches the author's recent casts for the hash prefix. A clean " +
				"miss is not found; a Hypersnap failure answers 503, not a false miss.",
			responses: {
				200: {
					description: "Returns a cast",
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
