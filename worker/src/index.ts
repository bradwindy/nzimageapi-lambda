import { WorkerEntrypoint } from "cloudflare:workers";
import { authorizedConsumer, requestImages } from "./api.ts";
import { collectionNames } from "./collections.ts";
import type { NZImage } from "./models.ts";
import { fillPool, type ResolveArgs, type ResolveResult, resolveForPool } from "./pool.ts";
import { normaliseMaxDim } from "./sizing.ts";
import { splitNonEmpty } from "./swiftUrl.ts";

export type { NZImage } from "./models.ts";

const JSON_HEADERS = { "content-type": "application/json" };
const ROUTES = new Set(["/image", "/collections"]);

/** API Gateway joined repeated query parameters with commas; keep that. */
function queryParameter(url: URL, name: string): string | undefined {
	return url.searchParams.has(name) ? url.searchParams.getAll(name).join(",") : undefined;
}

export default {
	async fetch(request, env): Promise<Response> {
		const url = new URL(request.url);

		// API Gateway only routed GET /image and GET /collections to the Lambda and answered
		// everything else itself, before the secret check.
		if (request.method !== "GET" || !ROUTES.has(url.pathname)) {
			return Response.json({ message: "Not Found" }, { status: 404 });
		}

		const clients = env.API_CLIENT_SECRETS;
		if (!clients) {
			console.log("API_CLIENT_SECRETS not configured; refusing request");
			return new Response(null, { status: 500 });
		}

		const presented = request.headers.get("secret");
		const consumer = presented === null ? null : await authorizedConsumer(presented, clients);
		if (consumer === null) return new Response(null, { status: 401 });
		console.log(`Authorized consumer: ${consumer}`);

		if (url.pathname === "/collections") {
			return new Response(JSON.stringify(collectionNames()), { headers: JSON_HEADERS });
		}

		const collection = queryParameter(url, "collection");
		const exclude = splitNonEmpty(queryParameter(url, "exclude") ?? "", ",");
		const maxDim = normaliseMaxDim(url.searchParams.get("max") ?? undefined);
		const [image] = await requestImages(env, { collection, exclude, maxDim });
		if (image === undefined) {
			return new Response(`Failed to get image for collection: ${collection ?? "random"}`, { status: 400 });
		}
		return new Response(JSON.stringify(image), { headers: JSON_HEADERS });
	},

	/** The pool cron (see pool.ts): fills one slot through loopback RPC resolves. */
	async scheduled(controller, env, ctx): Promise<void> {
		const pool = env.POOL;
		if (pool === undefined) return;
		const resolver = ctx.exports.PoolResolver;
		// Awaited: the runtime waits for this promise for up to the cron's 15-minute limit, which
		// covers a conversion (up to 3 minutes).
		await fillPool(pool, controller.scheduledTime, (args) => resolver.resolve(args));
	},
} satisfies ExportedHandler<Env>;

/** The binding is untyped at runtime, so a caller could pass the HTTP-style comma string. */
export function excludeList(value: unknown): string[] {
	if (Array.isArray(value)) return value.filter((name): name is string => typeof name === "string");
	return typeof value === "string" ? value.split(",").filter((name) => name !== "") : [];
}

/**
 * RPC entrypoint for Workers on the same account, through a service binding. No secret check:
 * only Workers the account owner binds can call it.
 */
export class ImageApi extends WorkerEntrypoint<Env> {
	/** Exactly the object `GET /image` would serialise, or null where `/image` would return 400. */
	async image(
		options?: { collection?: string; exclude?: string[]; maxDim?: number } | null,
	): Promise<NZImage | null> {
		console.log("Authorized consumer: service binding");
		const collection = typeof options?.collection === "string" ? options.collection : undefined;
		const [image] = await requestImages(this.env, {
			collection,
			exclude: excludeList(options?.exclude),
			maxDim: normaliseMaxDim(options?.maxDim),
		});
		return image ?? null;
	}

	/**
	 * Up to `n` (1 to 10) distinct records in one call, for filling the site's queue. Never asks for
	 * a collection. Returns [] where `/image` would return 400.
	 */
	async images(options?: { n?: number; exclude?: string[]; maxDim?: number } | null): Promise<NZImage[]> {
		console.log("Authorized consumer: service binding");
		const n = typeof options?.n === "number" && Number.isFinite(options.n) ? options.n : 1;
		return requestImages(this.env, {
			n,
			exclude: excludeList(options?.exclude),
			maxDim: normaliseMaxDim(options?.maxDim),
		});
	}

	async collections(): Promise<string[]> {
		return collectionNames();
	}
}

/**
 * The pool cron's loopback target (`ctx.exports.PoolResolver`): one resolve per call, each its
 * own invocation. Kept off ImageApi so the website's binding can't start conversions. Any Worker on the account
 * could still bind it: the same trust boundary as ImageApi.
 */
export class PoolResolver extends WorkerEntrypoint<Env> {
	async resolve(args: ResolveArgs): Promise<ResolveResult> {
		return resolveForPool(this.env, {
			counts: typeof args?.counts === "object" && args.counts !== null ? args.counts : {},
			convert: args?.convert === true,
		});
	}
}
