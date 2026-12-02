import { retry } from "radash";
import { HTTP_FAN_OUT_BATCH_SIZE } from "../constants.ts";
import type { Hex } from "../types.ts";
import { getVerifiedEthAddressesByFid } from "./hub-api.ts";
import { outboundFetcher } from "./outbound.ts";
import redis, { Ttl } from "./redis.ts";
import { mapBatch } from "./util.ts";

// Soulbound ERC-721 ("Network School Farcaster client") minted to whichever
// of a user's verified addresses signed the Farcaster social contract —
// not necessarily the Warpcast-designated primary (fid 3 / dwr minted to
// 0x187c…8899 while its primary is 0x6ce0…fea5).
// Live view: https://farcasterstats.onchain.cooking/?tab=votes
const SOCIAL_CONTRACT_NFT =
	"0x4ecfed276c566aeb49da1f3a888e8dbb7263028d" as const;

// v2: the check expanded from primary-address-only to every verified ETH
// address; the bump invalidates cached negatives produced by the old logic
const CACHE_KEY_PREFIX = "social-contract:v2";

// Base (chain 8453) through the public RPC racer. The client posts to this
// URL with an empty path, so it must be a bare JSON-RPC root.
const DEFAULT_BASE_RPC = "https://evm.stupidtech.net/v1/8453";

const baseRpc = outboundFetcher(process.env.BASE_RPC_URL || DEFAULT_BASE_RPC);

// keccak256("balanceOf(address)") — the only ERC-721 method we need
const BALANCE_OF_SELECTOR = "0x70a08231";

const encodeAddressArg = (address: Hex) =>
	address.slice(2).toLowerCase().padStart(64, "0");

const getSocialContractBalance = async (address: Hex): Promise<bigint> => {
	const res = (await retry({ backoff: (i) => 10 ** i }, async () => {
		return await baseRpc.post("", {
			jsonrpc: "2.0",
			id: 1,
			method: "eth_call",
			params: [
				{
					to: SOCIAL_CONTRACT_NFT,
					data: `${BALANCE_OF_SELECTOR}${encodeAddressArg(address)}`,
				},
				"latest",
			],
		});
	})) as {
		result?: string;
		error?: { message: string };
	};

	if (res.error || !res.result) {
		throw new Error(
			res.error?.message ?? "eth_call balanceOf returned no result",
		);
	}

	return BigInt(res.result);
};

// coalesce concurrent misses for the same fid into a single lookup
const inFlight = new Map<number, Promise<boolean>>();

// Every address whose holding proves the fid signed: all ETH addresses
// the fid has verified on either world (Hypersnap primary). undefined =
// hub lookup failed (do not cache a negative); [] = proven none.
const getSigningAddressesForFid = async (
	fid: number,
): Promise<Hex[] | undefined> => getVerifiedEthAddressesByFid(fid);

// positives are rare (~8 in 10k fids) and the token can be burned, so `true`
// is cached MEDIUM (new signers are the only way it goes stale)
export const hasFidSignedSocialContract = async (
	fid: number,
): Promise<boolean> => {
	const pending = inFlight.get(fid);
	if (pending) {
		return pending;
	}

	const lookup = (async (): Promise<boolean> => {
		const cacheClient = redis();

		let cached: unknown;
		try {
			cached = await cacheClient.get<unknown>(`${CACHE_KEY_PREFIX}:${fid}`);
		} catch (error) {
			console.error(
				"Error reading social contract cache for fid:",
				fid,
				error instanceof Error ? error.message : JSON.stringify(error),
			);
		}
		// Redis returns raw strings when JSON.parse fails, so only trust
		// real booleans — anything else is treated as a miss
		if (typeof cached === "boolean") {
			return cached;
		}

		const addresses = await getSigningAddressesForFid(fid);
		// Hub outage: answer false for this request but leave uncached so
		// the next call retries — same guard hydration uses for undefined
		// primaryAddress (a cached false would false-negative for 4h).
		if (addresses === undefined) {
			return false;
		}
		if (addresses.length === 0) {
			// no wallet attached (no verifications): cannot have signed.
			const signed = false;
			try {
				await cacheClient.set(
					`${CACHE_KEY_PREFIX}:${fid}`,
					JSON.stringify(signed),
					{ ex: Ttl.MEDIUM },
				);
			} catch (error) {
				console.error(
					"Error writing social contract cache for fid:",
					fid,
					error instanceof Error ? error.message : JSON.stringify(error),
				);
			}
			return signed;
		}

		const balances = await mapBatch(
			addresses,
			getSocialContractBalance,
			HTTP_FAN_OUT_BATCH_SIZE,
		);
		const signed = balances.some((balance) => balance > 0n);
		try {
			await cacheClient.set(
				`${CACHE_KEY_PREFIX}:${fid}`,
				JSON.stringify(signed),
				{ ex: Ttl.MEDIUM },
			);
		} catch (error) {
			console.error(
				"Error writing social contract cache for fid:",
				fid,
				error instanceof Error ? error.message : JSON.stringify(error),
			);
		}

		return signed;
	})();

	inFlight.set(fid, lookup);

	try {
		return await lookup;
	} finally {
		inFlight.delete(fid);
	}
};
