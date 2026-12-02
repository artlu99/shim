// Offline suite for splitUsernameProofs — fname plus ENS attestations.
// The hub preferred username is a user-data message, not a proof, so this
// split does not produce one. Fixtures are real node answers (probed Oct
// 2026 against /v1/userNameProofsByFid), including dwr's duplicate fname rows.
import { describe, expect, test } from "vitest";
import { profileNames, splitUsernameProofs } from "../../lib/hub-api.ts";

// arfonzo (fid 191503): the ENS proof is newer than the fname. The fname
// stays arfonzo; the ENS is only an attestation.
const ARFONZO = [
	{
		timestamp: 1745928425,
		name: "arfonzo.eth",
		type: "USERNAME_TYPE_ENS_L1",
	},
	{
		timestamp: 1698272500,
		name: "arfonzo",
		type: "USERNAME_TYPE_FNAME",
	},
];

// dwr (fid 3): two L1 attestations AND the same fname proof duplicated —
// the node really answers like this.
const DWR = [
	{ timestamp: 1690215011, name: "dwr.eth", type: "USERNAME_TYPE_ENS_L1" },
	{
		timestamp: 1690298541,
		name: "danromero.eth",
		type: "USERNAME_TYPE_ENS_L1",
	},
	{
		timestamp: 1623910375,
		name: "dwr",
		type: "USERNAME_TYPE_FNAME",
		owner: "0x74232bf61e994655592747e20bdf6fa9b9476f79",
	},
	{
		timestamp: 1623910375,
		name: "dwr",
		type: "USERNAME_TYPE_FNAME",
		owner: "0x74232bf61e994655592747e20bdf6fa9b9476f79",
	},
];

describe("splitUsernameProofs", () => {
	test("fname is primary; the newer ENS is only an attestation", () => {
		expect(splitUsernameProofs(ARFONZO as never)).toEqual({
			fname: "arfonzo",
			attestations: ["arfonzo.eth"],
		});
	});

	test("multiple attestations sort newest-first; rows dedupe", () => {
		expect(splitUsernameProofs(DWR as never)).toEqual({
			fname: "dwr",
			attestations: ["danromero.eth", "dwr.eth"],
		});
	});

	// the node answers rows out of timestamp order (DWR above proves it:
	// danromero.eth answered BEFORE the older dwr.eth) — proofs[0] was
	// "first row answered", not the newest proof. the newest-first sort
	// makes the fname deterministic; a later fname replaces an earlier one.
	test("the newest fname wins; an older fname is dropped", () => {
		expect(
			splitUsernameProofs([
				{ timestamp: 100, name: "old", type: "USERNAME_TYPE_FNAME" },
				{ timestamp: 200, name: "old.eth", type: "USERNAME_TYPE_ENS_L1" },
				{ timestamp: 300, name: "renamed", type: "USERNAME_TYPE_FNAME" },
			] as never),
		).toEqual({
			fname: "renamed",
			attestations: ["old.eth"],
		});
	});

	test("numeric protobuf enum form still reads as fname", () => {
		expect(
			splitUsernameProofs([
				{ name: "someone", type: 1 },
				{ name: "someone.eth", type: 2 },
			] as never),
		).toEqual({
			fname: "someone",
			attestations: ["someone.eth"],
		});
	});

	test("basename (L2) proofs are attestations too", () => {
		expect(
			splitUsernameProofs([
				{ name: "someone", type: "USERNAME_TYPE_FNAME" },
				{ name: "someone.base.eth", type: "USERNAME_TYPE_ENS_L2" },
			] as never),
		).toEqual({
			fname: "someone",
			attestations: ["someone.base.eth"],
		});
	});

	test("empty, missing, and malformed rows degrade honestly", () => {
		expect(splitUsernameProofs([])).toEqual({
			fname: null,
			attestations: [],
		});
		expect(splitUsernameProofs(undefined)).toEqual({
			fname: null,
			attestations: [],
		});
		expect(
			splitUsernameProofs([
				{},
				{ name: "", type: "USERNAME_TYPE_FNAME" },
				{ name: 42, type: "USERNAME_TYPE_FNAME" },
			] as never),
		).toEqual({ fname: null, attestations: [] });
	});
});

// mvr (fid 230238), probed 2026-11-11. warpl.eth is the newest proof. The
// hub preferred name is still the fname, via USER_DATA_TYPE_USERNAME.
const MVR_PROOFS = [
	{
		timestamp: 1718112115,
		name: "martinvr.eth",
		type: "USERNAME_TYPE_ENS_L1",
	},
	{
		timestamp: 1761580416,
		name: "warpl.eth",
		type: "USERNAME_TYPE_ENS_L1",
	},
	{
		timestamp: 1705860167,
		name: "mvr",
		type: "USERNAME_TYPE_FNAME",
	},
];

const MVR_USER_DATA = [
	{ data: { userDataBody: { type: "USER_DATA_TYPE_USERNAME", value: "mvr" } } },
	{
		data: { userDataBody: { type: "USER_DATA_TYPE_DISPLAY", value: "mvr 🐹" } },
	},
];

describe("profileNames", () => {
	test("mvr's newer ENS proofs stay attestations", () => {
		expect(profileNames(MVR_PROOFS as never, MVR_USER_DATA as never)).toEqual({
			username: "mvr",
			fname: "mvr",
			attestations: ["warpl.eth", "martinvr.eth"],
		});
	});

	test("a missing preferred-name message leaves username null", () => {
		expect(profileNames(MVR_PROOFS as never, [] as never)).toEqual({
			username: null,
			fname: "mvr",
			attestations: ["warpl.eth", "martinvr.eth"],
		});
	});
});
