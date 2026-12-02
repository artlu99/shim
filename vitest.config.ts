import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { defineConfig } from "vitest/config";

// `.env.test` pins HYPERSNAP_NODES= so the suite sees the single default
// node, never whatever a box's .env lists. vitest loads Vite env files, but
// relying on that ordering would tie the pin to a plugin detail; read the
// file here instead, before any test module imports the pool (parseEnv is a
// node:util builtin). A missing file is not an error: without the pin the
// pools fall back to that same single default node.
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
		// out so a change is deliberate). Two files set process.env at module
		// scope (SQLITE_PATH, SHIM_GIT_SHA) while the db()/redis() singletons
		// are per-process state; isolate: false would carry the env across
		// files.
		pool: "forks",
		isolate: true,
		env: envTest,
		// Node 26 cold start is ~5-8 s on a loaded box; several tests spawn a
		// child `node` importing the module. vitest's default 5 s excused
		// flakes. Assertions are unchanged; individual tests that need a
		// tighter contract set their own timeout (e.g. redis-contract).
		testTimeout: 20_000,
	},
});
