import type { NZImage } from "./models.ts";

/** Size hints are clamped to this range and rounded up to a step, so URLs stay cache-friendly. */
export const MIN_MAX_DIM = 1024;
export const MAX_MAX_DIM = 4096;
export const MAX_DIM_STEP = 512;

/**
 * The client's longest screen side in device pixels, made safe to put in a URL: a whole number
 * from MIN_MAX_DIM to MAX_MAX_DIM, rounded up to MAX_DIM_STEP. Anything that isn't a positive
 * finite number means "no hint" (undefined), so the full-size URL is served as before.
 */
export function normaliseMaxDim(value: unknown): number | undefined {
	const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
	if (typeof number !== "number" || !Number.isFinite(number) || number <= 0) return undefined;
	const stepped = Math.ceil(number / MAX_DIM_STEP) * MAX_DIM_STEP;
	return Math.min(MAX_MAX_DIM, Math.max(MIN_MAX_DIM, stepped));
}

const EHIVE_FULL = /^(https:\/\/iiif\.ehive\.com\/iiif\/2\/[^/?#]+)\/full\/(?:full|max)\/0\/default\.jpg$/;
const CLOUDIMG = /^https:\/\/[a-z0-9]+\.cloudimg\.io\/v7\//;

/**
 * Rewrites an image URL to ask its host for an image no bigger than `maxDim` on its longest side,
 * where the host can resize without upscaling. Only hosts checked against the live service:
 *
 * - eHive IIIF (Image API 2): `full/!d,d`. Its masters are large TIFFs, so the native size is
 *   almost always above any screen. (Kura's IIIF is not rewritten: its masters are ~1,600 px and
 *   its server upscales `!d,d`, which would only add bytes.)
 * - cloudimg (Auckland Museum): `w`, `h` and `func=bound`, which never enlarges.
 *
 * Every other URL is returned unchanged. Left out on purpose after live checks: Te Papa's `/full`
 * media (resizing it through images.weserv.nl returned nothing) and the converter, which already
 * caps its output at 4,000 px. A weserv proxy for other hosts would put a third party in the
 * image path, so it is not used.
 */
export function fitImageURL(url: string, maxDim: number | undefined): string {
	if (maxDim === undefined) return url;

	const ehive = EHIVE_FULL.exec(url);
	if (ehive) return `${ehive[1]}/full/!${maxDim},${maxDim}/0/default.jpg`;

	if (CLOUDIMG.test(url) && !/[?&](?:w|h|func)=/.test(url)) {
		const separator = url.includes("?") ? "&" : "?";
		return `${url}${separator}w=${maxDim}&h=${maxDim}&func=bound`;
	}
	return url;
}

/** The record with `large_thumbnail_url` fitted to `maxDim` (a copy, the input is not changed). */
export function fitRecord(record: NZImage, maxDim: number | undefined): NZImage {
	if (maxDim === undefined || record.large_thumbnail_url === undefined) return record;
	const fitted = fitImageURL(record.large_thumbnail_url, maxDim);
	return fitted === record.large_thumbnail_url ? record : { ...record, large_thumbnail_url: fitted };
}
