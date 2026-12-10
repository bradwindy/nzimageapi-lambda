import { Http } from "./http.ts";

/** The bindings the API reads. Secrets may be unset in local dev, so all are optional here. */
export interface ApiEnv {
	DIGITALNZ_API_KEY?: string;
	API_CLIENT_SECRETS?: string;
	JP2_CONVERTER_URL?: string;
	CONVERTER_SIGNING_KEY?: string;
	/** The pool of pre-resolved records (see pool.ts). Unset means every request takes the live path. */
	POOL?: KVNamespace;
	/** Converted JP2/TIFF images, served publicly from MEDIA_BASE_URL (see converted.ts). */
	CONVERTED?: R2Bucket;
	MEDIA_BASE_URL?: string;
}

export type Logger = (message: string) => void;

/** Per-collection DigitalNZ result counts, kept between requests so most picks skip the count call. */
export interface CountCache {
	get(collection: string): Promise<number | undefined>;
	put(collection: string, count: number): Promise<void>;
	delete(collection: string): Promise<void>;
}

/** A count and when it was fetched (ms since the epoch). */
export interface CountEntry {
	count: number;
	at: number;
}

export type CountSnapshot = Record<string, CountEntry>;

/** Counts older than this are refetched. */
export const COUNT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * An in-memory CountCache over a snapshot (as stored in KV by the pool cron). Entries older than
 * COUNT_MAX_AGE_MS count as missing. `changes` collects what was put or deleted, for the caller to
 * merge back into the stored snapshot.
 */
export class SnapshotCounts implements CountCache {
	readonly changes: Record<string, CountEntry | null> = {};
	readonly #entries: Map<string, CountEntry>;
	readonly #now: () => number;

	constructor(snapshot: CountSnapshot | null | undefined, now: () => number = Date.now) {
		this.#entries = new Map(Object.entries(snapshot ?? {}));
		this.#now = now;
	}

	async get(collection: string): Promise<number | undefined> {
		const entry: unknown = this.#entries.get(collection);
		// The snapshot comes from KV, so treat any malformed entry as missing.
		if (typeof entry !== "object" || entry === null) return undefined;
		const { count, at } = entry as Partial<CountEntry>;
		if (typeof at !== "number" || !Number.isFinite(at) || this.#now() - at > COUNT_MAX_AGE_MS) return undefined;
		return typeof count === "number" && Number.isInteger(count) && count > 0 ? count : undefined;
	}

	async put(collection: string, count: number): Promise<void> {
		const entry = { count, at: this.#now() };
		this.#entries.set(collection, entry);
		this.changes[collection] = entry;
	}

	async delete(collection: string): Promise<void> {
		this.#entries.delete(collection);
		this.changes[collection] = null;
	}
}

/** `snapshot` with `changes` applied (null deletes). Returns a new object. */
export function mergeCounts(snapshot: CountSnapshot, changes: Record<string, CountEntry | null>): CountSnapshot {
	const merged: CountSnapshot = { ...snapshot };
	for (const [collection, entry] of Object.entries(changes)) {
		if (entry === null) delete merged[collection];
		else merged[collection] = entry;
	}
	return merged;
}

/** Per-invocation state: one `Http` (and so one subrequest budget) per API request. */
export interface RequestContext {
	http: Http;
	env: ApiEnv;
	log: Logger;
	/** Unset means every pick asks DigitalNZ for the count. */
	counts?: CountCache;
	/** The collection `newResult` picked, for the timing log. */
	picked?: string;
}

export function createContext(env: ApiEnv, log: Logger = console.log, counts?: CountCache): RequestContext {
	return { http: new Http(), env, log, counts };
}
