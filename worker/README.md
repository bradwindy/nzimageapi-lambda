# nzimages-api (Cloudflare Worker)

The NZ Image API. It was ported in October 2026 from the Swift Lambda, which is in git history up
to commit `c599d75`. Same endpoints, same `secret` header auth, same DigitalNZ two-request
pattern, and the same per-collection URL strategies (`src/urlProcessor.ts` mirrors the Swift
`URLProcessor.swift`, legacy `switch` included). It is still a pure URL builder: JP2/TIFF
masters go through the AWS converter Lambda via `JP2_CONVERTER_URL`, signed with
`CONVERTER_SIGNING_KEY`.

| Path | What |
| --- | --- |
| `src/index.ts` | HTTP handler (`GET /image`, `GET /collections`) and the `ImageApi` RPC entrypoint |
| `src/api.ts` | Auth, exclude/collection precedence, pool-or-live choice, error logging |
| `src/pool.ts` | The pool: cron fill (`fillPool`, `resolveForPool`) and reads (`readPool`) |
| `src/sizing.ts` | Screen-size hints (`max`, `maxDim`) and the hosts that can resize |
| `src/converted.ts` | Copies converter JPEGs into R2 for the pool |
| `src/log.ts` | Structured log lines (`resolve`, `serve`, `pool_fill`) |
| `src/collections.ts` | The `collectionImageCounts` table and the weights derived from it |
| `src/digitalnz.ts` | Count request, random page, random record |
| `src/urlProcessor.ts` | Strategy registry, legacy switch, METS parsing, converter signing |
| `src/http.ts` | All outbound fetches, user agents, timeouts, the subrequest budget |
| `src/swiftUrl.ts`, `src/html.ts` | Foundation URL/percent-encoding behaviour, and the `og:image` scrape SwiftSoup did |

## Local development

```bash
npm ci
cp .dev.vars.example .dev.vars   # fill in the three secrets
npm run dev                      # http://127.0.0.1:8787

curl -H "secret: super_secret_secret" "http://127.0.0.1:8787/image?collection=Hastings%20Recollect"
```

`JP2_CONVERTER_URL` comes from `wrangler.jsonc`, so local dev points at the production
converter. With `CONVERTER_SIGNING_KEY` empty (as in `.dev.vars.example`), converter collections
serve their harvested URL instead. Only the real key makes signed URLs that converter accepts.
To test against a local converter, run `converter/local_server.py` and override the URL with
`npx wrangler dev --var JP2_CONVERTER_URL:http://127.0.0.1:8788`.

Without `DIGITALNZ_API_KEY`, DigitalNZ still answers but caps `page` at 100, so collections with
more than 10,000 images return 400 most of the time.

## Tests

```bash
npm test            # Vitest inside workerd (@cloudflare/vitest-plugin)
npm run typecheck   # src, test and scripts
npm run cf-typegen  # regenerate worker-configuration.d.ts after editing wrangler.jsonc
```

Outbound requests are mocked with MSW through `@msw/cloudflare`, and any request without a handler
fails, so tests never reach the network. The tests port the Swift Lambda's XCTest suite (also in
git history) with its expected values, plus HTTP routing/auth, RPC, the
subrequest budget, and a few network-backed strategies the Swift suite did not cover.

## Scripts

Both run directly with Node 22.18 or later (native TypeScript).

- `npm run check-collections -- [--base-url URL] [--collection NAME]... [--compare-url URL]`
  replaces CollectionTester. With `NZIMAGE_API_SECRET` set, it requests `/image` for every
  collection (or each `--collection`), checks the JSON, checks the image URL with a HEAD (falling
  back to a 1-byte ranged GET for hosts that refuse HEAD), and prints a pass/fail table. It exits
  1 on any failure. `--compare-url` also queries a second deployment (with
  `NZIMAGE_COMPARE_SECRET` if its secret differs) and reports whether both returned the same URL
  shape (host and path pattern), since records are random.
- `DIGITALNZ_API_KEY=... npm run count-collections` replaces CollectionLister. It prints live
  `category=Images` counts for every collection in the table, in the table's own TypeScript
  format, ready to paste over `collectionImageCounts`. Keep the table as counts, never fractions
  (see `../CLAUDE.md`).

## Deploy

```bash
npx wrangler deploy --secrets-file ../path/outside/repo/prod.env   # first deploy
npx wrangler secret put API_CLIENT_SECRETS                          # later rotations
npx wrangler deploy
```

`secrets.required` makes `wrangler deploy` fail until `DIGITALNZ_API_KEY`, `API_CLIENT_SECRETS`
and `CONVERTER_SIGNING_KEY` exist on the Worker, which is why the first deploy uploads them
with `--secrets-file`. Set `JP2_CONVERTER_URL` in `wrangler.jsonc` to the converter's Function
URL, and keep `CONVERTER_SIGNING_KEY` identical to the converter's. The custom domain
`nzimages-api.windybank.net` needs the `windybank.net` zone on the same Cloudflare account. `workers.dev`
is off. Until `iolab.nz` lapses on 2027-01-22 the Worker also answers on the old
`nzimages-api.iolab.nz`, which keeps its own copy of the rate-limit rule on the `iolab.nz` zone.
Remove that route and rule before then.

## RPC for the website

Bind it in the website's `wrangler.jsonc`:

```jsonc
"services": [{ "binding": "API", "service": "nzimages-api", "entrypoint": "ImageApi" }]
```

```ts
const image = await env.API.image({ collection: "Te Papa Collections Online" }); // or { exclude: [...] }
const batch = await env.API.images({ n: 5, exclude: [...], maxDim: 2560 }); // up to 10 records
const names = await env.API.collections();
```

`image()` returns exactly the object `GET /image` serialises (snake_case keys, absent fields
omitted), or `null` where `/image` would return 400. `collection` wins over `exclude`. There is
no secret check: only Workers on the same account can hold the binding. `exclude` is an array,
so it can name "Te Toi Uku, Crown Lynn and Clayworks Museum", which the comma-separated HTTP
parameter cannot.

`images({ n, exclude, maxDim })` returns up to `n` (1 to 10) distinct records, or `[]` where
`/image` would return 400. `maxDim` (on both methods) is the screen's longest side in device
pixels: it is rounded up to a 512 px step within 1024 to 4096, and URLs from hosts that can
resize without upscaling (eHive IIIF, cloudimg) are rewritten to fit it. Other URLs are unchanged.

The pool cron's loopback call is a separate entrypoint, `PoolResolver.resolve()`, so the website's
binding can't start conversions (any Worker on the account could still bind it).

## The pool

`GET /image`, `image()` and `images()` without a `collection` read pre-resolved records from the
`POOL` KV namespace instead of calling DigitalNZ, so most requests are one KV read.

- A cron trigger (`*/10 * * * *`) runs `fillPool`. It fans out 24 `resolveForPool` calls (12 in
  flight at once, as the old 5-minute runs sent, so sources see no bigger bursts) through
  `ctx.exports.PoolResolver` (loopback RPC), so each resolve has its own 10 ms CPU and 50-subrequest
  budget, then writes the records to one of 72 slots (`pool:<n>`, 12 hours of runs). A request
  may make at most 32 service-binding calls, so a run can't resolve more than 31. Every
  resolved record is kept, as the live path would serve it, so each collection's share of the
  pool follows its weight. `scheduled()` awaits the fill: a cron may run up to 15 minutes.
- KV writes are the tight limit: 1,000 a day for the whole account, shared with other Workers.
  This uses 144 for slots plus up to 48 for the `counts` key (new counts are saved every 3rd run,
  so every 30 minutes), and one more for each run that drops a stale count or finds no snapshot.
  On 2026-12-11 the `counts` key took about 25 a day. Until December 2026 the cron ran every 5 minutes with 12
  resolves and wrote 288 slots a day: batching two runs into one write halved that with the same
  records a day, pool size and conversions. The old `pool:72`..`pool:143` keys are no longer read
  and expired through their 2-day TTL.
- `counts` holds each collection's DigitalNZ result count for a day, so most resolves skip the
  `per_page=0` request. When a cached count lands on an empty page (the collection shrank),
  the page response's real count is used for one retry, so the request still succeeds.
- On every 2nd run, the first resolve may convert: if it lands on a JP2/TIFF record it runs the
  converter once and copies the JPEG into the `nzimages-converted` R2 bucket, served from `MEDIA_BASE_URL`
  (`nzimages-media.windybank.net`). A lifecycle rule deletes objects after 5 days, so a copy over 2
  days old is rewritten from R2 (not reconverted) before a slot reuses it. The cap (at most 72
  conversions a day) keeps the converter (2,048 MB) far below the kill switch's GB-second limit.
- Reads pick a random slot, then the previous 10-minute period's slot, then this period's (both
  without `cacheTtl`, so a miss from before a fill is cached for KV's 60 s default at most), and
  for a batch one more random slot, one at a time, stopping once they have enough. KV allows 100,000 reads a day for the whole account, and
  most requests make one. When nothing fits (an empty pool, or every
  record excluded), the request takes the live path as before. Slots expire after 2 days, so a
  stopped cron falls back to the live path rather than serving old records forever.
- Records repeat more often than live picks: about 1,700 are in the pool at a time.
- Pooled converter URLs are signed when the slot is filled. After rotating `CONVERTER_SIGNING_KEY`
  or replacing the converter function, those URLs fail until their slots are refilled (12 hours).
  To clear them at once, delete the `pool:*` keys:
  `npx wrangler kv key list --namespace-id d03a6f90e59f43048d7d05da12a0e305 --remote` then
  `npx wrangler kv bulk delete <file with a JSON array of the pool:* key names> --namespace-id d03a6f90e59f43048d7d05da12a0e305 --remote`.

Structured log lines (`src/log.ts`) record each `resolve` (collection, ms, outcome,
subrequests), each `serve` (pool or live) and each `pool_fill`. In the dashboard: Workers & Pages,
nzimages-api, Logs, filter `event = resolve` and group by `collection` to find slow or failing
sources.

## Free plan limits

- **50 subrequests per request.** Each redirect hop counts, so `src/http.ts` follows redirects
  itself (at most 20 per fetch) and stops at 50 per invocation, after which a fetch fails like a
  network error and the strategy falls back to the harvested URL. A live request makes 2
  DigitalNZ calls (1 with a cached count) and at most 2 more for its strategy. A pool request usually
  makes 1 KV read, at most 3 for one image and 4 for a batch.
- **10 ms CPU.** No DOM parser: `og:image` is read with a regex. Time spent waiting on fetches
  does not count.
- **6 connections waiting for headers.** Requests run one at a time and unread bodies are
  cancelled.

## Differences from the Swift Lambda

- Only the picked record of a DigitalNZ page is decoded (`decodeRecordsPage`). Swift decoded all
  100, which cost most of a request's CPU here and let one malformed record elsewhere on the page
  fail the request with 400.
- Routes other than `GET /image` and `GET /collections` return `404 {"message":"Not Found"}`
  before the secret check, which is what API Gateway returned in front of the Lambda.
- The 400 body is sent as `text/plain`. The Lambda set no content type.
- Timeouts (60 s, 15 s for probes) cover the whole request, not idle time.
- DigitalNZ and Auckland Museum API calls send `User-Agent: nzimages-api` instead of
  Alamofire's.
- Scraped pages without a charset are read as UTF-8. Alamofire read them as ISO-8859-1.
