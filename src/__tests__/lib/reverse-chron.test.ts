import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
	vi,
} from "vitest";
import { FARCASTER_EPOCH } from "../../constants.ts";
import { hypersnapGatewayPool } from "../../lib/hypersnap-nodes.ts";
import {
	type CastWindow,
	getHaatzCastWindow,
} from "../../lib/haatz-gateway.ts";
import redis from "../../lib/redis.ts";
import {
	decodeCursor,
	encodeCursor,
	getReverseChronIndex,
	mergeWindows,
} from "../../lib/reverse-chron.ts";
import {
	installRedisMock,
	redisMock,
	uninstallRedisMock,
} from "../helpers/redis-mock.ts";

const hash = (n: number): `0x${string}` =>
	`0x${n.toString(16).padStart(40, "0")}`;

const ptr = (fid: number, n: number, timestamp: number) => ({
	fid,
	hash: hash(n),
	timestamp,
});

describe("cursor", () => {
	test("round-trips a timestamp", () => {
		expect(decodeCursor(encodeCursor(1_700_000_123))).toBe(1_700_000_123);
	});

	test("anything unparseable reads as no cursor", () => {
		for (const junk of ["", "v1:abc", "-5", "1.5", "0x10", "12 ", "9".repeat(20)]) {
			expect(decodeCursor(junk)).toBeUndefined();
		}
	});
});

describe("mergeWindows", () => {
	test("orders newest first across fids and respects the limit", () => {
		const windows: CastWindow[] = [
			{ pointers: [ptr(1, 1, 300), ptr(1, 2, 100)], more: false },
			{ pointers: [ptr(2, 3, 200), ptr(2, 4, 50)], more: false },
		];
		const page = mergeWindows(windows, 3);
		expect(page.items.map((p) => p.hash)).toEqual([hash(1), hash(3), hash(2)]);
		expect(page.nextCursor).toBe(encodeCursor(100));
	});

	test("no cursor when every fid is exhausted and everything fits", () => {
		const windows: CastWindow[] = [
			{ pointers: [ptr(1, 1, 300)], more: false },
			{ pointers: [ptr(2, 2, 200)], more: false },
		];
		expect(mergeWindows(windows, 5)).toEqual({
			items: [ptr(1, 1, 300), ptr(2, 2, 200)],
		});
	});

	test("an empty fid contributes nothing and does not stop the page", () => {
		const page = mergeWindows(
			[
				{ pointers: [], more: false },
				{ pointers: [ptr(2, 2, 200)], more: false },
			],
			5,
		);
		expect(page.items).toHaveLength(1);
		expect(page.nextCursor).toBeUndefined();
	});

	test("a truncated fid caps the page at the oldest message it held", () => {
		// fid 1 is busy: its window only reaches down to 280. fid 2 holds a
		// cast at 250 — but fid 1 may hold casts between 280 and 250 that
		// were not fetched, so 250 must wait for the next page.
		const windows: CastWindow[] = [
			{
				pointers: [ptr(1, 1, 300), ptr(1, 2, 290)],
				oldest: 280,
				more: true,
			},
			{ pointers: [ptr(2, 3, 250)], oldest: 250, more: false },
		];
		const page = mergeWindows(windows, 10);
		expect(page.items.map((p) => p.hash)).toEqual([hash(1), hash(2)]);
		expect(page.nextCursor).toBe(encodeCursor(290));
	});

	test("removes fill window slots: the floor counts them", () => {
		// fid 1's window of messages ends at 200, but its adds stop at 290 —
		// the removes between them still bound what is known
		const windows: CastWindow[] = [
			{ pointers: [ptr(1, 1, 290)], oldest: 200, more: true },
			{ pointers: [ptr(2, 2, 250), ptr(2, 3, 150)], more: false },
		];
		const page = mergeWindows(windows, 10);
		expect(page.items.map((p) => p.hash)).toEqual([hash(1), hash(2)]);
	});

	test("a window of nothing above the floor steps the cursor to it", () => {
		const windows: CastWindow[] = [{ pointers: [], oldest: 200, more: true }];
		const page = mergeWindows(windows, 10);
		expect(page.items).toEqual([]);
		expect(page.nextCursor).toBe(encodeCursor(201));
	});

	test("breaks timestamp ties by hash, the same way every time", () => {
		const a = ptr(1, 1, 100);
		const b = ptr(2, 2, 100);
		const forward = mergeWindows(
			[
				{ pointers: [a], more: false },
				{ pointers: [b], more: false },
			],
			5,
		).items;
		const backward = mergeWindows(
			[
				{ pointers: [b], more: false },
				{ pointers: [a], more: false },
			],
			5,
		).items;
		expect(forward).toEqual(backward);
	});
});

const message = (
	type: "ADD" | "REMOVE",
	n: number,
	hubTimestamp: number,
) => ({
	data: {
		type: `MESSAGE_TYPE_CAST_${type}`,
		fid: 7,
		timestamp: hubTimestamp,
	},
	hash: hash(n).toUpperCase().replace("0X", "0x"),
});

const originalFetch = globalThis.fetch;
let poolFetchSpy: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
	await installRedisMock();
});

afterEach(() => {
	poolFetchSpy?.mockRestore();
	globalThis.fetch = originalFetch;
	redisMock.reset();
	redis().clear();
});

afterAll(async () => {
	await uninstallRedisMock();
});

const stubGateway = (answer: (uri: string) => unknown) => {
	const asked: string[] = [];
	poolFetchSpy = vi
		.spyOn(hypersnapGatewayPool, "fetch")
		.mockImplementation(async (uri: string) => {
			asked.push(uri);
			return Response.json(answer(uri));
		});
	return asked;
};

describe("getHaatzCastWindow", () => {
	test("maps adds to pointers and lets removes bound the window", async () => {
		const asked = stubGateway(() => ({
			messages: [
				message("ADD", 1, 1000),
				message("REMOVE", 2, 900),
				message("ADD", 3, 800),
			],
			nextPageToken: "",
		}));
		const window = await getHaatzCastWindow(7, 3);
		expect(window.pointers).toEqual([
			{ fid: 7, hash: hash(1), timestamp: FARCASTER_EPOCH + 1000 },
			{ fid: 7, hash: hash(3), timestamp: FARCASTER_EPOCH + 800 },
		]);
		expect(window.oldest).toBe(FARCASTER_EPOCH + 800);
		// a full page: the fid may have more
		expect(window.more).toBe(true);
		expect(asked[0]).toContain("fid=7");
		expect(asked[0]).toContain("pageSize=3");
		expect(asked[0]).toContain("reverse=true");
		expect(asked[0]).not.toContain("stopTimestamp");
	});

	test("a short page with no token is the end of the timeline", async () => {
		stubGateway(() => ({ messages: [message("ADD", 1, 1000)] }));
		expect((await getHaatzCastWindow(7, 5)).more).toBe(false);
	});

	test("an unknown fid is a clean empty window", async () => {
		stubGateway(() => ({ messages: [], nextPageToken: "" }));
		expect(await getHaatzCastWindow(9, 5)).toEqual({
			pointers: [],
			more: false,
		});
	});

	test("the bound travels as stopTimestamp in hub time", async () => {
		const asked = stubGateway(() => ({ messages: [] }));
		await getHaatzCastWindow(7, 5, FARCASTER_EPOCH + 5000);
		expect(asked[0]).toContain("stopTimestamp=5000");
	});

	test("a bound before the Farcaster epoch asks nothing", async () => {
		const asked = stubGateway(() => ({ messages: [] }));
		const window = await getHaatzCastWindow(7, 5, FARCASTER_EPOCH - 1);
		expect(window).toEqual({ pointers: [], more: false });
		expect(asked).toHaveLength(0);
	});

	test("an answer is cached; an outage is not", async () => {
		let healthy = false;
		poolFetchSpy = vi
			.spyOn(hypersnapGatewayPool, "fetch")
			.mockImplementation(async () =>
				healthy
					? Response.json({ messages: [message("ADD", 1, 1000)] })
					: new Response("down", { status: 500 }),
			);
		await expect(getHaatzCastWindow(7, 5)).rejects.toThrow(/answered 500/);

		healthy = true;
		const first = await getHaatzCastWindow(7, 5);
		expect(first.pointers).toHaveLength(1);

		poolFetchSpy.mockClear();
		expect(await getHaatzCastWindow(7, 5)).toEqual(first);
		expect(poolFetchSpy).not.toHaveBeenCalled();
	});
});

describe("getReverseChronIndex", () => {
	test("merges fids, pages by cursor without overlap, and ends", async () => {
		// fid 1 casts at hub times 1000, 900, 800; fid 2 at 950, 850
		const timelines: Record<string, [number, number][]> = {
			"1": [
				[1, 1000],
				[2, 900],
				[3, 800],
			],
			"2": [
				[4, 950],
				[5, 850],
			],
		};
		stubGateway((uri) => {
			const params = new URL(uri, "http://x").searchParams;
			const stop = params.has("stopTimestamp")
				? Number(params.get("stopTimestamp"))
				: Infinity;
			const size = Number(params.get("pageSize"));
			const all = (timelines[params.get("fid") as string] ?? [])
				.filter(([, ts]) => ts <= stop)
				.map(([n, ts]) => message("ADD", n, ts));
			const messages = all.slice(0, size);
			return {
				messages,
				nextPageToken: all.length > size ? "more" : "",
			};
		});

		const seen: string[] = [];
		let cursor: string | undefined;
		for (let pages = 0; pages < 10; pages++) {
			const page = await getReverseChronIndex([1, 2, 2], 2, cursor);
			seen.push(...page.items.map((p) => p.hash));
			cursor = page.nextCursor;
			if (!cursor) break;
		}
		expect(seen).toEqual([hash(1), hash(4), hash(2), hash(5), hash(3)]);
		expect(cursor).toBeUndefined();
	});

	test("a fid that fails without answering fails the whole timeline", async () => {
		stubGateway((uri) => {
			if (uri.includes("fid=2")) throw new Error("socket closed");
			return { messages: [message("ADD", 1, 1000)] };
		});
		await expect(getReverseChronIndex([1, 2], 5)).rejects.toThrow();
	});
});
