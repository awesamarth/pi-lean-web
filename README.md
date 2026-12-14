# pi-lean-webaccess

`web_search` and `web_fetch` for [Pi](https://pi.dev). No API keys, no browser, and pages come back in the first call.

```sh
pi install npm:pi-lean-webaccess
```

## What it does

**`web_search`** takes one or more queries and runs them in parallel. Filters: `recency` (day, week, month, year) and `domains` (`-site.com` excludes).
- If your current model is on a ChatGPT plan (`openai-codex`, or `openai` with Sign in with ChatGPT), it uses OpenAI's hosted search and returns a short cited answer.
- Otherwise it uses keyless endpoints, in this order: Exa, Tavily, TinyFish (the same keyless modes OpenCode uses). Set `EXA_API_KEY` for higher Exa limits.
- If one backend fails or is rate-limited, the next is tried; OpenAI comes last when you're not on a ChatGPT plan.

**`web_fetch`** takes up to 10 URLs and returns them as markdown.
- **Docs sites:** markdown is requested first; many docs sites (Mintlify, Cloudflare, Vercel) send it directly.
- **HTML:** goes through Readability. Defuddle takes over when Readability keeps only part of the page.
- **PDFs:** read locally with unpdf.
- **Images and other binaries:** saved to a temp file, and the path is returned.
- **GitHub:** repo, tree and file URLs are shallow-cloned (with `gh` if installed, else `git`), and the local path is returned so the agent can `read` and `rg` them. Repos over 350 MB are skipped. Issue and PR URLs return the thread as markdown.
- **Context budget:** all pages in one call share 30k characters. Short pages come back whole. Long pages are cut, and their full text is saved to a file the agent can read or grep.

## Prompt cost

| Setup | Tokens per request |
|---|---|
| Codemode active | ~15 (one `web` namespace line) |
| Codemode off | ~310 (both tools declared) |

Heavy modules load only on the first call that needs them.

## Compared with pi-web-access

| | pi-web-access | pi-lean-webaccess |
|---|---|---|
| Code | ~37,500 lines | ~780 lines |
| Install | 76 MB | 18 MB |
| Tools | 4 + `web_enable` | 2 |
| Several URLs | titles first, then a `get_search_content` call per page | content in the first call |

Not included: other search providers, the curator UI, video, answer mode, and cookie-authenticated fetches.
