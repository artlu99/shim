// protocol
export const FARCASTER_EPOCH = 1609459200;

// casts and replies endpoint
export const CASTS_AND_REPLIES_DEFAULT_PAGE_SIZE = 500;

// hub
export const FEED_DEFAULT_PAGE_SIZE = 25;
export const URI_SEARCH_LOOKBACK = 5000;

// /reverse-chron fids array is clamped to this by t.Array maxItems — an
// unauthenticated caller must not drive unbounded gateway work
export const MAX_FEED_FIDS = 100;

// The most messages one fid walk will collect, whatever the caller asks
// for: a walk parses its pages on the single JS thread, so this bounds the
// work one request can queue. Overridable per box via MAX_SYNC_MESSAGES in
// .env.
const parsedSyncCap = Number(process.env.MAX_SYNC_MESSAGES);
export const MAX_SYNC_MESSAGES =
	Number.isInteger(parsedSyncCap) && parsedSyncCap >= 500
		? parsedSyncCap
		: 10000;

// fan-out batching: async fetch bursts (feed hydration, mention hydration)
// go through mapBatch in chunks of this size instead of one unbounded
// Promise.all
export const HTTP_FAN_OUT_BATCH_SIZE = 20;

// /reverse-chron: a hard page ceiling so one POST cannot drive unbounded
// dual-world lookups
export const MAX_REVERSE_CHRON_LIMIT = 100;

// process-local remembered-user map — same entry budget as HotCache
export const REMEMBERED_USER_MAX_ENTRIES = 512;

// Hypersnap (Quilibrium's Snapchain fork) serves a Warpcast-client-shaped
// HTTP API on the node. Its /v2/farcaster/cast?type=hash endpoint is the
// only open network source of hash-only cast resolution — canonical
// Snapchain is keyed fid + hash everywhere, because the protocol's message
// key is (fid, hash). /h resolves through it.
//
// Both endpoints below are the single-node fallbacks. HYPERSNAP_NODES
// (comma-separated base URLs, read in lib/hypersnap-nodes.ts) replaces
// both with one pool that every Hypersnap call rotates through,
// DNS-round-robin style; these apply only while it is unset.
export const HYPERSNAP_API_ENDPOINT =
	process.env.HYPERSNAP_API_ENDPOINT || "https://haatz.quilibrium.com";

// The deadline on every outbound HTTP call. lib/outbound.ts attaches it to
// the itty-fetcher clients; the Hypersnap pool applies it per node attempt.
// Both single-endpoint fallbacks below are Hypersnap calls, so they share it.
export const OUTBOUND_TIMEOUT_MS = 10_000;
export const HYPERSNAP_TIMEOUT_MS = OUTBOUND_TIMEOUT_MS;

// The same haatz node also serves the snapchain /v1 HTTP JSON gateway (the
// crackle.farcaster.xyz:3381 surface) proxied on 443. Cast walks travel
// over HTTPS /v1 — castsByFid (adds AND removes), castsByParent,
// stopTimestamp (live-verified 2026-11-12, 2026-12-02).
export const HAATZ_GATEWAY_ENDPOINT =
	process.env.HAATZ_GATEWAY_ENDPOINT || "https://haatz.quilibrium.com";
export const HAATZ_GATEWAY_TIMEOUT_MS = OUTBOUND_TIMEOUT_MS;
