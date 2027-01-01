# Maintenance notes

Things learned while running and updating this repo that the other docs don't cover. For how the
system works, start with [`README.md`](../README.md) and [`worker/README.md`](../worker/README.md).

## Checking a deploy

- **API Worker.** Workers Builds reports on each `main` commit as the check run
  `Workers Builds: nzimages-api`:
  `gh api repos/bradwindy/nzimageapi-lambda/commits/<sha>/check-runs`. When several PRs merge
  within a minute or so, the earlier commits may get no Workers Builds check run because a later
  build replaced them. Check the latest commit's run instead.
- **Converter stack.** The `CI/CD` workflow's `Build & deploy (SAM)` job on the `main` run. It is
  `skipped` when the push didn't touch the paths that deploy the stack (see
  [`.claude/rules/build-test-deploy.md`](../.claude/rules/build-test-deploy.md)), which is expected.
  Pull request runs never run it, so an update to one of the actions only that job uses is only
  tested once it reaches `main`.
- After a converter deploy, an unsigned request to the converter's Function URL should get `403`
  from the handler, not a runtime error.

## The pool in practice

- Each `pool_fill` log line reports how many records were stored and how many resolve calls
  failed. A healthy run stores close to `RESOLVES_PER_FILL` (24) with no RPC failures. Runs
  usually take a few seconds, and occasionally close to a minute when a source is slow.
- The pool cron makes about 3,500 DigitalNZ page requests a day (24 resolves every 10 minutes),
  plus count requests when the cached count is older than a day. DigitalNZ publishes no per-key
  daily limit, so watch the `resolve` logs for `429`s.
- Why the cron runs every 10 minutes with 24 resolves, rather than every 5 with 12: KV writes are
  the tight limit, and one write per run halves them with the same records a day, pool size and
  conversions. Skipping every other 5-minute run instead would still cost a Worker request each
  time. A longer-lived pool would cut writes further but make images repeat more often, so it was
  not chosen.
- A cron run may make at most 32 service-binding calls, so `RESOLVES_PER_FILL` must stay at 31 or
  below.

## Dependency updates

The rules are in [`CLAUDE.md`](../CLAUDE.md) ("Renovate updates"). Practical notes:

- On the Renovate Dependency Dashboard, "Pending Status Checks" usually means an update is still
  in its 7-day wait, not that it failed.
- Node 26 (Renovate PR #91) was closed by hand in November 2026, so Renovate may not offer it
  again by itself. When the Node `<25` cap is lifted, check the dashboard and recreate it there if
  needed.
- A Python minor is one change across `template.yaml`, `converter/Makefile` and the CI workflow,
  because CI's Python must match the Lambda runtime or "Package converter (ARM64)" fails. Wait
  until AWS lists the runtime and Pillow ships the matching `aarch64` wheel.
- fast-check 5 has no default export (use `import * as fc from "fast-check"`), and `fc.assert`
  always returns a Promise. Await every call, or a failing property only shows up as an
  unhandled rejection instead of a failed test.
- Running `next build` in `collection-reviewer-web/` can rewrite its `tsconfig.json`. Revert that
  before committing.

## Known limits

The carried-over bugs are listed in
[`.claude/rules/architecture.md`](../.claude/rules/architecture.md) ("Known bugs carried over from
Swift"). Some DigitalNZ records hold HTML in their text fields (`<p>`, `&nbsp;`). The API passes
them through unchanged on purpose, to keep Worker CPU low, and the website cleans them in its data
boundary.
