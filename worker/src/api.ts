import { collectionNames, filteredCollectionWeights } from "./collections.ts";
import { type ApiEnv, type CountSnapshot, createContext, type Logger, type RequestContext, SnapshotCounts } from "./context.ts";
import { newResult } from "./digitalnz.ts";
import { ApiError, NoEligibleCollectionsError } from "./errors.ts";
import { logEvent } from "./log.ts";
import type { NZImage } from "./models.ts";
import { COUNTS_KEY, READ_CACHE_TTL_SECONDS, readPool } from "./pool.ts";
import { fitRecord } from "./sizing.ts";
import { splitNonEmpty } from "./swiftUrl.ts";

const encoder = new TextEncoder();
const knownCollections = new Set(collectionNames().map((name) => name.normalize("NFC")));

async function sha256(value: string): Promise<ArrayBuffer> {
	return crypto.subtle.digest("SHA-256", encoder.encode(value));
}

/**
 * Returns the name of the consumer whose secret matches `presented`, or null. `allowed` is
 * `API_CLIENT_SECRETS` (`name:secret,name:secret`). Every entry is compared, with no early
 * exit, and both sides are hashed first so the comparison is fixed-length and constant-time.
 */
export async function authorizedConsumer(presented: string, allowed: string): Promise<string | null> {
	const presentedDigest = await sha256(presented);
	let matched: string | null = null;
	for (const entry of splitNonEmpty(allowed, ",")) {
		const separator = entry.indexOf(":");
		if (separator < 0 || separator === entry.length - 1) continue;
		const secretDigest = await sha256(entry.slice(separator + 1));
		if (crypto.subtle.timingSafeEqual(presentedDigest, secretDigest)) matched = entry.slice(0, separator);
	}
	return matched;
}

/** Swift `NZImageApi.image`: null where `/image` returns 400. */
export async function image(
	context: RequestContext,
	collection: string | undefined,
	exclude: ReadonlySet<string>,
): Promise<NZImage | null> {
	try {
		const weights = collection === undefined && exclude.size > 0 ? filteredCollectionWeights(exclude) : undefined;
		return await newResult(context, collection, weights);
	} catch (error) {
		if (error instanceof NoEligibleCollectionsError) {
			context.log("No eligible collections remain after applying the exclude filter");
		} else if (error instanceof ApiError) {
			context.log(`A rich error occurred. Kind: ${error.kind}, Data: ${JSON.stringify(error.data)}`);
		} else {
			context.log(`An unexpected error occurred: ${error instanceof Error ? error.message : String(error)}`);
		}
		return null;
	}
}

/** The live path's counts: the pool cron's snapshot, read-only here. */
async function liveCounts(env: ApiEnv): Promise<SnapshotCounts | undefined> {
	if (env.POOL === undefined) return undefined;
	try {
		const snapshot = await env.POOL.get<CountSnapshot>(COUNTS_KEY, { type: "json", cacheTtl: READ_CACHE_TTL_SECONDS });
		return new SnapshotCounts(snapshot);
	} catch {
		return undefined;
	}
}

/** Batch requests are capped: each image is a KV read away, but the response must stay small. */
export const MAX_BATCH = 10;

export interface ImagesOptions {
	collection?: string;
	exclude?: Iterable<string>;
	/** Longest screen side in device pixels, already normalised (see sizing.ts). */
	maxDim?: number;
	n?: number;
}

/**
 * The shared entry for `GET /image`, the RPC `image()` and `images()`. An explicit `collection`
 * wins, ignores `exclude` and always takes the live path. Otherwise up to `n` records come from
 * the pool, and when it has nothing that fits, one record from the live path. Returns [] where
 * `/image` returns 400.
 */
export async function requestImages(
	env: ApiEnv,
	{ collection, exclude = [], maxDim, n = 1 }: ImagesOptions,
	log: Logger = console.log,
): Promise<NZImage[]> {
	const count = Math.min(MAX_BATCH, Math.max(1, Math.floor(n)));
	const excluded = collection === undefined ? new Set(exclude) : new Set<string>();
	const started = Date.now();

	if (collection === undefined && env.POOL !== undefined) {
		const pooled = await readPool(env.POOL, { n: count, exclude: excluded });
		if (pooled.length > 0) {
			logEvent("serve", { source: "pool", requested: count, served: pooled.length, ms: Date.now() - started });
			return pooled.map((record) => fitRecord(record, maxDim));
		}
	}

	const live = await requestImage(env, collection, excluded, log, await liveCounts(env));
	logEvent("serve", {
		source: "live",
		collection: live?.display_collection,
		requested: count,
		served: live === null ? 0 : 1,
		ms: Date.now() - started,
	});
	return live === null ? [] : [fitRecord(live, maxDim)];
}

/**
 * The live path: resolves one record now. An explicit `collection` wins and `exclude` is ignored;
 * `exclude` only filters the random pick.
 */
export async function requestImage(
	env: ApiEnv,
	collection: string | undefined,
	exclude: Iterable<string>,
	log: Logger = console.log,
	counts?: SnapshotCounts,
): Promise<NZImage | null> {
	const excluded = collection === undefined ? new Set(exclude) : new Set<string>();
	const requested = collection === undefined ? "random" : JSON.stringify(collection);

	log(`Requested collection: ${requested}`);
	// Only table names change the pick, and the rest is free text from website visitors.
	const logged = [...excluded].filter((name) => knownCollections.has(name.normalize("NFC"))).sort();
	log(`Excluded collections: ${logged.length === 0 ? "none" : logged.join(", ")}`);

	const context = createContext(env, log, counts);
	const started = Date.now();
	const result = await image(context, collection, excluded);
	logEvent("resolve", {
		source: "live",
		collection: context.picked ?? collection,
		ms: Date.now() - started,
		outcome: result === null ? "failed" : "ok",
		subrequests: context.http.subrequests,
	});
	if (result === null) log(`Failed to get image for collection: ${requested}`);
	return result;
}
