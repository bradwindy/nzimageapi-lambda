import { describe, expect, it } from "vitest";
import { fitImageURL, fitRecord, normaliseMaxDim } from "../src/sizing.ts";
import { makeRecord } from "./helpers.ts";

const EHIVE = "https://iiif.ehive.com/iiif/2/accounts%2f3102%2fobjects%2fimages%2fabc.tif/full/full/0/default.jpg";
const CLOUDIMG =
	"https://ajrctguoxo.cloudimg.io/v7/_collectionsecure_%2FDir%2FFile.jpg?ci_url_encoded=1&force_format=jpeg&org_if_sml=1";

describe("normaliseMaxDim", () => {
	it("rounds up to a 512 px step within 1024 to 4096", () => {
		expect(normaliseMaxDim(1920)).toBe(2048);
		expect(normaliseMaxDim(2048)).toBe(2048);
		expect(normaliseMaxDim(2049)).toBe(2560);
		expect(normaliseMaxDim(300)).toBe(1024);
		expect(normaliseMaxDim(9000)).toBe(4096);
		expect(normaliseMaxDim("2880")).toBe(3072);
	});

	it("means no hint for anything that isn't a positive number", () => {
		for (const value of [undefined, null, "", "abc", 0, -5, Number.NaN, Number.POSITIVE_INFINITY, {}]) {
			expect(normaliseMaxDim(value), String(value)).toBeUndefined();
		}
	});
});

describe("fitImageURL", () => {
	it("asks eHive's IIIF service for a best fit", () => {
		expect(fitImageURL(EHIVE, 2048)).toBe(
			"https://iiif.ehive.com/iiif/2/accounts%2f3102%2fobjects%2fimages%2fabc.tif/full/!2048,2048/0/default.jpg",
		);
	});

	it("asks cloudimg for a bounded size, which never enlarges", () => {
		expect(fitImageURL(CLOUDIMG, 3072)).toBe(`${CLOUDIMG}&w=3072&h=3072&func=bound`);
	});

	it("leaves a cloudimg URL that already has a size alone", () => {
		const sized = `${CLOUDIMG}&w=100`;
		expect(fitImageURL(sized, 2048)).toBe(sized);
	});

	it("leaves every other host alone, including Kura's IIIF, which upscales", () => {
		for (const url of [
			"https://kura.aucklandlibraries.govt.nz/iiif/2/photos:1/full/max/0/default.jpg",
			"https://media.tepapa.govt.nz/collection/1/full",
			"https://collection.canterburymuseum.com/records/images/xlarge/1/a.jpg",
		]) {
			expect(fitImageURL(url, 2048)).toBe(url);
		}
	});

	it("changes nothing without a hint", () => {
		expect(fitImageURL(EHIVE, undefined)).toBe(EHIVE);
	});
});

describe("fitRecord", () => {
	it("fits only large_thumbnail_url and keeps the key order", () => {
		const record = makeRecord({ large_thumbnail_url: CLOUDIMG, landing_url: "https://example.com/1" });
		const fitted = fitRecord(record, 2048);
		expect(Object.keys(fitted)).toEqual(Object.keys(record));
		expect(fitted.large_thumbnail_url).toBe(`${CLOUDIMG}&w=2048&h=2048&func=bound`);
		expect(record.large_thumbnail_url).toBe(CLOUDIMG);
	});
});
