import invariant from "tiny-invariant";
import { createClient, type RedisClientType } from "redis";
import { HotCache } from "./hot-cache.ts";

// An `as const` object, not an enum: enums are not erasable syntax, and Node's
// type stripping refuses them.
export const Ttl = {
	SHORT: 60, // 60 seconds
	FEED: 120, // 2 Minutes
	MEDIUM: 4 * 60 * 60, // 4 hours
	LONG: 7 * 24 * 60 * 60, // 7 days
} as const;
export type Ttl = (typeof Ttl)[keyof typeof Ttl];

export type SetCommandOptions = {
	ex?: number;
	px?: number;
	exat?: number;
	pxat?: number;
	keepTtl?: boolean;
	get?: boolean;
	nx?: boolean;
	xx?: boolean;
};

export class RedisError extends Error {
	constructor(message: string) {
		super(message.startsWith("redis:") ? message : `redis: ${message}`);
		this.name = "RedisError";
	}
}

// In-process micro-LRU in front of Redis. Hot reads skip the TCP hop and
// the JSON parse; the biggest read paths (/reverse-chron feed hydration,
// /h lookups) re-read the same keys hundreds of times during a burst.
// HOT_TTL_MS is the CAP on any entry's stamp — the wrapper caps every
// stamp at the underlying Redis entry's remaining lifetime (see
// withHotCache), so no entry ever serves past its upstream validity.
export const HOT_TTL_MS = 30_000;
export const HOT_MAX_ENTRIES = 512;
// Values above this stay Redis-cached but skip the LRU: channelFeed:*
// entries run to tens of KB, and an LRU full of them would be its own
// memory burst on a box that is already fighting one.
export const HOT_MAX_WIRE_BYTES = 32_768;

const REDIS_CONNECTION_TIMEOUT_MS = 5_000;
// Upper bound on one cache leg on a socket that accepted the command and
// never answered. Bun's client bounded only the connection phase, so a
// refused port left every leg hanging for its full reconnection run
// (measured: 33.5 s, then a dead client).
const REDIS_COMMAND_TIMEOUT_MS = 5_000;

export type RedisBackend = {
	get<T>(key: string): Promise<T | null>;
	set<T>(key: string, value: T, opts?: SetCommandOptions): Promise<"OK" | null>;
	del(...keys: string[]): Promise<number>;
	hincrby(key: string, field: string, increment: number): Promise<number>;
	sadd(key: string, ...members: (string | number)[]): Promise<number>;
	smembers(key: string): Promise<string[]>;
	srem(key: string, ...members: (string | number)[]): Promise<number>;
	keys(pattern?: string): Promise<string[]>;
	scanKeys(
		cursor: string,
		count: number,
		pattern?: string,
	): Promise<[string, string[]]>;
	close?: () => void;
};

// Callers often pre-stringify; Redis stores strings as-is. Objects /
// numbers / bools are JSON-encoded so GET can round-trip the same shapes
// the old lmdis HTTP client returned.
const serialize = (value: unknown): string => {
	if (typeof value === "string") {
		return value;
	}
	return JSON.stringify(value);
};

const deserialize = <T>(value: string | null): T | null => {
	if (value === null) {
		return null;
	}
	try {
		return JSON.parse(value) as T;
	} catch {
		return value as T;
	}
};

const unsupportedSetOptions = (opts?: SetCommandOptions): string | null => {
	if (!opts) return null;
	if (opts.get) return "get";
	if (opts.nx) return "nx";
	if (opts.xx) return "xx";
	return null;
};

const wrapRedisError = (error: unknown): never => {
	if (error instanceof RedisError) {
		throw error;
	}
	const message =
		error instanceof Error ? error.message : JSON.stringify(error);
	throw new RedisError(message);
};

// node-redis behind the RedisBackend surface: runs on Bun and Node. The
// options carry the cache contract (redis-contract.test.ts pins it): a leg
// fails within ~5 s whether Redis refuses the connection, accepts and stays
// silent, or drops mid-command; nothing queues forever; and the client
// reconnects on its own, so the cache comes back when Redis does.
//
// Deliberately no socket.socketTimeout: on node-redis 6.4.0 it closes the
// client for good when a healthy connection sits idle (measured: a 5 s idle
// socket answers every later command "The client is closed"). The per-command
// deadline below bounds a silent server instead, and the reconnect strategy
// covers a server that drops.
export class NodeRedisBackend implements RedisBackend {
	private readonly client: RedisClientType;
	// the same connection, with the command deadline every leg runs under
	private readonly commands: RedisClientType;
	// resolves once the client has been ready the first time, or after the
	// connect window; awaited before every command so only the initial
	// connect ever makes a caller wait
	private readonly firstReady: Promise<void>;

	constructor(url: string) {
		this.client = createClient({
			url,
			socket: {
				connectTimeout: REDIS_CONNECTION_TIMEOUT_MS,
				reconnectStrategy: (retries) => Math.min(retries * 50, 1_000),
			},
			// While disconnected, fail now instead of parking the leg in the
			// offline queue until Redis returns.
			disableOfflineQueue: true,
		});
		this.commands = this.client.withCommandOptions({
			timeout: REDIS_COMMAND_TIMEOUT_MS,
			// a command already on the wire gets rejected too, instead of
			// waiting forever on a reply that may never come
			rejectInFlight: true,
		});
		// The initial connect is the one wait worth having: a script's first
		// call, or the first cache leg after boot, would otherwise fail inside
		// the ~ms handshake window. Bounded by the connect timeout.
		this.firstReady = new Promise<void>((resolve) => {
			const giveUp = setTimeout(resolve, REDIS_CONNECTION_TIMEOUT_MS);
			giveUp.unref?.();
			this.client.once("ready", () => {
				clearTimeout(giveUp);
				resolve();
			});
		});
		// node-redis is an EventEmitter: an 'error' with no listener would take
		// the process down, and an idle client emits one per failed reconnect
		// during an outage. The detail of each failure reaches the call site
		// through the rejected command, so only log the transitions.
		let down = false;
		this.client.on("error", (error: Error) => {
			if (!down) {
				down = true;
				console.error("redis: connection error:", error.message);
			}
		});
		this.client.on("ready", () => {
			if (down) {
				down = false;
				console.log("redis: connection restored");
			}
		});
		// Reconnection is the client's own loop; the promise only settles when
		// the client is ready or torn down, and a torn-down client rejects it.
		void this.client.connect().catch(() => {});
	}

	async get<T>(key: string): Promise<T | null> {
		try {
			await this.firstReady;
			return deserialize<T>(await this.commands.get(key));
		} catch (error) {
			return wrapRedisError(error);
		}
	}

	async set<T>(
		key: string,
		value: T,
		opts?: SetCommandOptions,
	): Promise<"OK" | null> {
		const unsupported = unsupportedSetOptions(opts);
		if (unsupported) {
			throw new RedisError(`SET option "${unsupported}" is not supported`);
		}
		const serialized = serialize(value);
		// SET's reply type also admits a blob (for GET); these options never
		// ask for one, so "OK" | null is the whole truth here.
		const reply = async (options?: object): Promise<"OK" | null> =>
			(await this.commands.set(key, serialized, options)) as "OK" | null;
		try {
			await this.firstReady;
			if (opts?.ex !== undefined) {
				return await reply({ expiration: { type: "EX", value: opts.ex } });
			}
			if (opts?.px !== undefined) {
				return await reply({ expiration: { type: "PX", value: opts.px } });
			}
			if (opts?.exat !== undefined) {
				return await reply({ expiration: { type: "EXAT", value: opts.exat } });
			}
			if (opts?.pxat !== undefined) {
				return await reply({ expiration: { type: "PXAT", value: opts.pxat } });
			}
			if (opts?.keepTtl) {
				return await reply({ expiration: "KEEPTTL" });
			}
			return await reply();
		} catch (error) {
			return wrapRedisError(error);
		}
	}

	async del(...keys: string[]): Promise<number> {
		if (keys.length === 0) {
			return 0;
		}
		try {
			await this.firstReady;
			return await this.commands.del(keys);
		} catch (error) {
			return wrapRedisError(error);
		}
	}

	async hincrby(
		key: string,
		field: string,
		increment: number,
	): Promise<number> {
		try {
			await this.firstReady;
			return await this.commands.hIncrBy(key, field, increment);
		} catch (error) {
			return wrapRedisError(error);
		}
	}

	async sadd(key: string, ...members: (string | number)[]): Promise<number> {
		try {
			await this.firstReady;
			return await this.commands.sAdd(key, members.map(String));
		} catch (error) {
			return wrapRedisError(error);
		}
	}

	async smembers(key: string): Promise<string[]> {
		try {
			await this.firstReady;
			return await this.commands.sMembers(key);
		} catch (error) {
			return wrapRedisError(error);
		}
	}

	async srem(key: string, ...members: (string | number)[]): Promise<number> {
		try {
			await this.firstReady;
			return await this.commands.sRem(key, members.map(String));
		} catch (error) {
			return wrapRedisError(error);
		}
	}

	async keys(pattern = "*"): Promise<string[]> {
		try {
			await this.firstReady;
			return await this.commands.keys(pattern);
		} catch (error) {
			return wrapRedisError(error);
		}
	}

	async scanKeys(
		cursor: string,
		count: number,
		pattern?: string,
	): Promise<[string, string[]]> {
		try {
			await this.firstReady;
			const result = await this.commands.scan(cursor, {
				...(pattern === undefined ? {} : { MATCH: pattern }),
				COUNT: count,
			});
			if (typeof result?.cursor !== "string" || !Array.isArray(result.keys)) {
				throw new RedisError("SCAN returned an unexpected shape");
			}
			return [result.cursor, result.keys.map(String)];
		} catch (error) {
			return wrapRedisError(error);
		}
	}

	close(): void {
		this.client.destroy();
	}
}

// Mirror Redis read semantics on values arriving through set(): callers
// pre-stringify, Redis stores strings as-is, and we parse them back on
// GET (falling back to the raw string when the value was never JSON).
// Storing the same deserialization keeps LRU hits byte-identical to what
// the Redis path would have returned.
const toCachedValue = (value: unknown): unknown => {
	if (typeof value === "string") {
		try {
			return JSON.parse(value);
		} catch {
			return value;
		}
	}
	return value;
};

const wireSize = (value: unknown): number => {
	if (typeof value === "string") {
		return value.length;
	}
	try {
		return JSON.stringify(value)?.length ?? Number.MAX_SAFE_INTEGER;
	} catch {
		return Number.MAX_SAFE_INTEGER;
	}
};

const withHotCache = (client: RedisBackend) => {
	const hot = new HotCache(HOT_MAX_ENTRIES, HOT_TTL_MS, HOT_MAX_WIRE_BYTES);

	// Upstream write metadata for keys this process wrote. This is what
	// keeps the LRU honest on get()-backfills: an entry learned from Redis
	// mid-life must not outlive the Redis entry that backs it, so a
	// backfill is stamped at min(HOT_TTL_MS, remaining) — and a key whose
	// upstream TTL we don't know (written by a previous process, or
	// KEEPTTL) is never cached at all. Bounded: pruned opportunistically,
	// cleared wholesale past the cap (losing records only disables
	// backfill until the next set of that key).
	const wrote = new Map<string, { expiresAtMs: number; wireBytes: number }>();
	const WROTE_CAP = 8192;

	const recordWrite = (
		key: string,
		opts: SetCommandOptions | undefined,
		wireBytes: number,
	): { expiresAtMs: number; wireBytes: number } | undefined => {
		const now = Date.now();
		if (wrote.size > WROTE_CAP) {
			for (const [k, record] of wrote) {
				if (record.expiresAtMs <= now) {
					wrote.delete(k);
				}
			}
			if (wrote.size > WROTE_CAP) {
				wrote.clear();
			}
		}
		let expiresAtMs: number;
		if (opts?.ex !== undefined) {
			expiresAtMs = now + opts.ex * 1000;
		} else if (opts?.px !== undefined) {
			expiresAtMs = now + opts.px;
		} else if (opts?.exat !== undefined) {
			expiresAtMs = opts.exat * 1000;
		} else if (opts?.pxat !== undefined) {
			expiresAtMs = opts.pxat;
		} else if (opts?.keepTtl) {
			// the replaced value keeps the old TTL — remaining unknown
			wrote.delete(key);
			return undefined;
		} else {
			// plain SET clears any expiry: never expires upstream
			expiresAtMs = Number.POSITIVE_INFINITY;
		}
		const record = { expiresAtMs, wireBytes };
		wrote.set(key, record);
		return record;
	};

	return {
		async get<T>(key: string): Promise<T | null> {
			const hit = hot.get(key);
			if (hit !== undefined) {
				return hit.value as T;
			}
			const result = await client.get<T>(key);
			const record = wrote.get(key);
			if (result !== null && record !== undefined) {
				const remainingMs = record.expiresAtMs - Date.now();
				if (remainingMs > 0) {
					// no stringify here: the write already measured the bytes
					hot.set(
						key,
						result,
						record.wireBytes,
						Math.min(HOT_TTL_MS, remainingMs),
					);
				} else {
					wrote.delete(key);
				}
			}
			return result;
		},
		async set<T>(
			key: string,
			value: T,
			opts?: SetCommandOptions,
		): Promise<"OK" | null> {
			const result = await client.set(key, value, opts);
			// Only a write Redis actually accepted may warm the LRU or record
			// upstream TTL knowledge. The warm is stamped at the upstream
			// entry's remaining lifetime, capped at HOT_TTL_MS — the same
			// discipline as a backfill, so even a sub-30s TTL can never be
			// served past its Redis expiry. KEEPTTL (unknown remaining)
			// warms nothing.
			if (result === "OK") {
				const bytes = wireSize(value);
				const record = recordWrite(key, opts, bytes);
				// Parse only what the LRU can actually hold: hot.set refuses
				// oversize entries (channelFeed:*, paginated hub: lists can
				// be hundreds of KB), so parsing those first spent a full
				// JSON.parse on every big cache write for an entry that
				// would never be served.
				if (record !== undefined && bytes <= HOT_MAX_WIRE_BYTES) {
					const remainingMs = record.expiresAtMs - Date.now();
					hot.set(
						key,
						toCachedValue(value),
						bytes,
						Math.min(HOT_TTL_MS, Math.max(0, remainingMs)),
					);
				}
			}
			return result;
		},
		async del(...keys: string[]): Promise<number> {
			const removed = await client.del(...keys);
			// flush-users runs as a separate process, so it cannot reach this
			// LRU — an in-process invalidation covers the same-process case;
			// a cross-process flush leaves a HOT_TTL_MS tail of stale entries,
			// same class of caveat the flush script already documents.
			for (const key of keys) {
				hot.invalidate(key);
				wrote.delete(key);
			}
			return removed;
		},
		// Drop every LRU entry and write record — tests reset between cases;
		// an operator who flushed Redis from another process can do the same
		// in-process.
		clear: () => {
			hot.clear();
			wrote.clear();
		},
		// Hash/set/counter/enumeration ops have no get() read path to serve
		// from the LRU — pass through untouched.
		hincrby: (key: string, field: string, increment: number) =>
			client.hincrby(key, field, increment),
		sadd: (key: string, ...members: (string | number)[]) =>
			client.sadd(key, ...members),
		smembers: (key: string) => client.smembers(key),
		srem: (key: string, ...members: (string | number)[]) =>
			client.srem(key, ...members),
		keys: (pattern?: string) => client.keys(pattern),
		scanKeys: (cursor: string, count: number, pattern?: string) =>
			client.scanKeys(cursor, count, pattern),
		// The socket keeps the event loop alive: one-shot scripts (flush-users)
		// call this once they are done, or the process never exits.
		close: () => client.close?.(),
	};
};

export type CacheClient = ReturnType<typeof withHotCache>;

let redisInstance: CacheClient | null = null;
let testBackend: RedisBackend | null = null;

/**
 * Tests inject an in-process backend (and clear it in afterAll) so the
 * HotCache wrapper can run without a live Redis. Production never calls
 * this — the singleton is built from REDIS_URL on first redis().
 */
export const resetRedisForTests = (backend: RedisBackend | null = null) => {
	redisInstance = null;
	testBackend = backend;
};

const redis = () => {
	if (!redisInstance) {
		if (testBackend) {
			redisInstance = withHotCache(testBackend);
		} else {
			invariant(process.env.REDIS_URL, "REDIS_URL is not set");
			redisInstance = withHotCache(
				new NodeRedisBackend(process.env.REDIS_URL ?? ""),
			);
		}
	}
	return redisInstance;
};

export default redis;
