import { Elysia } from "elysia";

/*
	POST /refresh is a deprecated no-op. Shim keeps no local cast index to
	warm, so there is nothing to refresh. The route stays only so existing
	clients (seymour's refresh button) keep getting a success answer while
	they move off it. It answers 200 for any body, including none or malformed
	JSON: body parsing is off, so nothing here can fail.
*/

const DEPRECATION_MESSAGE =
	"POST /refresh is deprecated and does nothing: shim no longer keeps a local cast index. Stop calling it; the route will be removed.";

export const refresh = new Elysia().post(
	"/refresh",
	({ set }) => {
		set.headers.deprecation = "true";
		return {
			success: true,
			deprecated: true,
			message: DEPRECATION_MESSAGE,
			// Shape kept for seymour's refresh UI. Nothing was refreshed.
			stats: { totalFids: 0, totalNewCasts: 0, totalCasts: 0 },
		};
	},
	{
		parse: "none",
		detail: {
			tags: ["Deprecated"],
			summary: "Deprecated no-op",
			description:
				"Deprecated. Always answers 200 success:true and does nothing. " +
				"Stop calling it.",
			deprecated: true,
		},
	},
);
