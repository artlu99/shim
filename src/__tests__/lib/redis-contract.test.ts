import { afterAll, describe, expect, test } from "vitest";
import {
	default as redis,
	NodeRedisBackend,
	resetRedisForTests,
} from "../../lib/redis.ts";
import { closedPort, startFakeRedis } from "../helpers/fake-redis.ts";

// The cache contract of lib/redis.ts against a real client (node-redis) and
// a local fake Redis — the behaviour the in-process mock cannot show:
//
//   1. REDIS_URL unset       → redis() throws at once
//   2. REDIS_URL unreachable → a cache leg fails within ~5 s, never queues forever
//   3. Redis comes back      → the client reconnects and the cache serves again
//   4. connection error, nothing in flight → the process stays up
//
// Measured before this file existed (Bun's RedisClient, connectionTimeout
// 5000): a refused port left the first leg pending for 33.5 s and the client
// dead afterwards; a server that accepted and stayed silent answered the 5 s
// timeout but never reconnected.

// The initial connect waits up to the connect timeout; the budget adds slack
// for the harness. Later legs during an outage fail at once (offline queue
// disabled).
const LEG_BUDGET_MS = 6_000;
// node-redis retries on its own; give a reconnect plenty of room
const RECOVERY_BUDGET_MS = 15_000;
// vitest's default is 5 s, which these scenarios legitimately exceed
const SLOW_TEST_MS = 30_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const withRedisUrl = async (
	url: string | undefined,
	run: () => Promise<void>,
) => {
	const saved = process.env.REDIS_URL;
	if (url === undefined) delete process.env.REDIS_URL;
	else process.env.REDIS_URL = url;
	resetRedisForTests(null);
	try {
		await run();
	} finally {
		resetRedisForTests(null);
		if (saved === undefined) delete process.env.REDIS_URL;
		else process.env.REDIS_URL = saved;
	}
};

describe("redis cache contract", () => {
	afterAll(() => {
		resetRedisForTests(null);
	});

	test("REDIS_URL unset: redis() throws at once", async () => {
		await withRedisUrl(undefined, async () => {
			expect(() => redis()).toThrow("REDIS_URL is not set");
			// still throwing on the next call: nothing is cached from the failure
			expect(() => redis()).toThrow("REDIS_URL is not set");
		});
	});

	test(
		"the ten methods against a Redis that answers",
		async () => {
			const fake = await startFakeRedis();
			try {
				await withRedisUrl(fake.url, async () => {
					const client = redis();
					try {
						expect(await client.get("contract:missing")).toBeNull();
						expect(await client.set("contract:k", { a: 1 })).toBe("OK");
						expect(await client.get("contract:k")).toEqual({ a: 1 });
						expect(await client.set("contract:ex", "v", { ex: 60 })).toBe("OK");
						expect(await client.set("contract:px", "v", { px: 1_500 })).toBe(
							"OK",
						);
						expect(
							await client.set("contract:exat", "v", { exat: 1_893_456_000 }),
						).toBe("OK");
						expect(
							await client.set("contract:pxat", "v", {
								pxat: 1_893_456_000_000,
							}),
						).toBe("OK");
						expect(
							await client.set("contract:k", "v2", { keepTtl: true }),
						).toBe("OK");
						await expect(
							client.set("contract:nx", "v", { nx: true }),
						).rejects.toThrow(/SET option "nx" is not supported/);
						expect(await client.hincrby("contract:h", "f", 3)).toBe(3);
						expect(await client.hincrby("contract:h", "f", 4)).toBe(7);
						expect(await client.sadd("contract:s", "a", 1, "b")).toBe(3);
						expect(await client.srem("contract:s", "a", 1)).toBe(2);
						expect(await client.smembers("contract:s")).toEqual(["b"]);
						expect(await client.scanKeys("0", 10, "contract:s")).toEqual([
							"0",
							["contract:s"],
						]);
						expect(await client.keys("contract:s*")).toEqual(["contract:s"]);
						expect(await client.del("contract:s", "contract:h", "nope")).toBe(
							2,
						);
					} finally {
						client.close();
					}
					// what went over the wire: SET options map to their Redis
					// forms, SCAN to cursor/MATCH/COUNT
					const wire = fake.commands.map(
						(args) => `${args[0]?.toUpperCase()} ${args.slice(1).join(" ")}`,
					);
					expect(wire).toContain('SET contract:k {"a":1}');
					expect(wire).toContain("SET contract:ex v EX 60");
					expect(wire).toContain("SET contract:px v PX 1500");
					expect(wire).toContain("SET contract:exat v EXAT 1893456000");
					expect(wire).toContain("SET contract:pxat v PXAT 1893456000000");
					expect(wire).toContain("SET contract:k v2 KEEPTTL");
					expect(wire).toContain("SCAN 0 MATCH contract:s COUNT 10");
					expect(wire).toContain("DEL contract:s contract:h nope");
				});
			} finally {
				await fake.stop();
			}
		},
		SLOW_TEST_MS,
	);

	test(
		"REDIS_URL set but the port refuses: a cache leg fails within ~5 s, nothing queues forever",
		async () => {
			const port = await closedPort();
			await withRedisUrl(`redis://127.0.0.1:${port}`, async () => {
				const client = redis();
				try {
					// Redis is down at boot: the one bounded wait (connect timeout)
					const started = Date.now();
					await expect(client.get("contract:refused")).rejects.toThrow(
						/^redis:/,
					);
					const firstMs = Date.now() - started;
					expect(firstMs).toBeLessThan(LEG_BUDGET_MS);

					// every later leg during the outage fails at once: nothing parks
					const burstStarted = Date.now();
					const burst = await Promise.allSettled(
						Array.from({ length: 20 }, (_, i) => client.get(`contract:b${i}`)),
					);
					expect(burst.every((r) => r.status === "rejected")).toBe(true);
					for (const result of burst) {
						expect((result as PromiseRejectedResult).reason.message).toMatch(
							/^redis:/,
						);
					}
					const burstMs = Date.now() - burstStarted;
					expect(burstMs).toBeLessThan(LEG_BUDGET_MS);
					console.log(
						`refused: first leg ${firstMs} ms, 20 more in ${burstMs} ms`,
					);
				} finally {
					client.close();
				}
			});
		},
		SLOW_TEST_MS,
	);

	test(
		"REDIS_URL set but the server is silent: a cache leg fails within ~5 s",
		async () => {
			const fake = await startFakeRedis({ mode: "blackhole" });
			try {
				await withRedisUrl(fake.url, async () => {
					const client = redis();
					try {
						// The handshake never completes against a silent server, so
						// the first leg waits out the connect window and then fails;
						// it must not hang on a reply that never comes.
						const started = Date.now();
						await expect(client.get("contract:silent")).rejects.toThrow(
							/^redis:/,
						);
						const ms = Date.now() - started;
						expect(ms).toBeLessThan(LEG_BUDGET_MS);

						// every later leg fails at once instead of waiting out
						// another timeout
						const again = Date.now();
						await expect(client.get("contract:silent2")).rejects.toThrow(
							/^redis:/,
						);
						const againMs = Date.now() - again;
						expect(againMs).toBeLessThan(1_000);
						console.log(`silent: first leg ${ms} ms, next leg ${againMs} ms`);
					} finally {
						client.close();
					}
				});
			} finally {
				await fake.stop();
			}
		},
		SLOW_TEST_MS,
	);

	test(
		"the client reconnects when Redis comes back",
		async () => {
			const fake = await startFakeRedis();
			try {
				await withRedisUrl(fake.url, async () => {
					const client = redis();
					try {
						expect(await client.set("contract:before", "v", { ex: 60 })).toBe(
							"OK",
						);

						await fake.stop();
						await expect(client.get("contract:down")).rejects.toThrow(
							/^redis:/,
						);

						await fake.restart();
						const started = Date.now();
						let recovered = false;
						while (Date.now() - started < RECOVERY_BUDGET_MS) {
							try {
								await client.get("contract:recovered");
								recovered = true;
								break;
							} catch {
								await sleep(100);
							}
						}
						expect(recovered).toBe(true);
						const recoveredMs = Date.now() - started;

						expect(await client.set("contract:after", "v2", { ex: 60 })).toBe(
							"OK",
						);
						expect(await client.get("contract:after")).toBe("v2");
						expect(
							fake.commands.some(
								(args) =>
									args[0]?.toUpperCase() === "SET" &&
									args[1] === "contract:after",
							),
						).toBe(true);
						console.log(`recovered ${recoveredMs} ms after Redis came back`);
					} finally {
						client.close();
					}
				});
			} finally {
				await fake.stop();
			}
		},
		SLOW_TEST_MS,
	);

	test(
		"a connection error with nothing in flight does not crash the process",
		async () => {
			const crashes: unknown[] = [];
			const onUncaught = (error: unknown) => crashes.push(error);
			const onUnhandled = (reason: unknown) => crashes.push(reason);
			process.on("uncaughtException", onUncaught);
			process.on("unhandledRejection", onUnhandled);
			try {
				// created against a dead port and never used: the client retries in
				// the background, each failure an 'error' event
				const port = await closedPort();
				const idle = new NodeRedisBackend(`redis://127.0.0.1:${port}`);
				await sleep(1_000);
				idle.close();

				// connected, then the server dies with nothing in flight
				const fake = await startFakeRedis();
				try {
					const connected = new NodeRedisBackend(fake.url);
					await connected.get("contract:idle");
					await fake.stop();
					await sleep(1_000);
					connected.close();
				} finally {
					await fake.stop();
				}
				expect(crashes).toEqual([]);
			} finally {
				process.off("uncaughtException", onUncaught);
				process.off("unhandledRejection", onUnhandled);
			}
		},
		SLOW_TEST_MS,
	);
});
