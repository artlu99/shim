import { HTTP_FAN_OUT_BATCH_SIZE } from "../constants.ts";
import {
	type CastWindow,
	type FeedPointer,
	getHaatzCastWindow,
} from "./haatz-gateway.ts";
import { mapBatch } from "./util.ts";

/*
	The reverse-chron timeline across a set of fids, read from Hypersnap at
	request time — no local store. Each fid contributes a window of its
	newest messages older than the cursor; the windows merge by timestamp.

	A window is a fixed number of messages, adds AND removes, so a fid that
	has more history than its window held is only known down to its window's
	oldest message. Merging is correct only above the highest such floor:
	below it, a fid's unfetched casts could outrank what the others hold.
	Everything at or under the floor waits for the next page. A failed fid
	throws — a timeline with a fid silently missing is a false answer.
*/

// A cursor is the unix timestamp of the last item on the page, as a
// decimal string. Pages are exclusive of it. Cursors are short-lived by
// nature — a feed re-reads from the head — so the format carries no
// version or compatibility promise; anything unparseable reads as no
// cursor.
export const encodeCursor = (timestamp: number): string => String(timestamp);

export const decodeCursor = (cursor: string): number | undefined => {
	if (!/^\d{1,15}$/.test(cursor)) {
		console.error("Invalid cursor:", cursor);
		return undefined;
	}
	return Number(cursor);
};

export interface ReverseChronPage {
	items: FeedPointer[];
	nextCursor?: string;
}

// Newest first; equal timestamps fall back to hash so a page boundary is
// the same on every request.
const newestFirst = (a: FeedPointer, b: FeedPointer) =>
	b.timestamp - a.timestamp || (a.hash < b.hash ? 1 : a.hash > b.hash ? -1 : 0);

export const mergeWindows = (
	windows: CastWindow[],
	limit: number,
): ReverseChronPage => {
	// the highest point any truncated fid is known down to
	let floor: number | undefined;
	for (const window of windows) {
		if (window.more && window.oldest !== undefined) {
			floor = Math.max(floor ?? window.oldest, window.oldest);
		}
	}

	const candidates = windows
		.flatMap((window) => window.pointers)
		.filter((pointer) => floor === undefined || pointer.timestamp > floor)
		.sort(newestFirst);
	const items = candidates.slice(0, limit);

	const hasMore =
		candidates.length > limit || windows.some((window) => window.more);
	if (!hasMore) {
		return { items };
	}
	const last = items.at(-1);
	if (last) {
		return { items, nextCursor: encodeCursor(last.timestamp) };
	}
	// nothing sits above the floor (a window of nothing but removes): step
	// the cursor to the floor itself so the next page starts inside it
	return floor === undefined
		? { items }
		: { items, nextCursor: encodeCursor(floor + 1) };
};

export const getReverseChronIndex = async (
	fids: number[],
	limit: number,
	cursor?: string,
): Promise<ReverseChronPage> => {
	const before = cursor === undefined ? undefined : decodeCursor(cursor);
	// the cursor is exclusive: the last item of the previous page is not
	// repeated
	const atOrBefore = before === undefined ? undefined : before - 1;
	// one extra message per fid tells a full page from the last one
	const windows = await mapBatch(
		[...new Set(fids)],
		(fid) => getHaatzCastWindow(fid, limit + 1, atOrBefore),
		HTTP_FAN_OUT_BATCH_SIZE,
	);
	return mergeWindows(windows, limit);
};
