import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
	type Mock,
} from "vitest";
import type { Cast, User } from "../../types.ts";

// Every network leg is spied so no test reaches Hypersnap or Warpcast, and
// /h never touches the sqlite store.

const FULL = `0x${"ab".repeat(20)}` as const;

const castOf = (text: string): Cast => ({
	fid: 7,
	hash: FULL,
	text,
	rawText: text,
	embeds: [],
	mentions: [],
	mentionsPositions: [],
	timestamp: 1700000000,
	signer: `0x${"0".repeat(40)}`,
});

const user = { fid: 7, username: "someone" } as unknown as User;

let app: { handle: (req: Request) => Promise<Response> };
let indexSpy: Mock<(...args: any[]) => any>;
let fidReadSpy: Mock<(...args: any[]) => any>;
let userSpy: Mock<(...args: any[]) => any>;

const get = async (hash: string) => {
	const res = await app.handle(new Request(`http://localhost/h/${hash}`));
	return { status: res.status, body: (await res.json()) as any };
};

describe("GET /h/:castHash", () => {
	beforeAll(async () => {
		const { Elysia } = await import("elysia");
		const { getCastByHash } = await import("../../routes/castByHash.ts");
		app = new Elysia().use(getCastByHash);

		const hypersnap = await import("../../lib/hypersnap.ts");
		const lookup = await import("../../lib/cast-lookup.ts");
		const hydration = await import("../../lib/hydration.ts");
		indexSpy = vi.spyOn(hypersnap, "getHypersnapCastByHash");
		fidReadSpy = vi.spyOn(lookup, "getCastInEitherWorld");
		userSpy = vi.spyOn(hydration, "getUserByFid");
		userSpy.mockResolvedValue(user);
	});

	afterEach(() => {
		indexSpy.mockReset();
		fidReadSpy.mockReset();
	});

	afterAll(() => {
		indexSpy.mockRestore();
		fidReadSpy.mockRestore();
		userSpy.mockRestore();
	});

	it("does not resolve a short hash and never asks the network", async () => {
		const { status, body } = await get(FULL.slice(0, 14));
		expect(status).toBe(200);
		expect(body.success).toBe(false);
		expect(body.error).toBe("getCastByHash: Cast not found");
		expect(indexSpy).not.toHaveBeenCalled();
	});

	it("answers a clean index miss as not found", async () => {
		indexSpy.mockResolvedValue(undefined);
		const { status, body } = await get(FULL);
		expect(status).toBe(200);
		expect(body.success).toBe(false);
		expect(fidReadSpy).not.toHaveBeenCalled();
	});

	it("answers an index outage as 503, not a miss", async () => {
		indexSpy.mockRejectedValue(new Error("boom"));
		const { status, body } = await get(FULL);
		expect(status).toBe(503);
		expect(body.success).toBe(false);
	});

	it("prefers the fid-keyed read over the index shape", async () => {
		indexSpy.mockResolvedValue(castOf("index"));
		fidReadSpy.mockResolvedValue({ cast: castOf("full"), origin: "hypersnap" });
		const { body } = await get(FULL);
		expect(body.success).toBe(true);
		expect(body.cast.text).toBe("full");
		expect(fidReadSpy).toHaveBeenCalledWith(7, FULL);
	});

	it("falls back to the index answer when the fid read is empty or fails", async () => {
		indexSpy.mockResolvedValue(castOf("index"));

		fidReadSpy.mockResolvedValue(undefined);
		expect((await get(FULL)).body.cast.text).toBe("index");

		fidReadSpy.mockRejectedValue(new Error("down"));
		const { status, body } = await get(FULL);
		expect(status).toBe(200);
		expect(body.cast.text).toBe("index");
	});
});
