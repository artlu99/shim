import { describe, expect, it } from "vitest";
import {
	isNativeFid,
	makeFlightGuard,
	mapBatch,
	parseFid,
	parseGatewayFid,
	pluralize,
} from "../../lib/util.ts";

describe("Utility Functions", () => {
	describe("pluralize", () => {
		it("should return singular form for count of 1", () => {
			const result = pluralize(1, "cat");
			expect(result).toBe("1 cat");
		});

		it("should return plural form for count of 0", () => {
			const result = pluralize(0, "cat");
			expect(result).toBe("0 cats");
		});

		it("should return plural form for count greater than 1", () => {
			const result = pluralize(5, "cat");
			expect(result).toBe("5 cats");
		});

		it("should handle large numbers", () => {
			const result = pluralize(1000, "item");
			expect(result).toBe("1000 items");
		});

		it("should handle negative numbers", () => {
			const result = pluralize(-1, "item");
			expect(result).toBe("-1 items");
		});

		it("should handle decimal numbers", () => {
			const result = pluralize(1.5, "item");
			expect(result).toBe("1.5 items");
		});

		it("should handle empty string word", () => {
			const result = pluralize(2, "");
			expect(result).toBe("2 s");
		});

		it("should handle special characters in word", () => {
			const result = pluralize(3, "café");
			expect(result).toBe("3 cafés");
		});
	});

	describe("mapBatch", () => {
		it("should preserve input order regardless of completion order", async () => {
			const items = [30, 10, 20];
			const result = await mapBatch(
				items,
				async (ms) => {
					await new Promise((r) => setTimeout(r, ms));
					return ms;
				},
				2,
			);
			expect(result).toEqual([30, 10, 20]);
		});

		it("should never exceed the batch size in flight", async () => {
			let inFlight = 0;
			let peak = 0;
			const items = Array.from({ length: 50 }, (_, i) => i);
			const result = await mapBatch(
				items,
				async (n) => {
					inFlight++;
					peak = Math.max(peak, inFlight);
					await new Promise((r) => setTimeout(r, 1));
					inFlight--;
					return n;
				},
				8,
			);
			expect(peak).toBeLessThanOrEqual(8);
			expect(result).toEqual(items);
		});

		it("should process a trailing partial batch", async () => {
			const items = Array.from({ length: 7 }, (_, i) => i);
			const result = await mapBatch(items, async (n) => n * 2, 3);
			expect(result).toEqual([0, 2, 4, 6, 8, 10, 12]);
		});

		it("should return an empty array for empty input", async () => {
			const result = await mapBatch([], async (n: number) => n, 20);
			expect(result).toEqual([]);
		});

		it("should reject when a batch member rejects", async () => {
			await expect(
				mapBatch(
					[1, 2, 3],
					async (n) => {
						if (n === 2) {
							throw new Error("boom");
						}
						return n;
					},
					2,
				),
			).rejects.toThrow("boom");
		});
	});
});

describe("parseFid", () => {
	it("accepts legacy fids", () => {
		expect(parseFid("1")).toBe(1);
		expect(parseFid("230238")).toBe(230238);
	});

	it("accepts native fids above the uint32 ceiling", () => {
		expect(parseFid("4294967296")).toBe(2 ** 32);
		expect(parseFid("4294967297")).toBe(2 ** 32 + 1);
	});

	it("accepts every integer up to the exact double range", () => {
		expect(parseFid(String(2 ** 53 - 1))).toBe(2 ** 53 - 1);
	});

	it("rejects integers above Number.MAX_SAFE_INTEGER instead of rounding", () => {
		// Number("9007199254740993") === 9007199254740992 — the silent
		// neighbor-fid substitution this parser exists to prevent
		expect(parseFid(String(2 ** 53 + 1))).toBeUndefined();
	});

	it("rejects floats", () => {
		expect(parseFid("123.456")).toBeUndefined();
	});

	it("rejects signs, exponent forms, and empty strings", () => {
		expect(parseFid("-1")).toBeUndefined();
		expect(parseFid("1e9")).toBeUndefined();
		expect(parseFid("+7")).toBeUndefined();
		expect(parseFid("")).toBeUndefined();
	});

	it("rejects arbitrary-length digit strings that overflow the double range", () => {
		expect(parseFid("99999999999999999999")).toBeUndefined();
	});
});

describe("isNativeFid", () => {
	it("draws the native line exactly at 2^32", () => {
		expect(isNativeFid(2 ** 32 - 1)).toBe(false);
		expect(isNativeFid(2 ** 32)).toBe(true);
		expect(isNativeFid(2 ** 32 + 1)).toBe(true);
	});
});

describe("parseGatewayFid", () => {
	it("accepts the JSON-number form (legacy fids)", () => {
		expect(parseGatewayFid(3)).toBe(3);
		expect(parseGatewayFid(230238)).toBe(230238);
	});

	it("accepts the decimal-string form (native fids, u64 protobuf JSON)", () => {
		expect(parseGatewayFid("4294967296")).toBe(2 ** 32);
		expect(parseGatewayFid("3")).toBe(3);
	});

	it("rejects unsafe numbers, overflowing strings, and garbage", () => {
		expect(parseGatewayFid(2 ** 53 + 1)).toBeUndefined();
		expect(parseGatewayFid("99999999999999999999")).toBeUndefined();
		expect(parseGatewayFid("12.5")).toBeUndefined();
		expect(parseGatewayFid("-3")).toBeUndefined();
		expect(parseGatewayFid("")).toBeUndefined();
		expect(parseGatewayFid(null)).toBeUndefined();
		expect(parseGatewayFid(undefined)).toBeUndefined();
	});
});

describe("makeFlightGuard", () => {
	it("claims a key exactly once until release", () => {
		const guard = makeFlightGuard();
		expect(guard.tryClaim("feed:a:25")).toBe(true);
		expect(guard.tryClaim("feed:a:25")).toBe(false);
		guard.release("feed:a:25");
		expect(guard.tryClaim("feed:a:25")).toBe(true);
	});

	it("tracks keys independently", () => {
		const guard = makeFlightGuard();
		expect(guard.tryClaim("a")).toBe(true);
		expect(guard.tryClaim("b")).toBe(true);
		expect(guard.tryClaim("a")).toBe(false);
		expect(guard.tryClaim("b")).toBe(false);
		guard.release("a");
		expect(guard.tryClaim("a")).toBe(true);
		expect(guard.tryClaim("b")).toBe(false);
	});
});
