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

// Every network leg is spied: no test reaches Hypersnap or Warpcast.

const FULL = `0x${"ab".repeat(20)}` as const;

const cast: Cast = {
	fid: 7,
	hash: FULL,
	text: "hello",
	rawText: "hello",
	embeds: [],
	mentions: [],
	mentionsPositions: [],
	timestamp: 1700000000,
	signer: `0x${"0".repeat(40)}`,
};

let app: { handle: (req: Request) => Promise<Response> };
let fidSpy: Mock<(...args: any[]) => any>;
let prefixSpy: Mock<(...args: any[]) => any>;
let readSpy: Mock<(...args: any[]) => any>;
let userSpy: Mock<(...args: any[]) => any>;

const get = async (path: string) => {
	const res = await app.handle(new Request(`http://localhost${path}`));
	return { status: res.status, body: (await res.json()) as any };
};

describe("GET /wc/:username/:shortHash", () => {
	beforeAll(async () => {
		const { Elysia } = await import("elysia");
		const { getCastByWarpcastUri } = await import(
			"../../routes/castByWarpcastUri.ts"
		);
		app = new Elysia().use(getCastByWarpcastUri);

		const hubApi = await import("../../lib/hub-api.ts");
		const gateway = await import("../../lib/haatz-gateway.ts");
		const lookup = await import("../../lib/cast-lookup.ts");
		const hydration = await import("../../lib/hydration.ts");
		fidSpy = vi.spyOn(hubApi, "getHubFidByUsername");
		prefixSpy = vi.spyOn(gateway, "getHaatzHashByPrefix");
		readSpy = vi.spyOn(lookup, "getCastInEitherWorld");
		userSpy = vi.spyOn(hydration, "getUserByFid");
		fidSpy.mockResolvedValue(7);
		userSpy.mockResolvedValue({ fid: 7, username: "someone" } as unknown as User);
	});

	afterEach(() => {
		prefixSpy.mockReset();
		readSpy.mockReset();
	});

	afterAll(() => {
		fidSpy.mockRestore();
		prefixSpy.mockRestore();
		readSpy.mockRestore();
		userSpy.mockRestore();
	});

	it("resolves the prefix, then reads the cast fid-keyed", async () => {
		prefixSpy.mockResolvedValue(FULL);
		readSpy.mockResolvedValue({ cast, origin: "hypersnap" });
		const { status, body } = await get("/wc/someone/0xabab");
		expect(status).toBe(200);
		expect(body.success).toBe(true);
		expect(body.cast.text).toBe("hello");
		expect(prefixSpy).toHaveBeenCalledWith(7, "0xabab", 5000);
		expect(readSpy).toHaveBeenCalledWith(7, FULL);
	});

	it("accepts the prefix without 0x, in any case", async () => {
		prefixSpy.mockResolvedValue(undefined);
		await get("/wc/someone/ABAB");
		expect(prefixSpy).toHaveBeenCalledWith(7, "0xabab", 5000);
	});

	it("answers a clean prefix miss as not found", async () => {
		prefixSpy.mockResolvedValue(undefined);
		const { status, body } = await get("/wc/someone/0xabab");
		expect(status).toBe(200);
		expect(body).toEqual({
			success: false,
			error: "getCastFromUri: Cast not found",
		});
		expect(readSpy).not.toHaveBeenCalled();
	});

	it("never walks for a prefix that is not hex", async () => {
		const { body } = await get("/wc/someone/not-a-hash");
		expect(body.success).toBe(false);
		expect(prefixSpy).not.toHaveBeenCalled();
	});

	it("answers a Hypersnap failure as 503, not a miss", async () => {
		prefixSpy.mockRejectedValue(new Error("gateway answered 500"));
		const { status, body } = await get("/wc/someone/0xabab");
		expect(status).toBe(503);
		expect(body.success).toBe(false);

		prefixSpy.mockResolvedValue(FULL);
		readSpy.mockRejectedValue(new Error("cast lookup outage"));
		expect((await get("/wc/someone/0xabab")).status).toBe(503);
	});

	it("answers an unknown username as not found", async () => {
		fidSpy.mockResolvedValueOnce(undefined);
		const { body } = await get("/wc/nobody/0xabab");
		expect(body.error).toBe("getHubFidByUsername: Username not found");
		expect(prefixSpy).not.toHaveBeenCalled();
	});
});
