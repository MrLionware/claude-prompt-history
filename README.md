# Claude Prompt History

A reactive web app to browse, search, and explore your entire Claude Code prompt history with Claude's responses.

![License](https://img.shields.io/badge/license-MIT-blue.svg)

## Features

- **Full prompt history** — Displays all Claude Code inputs across all sessions and projects
- **Claude responses** — View Claude's response for each prompt, loaded on demand and cached locally
- **Fuzzy search** — Powered by [uFuzzy](https://github.com/leeoniya/uFuzzy) with typo tolerance, out-of-order matching, and relevance ranking
- **Search responses** — Toggle to search across Claude's responses instead of prompts
- **Project filter** — Filter by project via dropdown
- **Session grouping** — Group prompts by session with collapsible headers
- **Pasted content** — Expandable sections showing pasted text (resolves hash references from paste-cache)
- **Real-time updates** — New prompts appear instantly via Server-Sent Events + `fs.watch()` (no polling)
- **Local database** — All data is synced to a local `db.jsonl` on first run; the app becomes self-contained
- **Dark theme** — GitHub-dark inspired UI, responsive layout
- **Keyboard shortcuts** — `/` or `Cmd+K` to focus search, `Escape` to clear

## How it works

Claude Code stores prompt history in `~/.claude/history.jsonl` and conversation data in `~/.claude/projects/`. This app:

1. Reads all prompts from `history.jsonl`
2. Extracts Claude's responses from session JSONL files by walking the message tree
3. Resolves pasted content hashes from `~/.claude/paste-cache/`
4. Caches everything in a local `db.jsonl` so subsequent loads are instant
5. Watches `history.jsonl` for changes and pushes new entries via SSE

## Quick start

```bash
git clone https://github.com/calebrubiano/claude-prompt-history.git
cd claude-prompt-history
node server.js
```

Open http://localhost:3200

No dependencies required — uses only Node.js built-in modules and CDN imports for the frontend ([Arrow.js](https://arrow-js.com/), [uFuzzy](https://github.com/leeoniya/uFuzzy)).

## Configuration

- **Port**: Set `PORT` environment variable (default: `3200`)
- **History file**: Reads from `~/.claude/history.jsonl` (standard Claude Code location)

## Tech stack

- **Backend**: Node.js (zero dependencies — `http`, `fs`, `path`, `os`)
- **Frontend**: [Arrow.js](https://arrow-js.com/) for reactive state, [uFuzzy](https://github.com/leeoniya/uFuzzy) for fuzzy search
- **Database**: Local JSONL file (`db.jsonl`)
- **Real-time**: Server-Sent Events + `fs.watch()`

## License

[MIT](LICENSE)
