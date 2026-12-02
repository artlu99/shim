import { afterEach, describe, expect, vi, test } from "vitest";

// In-memory redis so the cache legs never touch the real Upstash instance.
// Same fake as user-lookup.test.ts. vi.mock is hoisted above every import,
// so social-contract binds to the fake from the moment it loads; the mock
// lives in this file's own module graph, so nothing restores it.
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
	Ttl: (await importOriginal<typeof import("../../lib/redis.ts")>()).Ttl,
}));

const { hasFidSignedSocialContract } =
	await import("../../lib/social-contract.ts");

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
	cacheStore.clear();
});

describe("hasFidSignedSocialContract: native fids", () => {
	test("asks Hypersnap for verifications and never falls back to Snapchain", async () => {
		// Native fids can verify on Hypersnap; Snapchain cannot know them.
		// An empty haatz answer is proven-none — Base RPC is never reached.
		globalThis.fetch = Object.assign(async (input: any) => {
			const url = String(input instanceof Request ? input.url : input);
			if (!url.includes("haatz.quilibrium.com")) {
				throw new Error(`crackle/Base must not be called, got: ${url}`);
			}
			if (!url.includes("verificationsByFid")) {
				throw new Error(`unexpected fetch: ${url}`);
			}
			return Response.json({ messages: [], nextPageToken: "" });
		}) as unknown as typeof fetch;

		const signed = await hasFidSignedSocialContract(4294967296);

		expect(signed).toBe(false);
		// the proven-none answer caches MEDIUM, so repeat visits stay free
		expect(cacheStore.get("social-contract:v2:4294967296")).toBe("false");
	});
});
