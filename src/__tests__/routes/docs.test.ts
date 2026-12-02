import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { Elysia } from "elysia";
import { docs } from "../../routes/docs.ts";

const buildApp = () => new Elysia().use(docs).get("/stats", () => "OK");

// A runtime-agnostic stand-in for Bun.serve: a fetch handler behind a real
// socket on an ephemeral port (GET is all this suite sends), so the Host
// header reaches the app the way a browser's or Scalar's request does.
const serveFetch = (
	handler: (request: Request) => Response | Promise<Response>,
) =>
	new Promise<{ server: Server; port: number }>((resolve, reject) => {
		const server = createServer((req, res) => {
			const headers = new Headers();
			for (const [key, value] of Object.entries(req.headers)) {
				if (value !== undefined) {
					headers.set(key, Array.isArray(value) ? value.join(", ") : value);
				}
			}
			const request = new Request(
				`http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`,
				{ method: req.method, headers },
			);
			Promise.resolve(handler(request)).then(
				async (response) => {
					res.writeHead(response.status, Object.fromEntries(response.headers));
					res.end(Buffer.from(await response.arrayBuffer()));
				},
				(error) => res.destroy(error as Error),
			);
		});
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			resolve({ server, port: (server.address() as AddressInfo).port });
		});
	});

describe("docs", () => {
	it("derives the spec server from the requesting origin", async () => {
		const res = await buildApp().handle(
			new Request("https://shim.artlu.xyz/docs/json"),
		);
		const spec = (await res.json()) as {
			servers?: Array<{ url: string }>;
		};
		expect(spec.servers).toEqual([{ url: "https://shim.artlu.xyz" }]);
	});

	it("prefers x-forwarded-proto over the request protocol", async () => {
		const res = await buildApp().handle(
			new Request("http://shim.artlu.xyz/docs/json", {
				headers: { "x-forwarded-proto": "https" },
			}),
		);
		const spec = (await res.json()) as {
			servers?: Array<{ url: string }>;
		};
		expect(spec.servers).toEqual([{ url: "https://shim.artlu.xyz" }]);
	});

	it("keeps the documented info and tags", async () => {
		const res = await buildApp().handle(
			new Request("https://shim.artlu.xyz/docs/json"),
		);
		const spec = (await res.json()) as {
			info: { title: string; version: string };
			tags: Array<{ name: string }>;
		};
		expect(spec.info.title).toBe("Shim API");
		expect(spec.info.version).toBe("3.0.0");
		expect(spec.tags.map((t) => t.name)).toContain("F 👉👈 U");
	});

	it("serves the serving origin on a real socket (Scalar curl host)", async () => {
		const app = buildApp();
		const { server, port } = await serveFetch(app.fetch);
		try {
			const spec = (await (
				await fetch(`http://localhost:${port}/docs/json`)
			).json()) as { servers?: Array<{ url: string }> };
			expect(spec.servers).toEqual([{ url: `http://localhost:${port}` }]);
		} finally {
			// Bun's server.stop(true): no new connections, the keep-alive one
			// from the fetch included
			server.closeAllConnections();
			server.close();
		}
	});
});
