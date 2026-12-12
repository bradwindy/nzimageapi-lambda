import { collectionWeights, weightedRandomPick } from "./collections.ts";
import {
	type ApiEnv,
	type CountEntry,
	type CountSnapshot,
	createContext,
	mergeCounts,
	SnapshotCounts,
} from "./context.ts";
import { isConverterURL, storeConverted } from "./converted.ts";
import { newResult } from "./digitalnz.ts";
import { ApiError } from "./errors.ts";
import { logEvent } from "./log.ts";
import type { NZImage } from "./models.ts";

// The pool: a cron trigger resolves records ahead of time and stores them in KV, so a viewer's
// request is one KV read instead of two DigitalNZ calls plus the collection's scraping.
//
// Sized for the Workers Free plan, shared by the whole account: KV allows 1,000 writes a day,
// so one slot is written per 10-minute run (144 a day). Each run fans out RESOLVES_PER_FILL
// resolves through loopback RPC, each its own invocation with its own 10 ms CPU and
// 50-subrequest budget. A request may make at most 32 service-binding calls, so a run can't
// resolve more than 31.

export const POOL_SLOTS = 72; // 12 hours of 10-minute runs
export const FILL_INTERVAL_MS = 10 * 60 * 1000;
export const RESOLVES_PER_FILL = 24;
/**
 * Resolves in flight at once. Kept at the 12 the 5-minute schedule sent per run, so DigitalNZ and
 * the scraped sources see no bigger bursts than before. Live runs took 4.5 s (median) and 54 s
 * (max) for 12, so 24 finish well inside the 10-minute interval.
 */
export const RESOLVE_CONCURRENCY = 12;
/** Pre-convert JP2/TIFF records only on every Nth run, to keep the converter Lambda in its free tier. */
export const CONVERT_EVERY_N_FILLS = 2;
/** Count snapshot writes are limited to every Nth run (every 30 minutes), to save KV writes. A
 * dropped (stale) count, or an empty snapshot, is written at once. */
export const COUNTS_WRITE_EVERY_N_FILLS = 3;
/** A slot no cron run has refreshed for this long expires, and requests fall back to the live path. */
export const SLOT_TTL_SECONDS = 2 * 24 * 60 * 60;
/** Edge cache time for KV reads. Slots change every 12 hours, so a few minutes stale is harmless. */
export const READ_CACHE_TTL_SECONDS = 300;

export const COUNTS_KEY = "counts";
export const slotKey = (slot: number) => `pool:${slot}`;

/** One pool record: the record as `/image` returns it, plus the collection it was picked from. */
export interface PoolEntry {
	record: NZImage;
	collection: string;
}

export interface ResolveArgs {
	counts: CountSnapshot;
	convert: boolean;
}

export interface ResolveResult {
	entry: PoolEntry | null;
	countChanges: Record<string, CountEntry | null>;
}

const mod = (value: number, divisor: number) => ((value % divisor) + divisor) % divisor;

/** The run number for a time: one per FILL_INTERVAL_MS. */
export const runFor = (timeMs: number) => Math.floor(timeMs / FILL_INTERVAL_MS);

/** The slot a run writes. Consecutive runs write consecutive slots, wrapping after POOL_SLOTS. */
export const slotFor = (timeMs: number) => mod(runFor(timeMs), POOL_SLOTS);

/**
 * Resolves one random record for the pool. Runs in its own invocation (loopback RPC from the
 * cron), so its CPU and subrequests don't add up with the other resolves.
 */
export async function resolveForPool(env: ApiEnv, { counts, convert }: ResolveArgs): Promise<ResolveResult> {
	const snapshot = new SnapshotCounts(counts);
	const context = createContext(env, () => {}, snapshot);
	const collection = weightedRandomPick(collectionWeights());
	const started = Date.now();
	let entry: PoolEntry | null = null;
	let outcome = "ok";
	try {
		let record = await newResult(context, collection);
		const url = record.large_thumbnail_url ?? "";
		if (isConverterURL(url, env.JP2_CONVERTER_URL)) {
			if (convert) {
				const stored = await storeConverted(url, context);
				outcome = stored === null ? "convert_failed" : "converted";
				if (stored !== null) record = { ...record, large_thumbnail_url: stored };
			}
		}
		// Every resolved record is kept, as the live path would serve it, so each collection's share
		// of the pool follows its weight.
		entry = { record, collection };
	} catch (error) {
		outcome = error instanceof ApiError ? error.kind : "error";
	}
	logEvent("resolve", {
		source: "pool",
		collection,
		ms: Date.now() - started,
		outcome,
		subrequests: context.http.subrequests,
	});
	return { entry, countChanges: snapshot.changes };
}

/** Fills one pool slot. `resolveOne` is the loopback RPC call in production. */
export async function fillPool(
	pool: KVNamespace,
	scheduledTime: number,
	resolveOne: (args: ResolveArgs) => Promise<ResolveResult>,
): Promise<number> {
	const started = Date.now();
	const run = runFor(scheduledTime);
	const slot = slotFor(scheduledTime);
	// A failed or malformed read must not stop the fill: resolves then fetch their own counts.
	const stored = await pool.get<unknown>(COUNTS_KEY, "json").catch(() => null);
	const counts = typeof stored === "object" && stored !== null && !Array.isArray(stored) ? (stored as CountSnapshot) : {};
	// Only the first resolve of every CONVERT_EVERY_N_FILLS-th run may convert: at most 72 a day,
	// well inside the converter's free tier.
	const convert = mod(run, CONVERT_EVERY_N_FILLS) === 0;

	const settled = await settleWithConcurrency(RESOLVES_PER_FILL, RESOLVE_CONCURRENCY, (i) =>
		resolveOne({ counts, convert: convert && i === 0 }),
	);

	const entries: PoolEntry[] = [];
	const seen = new Set<string>();
	let changes: Record<string, CountEntry | null> = {};
	let failures = 0;
	for (const result of settled) {
		if (result.status === "rejected") {
			failures++;
			continue;
		}
		changes = mergeChanges(changes, result.value.countChanges);
		const entry = result.value.entry;
		const id = entry?.record.id === undefined ? undefined : `${entry.collection}\u0000${entry.record.id}`;
		if (entry === null || (id !== undefined && seen.has(id))) continue;
		if (id !== undefined) seen.add(id);
		entries.push(entry);
	}

	if (entries.length > 0) {
		await pool.put(slotKey(slot), JSON.stringify(entries), { expirationTtl: SLOT_TTL_SECONDS });
	}
	// New counts are saved every COUNTS_WRITE_EVERY_N_FILLS-th run to spare KV writes (a missed
	// count only costs one extra DigitalNZ request). A stale count is dropped at once.
	const changed = Object.values(changes);
	const writeCounts =
		changed.length > 0 &&
		(changed.includes(null) || Object.keys(counts).length === 0 || mod(run, COUNTS_WRITE_EVERY_N_FILLS) === 0);
	if (writeCounts) await pool.put(COUNTS_KEY, JSON.stringify(mergeCounts(counts, changes)));

	logEvent("pool_fill", {
		slot,
		stored: entries.length,
		attempted: RESOLVES_PER_FILL,
		rpc_failures: failures,
		convert,
		counts_written: writeCounts,
		ms: Date.now() - started,
	});
	return entries.length;
}

/** Runs `task(0..count-1)` with at most `limit` in flight, settling each like Promise.allSettled. */
async function settleWithConcurrency<T>(
	count: number,
	limit: number,
	task: (index: number) => Promise<T>,
): Promise<PromiseSettledResult<T>[]> {
	const results: PromiseSettledResult<T>[] = new Array(count);
	let next = 0;
	const worker = async () => {
		while (next < count) {
			const index = next++;
			try {
				results[index] = { status: "fulfilled", value: await task(index) };
			} catch (reason) {
				results[index] = { status: "rejected", reason };
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, count) }, worker));
	return results;
}

/** Merges one resolve's count changes into the run's. The newest count wins, and a delete wins. */
function mergeChanges(
	into: Record<string, CountEntry | null>,
	from: Record<string, CountEntry | null>,
): Record<string, CountEntry | null> {
	const merged = { ...into };
	for (const [name, change] of Object.entries(from)) {
		const current = merged[name];
		if (current === null) continue;
		if (change === null || current === undefined || change.at >= current.at) merged[name] = change;
	}
	return merged;
}

function isPoolEntry(value: unknown): value is PoolEntry {
	if (typeof value !== "object" || value === null) return false;
	const { record, collection } = value as Partial<PoolEntry>;
	return (
		typeof collection === "string" &&
		typeof record === "object" &&
		record !== null &&
		typeof record.large_thumbnail_url === "string"
	);
}

async function readSlot(pool: KVNamespace, slot: number, cached = true): Promise<PoolEntry[]> {
	try {
		// Recent slots skip cacheTtl, so a miss from before their fill is cached for KV's 60 s
		// default at most, not READ_CACHE_TTL_SECONDS.
		const value = await pool.get<unknown>(
			slotKey(slot),
			cached ? { type: "json", cacheTtl: READ_CACHE_TTL_SECONDS } : { type: "json" },
		);
		return Array.isArray(value) ? value.filter(isPoolEntry) : [];
	} catch {
		return [];
	}
}

function shuffle<T>(items: T[], random: () => number): T[] {
	for (let i = items.length - 1; i > 0; i--) {
		const j = Math.floor(random() * (i + 1));
		const swap = items[i] as T;
		items[i] = items[j] as T;
		items[j] = swap;
	}
	return items;
}

export interface ReadPoolOptions {
	n: number;
	exclude: ReadonlySet<string>;
	now?: number;
	random?: () => number;
}

/**
 * Up to `n` distinct pool records not in an excluded collection. Reads a random slot, then (if
 * that wasn't enough) the previous period's slot, which exists whenever the cron is running, then
 * this period's, which the cron writes once its resolves finish (seconds, or minutes on a slow
 * run). For a batch, one more random slot if still short. Returns [] when the pool has nothing that fits.
 */
export async function readPool(
	pool: KVNamespace,
	{ n, exclude, now = Date.now(), random = Math.random }: ReadPoolOptions,
): Promise<NZImage[]> {
	const excluded = new Set([...exclude].map((name) => name.normalize("NFC")));
	const allowed = (entry: PoolEntry) =>
		!excluded.has(entry.collection.normalize("NFC")) &&
		!excluded.has((entry.record.display_collection ?? "").normalize("NFC"));

	const current = slotFor(now);
	const previous = mod(current - 1, POOL_SLOTS);
	const recent = new Set([current, previous]);
	const randomSlot = () => Math.floor(random() * POOL_SLOTS);
	const slots = n > 1 ? [randomSlot(), previous, current, randomSlot()] : [randomSlot(), previous, current];

	const picked: NZImage[] = [];
	const seen = new Set<string>();
	const take = (entries: PoolEntry[]) => {
		for (const entry of shuffle(entries.filter(allowed), random)) {
			if (picked.length >= n) return;
			const id = `${entry.collection}\u0000${entry.record.id ?? entry.record.large_thumbnail_url}`;
			if (seen.has(id)) continue;
			seen.add(id);
			picked.push(entry.record);
		}
	};

	// One slot at a time, stopping once there are enough: a slot holds up to 24 records, so most
	// calls make one KV read (the account's Free plan allows 100,000 a day).
	for (const slot of new Set(slots)) {
		if (picked.length >= n) break;
		take(await readSlot(pool, slot, !recent.has(slot)));
	}
	return picked;
}
