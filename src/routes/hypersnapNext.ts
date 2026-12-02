import { Elysia, t } from "elysia";
import { hypersnapClientPool } from "../lib/hypersnap-nodes.ts";

/**
 * GET /hypersnap/next — round-robin as a service. Hands out the next
 * node from the pool shim itself rotates through, so consumers can
 * piggyback on the curation (probed, hand-picked nodes only — README
 * "Hypersnap nodes") without re-deriving it. The cursor is this
 * endpoint's own, never the pools': consumers racing for answers
 * advance it without turning the rotation shim's calls travel, and two
 * consumers never collide on a handed-out slot mid-flight. Every GET
 * advances it — parallel GETs raced against each other burn a slot each
 * and even out on wrap, which is exactly the jitter-randomization
 * racing consumers are after.
 *
 * The plural ask `?n=K` draws K nodes in one call, K up to the draw
 * cap (10 — the pool's size, and the ceiling forkcaster's /~/next cap
 * one level down is rising to; until it lands, 10 still covers that
 * consumer's full ask of 9). Each
 * draw is one cursor advance, so a plural call burns exactly the K
 * slots K serial calls would and interleaves with racing singulars
 * instead of jumping the queue. The draws wrap the pool, repeating as
 * needed to fill K: duplicates are the law — never deduped, never
 * split into distinctness — the draw count is the contract and
 * distinctness is the consumer's problem (the downstream /~/next
 * already dedups), so any pool size fits any ask; a one-node pool
 * answers ?n=10 with ten repeats of its one node. K is strict digits;
 * junk, 0, or past-cap answers a loud 400 that burns no slots. Absent
 * `n` and `?n=1` keep the singular body, so consumers feature-detect
 * by shape.
 *
 * The answer is a bare base URL: append the /v1 or /v2 path and call
 * the node directly, with your own failover. The full list is public in
 * this repo; the endpoint is the discovery shape for consumers who
 * should not have to parse it out of prose.
 */
/**
 * The plural ask's cap: the biggest draw one GET may hand out. Set to
 * the pool's size (10 since qbase joined) — the ceiling forkcaster's
 * /~/next cap, the consumer one level down, is rising to; until it
 * lands there it exceeds that consumer's ask, so a full ask fits in
 * one GET either way. Dups on wrap make any pool size fit.
 */
const MAX_DRAWS = 10;

export const createHypersnapNext = (nodes: readonly string[]) => {
	let cursor = 0;
	return new Elysia().get(
		"/hypersnap/next",
		({ set, query }) => {
			set.headers["cache-control"] = "no-store";

			// `n` is parsed by hand, not by a declared query schema: a
			// schema would answer Elysia's 422, and the only error shape
			// a consumer sees is this endpoint's own 400 body. The
			// grammar is strict digits on the decoded value — no trim,
			// no coercion, no repair: " 5", "1.5", "0x2" and "" are
			// junk, as are 0, negatives, and anything past the draw
			// cap. A rejected n advances the cursor by zero slots.
			const raw: unknown = (query as Record<string, unknown> | undefined)?.n;
			if (raw !== undefined) {
				const text = typeof raw === "string" ? raw : String(raw);
				const k =
					typeof raw === "string" && /^\d+$/.test(raw)
						? Number(raw)
						: Number.NaN;
				if (!Number.isInteger(k) || k < 1 || k > MAX_DRAWS) {
					set.status = 400;
					return {
						error: `n must be an integer between 1 and ${MAX_DRAWS} (got "${text}")`,
					};
				}
				if (k >= 2) {
					return {
						// exactly k advances, in cursor order, wrapping
						// and repeating to fill k — never deduped, never
						// split into distinctness
						nodes: Array.from(
							{ length: k },
							() => nodes[cursor++ % nodes.length]!,
						),
					};
				}
			}
			return { node: nodes[cursor++ % nodes.length]! };
		},
		{
			detail: {
				tags: ["Status"],
				summary: "The next Hypersnap node from this shim's pool",
				description:
					"Round-robin over the node pool shim itself uses (README Hypersnap-nodes section: probed, hand-picked nodes only). Each call advances this endpoint's own cursor — never the pools' — so racing consumers spread without touching shim's rotation; parallel GETs raced against each other burn one slot each and even out on wrap. Append /v1/... or /v2/... to the node and call it directly, with your own failover. The plural ask ?n=K draws K nodes in one call, K capped at 10 (the pool's size; forkcaster's /~/next cap one level down is rising to match): each draw is one cursor advance (a plural call burns exactly the slots K serial calls would), draws arrive in cursor order and wrap with repeats to fill K — duplicates are the law, never deduped or sorted; the draw count is the contract, distinctness is the consumer's problem, so any pool size fits any ask (a one-node pool answers ten repeats). K is strict digits (no trim, no coercion: \" 5\", \"1.5\", \"0x2\" are junk); absent or K=1 answers the singular {\"node\"} body, so consumers feature-detect by shape, while junk, 0, or past-cap answers 400 {\"error\": \"n must be an integer between 1 and 10 (got \\\"<raw>\\\")\"} without advancing the cursor. Every verdict is Cache-Control: no-store.",
			},
			response: {
				200: t.Union([
					t.Object({
						node: t.String(),
					}),
					t.Object({
						nodes: t.Array(t.String()),
					}),
				]),
				// the 400 is part of the contract, so the schema carries
				// it too — the 200 union stays the two answer shapes
				400: t.Object({
					error: t.String(),
				}),
			},
		},
	);
};

export const hypersnapNext = createHypersnapNext(hypersnapClientPool.nodes);
