import { afterEach, describe, expect, vi, test } from "vitest";
import { hypersnapGatewayPool } from "../../lib/hypersnap-nodes.ts";
import * as hubApi from "../../lib/hub-api.ts";
import * as sqlite from "../../lib/sqlite.ts";

// fixture trimmed from a live haatz.quilibrium.com /v1/castsByFid answer
// (2026-11-12); timestamp is hub-time seconds since the Farcaster epoch
const ADD_MESSAGE = {
	data: {
		type: "MESSAGE_TYPE_CAST_ADD",
		fid: 3854,
		timestamp: 184993770,
		network: "FARCASTER_NETWORK_MAINNET",
		castAddBody: {
			embedsDeprecated: [],
			mentions: [],
			parentCastId: null,
			parentUrl: null,
			text: "gm!",
			embeds: [],
			mentionsPositions: [],
			type: "CAST",
		},
	},
	hash: "0x214ED2B913DBD917804F6904657315F4C134CAE8",
	hashScheme: "HASH_SCHEME_BLAKE3",
	signature: "hNaCiwKnLvzQN2wHXNOPmewiqP",
	signatureScheme: "SIGNATURE_SCHEME_ED25519",
	signer: "0x9856862E216FC994E0E20DFAB33E459EB1F8C4E8D78773CD57B7EB346586EF26",
};

const REMOVE_MESSAGE = {
	data: {
		type: "MESSAGE_TYPE_CAST_REMOVE",
		fid: 3854,
		timestamp: 184993771,
		network: "FARCASTER_NETWORK_MAINNET",
		castRemoveBody: { type: "CAST", targetHash: "3tv38BZa3Jt6hsjXNIbQ" },
	},
	hash: "0x6c00b4443ac66957af1688d5bd9f54d7284a5d8e",
	hashScheme: "HASH_SCHEME_BLAKE3",
	signature: "sig",
	signatureScheme: "SIGNATURE_SCHEME_ED25519",
	signer: "0x9856862e216fc994e0e20dfab33e459eb1f8c4e8d78773cd57b7eb346586ef26",
};

const stubFetch = (impl: (url: string) => Promise<Response>) => {
	globalThis.fetch = Object.assign(async (url: any) =>
		impl(String(url)),
	) as unknown as typeof fetch;
};

const originalFetch = globalThis.fetch;

const { gatewayCastToCast, getHaatzCastsByFid, getHaatzChannelFeed } =
	await import("../../lib/haatz-gateway.ts");

let upsertSpy: ReturnType<typeof vi.spyOn>;
let hydrateSpy: ReturnType<typeof vi.spyOn>;
let addressSpy: ReturnType<typeof vi.spyOn>;
let leaseSpy: ReturnType<typeof vi.spyOn>;
let poolFetchSpy: ReturnType<typeof vi.spyOn>;

afterEach(() => {
	// only the spies this file's tests actually stubbed exist — a restoring
	// crash in afterEach marks every test in the file failed
	upsertSpy?.mockRestore();
	hydrateSpy?.mockRestore();
	addressSpy?.mockRestore();
	leaseSpy?.mockRestore();
	poolFetchSpy?.mockRestore();
	globalThis.fetch = originalFetch;
});

// hydrateText resolves a mention through getUserByFid, which asks the
// fork-aware wrapper and the hub primary-address leg. Stub both so the
// mapping tests never leave the process.
const stubHydration = () => {
	hydrateSpy = vi
		.spyOn(hubApi, "getUserInEitherWorld")
		.mockImplementation(
			async (fid: number) => ({ fid, username: `user${fid}` }) as any,
		);
	addressSpy = vi
		.spyOn(hubApi, "getUserPrimaryAddress")
		.mockResolvedValue(null);
};

describe("gatewayCastToCast", () => {
	test("maps the protobuf-JSON shape onto shim's Cast", async () => {
		const cast = await gatewayCastToCast(ADD_MESSAGE);
		expect(cast?.fid).toBe(3854);
		expect(cast?.hash).toBe("0x214ed2b913dbd917804f6904657315f4c134cae8");
		expect(cast?.signer).toBe(
			"0x9856862e216fc994e0e20dfab33e459eb1f8c4e8d78773cd57b7eb346586ef26",
		);
		// hub-time seconds get the Farcaster epoch added, same as the gRPC path
		expect(cast?.timestamp).toBe(1609459200 + 184993770);
		expect(cast?.text).toBe("gm!");
		expect(cast?.rawText).toBe("gm!");
		expect(cast?.type).toBe("CAST");
		expect(cast?.formatVersion).toBeUndefined();
		expect(cast?.chain).toBeUndefined();
	});

	test("passes through Articles fields: type, formatVersion, chain", async () => {
		const articleRoot = {
			...ADD_MESSAGE,
			data: {
				...ADD_MESSAGE.data,
				castAddBody: {
					...ADD_MESSAGE.data.castAddBody,
					type: "LONG_CAST",
					formatVersion: 1,
					chain: { index: 0, count: 2 },
				},
			},
		};
		const root = await gatewayCastToCast(articleRoot);
		expect(root?.type).toBe("LONG_CAST");
		expect(root?.formatVersion).toBe(1);
		expect(root?.chain).toEqual({ index: 0, count: 2 });

		const articleBody = {
			...ADD_MESSAGE,
			data: {
				...ADD_MESSAGE.data,
				castAddBody: {
					...ADD_MESSAGE.data.castAddBody,
					type: "TEN_K_CAST",
					formatVersion: 1,
					chain: {
						root: {
							fid: 4926,
							hash: "0x4e8b2f2bcbaf19689fa3b41aa76671552a922d22",
						},
						index: 1,
						count: 2,
					},
				},
			},
		};
		const body = await gatewayCastToCast(articleBody);
		expect(body?.type).toBe("TEN_K_CAST");
		expect(body?.formatVersion).toBe(1);
		expect(body?.chain).toEqual({
			root: {
				fid: 4926,
				hash: "0x4e8b2f2bcbaf19689fa3b41aa76671552a922d22",
			},
			index: 1,
			count: 2,
		});
	});

	test("preserves mentions and their positions", async () => {
		stubHydration();
		const withMention = {
			...ADD_MESSAGE,
			data: {
				...ADD_MESSAGE.data,
				castAddBody: {
					...ADD_MESSAGE.data.castAddBody,
					mentions: [37],
					mentionsPositions: [0],
					text: "hi @37",
				},
			},
		};
		const cast = await gatewayCastToCast(withMention);
		expect(cast?.mentions).toEqual([37]);
		expect(cast?.mentionsPositions).toEqual([0]);
		expect(cast?.text).toContain("@user37");
	});

	test("drops unusable messages: removes, missing signer, missing body", async () => {
		expect(await gatewayCastToCast(REMOVE_MESSAGE)).toBeUndefined();
		expect(
			await gatewayCastToCast({ ...ADD_MESSAGE, signer: undefined }),
		).toBeUndefined();
		expect(
			await gatewayCastToCast({
				...ADD_MESSAGE,
				data: { ...ADD_MESSAGE.data, castAddBody: undefined },
			}),
		).toBeUndefined();
		expect(await gatewayCastToCast(null)).toBeUndefined();
	});
});

describe("getHaatzCastsByFid", () => {
	test("walks pages, filters removes, and stops at an empty token", async () => {
		stubHydration();
		upsertSpy = vi
			.spyOn(sqlite, "upsertCasts")
			.mockImplementation(async () => 2);
		let call = 0;
		const urls: string[] = [];
		stubFetch(async (url) => {
			urls.push(url);
			call += 1;
			if (call === 1) {
				return Response.json({
					messages: [ADD_MESSAGE, REMOVE_MESSAGE],
					nextPageToken: "tok1",
				});
			}
			return Response.json({ messages: [ADD_MESSAGE], nextPageToken: "" });
		});

		const { casts, numNew } = await getHaatzCastsByFid(3854, 100, undefined, {
			upsert: true,
		});

		expect(casts).toHaveLength(2); // the remove never becomes a cast
		expect(numNew).toBe(2);
		expect(urls).toHaveLength(2);
		expect(urls[0]).toContain("/v1/castsByFid?fid=3854");
		expect(urls[0]).toContain("reverse=true");
		expect(urls[0]).toContain("pageSize=100");
		expect(urls[1]).toContain("pageToken=tok1");
	});

	test("encodes the watermark as hub-time startTimestamp", async () => {
		stubHydration();
		upsertSpy = vi
			.spyOn(sqlite, "upsertCasts")
			.mockImplementation(async () => 0);
		const urls: string[] = [];
		stubFetch(async (url) => {
			urls.push(url);
			return Response.json({ messages: [], nextPageToken: "" });
		});

		await getHaatzCastsByFid(3854, 100, 1609459200 + 500);

		expect(urls[0]).toContain("startTimestamp=500");
	});

	test("an empty answer is a clean miss, upserting nothing", async () => {
		stubHydration();
		upsertSpy = vi
			.spyOn(sqlite, "upsertCasts")
			.mockImplementation(async () => 0);
		stubFetch(async () => Response.json({ messages: [], nextPageToken: "" }));

		const { casts, numNew } = await getHaatzCastsByFid(3854);

		expect(casts).toEqual([]);
		expect(numNew).toBe(0);
		expect(upsertSpy).not.toHaveBeenCalled();
	});

	test("throws on a non-ok answer — an outage, never an empty world", async () => {
		stubFetch(async () => new Response("internal error", { status: 500 }));
		await expect(getHaatzCastsByFid(3854)).rejects.toThrow(
			/haatz gateway answered 500/,
		);
	});

	test("throws on a transport failure", async () => {
		stubFetch(async () => {
			throw new Error("connect ECONNREFUSED");
		});
		await expect(getHaatzCastsByFid(3854)).rejects.toThrow(/ECONNREFUSED/);
	});
});

// Node rotation, at the call site: the pool itself is covered in
// hypersnap-nodes.test.ts — what matters here is how the walk uses it.
// The pool hands out leases in turn (two fake nodes here) and answers
// from a url-keyed responder; every call is recorded with the node the
// caller asked for, so a page that wandered shows up in the list.
const stubRotation = (answer: (call: number) => unknown) => {
	const picks = ["https://n1.example", "https://n2.example"];
	let picked = 0;
	let calls = 0;
	leaseSpy = vi.spyOn(hypersnapGatewayPool, "lease").mockImplementation(() => ({
		node: picks[picked++] ?? picks[0]!,
	}));
	const asked: string[] = [];
	poolFetchSpy = vi
		.spyOn(hypersnapGatewayPool, "fetch")
		.mockImplementation(async (uri: string, _init, lease) => {
			asked.push(`${lease?.node ?? "(unleased)"}${uri}`);
			calls += 1;
			return Response.json(answer(calls));
		});
	return asked;
};

describe("getHaatzCastsByFid: node rotation", () => {
	test("a walk holds one node for all its pages; the next walk takes the next node", async () => {
		stubHydration();
		// page 1 of each walk carries a token, page 2 ends it
		const asked = stubRotation((call) =>
			call % 2 === 1
				? { messages: [ADD_MESSAGE], nextPageToken: "tok" }
				: { messages: [ADD_MESSAGE], nextPageToken: "" },
		);

		await getHaatzCastsByFid(3854, 100);
		await getHaatzCastsByFid(3854, 100);

		// collectPagedMessages shrinks each request to what is left of the
		// cap, so page 2 asks for one fewer — the walk is still one node's
		const first = "/v1/castsByFid?fid=3854&pageSize=100&reverse=true";
		const second = "/v1/castsByFid?fid=3854&pageSize=99&reverse=true";
		expect(asked).toEqual([
			`https://n1.example${first}`,
			`https://n1.example${second}&pageToken=tok`,
			`https://n2.example${first}`,
			`https://n2.example${second}&pageToken=tok`,
		]);
	});

	// the pool rescued this page from a failed node, so the answerer did
	// not mint the pageToken: if it is still catching up, its empty page
	// is indistinguishable from the walk being over — an outage, thrown,
	// never a silent short walk
	test("an empty page from a rescued lease is an outage, never a dry walk", async () => {
		stubHydration();
		const picks = ["https://n1.example", "https://n2.example"];
		let picked = 0;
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
				// the pool's hop, emulated: the call fails over from n1 to n2
				// and the rescue is marked on the lease
				if (lease && lease.node === picks[0]) {
					lease.node = picks[1]!;
					lease.rescued = true;
				}
				return Response.json({ messages: [], nextPageToken: "" });
			});

		await expect(getHaatzCastsByFid(3854, 100)).rejects.toThrow(/rescued walk/);
		expect(asked).toHaveLength(1);
	});
});

describe("getHaatzChannelFeed", () => {
	test("answers one page and always upserts", async () => {
		stubHydration();
		upsertSpy = vi
			.spyOn(sqlite, "upsertCasts")
			.mockImplementation(async () => 1);
		const urls: string[] = [];
		stubFetch(async (url) => {
			urls.push(url);
			return Response.json({ messages: [ADD_MESSAGE], nextPageToken: "tok" });
		});

		const { casts, numNew } = await getHaatzChannelFeed(
			"https://warpcast.com/~/channel/india",
			3,
		);

		expect(casts).toHaveLength(1);
		expect(numNew).toBe(1);
		expect(upsertSpy).toHaveBeenCalled();
		expect(urls[0]).toContain("/v1/castsByParent?url=");
		expect(urls[0]).toContain("pageSize=3");
	});

	test("a one-off page is not leased — it takes the next node in rotation", async () => {
		stubHydration();
		// a feed always upserts — keep the fixture out of the real store
		upsertSpy = vi
			.spyOn(sqlite, "upsertCasts")
			.mockImplementation(async () => 0);
		const asked = stubRotation(() => ({
			messages: [ADD_MESSAGE],
			nextPageToken: "",
		}));

		await getHaatzChannelFeed("https://warpcast.com/~/channel/india", 3);

		// both the lease and the fetch were the pool's to make: a feed
		// asks for no lease, so nothing of it is pinned to another call
		expect(leaseSpy).not.toHaveBeenCalled();
		expect(asked).toEqual([
			"(unleased)/v1/castsByParent?url=https%3A%2F%2Fwarpcast.com%2F%7E%2Fchannel%2Findia&pageSize=3&reverse=true",
		]);
	});
});
