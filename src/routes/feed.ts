import { Elysia, t } from "elysia";
import { sift } from "radash";
import {
	FEED_DEFAULT_PAGE_SIZE,
	HTTP_FAN_OUT_BATCH_SIZE,
	MAX_REFRESH_FIDS,
	MAX_REVERSE_CHRON_LIMIT,
} from "../constants.ts";
import { getCastInEitherWorld } from "../lib/cast-lookup.ts";
import { syncChannelFeed } from "../lib/cast-sync.ts";
import { getSentFromBySignerKey, getUserByFid } from "../lib/hydration.ts";
import { getReverseChronIndex } from "../lib/reverse-chron.ts";
import redis, { Ttl } from "../lib/redis.ts";
import { makeFlightGuard, mapBatch } from "../lib/util.ts";
import {
	getChannel,
	getChannelBannedUsers,
	getChannelIdFromUrl,
} from "../lib/warpcast.ts";
import { type Cast, CastSchema, type HydratedCast } from "../types.ts";

const hydrateCast = async (cast: Cast): Promise<HydratedCast> => {
	const channelId = cast?.parentUrl
		? getChannelIdFromUrl(cast.parentUrl)
		: undefined;
	const [user, channel] = await Promise.all([
		getUserByFid(cast.fid),
		channelId ? getChannel(channelId) : undefined,
	]);
	const sentBy = await getSentFromBySignerKey(cast.signer);

	return {
		...cast,
		user,
		channel,
		sentBy,
	};
};

async function fetchAndHydrateFeed(
	channelId: string,
	channelUrl: string,
	limit: number,
): Promise<HydratedCast[]> {
	const bannedUsers = await getChannelBannedUsers(channelId);
	const bannedUserFids = bannedUsers.map((bu) => bu.fid);
	// Hypersnap /v1 only — an outage fails the feed loudly instead of
	// answering "the channel is empty".
	const { casts } = await syncChannelFeed(channelUrl, limit);

	const filteredCasts = casts.filter(
		(cast) => !bannedUserFids.includes(cast.fid),
	);

	return mapBatch(filteredCasts, hydrateCast, HTTP_FAN_OUT_BATCH_SIZE);
}

// One background revalidation per cache key at a time. Every cache hit
// used to fire one, so a client polling a warm channel stacked full feed
// walks — same shape as castByHash.ts's refreshingFids set.
const feedRevalidations = makeFlightGuard();

export const postReverseChronFeed = new Elysia().post(
	"/reverse-chron",
	async ({ body, set }) => {
		const { fids, limit = 10, cursor } = body;
		if (!fids || fids.length === 0) {
			return {
				success: false,
				error: "Fids are required",
			};
		}
		let page;
		try {
			page = await getReverseChronIndex(fids, limit, cursor);
		} catch (error) {
			// a fid that failed without answering would read as "no casts":
			// the whole timeline is withheld instead
			console.error(
				"reverse-chron: timeline outage:",
				error instanceof Error ? error.message : JSON.stringify(error),
			);
			set.status = 503;
			return {
				success: false,
				error: "reverse-chron: timeline outage",
			};
		}
		const { items: feedIdentifiers, nextCursor } = page;

		const feed: HydratedCast[] = sift(
			await mapBatch(
				feedIdentifiers,
				async (fi) => {
					// Hypersnap per-item resolution. An outage skips the item
					// (a gap, logged) rather than failing the whole feed — a
					// feed is not a validity verdict.
					let cast;
					try {
						const result = await getCastInEitherWorld(
							fi.fid,
							`0x${fi.hash.replace("0x", "")}`,
						);
						cast = result?.cast;
					} catch (error) {
						console.error(
							"reverse-chron: item lookup outage, skipping:",
							fi.fid,
							fi.hash,
							error instanceof Error ? error.message : JSON.stringify(error),
						);
						return undefined;
					}
					if (!cast) {
						return undefined;
					}
					const channelId = cast?.parentUrl
						? getChannelIdFromUrl(cast.parentUrl)
						: undefined;
					const [user, channel] = await Promise.all([
						getUserByFid(fi.fid),
						channelId ? getChannel(channelId) : undefined,
					]);

					const sentBy = await getSentFromBySignerKey(cast.signer);

					const hydratedCast: HydratedCast = {
						...cast,
						user,
						channel,
						sentBy,
					};
					return hydratedCast;
				},
				HTTP_FAN_OUT_BATCH_SIZE,
			),
		);

		return {
			success: true,
			casts: feed,
			cursor: nextCursor,
		};
	},
	{
		body: t.Object({
			fids: t.Array(t.Number(), { maxItems: MAX_REFRESH_FIDS }),
			limit: t.Optional(
				t.Number({ default: 10, maximum: MAX_REVERSE_CHRON_LIMIT }),
			),
			cursor: t.Optional(t.String()),
		}),
		detail: {
			tags: ["Feed"],
			summary: "Reverse chron feed",
			description:
				"Newest casts across the given fids, read from Hypersnap at " +
				"request time (cached for a minute per fid). Page with the " +
				"returned cursor. A fid that fails without answering withholds " +
				"the whole timeline with a 503 rather than dropping out of it.",
			responses: {
				200: {
					description: "Returns a reverse chronological feed",
					content: {
						"application/json": {
							schema: t.Object({
								success: t.Boolean(),
								casts: t.Array(CastSchema),
								cursor: t.Optional(t.String()),
							}),
						},
					},
				},
				503: {
					description:
						"A fid's timeline could not be read — an outage, not an empty feed",
				},
			},
		},
	},
);

export const getReverseChronChannelFeed = new Elysia().get(
	"/channel/:channelId/reverse-chron",
	async ({ params: { channelId, limit = FEED_DEFAULT_PAGE_SIZE }, set }) => {
		if (!channelId) {
			return {
				success: false,
				error: "Channel id is required",
			};
		}
		const channel = await getChannel(channelId);
		if (!channel) {
			return {
				success: false,
				error: "Unable to map channelId to Channel",
			};
		}

		const cacheClient = redis();
		const cacheKey = `channelFeed:${channelId}:${limit}`;

		// Get cached data if available
		const cacheResponse = await cacheClient.get(cacheKey);
		let feed: HydratedCast[] = cacheResponse ? (cacheResponse as HydratedCast[]) : [];

		// If we have cached data, trigger background revalidation
		if (cacheResponse) {
			// Fire and forget background revalidation — at most one per cache
			// key; duplicate hits while one runs keep the cached answer
			(async () => {
				if (!feedRevalidations.tryClaim(cacheKey)) {
					return;
				}
				try {
					const freshFeed = await fetchAndHydrateFeed(
						channelId,
						channel.url,
						limit,
					);
					await cacheClient.set(cacheKey, JSON.stringify(freshFeed), {
						ex: Ttl.FEED,
					});
				} catch (error) {
					console.error("Background revalidation failed:", error);
				} finally {
					feedRevalidations.release(cacheKey);
				}
			})();

			return {
				success: true,
				casts: feed,
				cursor: undefined,
				stale: true,
			};
		}

		// If no cache, fetch fresh data
		try {
			feed = await fetchAndHydrateFeed(channelId, channel.url, limit);
		} catch (error) {
			console.error(
				"channel feed outage:",
				error instanceof Error ? error.message : JSON.stringify(error),
			);
			set.status = 503;
			return {
				success: false,
				error: "channel feed outage",
			};
		}
		await cacheClient.set(cacheKey, JSON.stringify(feed), { ex: Ttl.FEED });

		return {
			success: true,
			casts: feed,
			cursor: undefined,
			stale: false,
		};
	},
	{
		params: t.Object({
			channelId: t.String(),
			limit: t.Optional(t.Number({ default: FEED_DEFAULT_PAGE_SIZE })),
		}),
		detail: {
			tags: ["Feed"],
			summary: "Channel feed (unfiltered)",
			responses: {
				200: {
					description:
						"Returns a reverse chronological feed of all casts in channel",
					content: {
						"application/json": {
							schema: t.Object({
								success: t.Boolean(),
								casts: t.Array(CastSchema),
								cursor: t.Optional(t.String()),
								stale: t.Boolean(),
							}),
						},
					},
				},
				503: {
					description:
						"Hypersnap is unreachable without answering — an outage, not an empty channel",
				},
			},
		},
	},
);
