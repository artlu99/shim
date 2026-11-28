import {
	afterAll,
	afterEach,
	describe,
	expect,
	mock,
	spyOn,
	test,
} from "bun:test";
import { hypersnapGatewayPool } from "../../lib/hypersnap-nodes";
import * as realRedis from "../../lib/redis";

// In-memory redis so the cache legs never touch the real Upstash instance —
// crackle's cachedFetcherGet does not catch a failed cache READ, so without
// this the whole crackle leg dies before fetching in test environments.
// Same snapshot/restore pattern as hydration.test.ts (mock.module patches
// the global registry and would otherwise leak into other test files).
const originalRedis = {
	default: realRedis.default,
	Ttl: realRedis.Ttl,
};
const cacheStore = new Map<string, string>();

mock.module("../../lib/redis", () => ({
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
	Ttl: originalRedis.Ttl,
}));

afterAll(() => {
	mock.module("../../lib/redis", () => originalRedis);
});

const { getHaatzUserByFid, getUserInEitherWorld, getUserPrimaryAddress } =
	await import("../../lib/hub-api");

// fixtures in the gateway's protobuf-JSON shape (white-lie typing — these
// arrive deserialized over http)
const HAATZ_PROOFS = {
	proofs: [
		{
			timestamp: 1717775858,
			name: "haatzuser",
			owner: "0xda22919e01e249ba4c96dba46bee29e4981835fc",
			fid: 2,
			type: "USERNAME_TYPE_FNAME",
		},
		{
			timestamp: 1714415299,
			name: "haatzuser.eth",
			owner: "0xda22919e01e249ba4c96dba46bee29e4981835fc",
			fid: 2,
			type: "USERNAME_TYPE_ENS_L1",
		},
	],
};

const HAATZ_USER_DATA = {
	messages: [
		{
			data: {
				type: "MESSAGE_TYPE_USER_DATA_ADD",
				fid: 2,
				timestamp: 184968776,
				network: "FARCASTER_NETWORK_MAINNET",
				userDataBody: { type: "USER_DATA_TYPE_USERNAME", value: "haatzuser" },
			},
		},
		{
			data: {
				type: "MESSAGE_TYPE_USER_DATA_ADD",
				fid: 2,
				timestamp: 184968777,
				network: "FARCASTER_NETWORK_MAINNET",
				userDataBody: { type: "USER_DATA_TYPE_DISPLAY", value: "Haatz User" },
			},
		},
	],
};

const EMPTY = { proofs: [], messages: [] };

const originalFetch = globalThis.fetch;

// hosts tell the legs apart: the same /v1 uris mean different worlds
const stubFetch = (impl: (url: string) => Response) => {
	globalThis.fetch = Object.assign(async (input: any) =>
		impl(String(input instanceof Request ? input.url : input)),
	) as unknown as typeof fetch;
};

// answer every haatz-host fetch from a url-keyed responder; anything off the
// haatz host fails loudly so a test that leaks past its world is visible
const haatzAnswer = (respond: (url: string) => unknown) =>
	stubFetch((url) => {
		if (!url.includes("haatz.quilibrium.com")) {
			throw new Error(`unexpected fetch: ${url}`);
		}
		return Response.json(respond(url));
	});

afterEach(() => {
	globalThis.fetch = originalFetch;
	cacheStore.clear();
});

describe("getHaatzUserByFid", () => {
	test("maps proofs and user data onto shim's User", async () => {
		haatzAnswer((url) =>
			url.includes("userNameProofsByFid") ? HAATZ_PROOFS : HAATZ_USER_DATA,
		);

		const user = await getHaatzUserByFid(2);

		expect(user?.username).toBe("haatzuser"); // the USER_DATA message wins
		expect(user?.fname).toBe("haatzuser"); // newest fname proof
		expect(user?.attestations).toEqual(["haatzuser.eth"]); // the ENS proof
		expect(user?.displayName).toBe("Haatz User");
		expect(user?.primaryAddress).toBeNull(); // hydration fills from verifications
	});

	test("an empty answer is a clean miss", async () => {
		haatzAnswer((url) =>
			url.includes("userNameProofsByFid") ? { proofs: [] } : { messages: [] },
		);

		expect(await getHaatzUserByFid(999999999)).toBeUndefined();
	});

	test("throws on a non-ok answer — an outage, never an empty world", async () => {
		stubFetch(() => new Response("internal error", { status: 500 }));

		expect(getHaatzUserByFid(2)).rejects.toThrow(/\[500\]/);
	});

	// One call, one node: the proofs and user-data reads are independent
	// calls, so neither is leased to the other and each takes its own
	// turn of the rotation (the pool itself is covered in
	// hypersnap-nodes.test.ts).
	test("the two reads are not leased together — each takes its own node", async () => {
		haatzAnswer((url) =>
			url.includes("userNameProofsByFid") ? HAATZ_PROOFS : HAATZ_USER_DATA,
		);
		// a plain spy: the calls still travel to the stubbed fetch
		const poolFetchSpy = spyOn(hypersnapGatewayPool, "fetch");

		try {
			expect(await getHaatzUserByFid(2)).toBeDefined();

			expect(poolFetchSpy).toHaveBeenCalledTimes(2);
			expect(
				poolFetchSpy.mock.calls.map(([uri, , lease]) => [uri, lease]),
			).toEqual([
				["/v1/userNameProofsByFid?fid=2&reverse=true", undefined],
				["/v1/userDataByFid?fid=2&reverse=true", undefined],
			]);
		} finally {
			poolFetchSpy.mockRestore();
		}
	});
});

describe("getUserInEitherWorld", () => {
	test("Hypersnap is primary — a hit never reaches crackle", async () => {
		stubFetch((url) => {
			if (!url.includes("haatz.quilibrium.com")) {
				throw new Error(`crackle must not be called, got: ${url}`);
			}
			return url.includes("userNameProofsByFid")
				? Response.json(HAATZ_PROOFS)
				: Response.json(HAATZ_USER_DATA);
		});

		const user = await getUserInEitherWorld(2);

		expect(user?.username).toBe("haatzuser");
	});

	test("a clean Hypersnap miss consults crackle", async () => {
		let crackleCalled = false;
		stubFetch((url) => {
			if (url.includes("haatz.quilibrium.com")) {
				return url.includes("userNameProofsByFid")
					? Response.json({ proofs: [] })
					: Response.json({ messages: [] });
			}
			crackleCalled = true;
			return url.includes("userNameProofsByFid")
				? Response.json({ proofs: HAATZ_PROOFS.proofs })
				: Response.json(EMPTY);
		});

		const user = await getUserInEitherWorld(2);

		expect(crackleCalled).toBe(true);
		// proofs alone still produce a user (fname + attestations)
		expect(user?.fname).toBe("haatzuser");
	});

	test("a Hypersnap outage falls through to crackle", async () => {
		stubFetch((url) => {
			if (url.includes("haatz.quilibrium.com")) {
				return new Response("internal error", { status: 500 });
			}
			return url.includes("userNameProofsByFid")
				? Response.json({ proofs: HAATZ_PROOFS.proofs })
				: Response.json(EMPTY);
		});

		const user = await getUserInEitherWorld(2);

		expect(user?.fname).toBe("haatzuser");
	});

	test("a miss on both worlds is a real miss", async () => {
		stubFetch(() => Response.json(EMPTY));

		expect(await getUserInEitherWorld(999999999)).toBeUndefined();
	});
});

// Native fids live above the legacy uint32 ceiling, so Snapchain (crackle)
// cannot know them — the fallback leg must not even be tried, and its
// (definitionally empty) answer must never paper over a Hypersnap outage.
describe("getUserInEitherWorld: native fids", () => {
	const NATIVE_FID = 4294967296;

	test("a native fid resolves from Hypersnap alone — crackle is never consulted", async () => {
		haatzAnswer((url) =>
			url.includes("userNameProofsByFid") ? HAATZ_PROOFS : HAATZ_USER_DATA,
		);

		const user = await getUserInEitherWorld(NATIVE_FID);

		expect(user?.displayName).toBe("Haatz User");
	});

	test("a native fid miss is a miss without a crackle call", async () => {
		// any fetch that leaks past the haatz host throws — a crackle call
		// would fail the test instead of silently answering an empty world
		haatzAnswer((url) =>
			url.includes("userNameProofsByFid") ? { proofs: [] } : { messages: [] },
		);

		expect(await getUserInEitherWorld(NATIVE_FID)).toBeUndefined();
	});

	test("a Hypersnap outage throws — never a legacy-world miss", async () => {
		stubFetch((url) => {
			if (url.includes("haatz.quilibrium.com")) {
				return new Response("internal error", { status: 500 });
			}
			throw new Error(`crackle must not be called, got: ${url}`);
		});

		await expect(getUserInEitherWorld(NATIVE_FID)).rejects.toThrow(
			/user lookup outage/,
		);
	});
});

describe("getUserPrimaryAddress", () => {
	const ethVerifications = {
		messages: [
			{
				data: {
					verificationAddAddressBody: {
						address: "0xAbCdEf0123456789AbCdEf0123456789AbCdEf01",
						protocol: "PROTOCOL_ETHEREUM",
					},
				},
			},
			{
				data: {
					verificationAddAddressBody: {
						address: "0x1111111111111111111111111111111111111111",
						protocol: "PROTOCOL_ETHEREUM",
					},
				},
			},
		],
		nextPageToken: "",
	};

	test("Hypersnap is primary — a hit never reaches crackle", async () => {
		stubFetch((url) => {
			if (!url.includes("haatz.quilibrium.com")) {
				throw new Error(`crackle must not be called, got: ${url}`);
			}
			if (!url.includes("verificationsByFid")) {
				throw new Error(`unexpected fetch: ${url}`);
			}
			return Response.json(ethVerifications);
		});

		const result = await getUserPrimaryAddress(2);
		expect(result).toEqual({
			fid: 2,
			protocol: "ethereum",
			address: "0xabcdef0123456789abcdef0123456789abcdef01",
		});
	});

	test("a clean Hypersnap miss consults crackle for legacy fids", async () => {
		stubFetch((url) => {
			if (url.includes("haatz.quilibrium.com")) {
				return Response.json({ messages: [], nextPageToken: "" });
			}
			if (!url.includes("verificationsByFid")) {
				throw new Error(`unexpected fetch: ${url}`);
			}
			return Response.json(ethVerifications);
		});

		const result = await getUserPrimaryAddress(2);
		expect(result?.address).toBe("0xabcdef0123456789abcdef0123456789abcdef01");
	});

	test("returns null when neither world has ETH verifications", async () => {
		stubFetch((url) => {
			if (!url.includes("verificationsByFid")) {
				throw new Error(`unexpected fetch: ${url}`);
			}
			return Response.json({ messages: [], nextPageToken: "" });
		});

		expect(await getUserPrimaryAddress(9999999)).toBeNull();
	});

	test("an empty Hypersnap answer plus crackle outage stays undefined", async () => {
		stubFetch((url) => {
			if (url.includes("haatz.quilibrium.com")) {
				return Response.json({ messages: [], nextPageToken: "" });
			}
			return new Response("internal error", { status: 500 });
		});

		// must not pin [] — Snapchain may hold the only verifications
		expect(await getUserPrimaryAddress(2)).toBeUndefined();
	});

	test("native fids resolve from Hypersnap alone — crackle is never consulted", async () => {
		stubFetch((url) => {
			if (!url.includes("haatz.quilibrium.com")) {
				throw new Error(`crackle must not be called, got: ${url}`);
			}
			return Response.json({ messages: [], nextPageToken: "" });
		});

		expect(await getUserPrimaryAddress(2 ** 32)).toBeNull();
	});

	test("a Hypersnap outage for a native fid stays undefined, not a crackle answer", async () => {
		stubFetch((url) => {
			if (url.includes("haatz.quilibrium.com")) {
				return new Response("internal error", { status: 500 });
			}
			throw new Error(`crackle must not be called, got: ${url}`);
		});

		expect(await getUserPrimaryAddress(2 ** 32)).toBeUndefined();
	});
});
