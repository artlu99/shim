import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { getHaatzHashByPrefix } from "../../lib/haatz-gateway.ts";
import { hypersnapGatewayPool } from "../../lib/hypersnap-nodes.ts";
import redis from "../../lib/redis.ts";
import {
	installRedisMock,
	redisMock,
	uninstallRedisMock,
} from "../helpers/redis-mock.ts";

const hash = (prefix: string): string =>
	`0x${prefix}${"0".repeat(40 - prefix.length)}`;

const message = (type: "ADD" | "REMOVE", h: string) => ({
	data: { type: `MESSAGE_TYPE_CAST_${type}`, fid: 7, timestamp: 1000 },
	hash: h.toUpperCase().replace("0X", "0x"),
});

let poolFetchSpy: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
	await installRedisMock();
});

afterEach(() => {
	poolFetchSpy?.mockRestore();
	redisMock.reset();
	redis().clear();
});

afterAll(async () => {
	await uninstallRedisMock();
});

const stubGateway = (answer: () => Response) => {
	const asked: string[] = [];
	poolFetchSpy = vi
		.spyOn(hypersnapGatewayPool, "fetch")
		.mockImplementation(async (uri: string) => {
			asked.push(uri);
			return answer();
		});
	return asked;
};

describe("getHaatzHashByPrefix", () => {
	test("finds the cast whose hash starts with the prefix", async () => {
		stubGateway(() =>
			Response.json({
				messages: [
					message("ADD", hash("aaaa")),
					message("ADD", hash("bbbb")),
					message("ADD", hash("cccc")),
				],
				nextPageToken: "",
			}),
		);
		expect(await getHaatzHashByPrefix(7, "0xbb", 5000)).toBe(hash("bbbb"));
	});

	test("a remove is never a match", async () => {
		stubGateway(() =>
			Response.json({
				messages: [message("REMOVE", hash("bbbb"))],
				nextPageToken: "",
			}),
		);
		expect(await getHaatzHashByPrefix(7, "0xbb", 5000)).toBeUndefined();
	});

	test("walks as many pages as the lookback allows", async () => {
		let page = 0;
		const asked = stubGateway(() => {
			page += 1;
			return Response.json({
				messages: [message("ADD", hash(page === 2 ? "dddd" : "aaaa"))],
				nextPageToken: page < 3 ? `tok${page}` : "",
			});
		});
		expect(await getHaatzHashByPrefix(7, "0xdd", 5000)).toBe(hash("dddd"));
		expect(asked.length).toBeGreaterThanOrEqual(2);
		expect(asked[1]).toContain("pageToken=tok1");
	});

	test("a hit is cached for good: the second lookup asks nothing", async () => {
		const asked = stubGateway(() =>
			Response.json({ messages: [message("ADD", hash("bbbb"))] }),
		);
		await getHaatzHashByPrefix(7, "0xbb", 5000);
		const first = asked.length;
		expect(await getHaatzHashByPrefix(7, "0xbb", 5000)).toBe(hash("bbbb"));
		expect(asked).toHaveLength(first);
	});

	test("a miss is cached too, so a bad link does not re-walk", async () => {
		const asked = stubGateway(() =>
			Response.json({ messages: [message("ADD", hash("aaaa"))] }),
		);
		expect(await getHaatzHashByPrefix(7, "0xff", 5000)).toBeUndefined();
		const first = asked.length;
		expect(await getHaatzHashByPrefix(7, "0xff", 5000)).toBeUndefined();
		expect(asked).toHaveLength(first);
	});

	test("an outage throws and is not cached", async () => {
		let healthy = false;
		const asked = stubGateway(() =>
			healthy
				? Response.json({ messages: [message("ADD", hash("bbbb"))] })
				: new Response("down", { status: 500 }),
		);
		await expect(getHaatzHashByPrefix(7, "0xbb", 5000)).rejects.toThrow(
			/answered 500/,
		);
		healthy = true;
		expect(await getHaatzHashByPrefix(7, "0xbb", 5000)).toBe(hash("bbbb"));
		expect(asked.length).toBeGreaterThanOrEqual(2);
	});
});
