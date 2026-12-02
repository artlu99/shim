import { cors } from "@elysiajs/cors";
import { node } from "@elysiajs/node";
import { escapeHtml as escape } from "@kitajs/html";
import { createMarkdownFromOpenApi } from "@scalar/openapi-to-markdown";
import { Elysia } from "elysia";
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
	The HTTP surface, runtime-agnostic: the same app runs on Bun (Elysia's
	Bun adapter) and on Node 26 (@elysiajs/node). Node cannot run JSX, so
	the root page is a tagged template over @kitajs/html's escaper.
*/

// Elysia picks its own adapter by `typeof Bun`; the same probe, spelled
// without the global so no Bun types are needed on the Node side.
const onBun = "Bun" in globalThis;

// The root page as a tagged template — every interpolation is HTML-escaped
// through @kitajs/html's escaper (there is one). It replaces the JSX this
// file used to carry. The tag is not called `html` on purpose: bun fmt
// reflows templates tagged html, which would silently change the page's
// bytes. Written on one line for the same reason: this is the exact byte
// sequence the JSX version emitted (JSX drops the whitespace between tags).
const escaped = (strings: TemplateStringsArray, ...values: unknown[]) =>
	strings.reduce(
		(out, part, i) =>
			`${out}${part}${i < values.length ? escape(String(values[i])) : ""}`,
		"",
	);

const rootPage = escaped`<!doctype html><html lang="en"><head><title>Snapper Shim | by @artlu</title></head><body><h1>view <a href="/docs">API documentation</a></h1><div>${onBun ? "Bun" : "Node"} Elysia 🦊 deployed on a potato VPS</div><h4>FOSS on <a href="https://github.com/artlu99/shim" target="_blank" rel="noopener noreferrer">GitHub</a></h4></body></html>`;

let cachedMarkdown: string | null = null;

// Builds the app without listening. The entry adds the cron jobs and binds
// the port; a test can put the same app on a real socket instead, which is
// the only way to exercise the adapter (app.handle() skips it).
export const createApp = () => {
	const app = new Elysia(
		// Bun keeps Elysia's default (Bun) adapter; everywhere else the Node
		// adapter serves — the default there is the Web Standard one, whose
		// listen() throws.
		onBun ? {} : { adapter: node() },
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

	app.get(
		"/llms.txt",
		async () => {
			// Markdown is UTF-8 (the spec carries "née" and worse). Elysia's Bun
			// adapter already labels a text answer text/plain;charset=utf-8; the
			// Node adapter's default is a bare text/plain, and it ignores
			// set.headers on a string answer (measured), so the header rides on a
			// Response and is the same on both.
			const answer = (text: string) =>
				new Response(text, {
					headers: { "content-type": "text/plain;charset=utf-8" },
				});
			if (cachedMarkdown) return answer(cachedMarkdown);
			// Render the spec against the canonical host: the generated markdown
			// bakes in a Servers section, and this cache is a single slot, so the
			// content must not depend on which host requests it first.
			const res = await app.handle(
				new Request("https://shim.artlu.xyz/docs/json"),
			);
			const spec = (await res.json()) as Parameters<
				typeof createMarkdownFromOpenApi
			>[0];
			cachedMarkdown = await createMarkdownFromOpenApi(spec);
			return answer(cachedMarkdown);
		},
		{
			detail: {
				summary: "Documentation",
				description: "Returns documentation in Markdown format",
				tags: ["Documentation"],
			},
		},
	);

	return app;
};
