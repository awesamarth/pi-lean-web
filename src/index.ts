// pi-lean-webaccess: web_search and web_fetch for Pi. No API keys, no browser, no stored-result
// round trips: pages come back in the first call, sharing one context budget.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { fetchPage, type Page, save } from "./fetch.ts";
import { search } from "./search.ts";

/** Characters of page text returned inline per call, shared by all URLs in it. */
const BUDGET = 30_000;

async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
	const out: R[] = new Array(items.length);
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, async () => {
			while (next < items.length) {
				const i = next++;
				out[i] = await fn(items[i]!);
			}
		}),
	);
	return out;
}

/** Models sometimes send an array as a JSON string, or a single string. */
function asList(value: unknown): unknown {
	if (typeof value !== "string") return value;
	const s = value.trim();
	if (s.startsWith("[")) {
		try {
			return JSON.parse(s);
		} catch {}
	}
	return [s];
}

/** Split the budget so short pages come back whole and long ones share what is left. */
function allot(lengths: number[]): number[] {
	const order = lengths.map((len, i) => ({ len, i })).sort((a, b) => a.len - b.len);
	const out = new Array<number>(lengths.length);
	let left = BUDGET;
	order.forEach(({ len, i }, n) => {
		const share = Math.floor(left / (order.length - n));
		out[i] = Math.min(len, share);
		left -= out[i]!;
	});
	return out;
}

/** Cut at a line break near the limit when there is one. */
function cut(text: string, limit: number): string {
	if (text.length <= limit) return text;
	const nl = text.lastIndexOf("\n", limit);
	return text.slice(0, nl > limit * 0.8 ? nl : limit);
}

async function render(pages: Page[]): Promise<string> {
	const sizes = allot(pages.map((p) => p.content.length));
	const blocks = await Promise.all(
		pages.map(async (page, i) => {
			const head = `# ${page.title || page.url}\n${page.url}`;
			if (page.error) return `${head}\nError: ${page.error}`;
			const shown = cut(page.content, sizes[i]!);
			let tail = "";
			if (shown.length < page.content.length) {
				const file = await save(page.url, page.content, ".md");
				tail = `\n\n[Showing ${shown.length.toLocaleString()} of ${page.content.length.toLocaleString()} chars. Full text: ${file}]`;
			}
			return `${head}${page.note ? `\n(${page.note})` : ""}${shown ? `\n\n${shown}` : ""}${tail}`;
		}),
	);
	return blocks.join("\n\n---\n\n");
}

export default function (pi: ExtensionAPI) {
	const searchTool = {
		name: "web_search",
		label: "Web Search",
		description:
			"Search the web. Returns titles, URLs and snippets, or a short cited answer. Several phrasings in `queries` run in parallel. Read promising results with web_fetch.",
		parameters: Type.Object({
			queries: Type.Array(Type.String(), { minItems: 1, maxItems: 5, description: "One or more search queries" }),
			numResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "Results per query, default 5" })),
			recency: Type.Optional(Type.Union([Type.Literal("day"), Type.Literal("week"), Type.Literal("month"), Type.Literal("year")])),
			domains: Type.Optional(Type.Array(Type.String(), { description: "Only these domains; prefix - to exclude one" })),
		}),
		prepareArguments: (args: Record<string, unknown>) => {
			const a = { ...args };
			if (a.query && !a.queries) a.queries = a.query;
			delete a.query;
			a.queries = asList(a.queries);
			if (a.domains !== undefined) a.domains = asList(a.domains);
			return a as never;
		},
		async execute(_id: string, params: { queries: string[]; numResults?: number; recency?: "day" | "week" | "month" | "year"; domains?: string[] }, signal: AbortSignal | undefined, _update: unknown, ctx: Parameters<typeof search>[0]) {
			const opts = { numResults: params.numResults ?? 5, recency: params.recency, domains: params.domains };
			const started = Date.now();
			const results = await pool(params.queries, 3, (q) =>
				search(ctx, q, opts, signal).then(
					(r) => ({ q, ...r, error: undefined as string | undefined }),
					(e: Error) => ({ q, provider: "", text: "", error: e.message }),
				),
			);
			if (results.every((r) => r.error)) throw new Error(results.map((r) => `${r.q}: ${r.error}`).join("\n"));
			const many = results.length > 1;
			const text = results.map((r) => `${many ? `## ${r.q}\n` : ""}${r.error ? `Error: ${r.error}` : r.text}`).join("\n\n");
			const providers = [...new Set(results.map((r) => r.provider).filter(Boolean))].join(", ");
			return { content: [{ type: "text" as const, text }], details: { providers, ms: Date.now() - started, failed: results.filter((r) => r.error).length } };
		},
		renderCall(args: { queries?: unknown }, theme: Theme) {
			const qs = Array.isArray(args.queries) ? args.queries : [args.queries ?? ""];
			return new Text(`${theme.fg("toolTitle", theme.bold("search"))} ${theme.fg("accent", qs.map((q) => `"${q}"`).join(", "))}`, 0, 0);
		},
		renderResult(result: Result, { expanded, isPartial }: { expanded: boolean; isPartial: boolean }, theme: Theme) {
			if (isPartial) return new Text(theme.fg("dim", "searching…"), 0, 0);
			const d = result.details as { providers?: string; ms?: number; failed?: number } | undefined;
			const text = result.content?.[0]?.text ?? "";
			const summary = theme.fg("dim", `${d?.providers ?? ""} · ${((d?.ms ?? 0) / 1000).toFixed(1)}s${d?.failed ? ` · ${d.failed} failed` : ""}`);
			return new Text(expanded ? `${summary}\n${text}` : summary, 0, 0);
		},
	};

	const fetchTool = {
		name: "web_fetch",
		label: "Web Fetch",
		description:
			"Read web pages as markdown (HTML, PDF, JSON, text). GitHub repo/tree/file URLs are shallow-cloned and return a local path; issue and PR URLs return the thread. Long pages are cut and saved to a file you can read or grep.",
		parameters: Type.Object({
			urls: Type.Array(Type.String(), { minItems: 1, maxItems: 10 }),
			raw: Type.Optional(Type.Boolean({ description: "Return the response body unprocessed" })),
		}),
		prepareArguments: (args: Record<string, unknown>) => {
			const a = { ...args };
			if (a.url && !a.urls) a.urls = a.url;
			delete a.url;
			a.urls = asList(a.urls);
			return a as never;
		},
		async execute(_id: string, params: { urls: string[]; raw?: boolean }, signal?: AbortSignal) {
			const started = Date.now();
			const urls = [...new Set(params.urls.map((u) => u.trim()))];
			const pages = await pool(urls, 4, (url) =>
				fetchPage(url, params.raw ?? false, signal).catch((e: Error): Page => {
					if (signal?.aborted) throw e;
					return { url, title: "", content: "", error: e.message };
				}),
			);
			if (pages.every((p) => p.error)) throw new Error(pages.map((p) => `${p.url}: ${p.error}`).join("\n"));
			const details = { ms: Date.now() - started, pages: pages.map((p) => ({ url: p.url, title: p.title, chars: p.content.length, error: p.error })) };
			return { content: [{ type: "text" as const, text: await render(pages) }], details };
		},
		renderCall(args: { urls?: unknown }, theme: Theme) {
			const urls = Array.isArray(args.urls) ? args.urls : [args.urls ?? ""];
			const more = urls.length > 1 ? theme.fg("dim", ` +${urls.length - 1} more`) : "";
			return new Text(`${theme.fg("toolTitle", theme.bold("fetch"))} ${theme.fg("accent", String(urls[0]))}${more}`, 0, 0);
		},
		renderResult(result: Result, { expanded, isPartial }: { expanded: boolean; isPartial: boolean }, theme: Theme) {
			if (isPartial) return new Text(theme.fg("dim", "fetching…"), 0, 0);
			const d = result.details as { ms: number; pages: { url: string; title: string; chars: number; error?: string }[] } | undefined;
			if (!d) return new Text(theme.fg("error", result.content?.[0]?.text ?? ""), 0, 0);
			const lines = d.pages.map((p) =>
				p.error ? theme.fg("error", `✗ ${p.url}  ${p.error}`) : `${theme.fg("success", "✓")} ${p.title || p.url} ${theme.fg("dim", `· ${(p.chars / 1000).toFixed(1)}k chars`)}`,
			);
			const body = expanded ? `\n${result.content?.[0]?.text ?? ""}` : "";
			return new Text(`${lines.join("\n")}${theme.fg("dim", ` · ${(d.ms / 1000).toFixed(1)}s`)}${body}`, 0, 0);
		},
	};

	// With codemode active the tools cost one namespace line until a script calls them;
	// otherwise they are declared directly.
	const namespace = { name: "web", description: "Search the web and read pages: web_search, web_fetch" };
	let registered = false;
	pi.on("session_start", () => {
		if (registered) return;
		registered = true;
		const viaCodemode = pi.getActiveTools().includes("codemode");
		const extra = viaCodemode ? { exposure: "deferred" as const, namespace } : {};
		pi.registerTool({ ...searchTool, ...extra } as never);
		pi.registerTool({ ...fetchTool, ...extra } as never);
	});
}

type Theme = { fg(color: string, text: string): string; bold(text: string): string };
type Result = { content?: { type: string; text?: string }[]; details?: unknown };
