import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { defineConfig } from "vitest/config";

// `bun test` runs with NODE_ENV=test and auto-loads .env.test from the
// project root; that file pins HYPERSNAP_NODES= so the suite sees the single
// default node, never whatever a box's .env lists. vitest puts no env file
// on process.env, so the pin is read here, from the same file, on every
// runtime (parseEnv is a node:util builtin on both Bun and Node). A missing
// file is not an error: without the pin the pools fall back to that same
// single default node.
const DOT_ENV_TEST = fileURLToPath(new URL("./.env.test", import.meta.url));

const envTest = (() => {
	try {
		return parseEnv(readFileSync(DOT_ENV_TEST, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
})();

export default defineConfig({
	test: {
		// A fresh process and module graph per file (vitest's default, written
		// out so a change is deliberate). bun test ran all 27 files in one
		// process, and two of them set process.env at module scope
		// (SQLITE_PATH, SHIM_GIT_SHA) while the db()/redis() singletons are
		// per-process state; isolate: false would carry the env across files.
		pool: "forks",
		isolate: true,
		env: envTest,
	},
});
