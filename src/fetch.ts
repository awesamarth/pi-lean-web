// Fetch a URL and turn it into markdown: markdown-first content negotiation,
// Readability with a Defuddle fallback for HTML, unpdf for PDFs, files on disk for binaries.
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchGitHub } from "./github.ts";

export interface Page {
	url: string;
	title: string;
	content: string;
	/** Set when nothing useful came back. */
	error?: string;
	/** A note for the model, e.g. where a binary was saved. */
	note?: string;
}

export const OUT_DIR = join(tmpdir(), "pi-lean-web");
const UA = "pi-lean-web/0.1 (+https://github.com/awesamarth/pi-lean-webaccess)";
const ACCEPT = "text/markdown,text/html;q=0.9,application/xhtml+xml;q=0.9,application/xml;q=0.8,*/*;q=0.7";
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_PDF_BYTES = 25 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
const MIN_USEFUL = 500;

export async function fetchPage(url: string, raw: boolean, signal?: AbortSignal): Promise<Page> {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return { url, title: "", content: "", error: "Invalid URL" };
	}
	if (!/^https?:$/.test(parsed.protocol)) return { url, title: "", content: "", error: "Only http(s) URLs" };
	// Cloud metadata endpoints are the one place a prompt-injected fetch does real harm.
	if (/^169\.254\.|^\[?fd00:ec2::254|^metadata\.google\.internal$/.test(parsed.hostname)) {
		return { url, title: "", content: "", error: "Blocked: cloud metadata address" };
	}
	if (!raw && /^(www\.)?github\.com$/.test(parsed.hostname)) {
		const gh = await fetchGitHub(parsed, signal).catch(() => null);
		if (gh) return gh;
	}

	const timeout = AbortSignal.timeout(TIMEOUT_MS);
	const res = await fetch(url, {
		headers: { "User-Agent": UA, Accept: raw ? "*/*" : ACCEPT, "Accept-Language": "en-US,en;q=0.9" },
		redirect: "follow",
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	});
	const type = (res.headers.get("content-type") ?? "").toLowerCase();
	const isPdf = type.includes("application/pdf") || (!type.includes("html") && parsed.pathname.toLowerCase().endsWith(".pdf"));
	const buf = await readCapped(res, isPdf ? MAX_PDF_BYTES : MAX_BYTES);
	const finalUrl = res.url || url;

	if (res.headers.get("cf-mitigated") === "challenge") return { url, title: "", content: "", error: "Blocked by a Cloudflare challenge" };
	if (!res.ok && !raw) return { url, title: "", content: "", error: `HTTP ${res.status} ${res.statusText}`.trim() };

	if (isPdf) return pdfPage(url, buf);
	const textual = type === "" || /^text\/|json|xml|javascript|yaml|toml|csv/.test(type);
	if (!textual) {
		const file = await save(url, buf, extFor(type));
		return { url, title: "", content: "", note: `${type.split(";")[0]} (${kb(buf.length)}) saved to ${file}${type.startsWith("image/") ? "; use read to view it" : ""}` };
	}

	const text = decode(buf, type);
	if (raw || !type.includes("html")) {
		const title = text.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? "";
		return { url, title, content: raw ? text : stripDataUris(text) };
	}
	return htmlPage(url, finalUrl, text);
}

async function readCapped(res: Response, max: number): Promise<Buffer> {
	const declared = Number(res.headers.get("content-length"));
	if (declared > max) {
		await res.body?.cancel();
		throw new Error(`Response is ${kb(declared)}, over the ${kb(max)} limit`);
	}
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of res.body ?? []) {
		size += chunk.length;
		if (size > max) throw new Error(`Response is over the ${kb(max)} limit`);
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

function decode(buf: Buffer, type: string): string {
	let charset = type.match(/charset=["']?([\w-]+)/)?.[1];
	if (!charset && type.includes("html")) charset = buf.subarray(0, 4096).toString("latin1").match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1];
	try {
		return new TextDecoder(charset ?? "utf-8").decode(buf);
	} catch {
		return new TextDecoder().decode(buf);
	}
}

async function htmlPage(url: string, baseUrl: string, html: string): Promise<Page> {
	const { parseHTML } = await import("linkedom");
	const { Readability } = await import("@mozilla/readability");
	const TurndownService = (await import("turndown")).default;

	const doc = parseHTML(html).document;
	const docTitle = doc.querySelector("title")?.textContent?.trim() ?? "";
	const visible = visibleLength(parseHTML(html).document);
	const article = new Readability(doc as unknown as Document).parse();
	const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
	let markdown = article?.content ? turndown.turndown(article.content) : "";
	let title = article?.title || docTitle;

	// Readability sometimes keeps one block of a page, or nothing on app-like pages.
	// Defuddle recovers those (16% of HTML pages in a test of 175 real URLs) but loses
	// to Readability on ordinary articles, so it only runs as a fallback.
	const extracted = textLength(markdown);
	if (markdown.length < MIN_USEFUL || extracted < visible * 0.5) {
		const alt = await defuddle(html, baseUrl);
		if (alt && alt.content.length >= MIN_USEFUL && (markdown.length < MIN_USEFUL || textLength(alt.content) >= extracted * 1.5)) {
			markdown = alt.content;
			title ||= alt.title;
		}
	}
	markdown = stripDataUris(absoluteLinks(markdown, baseUrl)).trim();
	const page: Page = { url, title, content: markdown };
	if (markdown.length < MIN_USEFUL && /<script[\s>]/i.test(html)) {
		page.note = "Little text extracted; the page probably renders with JavaScript";
		if (!markdown) page.error = "No readable content (JavaScript-rendered page?)";
	}
	return page;
}

async function defuddle(html: string, url: string): Promise<{ title: string; content: string } | null> {
	try {
		const { parseHTML } = await import("linkedom");
		const { Defuddle } = await import("defuddle/node");
		const quiet = console.error;
		console.error = () => {};
		try {
			const result = await Defuddle(parseHTML(html).document as unknown as Document, url, { markdown: true, useAsync: false });
			return { title: result.title ?? "", content: result.content ?? "" };
		} finally {
			console.error = quiet;
		}
	} catch {
		return null;
	}
}

async function pdfPage(url: string, buf: Buffer): Promise<Page> {
	const { extractText, getDocumentProxy } = await import("unpdf");
	const pdf = await getDocumentProxy(new Uint8Array(buf));
	const { text } = await extractText(pdf, { mergePages: false });
	const pages = text.map((page, i) => `<!-- page ${i + 1} -->\n${page.trim()}`);
	const info = (await pdf.getMetadata().catch(() => null))?.info as { Title?: unknown } | undefined;
	const title = typeof info?.Title === "string" ? info.Title : "";
	if (!pages.some((page) => page.length > 20)) {
		const file = await save(url, buf, ".pdf");
		return { url, title, content: "", error: `No text layer (scanned PDF?); saved to ${file}` };
	}
	return { url, title, content: pages.join("\n\n") };
}

function visibleLength(doc: { querySelectorAll(s: string): Iterable<{ remove(): void }>; body?: { textContent: string | null } | null }): number {
	for (const node of doc.querySelectorAll("script, style, noscript, template")) node.remove();
	return (doc.body?.textContent ?? "").replace(/\s+/g, " ").trim().length;
}

/** Markdown length without link targets and images, so long URLs don't count as content. */
function textLength(markdown: string): number {
	return markdown.replace(/\]\([^)\s]*\)?/g, "]").replace(/!\[[^\]]*\]?/g, "").replace(/\s+/g, " ").trim().length;
}

function absoluteLinks(markdown: string, base: string): string {
	return markdown.replace(/(\]\()(?!https?:|#|mailto:|data:)([^)\s]+)/g, (match, open: string, href: string) => {
		try {
			return open + new URL(href, base).href;
		} catch {
			return match;
		}
	});
}

/** Inline base64 images can be megabytes of noise. */
function stripDataUris(text: string): string {
	return text.replace(/data:[\w/+.-]+;base64,[A-Za-z0-9+/=]{200,}/g, "data:(omitted)");
}

function extFor(type: string): string {
	const sub = type.split(";")[0]?.split("/")[1] ?? "";
	return /^[a-z0-9]{1,5}$/.test(sub) ? `.${sub}` : ".bin";
}

export async function save(url: string, data: string | Buffer, ext: string): Promise<string> {
	await mkdir(OUT_DIR, { recursive: true });
	const slug = url.replace(/^https?:\/\//, "").replace(/[^\w.-]+/g, "_").slice(0, 60);
	const file = join(OUT_DIR, `${slug}-${createHash("sha1").update(url).digest("hex").slice(0, 8)}${ext}`);
	await writeFile(file, typeof data === "string" ? data : new Uint8Array(data));
	return file;
}

export function kb(bytes: number): string {
	return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;
}
