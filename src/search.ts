// Web search with no API keys: OpenAI's hosted web_search on a ChatGPT plan, else Exa's
// public MCP endpoint (or Exa's API when EXA_API_KEY is set). Each falls back to the other.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface SearchOptions {
	numResults: number;
	recency?: "day" | "week" | "month" | "year";
	domains?: string[];
}

export interface SearchResult {
	provider: string;
	text: string;
}

const DAYS = { day: 1, week: 7, month: 30, year: 365 };
const TIMEOUT_MS = 60_000;

export async function search(ctx: ExtensionContext, query: string, opts: SearchOptions, signal?: AbortSignal): Promise<SearchResult> {
	const model = ctx.model;
	const onPlan = model?.provider === "openai-codex" || (model?.provider === "openai" && ctx.modelRegistry.isUsingOAuth(model));
	const order = onPlan ? ["openai", "exa"] : ["exa", "openai"];
	const errors: string[] = [];
	for (const provider of order) {
		try {
			if (provider === "exa") return { provider: "exa", text: await exa(query, opts, signal) };
			const target = await openaiTarget(ctx);
			if (!target) continue;
			return { provider: `openai (${target.model})`, text: await openai(target, query, opts, signal) };
		} catch (err) {
			if (signal?.aborted) throw err;
			errors.push(`${provider}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	throw new Error(errors.join("; ") || "No search backend available");
}

function split(domains: string[] = []) {
	const include = domains.filter((d) => !d.startsWith("-"));
	const exclude = domains.filter((d) => d.startsWith("-")).map((d) => d.slice(1));
	return { include, exclude };
}

function withTimeout(signal?: AbortSignal): AbortSignal {
	const timeout = AbortSignal.timeout(TIMEOUT_MS);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

// ---------------------------------------------------------------- Exa

interface ExaHit {
	title?: string;
	url: string;
	publishedDate?: string;
	highlights?: string[];
	text?: string;
}

async function exa(query: string, opts: SearchOptions, signal?: AbortSignal): Promise<string> {
	const { include, exclude } = split(opts.domains);
	const args = {
		query,
		numResults: opts.numResults,
		type: "auto",
		...(include.length ? { includeDomains: include } : {}),
		...(exclude.length ? { excludeDomains: exclude } : {}),
		...(opts.recency ? { startPublishedDate: new Date(Date.now() - DAYS[opts.recency] * 86_400_000).toISOString() } : {}),
	};
	const key = process.env.EXA_API_KEY;
	if (key) {
		const res = await fetch("https://api.exa.ai/search", {
			method: "POST",
			headers: { "Content-Type": "application/json", "x-api-key": key },
			body: JSON.stringify({ ...args, contents: { highlights: true } }),
			signal: withTimeout(signal),
		});
		if (!res.ok) throw new Error(`Exa API HTTP ${res.status}`);
		return formatHits(((await res.json()) as { results: ExaHit[] }).results);
	}
	try {
		const text = await exaMcp("web_search_advanced_exa", { ...args, enableHighlights: true, textMaxCharacters: 1 }, signal);
		return formatHits((JSON.parse(text) as { results: ExaHit[] }).results);
	} catch (err) {
		if (signal?.aborted) throw err;
		// The basic tool takes only query and numResults; fold the filters into the query.
		const folded = [query, ...include.map((d) => `site:${d}`), ...exclude.map((d) => `-site:${d}`), opts.recency ? `past ${opts.recency}` : ""].filter(Boolean).join(" ");
		return exaMcp("web_search_exa", { query: folded, numResults: opts.numResults }, signal);
	}
}

async function exaMcp(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
	const res = await fetch(`https://mcp.exa.ai/mcp?tools=${tool}`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
		signal: withTimeout(signal),
	});
	if (res.status === 429) throw new Error("Exa rate limit; set EXA_API_KEY for more");
	if (!res.ok) throw new Error(`Exa HTTP ${res.status}`);
	const body = await res.text();
	const line = body.split("\n").find((l) => l.startsWith("data: ") && /"(result|error)"/.test(l));
	const msg = JSON.parse(line ? line.slice(6) : body) as {
		error?: { message?: string };
		result?: { isError?: boolean; _meta?: Record<string, unknown>; content?: { type: string; text?: string }[] };
	};
	if (msg.error) throw new Error(msg.error.message ?? "Exa error");
	if (msg.result?._meta?.["ai.exa/rateLimited"]) throw new Error("Exa rate limit; set EXA_API_KEY for more");
	const text = msg.result?.content?.find((c) => c.type === "text")?.text ?? "";
	if (msg.result?.isError) throw new Error(text || "Exa error");
	if (!text.trim()) throw new Error("Exa returned nothing");
	return text;
}

function formatHits(hits: ExaHit[]): string {
	if (!hits?.length) throw new Error("no results");
	return hits
		.map((h, i) => {
			const date = h.publishedDate ? ` (${h.publishedDate.slice(0, 10)})` : "";
			const snippet = (h.highlights?.join(" … ") || h.text || "").replace(/\s+/g, " ").trim().slice(0, 600);
			return `${i + 1}. ${h.title?.trim() || h.url}${date}\n   ${h.url}${snippet ? `\n   ${snippet}` : ""}`;
		})
		.join("\n\n");
}

// ---------------------------------------------------------------- OpenAI

interface OpenAITarget {
	url: string;
	model: string;
	headers: Record<string, string>;
}

/** The cheapest current GPT model on the user's OpenAI login runs the hosted search. */
async function openaiTarget(ctx: ExtensionContext): Promise<OpenAITarget | null> {
	for (const provider of ["openai-codex", "openai"]) {
		const models = ctx.modelRegistry
			.getAvailable()
			.filter((m) => m.provider === provider && !m.id.split("-").some((s) => s === "pro" || s === "ultra"))
			.sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true }));
		const model = models.find((m) => m.id.includes("luna")) ?? models.find((m) => /^gpt-\d+(\.\d+)?$/.test(m.id)) ?? models.find((m) => /^gpt-\d/.test(m.id));
		if (!model) continue;
		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
		if (!auth.ok || !auth.apiKey) continue;
		const base = (auth.baseUrl ?? model.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
		const headers: Record<string, string> = { ...(auth.headers ?? {}), Authorization: `Bearer ${auth.apiKey}` };
		if (model.api === "openai-codex-responses") {
			const account = accountId(auth.apiKey);
			if (account) headers["chatgpt-account-id"] = account;
			headers.originator = "pi";
			return { url: base.endsWith("/codex/responses") ? base : `${base}/codex/responses`, model: model.id, headers };
		}
		return { url: `${base}/responses`, model: model.id, headers };
	}
	return null;
}

function accountId(jwt: string): string | undefined {
	try {
		const payload = JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString());
		return payload["https://api.openai.com/auth"]?.chatgpt_account_id;
	} catch {
		return undefined;
	}
}

async function openai(target: OpenAITarget, query: string, opts: SearchOptions, signal?: AbortSignal): Promise<string> {
	const { include, exclude } = split(opts.domains);
	const hints = [
		"Search the web and answer concisely, grounded only in the results. Cite sources inline.",
		opts.recency ? `Prefer sources from the past ${opts.recency}.` : "",
		`Use around ${opts.numResults} distinct sources.`,
	];
	const filters = include.length || exclude.length ? { filters: { ...(include.length ? { allowed_domains: include } : {}), ...(exclude.length ? { blocked_domains: exclude } : {}) } } : {};
	const res = await fetch(target.url, {
		method: "POST",
		headers: { ...target.headers, "Content-Type": "application/json", "OpenAI-Beta": "responses=experimental" },
		body: JSON.stringify({
			model: target.model,
			instructions: hints.filter(Boolean).join(" "),
			input: [{ role: "user", content: [{ type: "input_text", text: query }] }],
			tools: [{ type: "web_search", ...filters }],
			include: ["web_search_call.action.sources"],
			tool_choice: "required",
			store: false,
			stream: true,
		}),
		signal: withTimeout(signal),
	});
	if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);

	type Item = {
		type: string;
		content?: { type: string; text?: string; annotations?: { type: string; url?: string; title?: string }[] }[];
		action?: { sources?: { url?: string; title?: string }[] };
	};
	const items: Item[] = [];
	for (const line of (await res.text()).split("\n")) {
		if (!line.startsWith("data: ")) continue;
		let event: { type?: string; item?: Item; error?: { message?: string }; response?: { error?: { message?: string } } };
		try {
			event = JSON.parse(line.slice(6));
		} catch {
			continue;
		}
		// The stream can fail with HTTP 200 (e.g. quota exhausted); surface that.
		if (event.type === "error" || event.type === "response.failed") {
			throw new Error(event.error?.message ?? event.response?.error?.message ?? "OpenAI search failed");
		}
		if (event.type === "response.output_item.done" && event.item) items.push(event.item);
	}
	if (!items.some((i) => i.type === "web_search_call")) throw new Error("OpenAI did not search");

	const parts = items.filter((i) => i.type === "message").flatMap((i) => i.content ?? []).filter((c) => c.type === "output_text");
	const answer = parts.map((c) => c.text ?? "").join("\n").trim();
	const sources = new Map<string, string>();
	const add = (url?: string, title?: string) => {
		if (!url) return;
		const clean = url.replace(/[?&]utm_source=openai$/, "").replace(/utm_source=openai&?/, "");
		if (!sources.has(clean) || (title && !sources.get(clean))) sources.set(clean, title ?? "");
	};
	for (const c of parts) for (const a of c.annotations ?? []) if (a.type === "url_citation") add(a.url, a.title);
	for (const i of items) for (const s of i.action?.sources ?? []) add(s.url, s.title);
	const list = [...sources].slice(0, Math.max(opts.numResults, 10)).map(([url, title], n) => `${n + 1}. ${title ? `${title}\n   ` : ""}${url}`);
	if (!answer && !list.length) throw new Error("no results");
	return `${answer.replace(/\?utm_source=openai/g, "")}${list.length ? `\n\nSources:\n${list.join("\n")}` : ""}`;
}
