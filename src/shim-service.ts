import { cron } from "@elysiajs/cron";
import type { Elysia } from "elysia";
import { createApp } from "./app.ts";
import { processFids } from "./routes/refresh.ts";
import { livenessFids } from "./static/artlu.ts";

/*
	shim's entry point, runtime-agnostic: the same file runs on Bun (native
	TS through Elysia's Bun adapter) and on Node 26 (native type stripping,
	@elysiajs/node). The HTTP surface itself lives in app.ts.
*/

// The same probe app.ts uses to pick the adapter.
const onBun = "Bun" in globalThis;

const port = Number(process.env.PORT || 3000);

// the running server, as listen() hands it back (see the callback below)
let served: NonNullable<Elysia["server"]> | undefined;

const app = createApp()
	.onStart(() => console.log(`🦊 Elysia is running on port ${port}`))
	.use(
		cron({
			name: "refresh-fids",
			pattern: "0 8 * * * *", // minute 8 every hour
			run() {
				processFids(livenessFids);
			},
		}),
	)
	.use(
		cron({
			name: "heartbeat",
			pattern: "0 0 */8 * * *", // every 8 hours
			run() {
				const memoryUsage = process.memoryUsage();
				const rss = Math.round(memoryUsage.rss / 1024 / 1024);
				console.log(`Resident Set Size: ${rss}MB`);
			},
		}),
	);

// Every route is registered before listen(): the Node adapter hands the
// server its handler here and does not pick up routes added later (Bun's
// does — /llms.txt used to be registered after listen() and only worked
// because of that).
// The callback runs synchronously inside listen() on both adapters, so `app`
// is still in its temporal dead zone here: park the server, pick it up below.
app.listen({ port, hostname: "0.0.0.0" }, (server) => {
	served = server;
});

// @elysiajs/node 1.4.5 hands the server only to that callback and never
// assigns app.server (Elysia's Bun adapter does), which would leave app.server
// null and app.stop() a no-op on Node. After this it is the same object on
// both runtimes.
app.server = served;

if (!onBun) {
	// Under the Node adapter the server (srvx) swallows a failed bind: the
	// process would stay up with no listener. Bun throws out of listen().
	// Surface the failure the way Bun does — loudly, exit.
	const raw = (served as { raw?: { ready?: () => Promise<unknown> } }).raw;
	raw?.ready?.().catch((error: unknown) => {
		console.error(`listen on port ${port} failed:`, error);
		process.exit(1);
	});
}

if (!onBun) {
	// Bun ends the process at once on SIGTERM/SIGINT. Under @elysiajs/node the
	// server (srvx) installs its own handler instead, which only closes the
	// listener and never exits: the cron timers keep the loop alive and the
	// process lingers until SIGKILL (measured: still up 8 s after SIGTERM).
	// Replace it: stop accepting, let the requests in flight answer (bounded,
	// like srvx's own 5 s), then exit cleanly. srvx registered its handler
	// first, so it is removed here at startup — kept until the signal arrives
	// it would close the listener first and a second close() returns at once.
	for (const name of ["SIGTERM", "SIGINT"] as const) {
		process.removeAllListeners(name);
	}
	const shutdown = async (signal: string) => {
		console.log(`${signal}: shutting down`);
		const hardStop = setTimeout(() => process.exit(0), 5_000);
		try {
			await (
				served as unknown as {
					raw?: { close?: (closeAll?: boolean) => Promise<void> };
				}
			).raw?.close?.();
		} catch (error) {
			console.error("shutdown:", error);
		}
		clearTimeout(hardStop);
		process.exit(0);
	};
	process.on("SIGTERM", () => void shutdown("SIGTERM"));
	process.on("SIGINT", () => void shutdown("SIGINT"));
}
