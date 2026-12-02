import { afterEach, describe, expect, vi, test } from "vitest";
import { hypersnapGatewayPool } from "../../lib/hypersnap-nodes.ts";

// Same in-memory redis snapshot as user-lookup.test.ts — the paginated
// cache legs must not touch a real Redis, and must not leak into other files.
// vi.mock is hoisted above every import, so hub-api binds to the fake from
// the moment it loads (bun's mock.module applied only from its call onward);
// the mock lives in this file's own module graph, so nothing restores it.
const cacheStore = new Map<string, string>();

vi.mock("../../lib/redis.ts", async (importOriginal) => ({
	default: () => ({
		get: async (key: string) => {
			const raw = cacheStore.get(key);
			return raw === undefined ? null : JSON.parse(raw);
		},
		set: async (key: string, value: string) => {
			cacheStore.set(key, value);
			return "OK";
		},
	}),
	// reuse the real enum so values can't drift from it
	Ttl: (await importOriginal<typeof import("../../lib/redis.ts")>()).Ttl,
}));

const { getFollowingByFid } = await import("../../lib/hub-api.ts");

const originalFetch = globalThis.fetch;

let leaseSpy: ReturnType<typeof vi.spyOn>;
let poolFetchSpy: ReturnType<typeof vi.spyOn>;

afterEach(() => {
	cacheStore.clear();
	globalThis.fetch = originalFetch;
	leaseSpy?.mockRestore();
	poolFetchSpy?.mockRestore();
});

// itty-fetcher passes a Request — unwrap .url like user-lookup.test.ts
const stubFetch = (impl: (url: string) => Response) => {
	globalThis.fetch = Object.assign(async (input: any) =>
		impl(String(input instanceof Request ? input.url : input)),
	) as unknown as typeof fetch;
};

const linkPage = (targetFids: Array<number | string>) => ({
	messages: targetFids.map((targetFid) => ({
		data: {
			linkBody: {
				type: "follow",
				targetFid,
			},
		},
	})),
	nextPageToken: "",
});

describe("getFollowingByFid", () => {
	test("Hypersnap is primary — a hit never reaches crackle", async () => {
		stubFetch((url) => {
			if (!url.includes("haatz.quilibrium.com")) {
				throw new Error(`crackle must not be called, got: ${url}`);
			}
			if (!url.includes("linksByFid")) {
				throw new Error(`unexpected fetch: ${url}`);
			}
			return Response.json(linkPage([10, 20, "4294967296"]));
		});

		expect(await getFollowingByFid(2, 1)).toEqual([10, 20, 4294967296]);
	});

	test("a clean Hypersnap miss consults crackle for legacy fids", async () => {
		stubFetch((url) => {
			if (url.includes("haatz.quilibrium.com")) {
				return Response.json(linkPage([]));
			}
			if (!url.includes("linksByFid")) {
				throw new Error(`unexpected fetch: ${url}`);
			}
			return Response.json(linkPage([3, 4]));
		});

		expect(await getFollowingByFid(2, 1)).toEqual([3, 4]);
	});

	test("native fids resolve from Hypersnap alone — crackle is never consulted", async () => {
		stubFetch((url) => {
			if (!url.includes("haatz.quilibrium.com")) {
				throw new Error(`crackle must not be called, got: ${url}`);
			}
			return Response.json(linkPage([100]));
		});

		expect(await getFollowingByFid(2 ** 32, 1)).toEqual([100]);
	});

	test("a native-fid Hypersnap outage throws — never an empty follow list", async () => {
		stubFetch((url) => {
			if (url.includes("haatz.quilibrium.com")) {
				return new Response("internal error", { status: 500 });
			}
			throw new Error(`crackle must not be called, got: ${url}`);
		});

		await expect(getFollowingByFid(2 ** 32, 1)).rejects.toThrow(
			/following lookup outage/,
		);
	});

	test("an empty Hypersnap answer plus crackle outage throws for legacy fids", async () => {
		stubFetch((url) => {
			if (url.includes("haatz.quilibrium.com")) {
				return Response.json(linkPage([]));
			}
			return new Response("internal error", { status: 500 });
		});

		await expect(getFollowingByFid(2, 1)).rejects.toThrow(
			/following lookup outage/,
		);
	});

	// Node rotation at the call site (the pool itself is covered in
	// hypersnap-nodes.test.ts): a following walk pages through the
	// gateway, so it must hold one node for all its pages — a pageToken
	// is minted by the node that answered the page before.
	test("a walk holds one node for all its pages; the next walk takes the next node", async () => {
		const picks = ["https://n1.example", "https://n2.example"];
		let picked = 0;
		let calls = 0;
		leaseSpy = vi
			.spyOn(hypersnapGatewayPool, "lease")
			.mockImplementation(() => ({
				node: picks[picked++] ?? picks[0]!,
			}));
		const asked: string[] = [];
		poolFetchSpy = vi
			.spyOn(hypersnapGatewayPool, "fetch")
			.mockImplementation(async (uri: string, _init, lease) => {
				asked.push(`${lease?.node ?? "(unleased)"}${uri}`);
				calls += 1;
				return Response.json(
					calls % 2 === 1
						? { ...linkPage([calls]), nextPageToken: "tok" }
						: linkPage([calls]),
				);
			});

		// two fids, two pages each: distinct uris, so neither is a cache hit
		expect(await getFollowingByFid(2, 2)).toEqual([1, 2]);
		expect(await getFollowingByFid(3, 2)).toEqual([3, 4]);

		const byFid = (fid: number) =>
			`/v1/linksByFid?fid=${fid}&reverse=false&link_type=follow&pageSize=1000`;
		expect(asked).toEqual([
			`https://n1.example${byFid(2)}`,
			`https://n1.example${byFid(2)}&pageToken=tok`,
			`https://n2.example${byFid(3)}`,
			`https://n2.example${byFid(3)}&pageToken=tok`,
		]);
	});

	// The pool rescued this page from a failed node, so the answerer did
	// not mint the pageToken: if it is still catching up, its empty page
	// is indistinguishable from "follows nobody" — an outage, thrown, so
	// the caller falls back or retries instead of caching an empty graph.
	test("an empty page from a rescued lease is an outage, never an empty follow list", async () => {
		const picks = ["https://n1.example", "https://n2.example"];
		let picked = 0;
		leaseSpy = vi
			.spyOn(hypersnapGatewayPool, "lease")
			.mockImplementation(() => ({
				node: picks[picked++] ?? picks[0]!,
			}));
		poolFetchSpy = vi
			.spyOn(hypersnapGatewayPool, "fetch")
			.mockImplementation(async (uri: string, _init, lease) => {
				// the pool's hop, emulated: every page of this walk is
				// answered by a node that did not mint its token. Every
				// attempt is marked, not just the first — the pinned
				// single-node default retries the page (withGatewayRetry),
				// and each retry is the same suspicion case.
				if (lease) {
					lease.rescued = true;
				}
				return Response.json(linkPage([]));
			});

		// a native fid: the outage cannot dress up as a crackle fallback,
		// so the rescued-walk error surfaces verbatim
		await expect(getFollowingByFid(2 ** 32, 1)).rejects.toThrow(/rescued walk/);
	});
});
