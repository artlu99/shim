import { Elysia, t } from "elysia";
import { SHIM_GIT_SHA, SHIM_VERSION } from "../version.ts";

const startedAtMs = Date.now();

export const info = new Elysia().get(
	"/info",
	() => {
		const memory = process.memoryUsage();
		return {
			version: SHIM_VERSION,
			gitSha: SHIM_GIT_SHA,
			startedAt: new Date(startedAtMs).toISOString(),
			resources: {
				rssBytes: memory.rss,
			},
		};
	},
	{
		detail: {
			tags: ["Status"],
			summary: "Version and resource use",
			description:
				"Local snapshot of this process. No hub calls.",
		},
		response: t.Object({
			version: t.String(),
			gitSha: t.String(),
			startedAt: t.String(),
			resources: t.Object({
				rssBytes: t.Number(),
			}),
		}),
	},
);
