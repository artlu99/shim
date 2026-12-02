import type { Elysia } from "elysia";
import { createApp } from "./app.ts";

/*
	shim's entry point: Node 26 runs the TypeScript directly (native type
	stripping, @elysiajs/node). The HTTP surface itself lives in app.ts.
*/

const port = Number(process.env.PORT || 3000);

// the running server, as listen() hands it back (see the callback below)
let served: NonNullable<Elysia["server"]> | undefined;

const app = createApp().onStart(() =>
	console.log(`🦊 Elysia is running on port ${port}`),
);

// Every route is registered before listen(): the Node adapter hands the
// server its handler here and does not pick up routes added later.
// The callback runs synchronously inside listen(), so `app` is still in its
// temporal dead zone here: park the server, pick it up below.
app.listen({ port, hostname: "0.0.0.0" }, (server) => {
	served = server;
});

// @elysiajs/node 1.4.5 hands the server only to that callback and never
// assigns app.server, which would leave app.server null and app.stop() a
// no-op. After this it is the live server.
app.server = served;

// The Node adapter's server (srvx) swallows a failed bind: the process would
// stay up with no listener. Surface the failure loudly, exit.
const raw = (served as { raw?: { ready?: () => Promise<unknown> } }).raw;
raw?.ready?.().catch((error: unknown) => {
	console.error(`listen on port ${port} failed:`, error);
	process.exit(1);
});

// srvx installs its own SIGTERM/SIGINT handler, which only closes the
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
