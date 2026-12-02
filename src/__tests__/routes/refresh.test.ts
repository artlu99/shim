import { describe, expect, it } from "vitest";
import { Elysia } from "elysia";
import { refresh } from "../../routes/refresh.ts";

const app = new Elysia().use(refresh);

const post = (init: RequestInit = {}) =>
	app.handle(
		new Request("http://localhost/refresh", { method: "POST", ...init }),
	);

describe("POST /refresh (deprecated no-op)", () => {
	it("answers 200 success:true with a deprecation notice", async () => {
		const res = await post();
		expect(res.status).toBe(200);
		expect(res.headers.get("deprecation")).toBe("true");
		const body = (await res.json()) as {
			success: boolean;
			deprecated: boolean;
			message: string;
			stats: { totalFids: number; totalNewCasts: number; totalCasts: number };
		};
		expect(body.success).toBe(true);
		expect(body.deprecated).toBe(true);
		expect(body.message).toContain("deprecated");
		expect(body.stats).toEqual({
			totalFids: 0,
			totalNewCasts: 0,
			totalCasts: 0,
		});
	});

	it("accepts any body, including malformed JSON, without a 4xx", async () => {
		const bodies = [
			'{"fids":[1,2,3]}',
			'{"username":"x","fids":',
			"not json at all",
			"",
		];
		for (const body of bodies) {
			const res = await post({
				headers: { "content-type": "application/json" },
				body,
			});
			expect(res.status).toBe(200);
			expect(((await res.json()) as { success: boolean }).success).toBe(true);
		}
	});

	it("does not answer GET", async () => {
		const res = await app.handle(new Request("http://localhost/refresh"));
		expect(res.status).toBe(404);
	});
});
