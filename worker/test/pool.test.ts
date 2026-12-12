import { env } from "cloudflare:workers";
import { http, HttpResponse } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requestImages } from "../src/api.ts";
import { COUNT_MAX_AGE_MS, SnapshotCounts, mergeCounts } from "../src/context.ts";
import { newResult } from "../src/digitalnz.ts";
import {
	COUNTS_KEY,
	FILL_INTERVAL_MS,
	POOL_SLOTS,
	type PoolEntry,
	RESOLVES_PER_FILL,
	RESOLVE_CONCURRENCY,
	type ResolveArgs,
	type ResolveResult,
	fillPool,
	readPool,
	resolveForPool,
	slotFor,
	slotKey,
} from "../src/pool.ts";
import { DIGITALNZ_ENDPOINT, TEST_ENV, digitalNZ, makeRecord, testContext } from "./helpers.ts";
import { network } from "./network.ts";

async function clearPool() {
	const { keys } = await env.POOL.list();
	await Promise.all(keys.map((key) => env.POOL.delete(key.name)));
}

const entry = (id: number, collection = "Canterbury Museum"): PoolEntry => ({
	record: makeRecord({ id, display_collection: collection, large_thumbnail_url: `https://example.com/${id}.jpg` }),
	collection,
});

afterEach(async () => {
	vi.restoreAllMocks();
	await clearPool();
});

describe("slotFor", () => {
	it("moves one slot per run and wraps after POOL_SLOTS runs", () => {
		const t = 1_000 * FILL_INTERVAL_MS;
		expect(slotFor(t + FILL_INTERVAL_MS)).toBe((slotFor(t) + 1) % POOL_SLOTS);
		expect(slotFor(t + POOL_SLOTS * FILL_INTERVAL_MS)).toBe(slotFor(t));
		expect(slotFor(t + FILL_INTERVAL_MS - 1)).toBe(slotFor(t));
	});
});

describe("fillPool", () => {
	const time = 5_000 * FILL_INTERVAL_MS + 1234;

	it("stores every resolved record in the run's slot and skips failures and duplicates", async () => {
		let call = 0;
		const resolveOne = async (): Promise<ResolveResult> => {
			call++;
			if (call === 1) throw new Error("rpc failed");
			if (call === 2) return { entry: null, countChanges: {} };
			if (call === 3) return { entry: entry(3), countChanges: {} };
			return { entry: entry(call), countChanges: {} };
		};

		const stored = await fillPool(env.POOL, time, resolveOne);

		expect(stored).toBe(RESOLVES_PER_FILL - 2);
		const slot = await env.POOL.get<PoolEntry[]>(slotKey(slotFor(time)), "json");
		expect(slot?.map((e) => e.record.id).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual(
			Array.from({ length: RESOLVES_PER_FILL - 2 }, (_, i) => i + 3),
		);
	});

	it("drops a record resolved twice in one run", async () => {
		await fillPool(env.POOL, time, async () => ({ entry: entry(7), countChanges: {} }));
		expect(await env.POOL.get<PoolEntry[]>(slotKey(slotFor(time)), "json")).toHaveLength(1);
	});

	it("writes nothing when no resolve succeeds", async () => {
		await fillPool(env.POOL, time, async () => ({ entry: null, countChanges: {} }));
		expect(await env.POOL.get(slotKey(slotFor(time)))).toBeNull();
	});

	it("passes the stored counts to each resolve and saves new ones when there were none", async () => {
		const seen: ResolveArgs[] = [];
		await fillPool(env.POOL, time, async (args) => {
			seen.push(args);
			return { entry: null, countChanges: { TAPUHI: { count: 42, at: 1 } } };
		});
		expect(seen.every((args) => Object.keys(args.counts).length === 0)).toBe(true);
		expect(await env.POOL.get(COUNTS_KEY, "json")).toEqual({ TAPUHI: { count: 42, at: 1 } });

		await fillPool(env.POOL, time + FILL_INTERVAL_MS, async (args) => {
			seen.push(args);
			return { entry: null, countChanges: {} };
		});
		expect(seen.at(-1)?.counts).toEqual({ TAPUHI: { count: 42, at: 1 } });
	});

	it("asks for conversions on only some runs", async () => {
		const converts: boolean[] = [];
		for (let run = 0; run < 8; run++) {
			await fillPool(env.POOL, time + run * FILL_INTERVAL_MS, async (args) => {
				converts.push(args.convert);
				return { entry: null, countChanges: {} };
			});
		}
		// Every 2nd 10-minute run converts, and only one resolve in it: at most 72 conversions a day.
		expect(converts).toHaveLength(8 * RESOLVES_PER_FILL);
		expect(converts.filter(Boolean)).toHaveLength(4);
		for (const run of [0, 2, 4, 6]) expect(converts[run * RESOLVES_PER_FILL]).toBe(true);
	});
});

describe("a day of pool fills", () => {
	const DAY_MS = 24 * 60 * 60 * 1000;
	const dayStart = 20_000 * DAY_MS;

	it("stays inside the KV write, conversion and service-binding budgets", async () => {
		// Counts every KV write the cron makes over one UTC day, with a resolver that always
		// succeeds and always reports a new count. (A dropped stale count is written at once, as
		// before this change, so a day with many of those writes more.)
		const writes: string[] = [];
		const pool = {
			get: (...args: Parameters<KVNamespace["get"]>) => env.POOL.get(...args),
			put: (key: string, ...rest: unknown[]) => {
				writes.push(key);
				return env.POOL.put(key, ...(rest as [string]));
			},
		} as unknown as KVNamespace;
		let resolves = 0;
		let conversions = 0;
		let maxCallsPerRun = 0;
		let inFlight = 0;
		let maxInFlight = 0;
		for (let time = dayStart; time < dayStart + DAY_MS; time += FILL_INTERVAL_MS) {
			let calls = 0;
			await fillPool(pool, time, async (args) => {
				calls++;
				resolves++;
				const id = resolves;
				if (args.convert) conversions++;
				inFlight++;
				maxInFlight = Math.max(maxInFlight, inFlight);
				await new Promise((resolve) => setTimeout(resolve, 0));
				inFlight--;
				return { entry: entry(id), countChanges: { TAPUHI: { count: id, at: time } } };
			});
			maxCallsPerRun = Math.max(maxCallsPerRun, calls);
		}

		const slotWrites = writes.filter((key) => key !== COUNTS_KEY);
		const countWrites = writes.filter((key) => key === COUNTS_KEY);
		// 144 slot writes a day (was 288) and the counts key at most every 30 minutes.
		expect(slotWrites).toHaveLength(144);
		// dayStart is a multiple of 3 runs, so the first run's write (empty snapshot) is also a
		// scheduled one: exactly one write per 30 minutes.
		expect(countWrites).toHaveLength(48);
		// Unchanged from the 5-minute schedule: 3,456 records a day, 72 conversions a day,
		// and the pool holds 12 hours of runs.
		expect(resolves).toBe(3_456);
		expect(conversions).toBe(72);
		expect(POOL_SLOTS * FILL_INTERVAL_MS).toBe(12 * 60 * 60 * 1000);
		// Cloudflare allows 32 Worker invocations per request: the cron itself plus 31 RPC calls.
		expect(maxCallsPerRun).toBeLessThanOrEqual(31);
		// No bigger bursts against DigitalNZ and the sources than the 12 a 5-minute run sent.
		expect(maxInFlight).toBe(RESOLVE_CONCURRENCY);
		expect(RESOLVE_CONCURRENCY).toBe(12);
	}, 30_000);
});

describe("readPool", () => {
	const now = 7_000 * FILL_INTERVAL_MS;
	const latest = (slotFor(now) - 1 + POOL_SLOTS) % POOL_SLOTS;

	it("returns [] from an empty pool", async () => {
		expect(await readPool(env.POOL, { n: 3, exclude: new Set(), now })).toEqual([]);
	});

	it("falls back to the latest slot when the random one is empty", async () => {
		await env.POOL.put(slotKey(latest), JSON.stringify([entry(1)]));
		const random = () => (latest === 0 ? 0.5 : 0); // anything but the latest slot
		expect(await readPool(env.POOL, { n: 1, exclude: new Set(), now, random })).toEqual([entry(1).record]);
	});

	it("finds the slot the cron filled earlier in the current 10 minutes", async () => {
		// Live on 2026-12-10 (5-minute schedule): the 03:05 run wrote its slot, and a read at 03:07
		// must find it. Now that is the 03:00 run and a read at 03:02.
		const runStart = 7_000 * FILL_INTERVAL_MS;
		await fillPool(env.POOL, runStart, async () => ({ entry: entry(5), countChanges: {} }));
		const random = () => (slotFor(runStart) === 0 ? 0.5 : 0); // the random slot misses
		const readAt = runStart + 2 * 60 * 1000;
		expect(await readPool(env.POOL, { n: 1, exclude: new Set(), now: readAt, random })).toEqual([entry(5).record]);
	});

	it("still finds the previous run's slot before this run has written", async () => {
		const runStart = 7_000 * FILL_INTERVAL_MS;
		await fillPool(env.POOL, runStart - FILL_INTERVAL_MS, async () => ({ entry: entry(6), countChanges: {} }));
		const random = () => 0.5;
		expect(await readPool(env.POOL, { n: 1, exclude: new Set(), now: runStart + 1000, random })).toEqual([
			entry(6).record,
		]);
	});

	it("never returns a record from an excluded collection", async () => {
		await env.POOL.put(slotKey(latest), JSON.stringify([entry(1, "TAPUHI"), entry(2, "Canterbury Museum")]));
		for (let i = 0; i < 10; i++) {
			const picked = await readPool(env.POOL, { n: 5, exclude: new Set(["TAPUHI"]), now });
			expect(picked.map((r) => r.id)).toEqual([2]);
		}
	});

	it("returns up to n distinct records for a batch", async () => {
		await env.POOL.put(slotKey(latest), JSON.stringify([1, 2, 3, 4, 5, 6].map((id) => entry(id))));
		const picked = await readPool(env.POOL, { n: 4, exclude: new Set(), now });
		expect(picked).toHaveLength(4);
		expect(new Set(picked.map((r) => r.id)).size).toBe(4);
	});

	it("ignores malformed slot contents", async () => {
		await env.POOL.put(slotKey(latest), JSON.stringify([{ record: {} }, "x", entry(9)]));
		expect((await readPool(env.POOL, { n: 3, exclude: new Set(), now })).map((r) => r.id)).toEqual([9]);
	});
});

describe("requestImages", () => {
	it("serves from the pool without calling DigitalNZ", async () => {
		const latest = (slotFor(Date.now()) - 1 + POOL_SLOTS) % POOL_SLOTS;
		await env.POOL.put(slotKey(latest), JSON.stringify([entry(1), entry(2)]));
		// Any DigitalNZ call fails the test, as no handler is set.
		const images = await requestImages({ ...TEST_ENV, POOL: env.POOL }, { n: 2 }, () => {});
		expect(images.map((r) => r.id).sort()).toEqual([1, 2]);
	});

	it("falls back to one live record when the pool has nothing that fits", async () => {
		network.use(digitalNZ(1, [{ id: 5, title: "t", large_thumbnail_url: "https://example.com/5.jpg", display_collection: "X" }]));
		const images = await requestImages({ ...TEST_ENV, POOL: env.POOL }, { n: 5 }, () => {});
		expect(images.map((r) => r.id)).toEqual([5]);
	});

	it("takes the live path for an explicit collection even when the pool is full", async () => {
		const latest = (slotFor(Date.now()) - 1 + POOL_SLOTS) % POOL_SLOTS;
		await env.POOL.put(slotKey(latest), JSON.stringify([entry(1)]));
		network.use(digitalNZ(1, [{ id: 8, title: "t", large_thumbnail_url: "https://example.com/8.jpg", display_collection: "Y" }]));
		const images = await requestImages({ ...TEST_ENV, POOL: env.POOL }, { collection: "Y" }, () => {});
		expect(images.map((r) => r.id)).toEqual([8]);
	});

	it("fits pool records to the size hint", async () => {
		const latest = (slotFor(Date.now()) - 1 + POOL_SLOTS) % POOL_SLOTS;
		const url = "https://iiif.ehive.com/iiif/2/a%2fb.tif/full/full/0/default.jpg";
		await env.POOL.put(
			slotKey(latest),
			JSON.stringify([{ record: makeRecord({ id: 1, large_thumbnail_url: url }), collection: "Te Hikoi Museum" }]),
		);
		const [image] = await requestImages({ ...TEST_ENV, POOL: env.POOL }, { maxDim: 2048 }, () => {});
		expect(image?.large_thumbnail_url).toBe("https://iiif.ehive.com/iiif/2/a%2fb.tif/full/!2048,2048/0/default.jpg");
	});
});

describe("resolveForPool", () => {
	const record = {
		id: 11,
		title: "t",
		large_thumbnail_url: "https://images.example.com/11.jpg",
		display_collection: "Some Place",
	};

	it("keeps a record whose image answers, with the collection it was picked from", async () => {
		network.use(digitalNZ(1, [record]), http.get("https://images.example.com/11.jpg", () => new HttpResponse("x", { status: 206 })));
		const { entry: resolved } = await resolveForPool(TEST_ENV, { counts: {}, convert: false });
		expect(resolved?.record.id).toBe(11);
		expect(typeof resolved?.collection).toBe("string");
	});

	it("keeps every resolved record without fetching its image, so weights hold", async () => {
		const imageRequests: string[] = [];
		network.use(
			digitalNZ(1, [record]),
			http.get("https://images.example.com/11.jpg", ({ request }) => {
				imageRequests.push(request.url);
				return new HttpResponse(null, { status: 404 });
			}),
		);
		expect((await resolveForPool(TEST_ENV, { counts: {}, convert: false })).entry?.record.id).toBe(record.id);
		expect(imageRequests).toEqual([]);
	});

	it("reports the counts it fetched, and skips the count call when given one", async () => {
		const pages: string[] = [];
		network.use(
			http.get(DIGITALNZ_ENDPOINT, ({ request }) => {
				const perPage = new URL(request.url).searchParams.get("per_page") ?? "";
				pages.push(perPage);
				return HttpResponse.json({ search: { result_count: 3, results: perPage === "0" ? [] : [record] } });
			}),
			http.get("https://images.example.com/11.jpg", () => new HttpResponse("x", { status: 200 })),
		);
		vi.spyOn(Math, "random").mockReturnValue(0); // always the first collection in the table
		const first = await resolveForPool(TEST_ENV, { counts: {}, convert: false });
		const [collection, change] = Object.entries(first.countChanges)[0] ?? [];
		expect(change?.count).toBe(3);
		expect(pages).toEqual(["0", "20"]);

		pages.length = 0;
		await resolveForPool(TEST_ENV, { counts: { [collection as string]: { count: 3, at: Date.now() } }, convert: false });
		expect(pages).toEqual(["20"]);
	});
});

describe("count snapshots", () => {
	it("treats an entry older than a day as missing", async () => {
		const now = 10 * COUNT_MAX_AGE_MS;
		const counts = new SnapshotCounts(
			{ fresh: { count: 5, at: now - 1000 }, stale: { count: 5, at: now - COUNT_MAX_AGE_MS - 1 } },
			() => now,
		);
		expect(await counts.get("fresh")).toBe(5);
		expect(await counts.get("stale")).toBeUndefined();
	});

	it("retries once with the real count when a stale cached count lands past the end", async () => {
		const record = { id: 12, title: "t", large_thumbnail_url: "https://images.example.com/12.jpg", display_collection: "Some Place" };
		const pages: string[] = [];
		network.use(
			http.get(DIGITALNZ_ENDPOINT, ({ request }) => {
				const page = Number(new URL(request.url).searchParams.get("page"));
				pages.push(String(page));
				// The collection shrank from 500 records to 30 (pages 1 and 2 of 20).
				return HttpResponse.json({ search: { result_count: 30, results: page <= 2 ? [record] : [] } });
			}),
		);
		vi.spyOn(Math, "random").mockReturnValue(0.99); // the last page each time
		const counts = new SnapshotCounts({ Shrunk: { count: 500, at: Date.now() } });
		const result = await newResult({ ...testContext(), counts }, "Shrunk");
		expect(result.id).toBe(record.id);
		expect(pages).toEqual(["25", "2"]);
		expect(counts.changes.Shrunk?.count).toBe(30);
	});

	it("refetches the count when a stale cached count's page comes back as an error", async () => {
		const record = { id: 13, title: "t", large_thumbnail_url: "https://images.example.com/13.jpg", display_collection: "Some Place" };
		const asked: string[] = [];
		network.use(
			http.get(DIGITALNZ_ENDPOINT, ({ request }) => {
				const params = new URL(request.url).searchParams;
				const page = Number(params.get("page"));
				asked.push(`${params.get("per_page")}:${page}`);
				if (params.get("per_page") === "0") return HttpResponse.json({ search: { result_count: 30, results: [] } });
				if (page > 2) return new HttpResponse("out of range", { status: 500 });
				return HttpResponse.json({ search: { result_count: 30, results: [record] } });
			}),
		);
		vi.spyOn(Math, "random").mockReturnValue(0.99);
		const counts = new SnapshotCounts({ Shrunk: { count: 500, at: Date.now() } });
		expect((await newResult({ ...testContext(), counts }, "Shrunk")).id).toBe(13);
		expect(asked).toEqual(["20:25", "0:1", "20:2"]);
		expect(counts.changes.Shrunk?.count).toBe(30);
	});

	it("drops a cached count for a collection that is now empty", async () => {
		network.use(digitalNZ(0, []));
		const counts = new SnapshotCounts({ "Gone Collection": { count: 500, at: Date.now() } });
		await expect(newResult({ ...testContext(), counts }, "Gone Collection")).rejects.toMatchObject({ kind: "noResults" });
		expect(counts.changes).toEqual({ "Gone Collection": null });
	});

	it("treats a malformed snapshot entry as missing", async () => {
		const counts = new SnapshotCounts({ bad: null, worse: "x" } as never);
		expect(await counts.get("bad")).toBeUndefined();
		expect(await counts.get("worse")).toBeUndefined();
	});

	it("merges changes into a snapshot", () => {
		expect(mergeCounts({ a: { count: 1, at: 1 }, b: { count: 2, at: 1 } }, { a: null, c: { count: 3, at: 2 } })).toEqual({
			b: { count: 2, at: 1 },
			c: { count: 3, at: 2 },
		});
	});
});
