import { describe, expect, it } from "vitest";
import { Elysia } from "elysia";

// Set before the version module loads; the import is dynamic so the
// assignment above it actually runs first.
process.env.SHIM_GIT_SHA = "abc1234";

const { info } = await import("../../routes/info.ts");

describe("/info", () => {
	it("reports version and resources", async () => {
		const res = await new Elysia()
			.use(info)
			.handle(new Request("http://localhost/info"));
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			version: string;
			gitSha: string;
			startedAt: string;
			resources: { rssBytes: number };
		};

		expect(body.version).toBe("4.0.0");
		expect(body.gitSha).toBe("abc1234");
		expect(Number.isNaN(Date.parse(body.startedAt))).toBe(false);
		expect(body.resources.rssBytes).toBeGreaterThan(0);
		expect(body).toEqual({
			version: "4.0.0",
			gitSha: "abc1234",
			startedAt: body.startedAt,
			resources: { rssBytes: body.resources.rssBytes },
		});
	});
});
