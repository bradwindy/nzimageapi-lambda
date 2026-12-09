import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, vi } from "vitest";
import { network } from "./network.ts";

beforeAll(() => network.enable());
// Files share one worker (isolate: false in vitest.config.ts), so nothing a test changes may
// outlive it: MSW handlers, spies, fake timers, and the pool's KV and R2 contents.
afterEach(async () => {
	network.resetHandlers();
	vi.restoreAllMocks();
	vi.useRealTimers();
	const [{ keys }, { objects }] = await Promise.all([env.POOL.list(), env.CONVERTED.list()]);
	await Promise.all([
		...keys.map((key) => env.POOL.delete(key.name)),
		...objects.map((object) => env.CONVERTED.delete(object.key)),
	]);
});
afterAll(() => network.disable());
