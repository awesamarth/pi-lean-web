// GitHub URLs: repos, trees and files become a shallow clone the agent can read and grep;
// issues and PRs become one markdown document. Anything else falls back to a normal fetch.
import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "./fetch.ts";

const MAX_REPO_MB = 350;
const NOT_OWNERS = new Set(["orgs", "settings", "features", "marketplace", "topics", "sponsors", "apps", "login", "search", "explore", "collections", "trending", "notifications", "pulls", "issues", "users"]);
const clones = new Map<string, Promise<string | null>>();
// Each Pi process clones into its own folder and removes it on exit; folders left by
// processes that died are removed on the next clone.
const REPOS = join(tmpdir(), "pi-lean-web", "repos");
const MINE = join(REPOS, String(process.pid));
let swept = false;

async function sweep(): Promise<void> {
	if (swept) return;
	swept = true;
	process.once("exit", () => rmSync(MINE, { recursive: true, force: true }));
	for (const name of await readdir(REPOS).catch(() => [])) {
		const pid = Number(name);
		if (!pid || pid === process.pid) continue;
		try {
			process.kill(pid, 0);
		} catch {
			await rm(join(REPOS, name), { recursive: true, force: true });
		}
	}
}

function run(cmd: string, args: string[], signal?: AbortSignal, timeout = 20_000): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(cmd, args, { signal, timeout, maxBuffer: 20 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
	});
}

let ghInstalled: Promise<boolean> | undefined;
const hasGh = () => (ghInstalled ??= run("gh", ["--version"]).then(() => true, () => false));

export async function fetchGitHub(url: URL, signal?: AbortSignal): Promise<Page | null> {
	const [owner, repo, kind, ...rest] = url.pathname.split("/").filter(Boolean);
	if (!owner || !repo || NOT_OWNERS.has(owner)) return null;
	const slug = `${owner}/${repo.replace(/\.git$/, "")}`;
	if ((kind === "issues" || kind === "pull") && /^\d+$/.test(rest[0] ?? "")) {
		return issueOrPr(url.href, slug, kind, rest[0]!, signal);
	}
	if (kind && kind !== "tree" && kind !== "blob") return null;
	const [ref, ...path] = rest;
	const dir = await clone(slug, ref, signal);
	if (!dir) return null;
	const target = join(dir, ...path);
	const info = await stat(target).catch(() => null);
	if (!info) return null;
	const head = `Shallow clone of ${slug}${ref ? `@${ref}` : ""} at ${dir}. Use read, ls and rg there.`;
	if (info.isFile()) {
		const data = await readFile(target);
		if (data.subarray(0, 8000).includes(0)) return { url: url.href, title: path.join("/"), content: "", note: `${head}\nBinary file: ${target}` };
		return { url: url.href, title: `${slug}/${path.join("/")}`, content: data.toString("utf8"), note: head };
	}
	const entries = (await readdir(target, { withFileTypes: true }))
		.filter((e) => e.name !== ".git")
		.map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
		.sort();
	const readme = entries.find((name) => /^readme(\.|$)/i.test(name));
	const readmeText = readme ? await readFile(join(target, readme), "utf8").catch(() => "") : "";
	const listing = `## ${path.length ? path.join("/") : "Files"}\n${entries.slice(0, 200).join("\n")}${entries.length > 200 ? `\n… ${entries.length - 200} more` : ""}`;
	return { url: url.href, title: slug, content: `${listing}${readmeText ? `\n\n## ${readme}\n${readmeText}` : ""}`, note: head };
}

function clone(slug: string, ref: string | undefined, signal?: AbortSignal): Promise<string | null> {
	const key = `${slug}@${ref ?? ""}`;
	let pending = clones.get(key);
	if (!pending) {
		pending = doClone(slug, ref, signal);
		clones.set(key, pending);
		pending.then((dir) => dir || clones.delete(key));
	}
	return pending;
}

async function doClone(slug: string, ref: string | undefined, signal?: AbortSignal): Promise<string | null> {
	await sweep();
	const gh = await hasGh();
	if (gh) {
		const kb = Number(await run("gh", ["api", `repos/${slug}`, "--jq", ".size"], signal).catch(() => "0"));
		if (kb / 1024 > MAX_REPO_MB) return null;
	}
	const dir = join(MINE, `${slug.replace("/", "__")}${ref ? `@${ref.replace(/[^\w.-]/g, "_")}` : ""}`);
	await rm(dir, { recursive: true, force: true });
	const opts = ["--depth", "1", "--single-branch", ...(ref ? ["--branch", ref] : [])];
	const args = gh ? ["repo", "clone", slug, dir, "--", ...opts] : ["clone", ...opts, `https://github.com/${slug}.git`, dir];
	try {
		await run(gh ? "gh" : "git", args, signal, 90_000);
		return dir;
	} catch {
		await rm(dir, { recursive: true, force: true });
		return null;
	}
}

interface Comment {
	author: string;
	date: string;
	body: string;
}

interface Thread {
	title: string;
	state: string;
	author: string;
	body: string;
	comments: Comment[];
	files?: string[];
}

async function issueOrPr(url: string, slug: string, kind: string, num: string, signal?: AbortSignal): Promise<Page | null> {
	const isPr = kind === "pull";
	const thread = (await hasGh()) ? await viaGh(slug, isPr, num, signal).catch(() => null) : null;
	const t = thread ?? (await viaRest(slug, num, signal));
	if (!t) return null;
	const parts = [`**${isPr ? "PR" : "Issue"} #${num}** · ${t.state} · by @${t.author}`, t.body.trim() || "(no description)"];
	if (t.files?.length) parts.push(`## Files (${t.files.length})\n${t.files.slice(0, 100).join("\n")}`);
	if (t.comments.length) {
		parts.push(`## Comments (${t.comments.length})`);
		for (const c of t.comments) parts.push(`### @${c.author} · ${c.date.slice(0, 10)}\n${c.body.trim()}`);
	}
	if (isPr) parts.push(`Diff: \`gh pr diff ${num} -R ${slug}\``);
	return { url, title: t.title, content: parts.join("\n\n") };
}

async function viaGh(slug: string, isPr: boolean, num: string, signal?: AbortSignal): Promise<Thread> {
	const fields = ["title", "state", "author", "body", "comments", ...(isPr ? ["files", "reviews"] : [])];
	const j = JSON.parse(await run("gh", [isPr ? "pr" : "issue", "view", num, "-R", slug, "--json", fields.join(",")], signal));
	type Raw = { author?: { login?: string }; createdAt?: string; submittedAt?: string; body?: string; state?: string };
	const toComment = (c: Raw): Comment => ({ author: c.author?.login ?? "?", date: c.createdAt ?? c.submittedAt ?? "", body: c.body ?? "" });
	const reviews: Raw[] = (j.reviews ?? []).filter((r: Raw) => r.body?.trim());
	const comments = [...(j.comments ?? []), ...reviews.map((r) => ({ ...r, body: `[review: ${r.state?.toLowerCase()}] ${r.body}` }))]
		.map(toComment)
		.sort((a, b) => a.date.localeCompare(b.date));
	const files = (j.files ?? []).map((f: { path: string; additions: number; deletions: number }) => `${f.path} (+${f.additions} −${f.deletions})`);
	return { title: j.title, state: j.state?.toLowerCase(), author: j.author?.login ?? "?", body: j.body ?? "", comments, files };
}

async function viaRest(slug: string, num: string, signal?: AbortSignal): Promise<Thread | null> {
	const get = async (path: string) => {
		const res = await fetch(`https://api.github.com/repos/${slug}/${path}`, { headers: { Accept: "application/vnd.github+json", "User-Agent": "pi-lean-webaccess" }, signal });
		if (!res.ok) return null;
		return res.json();
	};
	const issue = await get(`issues/${num}`);
	if (!issue) return null;
	const comments = ((await get(`issues/${num}/comments?per_page=100`)) ?? []) as { user?: { login?: string }; created_at: string; body?: string }[];
	return {
		title: issue.title,
		state: issue.state,
		author: issue.user?.login ?? "?",
		body: issue.body ?? "",
		comments: comments.map((c) => ({ author: c.user?.login ?? "?", date: c.created_at, body: c.body ?? "" })),
	};
}
