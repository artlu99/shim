import { createServer, type Server, type Socket } from "node:net";

// A minimal Redis for tests: enough RESP2/RESP3 to answer the commands
// RedisBackend issues and to play the failure modes the cache contract is
// about. No redis-server needed.
//
//   const fake = await startFakeRedis();        // listening on an ephemeral port
//   fake.url;                                   // redis://127.0.0.1:<port>
//   fake.setMode("blackhole");                  // accept, read, never answer
//   fake.closeOnCommand(1);                     // drop the socket on the next command
//   await fake.stop(); await fake.restart();    // "Redis dies and comes back"
//   fake.commands;                              // every command received, as args[]

const CRLF = "\r\n";

const bulkHeader = (s: string) => `$${Buffer.byteLength(s)}${CRLF}`;
const bulk = (s: string) => `${bulkHeader(s)}${s}${CRLF}`;
const simple = (s: string) => `+${s}${CRLF}`;
const integer = (n: number) => `:${n}${CRLF}`;
const array = (parts: string[]) => `*${parts.length}${CRLF}${parts.join("")}`;

// parse one RESP array command; null while the frame is incomplete
const parseCommand = (
	buf: Buffer,
): { args: string[]; consumed: number } | null => {
	const nl = buf.indexOf(CRLF);
	if (nl === -1) return null;
	const head = buf.subarray(0, nl).toString();
	if (!head.startsWith("*")) {
		return { args: head.split(/\s+/).filter(Boolean), consumed: nl + 2 };
	}
	const n = Number(head.slice(1));
	if (n === 0) return { args: [], consumed: nl + 2 };
	let pos = nl + 2;
	const args: string[] = [];
	for (let i = 0; i < n; i++) {
		const l = buf.indexOf(CRLF, pos);
		if (l === -1) return null;
		const len = Number(buf.subarray(pos, l).toString().slice(1));
		if (buf.length < l + 2 + len + 2) return null;
		args.push(buf.subarray(l + 2, l + 2 + len).toString());
		pos = l + 2 + len + 2;
	}
	return { args, consumed: pos };
};

const globToRegExp = (glob: string) => {
	let re = "^";
	for (let i = 0; i < glob.length; i++) {
		const ch = glob[i];
		if (ch === "*") re += ".*";
		else if (ch === "?") re += ".";
		else re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`${re}$`);
};

export type FakeRedisMode = "ok" | "blackhole";

export type FakeRedis = {
	port: number;
	url: string;
	commands: string[][];
	setMode: (mode: FakeRedisMode) => void;
	/** drop the socket when the n-th command (1-based, from now) arrives */
	closeOnCommand: (n: number) => void;
	stop: () => Promise<void>;
	restart: () => Promise<void>;
};

type Entry = { value: string; expiresAt: number | null };

export const startFakeRedis = async (
	options: { port?: number; mode?: FakeRedisMode } = {},
): Promise<FakeRedis> => {
	const store = new Map<string, Entry>();
	const hashes = new Map<string, Map<string, number>>();
	const sets = new Map<string, Set<string>>();
	const commands: string[][] = [];
	const sockets = new Set<Socket>();
	let mode: FakeRedisMode = options.mode ?? "ok";
	let closeOnCommandNo: number | null = null;
	let counter = 0;

	const live = (key: string): Entry | undefined => {
		const entry = store.get(key);
		if (!entry) return undefined;
		if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
			store.delete(key);
			return undefined;
		}
		return entry;
	};

	// `proto` is the RESP version negotiated on this connection (HELLO)
	const answer = (args: string[], proto: number): string => {
		const [cmd, ...a] = args;
		switch (cmd.toUpperCase()) {
			case "HELLO": {
				const requested = a[0] ?? "2";
				const pairs = [
					bulk("server") + bulk("redis"),
					bulk("version") + bulk("7.2.4"),
					bulk("proto") + integer(Number(requested)),
					bulk("id") + integer(1),
					bulk("mode") + bulk("standalone"),
					bulk("role") + bulk("master"),
					bulk("modules") + "*0\r\n",
				];
				// RESP3 answers with a map, RESP2 with a flat array
				return requested === "3"
					? `%${pairs.length}${CRLF}${pairs.join("")}`
					: array(pairs);
			}
			case "PING":
				return simple(a.length ? (a[0] as string) : "PONG");
			case "INFO": {
				// a RESP3 server answers INFO with a verbatim string
				const body =
					"# Server\r\nredis_version:7.2.4\r\n\r\n# Persistence\r\nloading:0\r\n";
				return proto === 3
					? `=${Buffer.byteLength(body) + 4}${CRLF}txt:${body}${CRLF}`
					: bulk(body);
			}
			case "CLIENT":
				return a[0]?.toUpperCase() === "ID" ? integer(7) : simple("OK");
			case "COMMAND":
				return "*0\r\n";
			case "AUTH":
			case "SELECT":
			case "RESET":
				return simple("OK");
			case "GET": {
				const entry = live(a[0]);
				return entry === undefined ? "$-1\r\n" : bulk(entry.value);
			}
			case "SET": {
				let i = 2;
				let expiresAt: number | "KEEP" | null = null;
				while (i < a.length) {
					const o = a[i]?.toUpperCase();
					if (o === "EX") expiresAt = Date.now() + Number(a[i + 1]) * 1000;
					else if (o === "PX") expiresAt = Date.now() + Number(a[i + 1]);
					else if (o === "EXAT") expiresAt = Number(a[i + 1]) * 1000;
					else if (o === "PXAT") expiresAt = Number(a[i + 1]);
					else if (o === "KEEPTTL") expiresAt = "KEEP";
					i += 2;
				}
				const prev = live(a[0]);
				store.set(a[0], {
					value: a[1],
					expiresAt:
						expiresAt === "KEEP" ? (prev?.expiresAt ?? null) : expiresAt,
				});
				return simple("OK");
			}
			case "DEL": {
				let n = 0;
				for (const key of a) {
					if (live(key) || hashes.delete(key) || sets.delete(key)) {
						store.delete(key);
						n++;
					}
				}
				return integer(n);
			}
			case "TTL": {
				const entry = live(a[0]);
				if (!entry) return integer(-2);
				return entry.expiresAt === null
					? integer(-1)
					: integer(Math.ceil((entry.expiresAt - Date.now()) / 1000));
			}
			case "HINCRBY": {
				const hash = hashes.get(a[0]) ?? new Map<string, number>();
				const value = (hash.get(a[1]) ?? 0) + Number(a[2]);
				hash.set(a[1], value);
				hashes.set(a[0], hash);
				return integer(value);
			}
			case "SADD": {
				const set = sets.get(a[0]) ?? new Set<string>();
				let n = 0;
				for (const member of a.slice(1)) {
					if (!set.has(member)) {
						set.add(member);
						n++;
					}
				}
				sets.set(a[0], set);
				return integer(n);
			}
			case "SMEMBERS":
				return array([...(sets.get(a[0]) ?? [])].map(bulk));
			case "SREM": {
				const set = sets.get(a[0]);
				let n = 0;
				if (set) for (const member of a.slice(1)) if (set.delete(member)) n++;
				return integer(n);
			}
			case "KEYS":
			case "SCAN": {
				// SCAN: cursor [MATCH pattern] [COUNT n] — one page answers everything
				let pattern: string | null = a[0];
				if (cmd.toUpperCase() === "SCAN") {
					const match = a.indexOf("MATCH");
					pattern = match === -1 ? null : (a[match + 1] as string);
				}
				const re = globToRegExp(pattern ?? "*");
				const keys = [...store.keys(), ...hashes.keys(), ...sets.keys()]
					.filter((key) => re.test(key))
					.sort();
				const list = array(keys.map(bulk));
				return cmd.toUpperCase() === "SCAN" ? array([bulk("0"), list]) : list;
			}
			case "FLUSHALL":
			case "FLUSHDB":
				store.clear();
				hashes.clear();
				sets.clear();
				return simple("OK");
			case "QUIT":
				return simple("OK");
			default:
				return `-ERR unknown command '${cmd}'${CRLF}`;
		}
	};

	const server: Server = createServer({ noDelay: true }, (socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => {});
		let buf = Buffer.alloc(0);
		let proto = 2;
		socket.on("data", (chunk) => {
			buf = Buffer.concat([
				buf,
				Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk),
			]);
			for (;;) {
				const parsed = parseCommand(buf);
				if (!parsed) break;
				buf = buf.subarray(parsed.consumed);
				commands.push(parsed.args);
				counter++;
				if (parsed.args[0]?.toUpperCase() === "HELLO") {
					proto = Number(parsed.args[1] ?? 2);
				}
				if (mode === "blackhole") continue;
				if (closeOnCommandNo !== null && counter === closeOnCommandNo) {
					closeOnCommandNo = null;
					socket.destroy();
					return;
				}
				socket.write(answer(parsed.args, proto));
			}
		});
	});

	const listen = (port: number) =>
		new Promise<number>((resolve, reject) => {
			server.once("error", reject);
			server.listen(port, "127.0.0.1", () => {
				server.off("error", reject);
				resolve((server.address() as { port: number }).port);
			});
		});

	const port = await listen(options.port ?? 0);
	return {
		port,
		url: `redis://127.0.0.1:${port}`,
		commands,
		setMode: (next) => {
			mode = next;
		},
		closeOnCommand: (n) => {
			counter = 0;
			closeOnCommandNo = n;
		},
		stop: () =>
			new Promise<void>((resolve) => {
				// stop accepting first, then drop live sockets; a reconnecting
				// client may still land a connection in between, so never wait
				// on the close callback for long
				server.close(() => resolve());
				for (const socket of sockets) socket.destroy();
				sockets.clear();
				const timer = setTimeout(() => resolve(), 2000);
				timer.unref?.();
			}),
		restart: async () => {
			await listen(port);
		},
	};
};

/** a port that was bound a moment ago and is closed now: connections refuse */
export const closedPort = (): Promise<number> =>
	new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as { port: number };
			server.close(() => resolve(port));
		});
	});
