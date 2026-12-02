import { cors } from "@elysiajs/cors";
import { node } from "@elysiajs/node";
import { Elysia } from "elysia";
import invariant from "tiny-invariant";
import { getAllCastsAndRepliesByUsername } from "./routes/allCasts.ts";
import { getCastByFidAndHash } from "./routes/castByFidAndHash.ts";
import { getCastByHash } from "./routes/castByHash.ts";
import { getCastByWarpcastUri } from "./routes/castByWarpcastUri.ts";
import { docs } from "./routes/docs.ts";
import { fu } from "./routes/f-u.ts";
import { hypersnapNext } from "./routes/hypersnapNext.ts";
import { info } from "./routes/info.ts";
import {
	getReverseChronChannelFeed,
	postReverseChronFeed,
} from "./routes/feed.ts";
import { postRefresh } from "./routes/refresh.ts";
import { socialContract } from "./routes/social-contract.ts";
import { stats } from "./routes/stats.ts";
import { timestamp } from "./routes/timestamps.ts";

/*
	The HTTP surface: Node 26 through @elysiajs/node. Node cannot run JSX,
	so the root page is a tagged template.
*/

// The root page is static markup. The tag exists to fail loudly at import if
// anyone interpolates a value into it: nothing here is HTML-escaped, so a
// value would be an injection.
const staticHtml = (strings: TemplateStringsArray, ...values: unknown[]) => {
	invariant(values.length === 0, "rootPage must not interpolate values");
	return strings.join("");
};

const rootPage = staticHtml`<!doctype html><html lang="en"><head><title>Snapper Shim | by @artlu</title></head><body><h1>view <a href="/docs">API documentation</a></h1><div>Node Elysia 🦊 deployed on a potato VPS</div><h4>FOSS on <a href="https://github.com/artlu99/shim" target="_blank" rel="noopener noreferrer">GitHub</a></h4></body></html>`;

// Builds the app without listening. The entry adds the cron jobs and binds
// the port; a test can put the same app on a real socket instead, which is
// the only way to exercise the adapter (app.handle() skips it).
export const createApp = () => {
	return new Elysia(
		// Elysia's default adapter is Web Standard, whose listen() throws;
		// @elysiajs/node is what binds a real port.
		{ adapter: node() },
	)
		.use(cors())
		.use(docs)
		.use(info)
		.use(hypersnapNext)
		.use(stats)
		.use(fu)
		.use(socialContract)
		.use(getAllCastsAndRepliesByUsername)
		.use(getCastByFidAndHash)
		.use(getCastByHash)
		.use(getCastByWarpcastUri)
		.use(getReverseChronChannelFeed)
		.use(postReverseChronFeed)
		.use(postRefresh)
		.use(timestamp)
		.get("/health", () => "OK")
		.get(
			"/",
			() =>
				new Response(rootPage, {
					headers: { "content-type": "text/html; charset=utf8" },
				}),
			{ detail: { hide: true } },
		);
};
