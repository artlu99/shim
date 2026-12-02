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

// The timeline read and every per-item leg are spied: no test reaches
// Hypersnap or Warpcast, and /reverse-chron touches no local store.

const hash = (n: number): `0x${string}` =>
	`0x${n.toString(16).padStart(40, "0")}`;

const castOf = (n: number): Cast => ({
	fid: 7,
	hash: hash(n),
	text: `cast ${n}`,
	rawText: `cast ${n}`,
	embeds: [],
	mentions: [],
	mentionsPositions: [],
	timestamp: 1700000000 + n,
	signer: `0x${"0".repeat(40)}`,
});

let app: { handle: (req: Request) => Promise<Response> };
let indexSpy: Mock<(...args: any[]) => any>;
let lookupSpy: Mock<(...args: any[]) => any>;
let userSpy: Mock<(...args: any[]) => any>;
let sentFromSpy: Mock<(...args: any[]) => any>;

const post = async (body: unknown) => {
	const res = await app.handle(
		new Request("http://localhost/reverse-chron", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
	);
	return { status: res.status, body: (await res.json()) as any };
};

describe("POST /reverse-chron", () => {
	beforeAll(async () => {
		const { Elysia } = await import("elysia");
		const { postReverseChronFeed } = await import("../../routes/feed.ts");
		app = new Elysia().use(postReverseChronFeed);

		const reverseChron = await import("../../lib/reverse-chron.ts");
		const lookup = await import("../../lib/cast-lookup.ts");
		const hydration = await import("../../lib/hydration.ts");
		indexSpy = vi.spyOn(reverseChron, "getReverseChronIndex");
		lookupSpy = vi.spyOn(lookup, "getCastInEitherWorld");
		userSpy = vi.spyOn(hydration, "getUserByFid");
		sentFromSpy = vi.spyOn(hydration, "getSentFromBySignerKey");
		userSpy.mockResolvedValue({ fid: 7, username: "someone" } as unknown as User);
		sentFromSpy.mockResolvedValue(undefined);
	});

	afterEach(() => {
		indexSpy.mockReset();
		lookupSpy.mockReset();
	});

	afterAll(() => {
		indexSpy.mockRestore();
		lookupSpy.mockRestore();
		userSpy.mockRestore();
		sentFromSpy.mockRestore();
	});

	it("hydrates the page the index names and hands back its cursor", async () => {
		indexSpy.mockResolvedValue({
			items: [
				{ fid: 7, hash: hash(2), timestamp: 1700000002 },
				{ fid: 7, hash: hash(1), timestamp: 1700000001 },
			],
			nextCursor: "1700000001",
		});
		lookupSpy.mockImplementation(async (_fid: number, h: string) => ({
			cast: castOf(Number.parseInt(h.slice(2), 16)),
			origin: "hypersnap",
		}));

		const { status, body } = await post({ fids: [7], limit: 2 });
		expect(status).toBe(200);
		expect(body.success).toBe(true);
		expect(body.casts.map((c: Cast) => c.text)).toEqual(["cast 2", "cast 1"]);
		expect(body.cursor).toBe("1700000001");
		expect(indexSpy).toHaveBeenCalledWith([7], 2, undefined);
	});

	it("passes the client's cursor through", async () => {
		indexSpy.mockResolvedValue({ items: [] });
		await post({ fids: [7], limit: 5, cursor: "1700000001" });
		expect(indexSpy).toHaveBeenCalledWith([7], 5, "1700000001");
	});

	it("answers a timeline outage as 503, not an empty feed", async () => {
		indexSpy.mockRejectedValue(new Error("haatz gateway answered 500"));
		const { status, body } = await post({ fids: [7] });
		expect(status).toBe(503);
		expect(body.success).toBe(false);
		expect(body.casts).toBeUndefined();
	});

	it("still requires fids", async () => {
		const { body } = await post({ fids: [] });
		expect(body.success).toBe(false);
		expect(indexSpy).not.toHaveBeenCalled();
	});
});
