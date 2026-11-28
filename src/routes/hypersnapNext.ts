import { Elysia, t } from "elysia";
import { hypersnapClientPool } from "../lib/hypersnap-nodes";

/**
 * GET /hypersnap/next — round-robin as a service. Hands out the next
 * node from the pool shim itself rotates through, so consumers can
 * piggyback on the curation (probed validators only — README
 * "Hypersnap nodes") without re-deriving it. The cursor is this
 * endpoint's own, never the pools': consumers racing for answers
 * advance it without turning the rotation shim's calls travel, and two
 * consumers never collide on a handed-out slot mid-flight. Every GET
 * advances it — parallel GETs raced against each other burn a slot each
 * and even out on wrap, which is exactly the jitter-randomization
 * racing consumers are after.
 *
 * The answer is a bare base URL: append the /v1 or /v2 path and call
 * the node directly, with your own failover. The full list is public in
 * this repo; the endpoint is the discovery shape for consumers who
 * should not have to parse it out of prose.
 */
export const createHypersnapNext = (nodes: readonly string[]) => {
	let cursor = 0;
	return new Elysia().get(
		"/hypersnap/next",
		({ set }) => {
			set.headers["cache-control"] = "no-store";
			return { node: nodes[cursor++ % nodes.length]! };
		},
		{
			detail: {
				tags: ["Status"],
				summary: "The next Hypersnap node from this shim's pool",
				description:
					"Round-robin over the node pool shim itself uses (README Hypersnap-nodes section: probed validators only). Each call advances this endpoint's own cursor — never the pools' — so racing consumers spread without touching shim's rotation; parallel GETs raced against each other burn one slot each and even out on wrap. Append /v1/... or /v2/... to the node and call it directly, with your own failover.",
			},
			response: t.Object({
				node: t.String(),
			}),
		},
	);
};

export const hypersnapNext = createHypersnapNext(hypersnapClientPool.nodes);
