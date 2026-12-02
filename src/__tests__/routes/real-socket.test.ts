import type { Elysia } from "elysia";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createApp } from "../../app.ts";

// The adapter is the only layer app.handle() skips, and it is the layer that
// differs between Bun and Node — so this test binds a real socket. It runs on
// both runtimes: `bun run test` and `bun run test:node`.

type RawNode = {
	ready?: () => Promise<unknown>;
	node?: { server?: { address?: () => unknown } };
};

let app: ReturnType<typeof createApp>;
let port = 0;

beforeAll(async () => {
	app = createApp();
	let served: NonNullable<Elysia["server"]> | undefined;
	app.listen({ port: 0, hostname: "127.0.0.1" }, (server) => {
		served = server;
	});
	// @elysiajs/node hands the server only to that callback (see the entry).
	app.server = served;
	// srvx (behind the Node adapter) answers only after ready().
	const raw = (served as unknown as { raw?: RawNode }).raw;
	await raw?.ready?.();
	// With port 0 the Node adapter reports the option (0), not the assigned
	// port; Bun's server reports the real one directly.
	const address = raw?.node?.server?.address?.();
	port =
		typeof address === "object" && address !== null && "port" in address
			? Number((address as { port: unknown }).port)
			: Number((served as { port?: number }).port);
	expect(port).toBeGreaterThan(0);
});

afterAll(async () => {
	await app?.stop();
});

describe("the app over a real socket", () => {
	test("answers /health through this runtime's adapter", async () => {
		const res = await fetch(`http://127.0.0.1:${port}/health`);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("OK");
		expect(res.headers.get("content-type")).toContain("text/plain");
	});
});
