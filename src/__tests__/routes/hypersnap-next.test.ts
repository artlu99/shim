import { describe, expect, it, vi } from "vitest";
import { Elysia } from "elysia";
import {
	hypersnapClientPool,
	hypersnapGatewayPool,
} from "../../lib/hypersnap-nodes.ts";
import { createHypersnapNext, hypersnapNext } from "../../routes/hypersnapNext.ts";

type App = ReturnType<typeof createHypersnapNext>;

const get = async (app: App) => {
	const res = await app.handle(new Request("http://localhost/hypersnap/next"));
	return { res, body: (await res.json()) as { node: string } };
};

const getWithN = async (app: App, n: string | undefined) => {
	const res = await app.handle(
		new Request(
			n === undefined
				? "http://localhost/hypersnap/next"
				: `http://localhost/hypersnap/next?n=${n}`,
		),
	);
	return {
		res,
		body: (await res.json()) as
			| { node: string }
			| { nodes: string[] }
			| { error: string },
	};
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
		const clientLease = vi.spyOn(hypersnapClientPool, "lease");
		const gatewayLease = vi.spyOn(hypersnapGatewayPool, "lease");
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

describe("GET /hypersnap/next?n=K", () => {
	it("hands out k draws in one call — a plural burns exactly the slots k serial calls would", async () => {
		const app = createHypersnapNext(["https://a", "https://b", "https://c"]);
		const { res, body } = await getWithN(app, "2");
		expect(res.status).toBe(200);
		expect(body).toEqual({ nodes: ["https://a", "https://b"] });
		// the cursor advanced by exactly 2: the next singular draw is c
		expect((await get(app)).body.node).toBe("https://c");
	});

	it("k = the pool's length draws exactly one full cycle in cursor order", async () => {
		const app = createHypersnapNext(["https://a", "https://b", "https://c"]);
		const { res, body } = await getWithN(app, "3");
		expect(res.status).toBe(200);
		expect(body).toEqual({ nodes: ["https://a", "https://b", "https://c"] });
		// exactly 3 advances: the cursor wrapped back to the top
		expect((await get(app)).body.node).toBe("https://a");
	});

	it("wraps with repeats to fill the ask — dups are the law, never deduped", async () => {
		const app = createHypersnapNext(["https://a", "https://b", "https://c"]);
		const { res, body } = await getWithN(app, "5");
		expect(res.status).toBe(200);
		expect(body).toEqual({
			nodes: [
				"https://a",
				"https://b",
				"https://c",
				"https://a",
				"https://b",
			],
		});
		// exactly 5 advances: two full laps plus two, so the next
		// singular draw lands on c
		expect((await get(app)).body.node).toBe("https://c");
	});

	it("caps at the draw limit, not the pool — 10 is legal anywhere, past 10 is the loud 400", async () => {
		const app = createHypersnapNext(["https://a", "https://b", "https://c"]);
		const atCap = await getWithN(app, "10");
		expect(atCap.res.status).toBe(200);
		expect(atCap.body).toEqual({
			nodes: [
				"https://a",
				"https://b",
				"https://c",
				"https://a",
				"https://b",
				"https://c",
				"https://a",
				"https://b",
				"https://c",
				"https://a",
			],
		});
		// exactly 10 advances: three full laps plus one, so the next
		// singular draw lands on b
		expect((await get(app)).body.node).toBe("https://b");
		for (const pastCap of ["11", "12"]) {
			const { res, body } = await getWithN(app, pastCap);
			expect(res.status).toBe(400);
			expect(body).toEqual({
				error: `n must be an integer between 1 and 10 (got "${pastCap}")`,
			});
		}
		// neither 400 advanced the cursor
		expect((await get(app)).body.node).toBe("https://c");
	});

	it("hands the injected list's slots out verbatim — duplicates included, never deduped", async () => {
		const app = createHypersnapNext(["https://a", "https://a", "https://b"]);
		const { res, body } = await getWithN(app, "3");
		expect(res.status).toBe(200);
		expect(body).toEqual({ nodes: ["https://a", "https://a", "https://b"] });
	});

	it("absent and explicit ?n=1 answer the byte-frozen singular body, never the plural shape", async () => {
		const absent = await getWithN(
			createHypersnapNext(["https://a", "https://b", "https://c"]),
			undefined,
		);
		const explicit = await getWithN(
			createHypersnapNext(["https://a", "https://b", "https://c"]),
			"1",
		);
		expect(absent.body).toEqual({ node: "https://a" });
		expect(explicit.body).toEqual(absent.body);
		expect("nodes" in absent.body).toBe(false);
		expect("nodes" in explicit.body).toBe(false);
		expect(explicit.res.status).toBe(absent.res.status);
		expect(explicit.res.headers.get("cache-control")).toBe(
			absent.res.headers.get("cache-control"),
		);
		// the freeze is BYTE-level, so the pin must be too: parsed-JSON
		// equality would survive a refactor that changes wire encoding
		// (trailing newline, spacing) — the helpers above consume the
		// body as JSON, so this one request reads the raw text
		const raw = await createHypersnapNext([
			"https://a",
			"https://b",
			"https://c",
		]).handle(new Request("http://localhost/hypersnap/next"));
		expect(await raw.text()).toBe('{"node":"https://a"}');
	});

	it("junk n answers the loud 400 and burns no cursor slots", async () => {
		// past-cap junk uses 11 (cap 10): a pool-sized ask like 4 is a
		// legal draw now — dups on wrap fill any ask
		for (const junk of ["abc", "1.5", "0", "-1", "", "11"]) {
			const app = createHypersnapNext([
				"https://a",
				"https://b",
				"https://c",
			]);
			const { res, body } = await getWithN(app, junk);
			expect(res.status).toBe(400);
			expect(res.headers.get("cache-control")).toBe("no-store");
			expect(body).toEqual({
				error: `n must be an integer between 1 and 10 (got "${junk}")`,
			});
			// the 400 advanced nothing: the singular answer is unchanged
			expect((await get(app)).body.node).toBe("https://a");
		}
	});

	it("a one-node list pads repeats to the ask; past the draw cap it 400s naming 10", async () => {
		const app = createHypersnapNext(["https://only.example"]);
		const { res, body } = await getWithN(app, "3");
		expect(res.status).toBe(200);
		expect(body).toEqual({
			nodes: [
				"https://only.example",
				"https://only.example",
				"https://only.example",
			],
		});
		const pastCap = await getWithN(app, "11");
		expect(pastCap.res.status).toBe(400);
		expect(pastCap.body).toEqual({
			error: 'n must be an integer between 1 and 10 (got "11")',
		});
	});

	it("is no-store on the plural 200 and on the 400", async () => {
		const app = createHypersnapNext(["https://a", "https://b"]);
		const plural = await getWithN(app, "2");
		expect(plural.res.status).toBe(200);
		expect(plural.res.headers.get("cache-control")).toBe("no-store");
		const bad = await getWithN(app, "0");
		expect(bad.res.status).toBe(400);
		expect(bad.res.headers.get("cache-control")).toBe("no-store");
	});
});
