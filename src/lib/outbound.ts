import { fetcher } from "itty-fetcher";
import { OUTBOUND_TIMEOUT_MS } from "../constants.ts";

// One deadline for every outbound HTTP call made through itty-fetcher.
// itty-fetcher has no timeout of its own: a server that accepts the socket
// and never answers parks the request (and the route waiting on it) forever.
// The clients below share this wrapper so the bound is set once; a caller
// that cancels can pass its own signal and both apply (whichever aborts
// first wins).
const fetchWithDeadline: typeof fetch = (input, init) => {
	const deadline = AbortSignal.timeout(OUTBOUND_TIMEOUT_MS);
	const signal = init?.signal
		? AbortSignal.any([init.signal, deadline])
		: input instanceof Request
			? AbortSignal.any([input.signal, deadline])
			: deadline;
	return fetch(input, { ...init, signal });
};

// An itty-fetcher client for one upstream base, with the deadline attached.
// The per-call options itty-fetcher accepts still merge over these defaults.
export const outboundFetcher = (base: string, init?: RequestInit) =>
	fetcher({ ...init, base, fetch: fetchWithDeadline });
