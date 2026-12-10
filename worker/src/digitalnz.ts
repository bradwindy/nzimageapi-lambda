import { collectionWeights, weightedRandomPick } from "./collections.ts";
import type { RequestContext } from "./context.ts";
import { ApiError } from "./errors.ts";
import {
	checkHasTitleAndLargeImage,
	checkResponseNonNull,
	checkSearchNonNull,
	decodeRecord,
	decodeRecordsPage,
	decodeRecordsResponse,
	type NZImage,
} from "./models.ts";
import { getLargerImage } from "./urlProcessor.ts";

const ENDPOINT = "https://api.digitalnz.org/records.json";
/**
 * Records per page. Small pages keep the JSON the Worker parses (its main CPU cost) small, and the
 * random record is still uniform: a random page, then a random record on it.
 */
export const RESULTS_PER_PAGE = 20;
/** DigitalNZ rejects `page` above this regardless of how many results exist. */
const MAX_PAGE = 50_000;

/** Ceiling division, so a collection smaller than one page still has one page. */
export function pageCount(resultCount: number, perPage: number): number {
	if (perPage <= 0 || resultCount <= 0) return 0;
	return Math.floor((resultCount + perPage - 1) / perPage);
}

function randomInt(min: number, max: number): number {
	return min + Math.floor(Math.random() * (max - min + 1));
}

/**
 * Swift `DigitalNZAPIDataSource.newResult`. DigitalNZ has no random sort, so: count the
 * collection's images (`per_page=0`), fetch a random page, pick a random record on it.
 */
export async function newResult(
	context: RequestContext,
	collection: string | undefined,
	weights: ReadonlyMap<string, number> = collectionWeights(),
): Promise<NZImage> {
	const chosenCollection = collection ?? weightedRandomPick(weights);
	context.picked = chosenCollection;
	const request = (page: number, perPage: number) =>
		context.http.getJSON(ENDPOINT, {
			apiKey: context.env.DIGITALNZ_API_KEY,
			parameters: {
				page,
				per_page: perPage,
				"and[category][]": "Images",
				"and[primary_collection][]": chosenCollection,
			},
		});

	const counts = context.counts;
	const cachedCount = counts === undefined ? undefined : await counts.get(chosenCollection);
	let resultCount: number;
	if (cachedCount !== undefined) {
		context.log(`Using cached result count ${cachedCount} for collection: ${JSON.stringify(chosenCollection)}`);
		resultCount = cachedCount;
	} else {
		context.log(`Making initial request for collection: ${JSON.stringify(chosenCollection)}`);
		const initial = checkSearchNonNull(checkResponseNonNull(decodeRecordsResponse(await request(1, 0))));
		context.log(`Got initial response, result count ${initial.result_count}`);
		resultCount = initial.result_count;
		if (counts !== undefined && resultCount > 0) await counts.put(chosenCollection, resultCount);
	}

	// A cached count can be stale (the collection shrank). The page response carries the real
	// count, so an empty page from a cached count retries once with that count.
	let results: unknown[] = [];
	for (let attempt = 0; attempt < 2; attempt++) {
		// Bigger pages for a collection too big to reach within MAX_PAGE pages of 20 (DigitalNZ allows 100).
		const perPage = Math.min(100, Math.max(RESULTS_PER_PAGE, Math.ceil(resultCount / MAX_PAGE)));
		const pages = Math.min(pageCount(resultCount, perPage), MAX_PAGE);
		if (pages <= 0) throw new ApiError("noResults", { collection: chosenCollection, result_count: String(resultCount) });

		const page = randomInt(1, pages);
		context.log(`Making second request. pageNumber: ${page}, resultsPerPage: ${perPage}, collection: ${JSON.stringify(chosenCollection)}`);
		let response: unknown;
		try {
			response = await request(page, perPage);
		} catch (error) {
			// A page past the end of a shrunk collection may come back as an error, not an empty
			// page. With a cached count, refetch the real count and try once more.
			// Only an error status: a timeout or a spent subrequest budget would just fail again.
			const outOfRange = error instanceof ApiError && error.kind === "non200StatusCode";
			if (attempt > 0 || cachedCount === undefined || !outOfRange) throw error;
			context.log(`Page ${page} failed with a cached count, refetching the count`);
			const fresh = checkSearchNonNull(checkResponseNonNull(decodeRecordsResponse(await request(1, 0)))).result_count;
			resultCount = fresh;
			if (fresh > 0) await counts?.put(chosenCollection, fresh);
			else await counts?.delete(chosenCollection);
			continue;
		}
		const secondary = checkSearchNonNull(checkResponseNonNull(decodeRecordsPage(response)));
		context.log(`Got second response, result count ${secondary.result_count}`);
		results = secondary.results;
		if (results.length > 0) break;

		const freshCount = secondary.result_count;
		if (attempt > 0 || cachedCount === undefined || freshCount === resultCount) {
			throw new ApiError("noResults", { collection: chosenCollection, page: String(page) });
		}
		context.log(`Cached count ${resultCount} was stale, retrying with ${freshCount}`);
		resultCount = freshCount;
		if (freshCount > 0) await counts?.put(chosenCollection, freshCount);
		else await counts?.delete(chosenCollection);
	}

	// The last page is usually short, so pick within the page actually returned.
	const index = randomInt(0, results.length - 1);
	const chosen = checkHasTitleAndLargeImage(decodeRecord(results[index], `$.search.results[${index}]`));
	return getLargerImage(chosen, context);
}
