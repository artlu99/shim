import { describe, expect, it, spyOn } from "bun:test";
import { Elysia } from "elysia";
import {
	hypersnapClientPool,
	hypersnapGatewayPool,
} from "../../lib/hypersnap-nodes";
import { createHypersnapNext, hypersnapNext } from "../../routes/hypersnapNext";

type App = ReturnType<typeof createHypersnapNext>;

const get = async (app: App) => {
	const res = await app.handle(new Request("http://localhost/hypersnap/next"));
	return { res, body: (await res.json()) as { node: string } };
};

const post = async (app: App) =>
	app.handle(
		new Request("http://localhost/hypersnap/next", { method: "POST" }),
	);

describe("GET /hypersnap/next", () => {
	it("cycles the injected list in order and wraps", async () => {
		const app = createHypersnapNext(["https://a", "https://b", "https://c"]);
		const sequence: string[] = [];
		for (let i = 0; i < 5; i++) {
			sequence.push((await get(app)).body.node);
		}
		expect(sequence).toEqual([
			"https://a",
			"https://b",
			"https://c",
			"https://a",
			"https://b",
		]);
	});

	it("a single-node list hands out the same node every time", async () => {
		const app = createHypersnapNext(["https://only.example"]);
		const nodes: string[] = [];
		for (let i = 0; i < 3; i++) {
			nodes.push((await get(app)).body.node);
		}
		expect(nodes).toEqual([
			"https://only.example",
			"https://only.example",
			"https://only.example",
		]);
	});

	it("hands out nodes from the live pool — the one this shim rotates", async () => {
		const { res, body } = await get(new Elysia().use(hypersnapNext) as App);
		expect(res.status).toBe(200);
		expect(hypersnapClientPool.nodes).toContain(body.node);
	});

	it("is marked no-store — a rotating answer must not be cached", async () => {
		const { res } = await get(new Elysia().use(hypersnapNext) as App);
		expect(res.headers.get("cache-control")).toBe("no-store");
	});

	it("never turns the pools' rotation — the cursor is the endpoint's own", async () => {
		const clientLease = spyOn(hypersnapClientPool, "lease");
		const gatewayLease = spyOn(hypersnapGatewayPool, "lease");
		const app = createHypersnapNext(["https://a", "https://b"]);
		for (let i = 0; i < 4; i++) await get(app);
		expect(clientLease).not.toHaveBeenCalled();
		expect(gatewayLease).not.toHaveBeenCalled();
		clientLease.mockRestore();
		gatewayLease.mockRestore();
	});

	it("is a GET — POST finds nothing", async () => {
		const res = await post(new Elysia().use(hypersnapNext) as App);
		expect(res.status).toBe(404);
	});
});
