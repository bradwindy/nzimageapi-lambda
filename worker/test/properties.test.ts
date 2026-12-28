// Invariants that past bugs broke, checked over generated inputs with fast-check.

import * as fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { collectionImageCounts, collectionWeights, filteredCollectionWeights, weightedRandomPick } from "../src/collections.ts";
import { pageCount } from "../src/digitalnz.ts";
import { MAX_MAX_DIM, MAX_DIM_STEP, MIN_MAX_DIM, normaliseMaxDim } from "../src/sizing.ts";

const names = Object.keys(collectionImageCounts);

describe("collection weights", () => {
	it("sum to 1 for every non-empty subset (hand-set fractions once summed to 0.837)", async () => {
		await fc.assert(
			fc.property(fc.subarray(names, { minLength: 0, maxLength: names.length - 1 }), (excluded) => {
				const weights = filteredCollectionWeights(excluded);
				const sum = [...weights.values()].reduce((a, b) => a + b, 0);
				expect(sum).toBeCloseTo(1, 9);
				for (const name of excluded) expect(weights.has(name)).toBe(false);
			}),
		);
		expect([...collectionWeights().values()].reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
	});

	it("never pick an excluded collection, whatever Math.random returns", async () => {
		await fc.assert(
			fc.property(
				fc.subarray(names, { minLength: 1, maxLength: names.length - 1 }),
				fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }),
				(excluded, random) => {
					const spy = vi.spyOn(Math, "random").mockReturnValue(random);
					try {
						expect(excluded).not.toContain(weightedRandomPick(filteredCollectionWeights(excluded)));
					} finally {
						spy.mockRestore();
					}
				},
			),
		);
	});
});

describe("pageCount", () => {
	it("is the smallest page count that holds every result", async () => {
		await fc.assert(
			fc.property(fc.integer({ min: 1, max: 10_000_000 }), fc.integer({ min: 1, max: 500 }), (results, perPage) => {
				const pages = pageCount(results, perPage);
				expect(pages * perPage).toBeGreaterThanOrEqual(results);
				expect((pages - 1) * perPage).toBeLessThan(results);
			}),
		);
	});
});

describe("normaliseMaxDim", () => {
	it("always gives a clamped multiple of the step, never smaller than asked unless clamped", async () => {
		await fc.assert(
			fc.property(fc.double({ min: 0.001, max: 100_000, noNaN: true }), (value) => {
				const dim = normaliseMaxDim(value) as number;
				expect(dim % MAX_DIM_STEP).toBe(0);
				expect(dim).toBeGreaterThanOrEqual(MIN_MAX_DIM);
				expect(dim).toBeLessThanOrEqual(MAX_MAX_DIM);
				if (value <= MAX_MAX_DIM) expect(dim).toBeGreaterThanOrEqual(value);
			}),
		);
	});
});
