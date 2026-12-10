import { env } from "cloudflare:workers";
import { http, HttpResponse } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createContext } from "../src/context.ts";
import { REFRESH_AFTER_MS, convertedKey, isConverterURL, storeConverted } from "../src/converted.ts";
import { resolveForPool } from "../src/pool.ts";
import { signedConverterURL } from "../src/urlProcessor.ts";
import { DIGITALNZ_ENDPOINT, TEST_ENV } from "./helpers.ts";
import { network } from "./network.ts";

const MEDIA = "https://media.example.com";
const storageEnv = { ...TEST_ENV, CONVERTED: env.CONVERTED, MEDIA_BASE_URL: MEDIA };
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

afterEach(async () => {
	const { objects } = await env.CONVERTED.list();
	await Promise.all(objects.map((object) => env.CONVERTED.delete(object.key)));
});

describe("isConverterURL", () => {
	it("matches URLs under the converter's base, with or without its trailing slash", () => {
		expect(isConverterURL("https://converter.example.com/?url=x&sig=y", "https://converter.example.com")).toBe(true);
		expect(isConverterURL("https://converter.example.com/?url=x", "https://converter.example.com/")).toBe(true);
		expect(isConverterURL("https://converter.example.com.evil/?url=x", "https://converter.example.com")).toBe(false);
		expect(isConverterURL("https://converter.example.com/?url=x", undefined)).toBe(false);
	});
});

describe("storeConverted", () => {
	const url = "https://converter.example.com/?url=abc&sig=123";

	it("stores the JPEG once and returns its public URL", async () => {
		let calls = 0;
		network.use(
			http.get("https://converter.example.com/", () => {
				calls++;
				return new HttpResponse(jpeg, { headers: { "content-type": "image/jpeg" } });
			}),
		);
		const context = createContext(storageEnv, () => {});
		const stored = await storeConverted(url, context);
		expect(stored).toBe(`${MEDIA}/${await convertedKey(url)}`);
		const object = await env.CONVERTED.get(await convertedKey(url));
		expect(new Uint8Array(await object!.arrayBuffer())).toEqual(jpeg);
		expect(object?.httpMetadata?.contentType).toBe("image/jpeg");

		expect(await storeConverted(url, createContext(storageEnv, () => {}))).toBe(stored);
		expect(calls).toBe(1);
	});

	it("returns null when the converter fails or returns something else", async () => {
		network.use(http.get("https://converter.example.com/", () => new HttpResponse("throttled", { status: 429 })));
		expect(await storeConverted(url, createContext(storageEnv, () => {}))).toBeNull();
		network.resetHandlers();
		network.use(http.get("https://converter.example.com/", () => HttpResponse.json({ error: "x" })));
		expect(await storeConverted(url, createContext(storageEnv, () => {}))).toBeNull();
	});

	it("rewrites an old copy from R2 before reusing it, so the 5-day expiry restarts", async () => {
		let calls = 0;
		network.use(
			http.get("https://converter.example.com/", () => {
				calls++;
				return new HttpResponse(jpeg, { headers: { "content-type": "image/jpeg" } });
			}),
		);
		await storeConverted(url, createContext(storageEnv, () => {}));
		const key = await convertedKey(url);
		const before = (await env.CONVERTED.head(key))!.uploaded.getTime();

		const realNow = Date.now();
		vi.spyOn(Date, "now").mockReturnValue(before + REFRESH_AFTER_MS + 1);
		await new Promise((resolve) => setTimeout(resolve, 5)); // so R2's own upload time moves on
		expect(await storeConverted(url, createContext(storageEnv, () => {}))).toBe(`${MEDIA}/${key}`);
		vi.restoreAllMocks();

		const after = await env.CONVERTED.get(key);
		expect(after!.uploaded.getTime()).toBeGreaterThan(before);
		expect(after!.uploaded.getTime()).toBeGreaterThanOrEqual(realNow);
		expect(new Uint8Array(await after!.arrayBuffer())).toEqual(jpeg);
		expect(after!.httpMetadata?.contentType).toBe("image/jpeg");
		expect(calls).toBe(1); // the converter was not run again
	});

	it("does not store a body over the size cap that has no content-length", async () => {
		network.use(
			http.get("https://converter.example.com/", () => {
				const chunk = new Uint8Array(1024 * 1024);
				let sent = 0;
				const body = new ReadableStream<Uint8Array>({
					pull(controller) {
						if (sent++ >= 30) controller.close();
						else controller.enqueue(chunk);
					},
				});
				return new HttpResponse(body, { headers: { "content-type": "image/jpeg" } });
			}),
		);
		expect(await storeConverted(url, createContext(storageEnv, () => {}))).toBeNull();
		expect(await env.CONVERTED.head(await convertedKey(url))).toBeNull();
	});

	it("returns null without storage configured", async () => {
		expect(await storeConverted(url, createContext(TEST_ENV, () => {}))).toBeNull();
	});
});

describe("resolveForPool with a converter-routed record", () => {
	it("stores the conversion on a converting run, and never probes the converter otherwise", async () => {
		const source = "https://ndhadeliver.natlib.govt.nz/x.jp2";
		const converterURL = (await signedConverterURL(source, TEST_ENV)) as string;
		let conversions = 0;
		network.use(
			http.get(DIGITALNZ_ENDPOINT, ({ request }) => {
				const perPage = new URL(request.url).searchParams.get("per_page");
				const record = { id: 1, title: "t", large_thumbnail_url: converterURL, display_collection: "Plain" };
				return HttpResponse.json({ search: { result_count: 1, results: perPage === "0" ? [] : [record] } });
			}),
			http.get("https://converter.example.com/", () => {
				conversions++;
				return new HttpResponse(jpeg, { headers: { "content-type": "image/jpeg" } });
			}),
		);

		const skipped = await resolveForPool(storageEnv, { counts: {}, convert: false });
		expect(skipped.entry?.record.large_thumbnail_url).toBe(converterURL);
		expect(conversions).toBe(0);

		const converted = await resolveForPool(storageEnv, { counts: {}, convert: true });
		expect(converted.entry?.record.large_thumbnail_url).toBe(`${MEDIA}/${await convertedKey(converterURL)}`);
		expect(conversions).toBe(1);
	});
});
