import type { RequestContext } from "./context.ts";

/** The converter caps its output well below this; anything bigger is not stored. */
const MAX_CONVERTED_BYTES = 25 * 1024 * 1024;
/** The converter's own function timeout is 180 s. */
const CONVERT_TIMEOUT_MS = 170_000;

/** Copies older than this are rewritten before reuse (see storeConverted). */
export const REFRESH_AFTER_MS = 2 * 24 * 60 * 60 * 1000;

const encoder = new TextEncoder();

/** Whether `url` is one of this API's signed converter URLs. */
export function isConverterURL(url: string, converterBase: string | undefined): boolean {
	if (!converterBase) return false;
	const base = converterBase.endsWith("/") ? converterBase : `${converterBase}/`;
	return url.startsWith(base);
}

/** The R2 key for a converter URL: stable, so a record converted twice is stored once. */
export async function convertedKey(url: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(url)));
	const hex = Array.from(digest.slice(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
	return `c/${hex}.jpg`;
}

/**
 * Runs the converter once for `url` and keeps the JPEG in R2, so viewers get it from
 * `MEDIA_BASE_URL` instead of waiting on Lambda. Returns the public URL, or null when storage is
 * not configured or the conversion fails (the caller then keeps the converter URL).
 */
export async function storeConverted(url: string, context: RequestContext): Promise<string | null> {
	const { CONVERTED: bucket, MEDIA_BASE_URL: base } = context.env;
	if (bucket === undefined || !base) return null;

	const key = await convertedKey(url);
	const publicURL = `${base.endsWith("/") ? base.slice(0, -1) : base}/${key}`;
	// The bucket deletes objects 5 days after upload. A pool slot can serve a URL for up to
	// SLOT_TTL (2 days), so an older copy is rewritten (from R2, not the converter) to restart its age.
	const existing = await bucket.head(key);
	if (existing !== null) {
		if (Date.now() - existing.uploaded.getTime() < REFRESH_AFTER_MS) return publicURL;
		const old = await bucket.get(key);
		if (old !== null) {
			await bucket.put(key, await old.arrayBuffer(), { httpMetadata: old.httpMetadata });
			return publicURL;
		}
	}

	const fetched = await context.http.fetchBytes(url, { timeoutMs: CONVERT_TIMEOUT_MS, maxBytes: MAX_CONVERTED_BYTES });
	if (fetched === null) return null;
	if (!(fetched.contentType ?? "").toLowerCase().startsWith("image/jpeg")) return null;

	await bucket.put(key, fetched.body, {
		httpMetadata: { contentType: "image/jpeg", cacheControl: "public, max-age=86400" },
	});
	return publicURL;
}
