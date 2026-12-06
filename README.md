# ⚡ TokenWatcher

**Evaluation and monitoring for Claude Code agent runs.**

Most teams shipping LLM agents have no answer to the question *"how do we know
it isn't silently getting worse?"* TokenWatcher answers it. It reads the session
files Claude Code writes locally, scores every task, and compares this week's
behaviour against a rolling baseline — so quality regressions surface as alerts
instead of as a vague feeling that things got worse.

It is also a live cost dashboard, which is where it started.

![dashboard](docs/screenshot.png)

> **Note:** This runs **locally on your own machine** and shows **your own** Claude Code usage. It is not a hosted service — each person who runs it sees their own data.

---

## 60-second quickstart

You need [Node.js](https://nodejs.org/) 16+ and at least one Claude Code
session already on this machine (so `~/.claude/projects/` has data to read).

```bash
git clone https://github.com/ronnie-programmer/TokenWatcher.git
cd TokenWatcher
npm install     # 3 dependencies: express, chokidar, open
npm start
```

**What happens next:**

1. The server prints `TokenWatcher → http://localhost:3737` and opens that URL in
   your browser automatically.
2. Your **entire** existing history is parsed on the first scan — KPI cards,
   the daily cost chart, per-project and per-model breakdowns, the heatmap and
   the cost-per-task list are populated immediately. There is no empty state to
   wait through.
3. Leave it open. Keep using Claude Code in another terminal and the dashboard
   updates itself within a few seconds — pushed over SSE, no reload.

**Prefer the terminal?** Same data, no browser:

```bash
npm run terminal
```

Totals, top projects, models, tools and the last seven days, redrawn in place
as you work. `Ctrl+C` to exit.

**On a different port:** `PORT=4000 npm start`.

Further reading: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how it works
internally, [CONTRIBUTING.md](CONTRIBUTING.md) to change it.

---

## Features

### Live Monitoring
- **Auto-updates** — dashboard refreshes instantly every time Claude Code responds, no page reload needed
- **Live burn rate** — shows $/hr and output tokens/hr over the last 60 minutes; falls back to average $/active-hour when idle
- **Live activity feed** — scrolling log of new token events as they happen

### Cost & Usage Analytics
- **6 KPI cards** — total tokens, output tokens, cache tokens saved, all-time API cost, burn rate, plan usage
- **Daily cost chart** — selectable date ranges: 7D / 30D / 3M / 1Y / All time
- **Cost per task** — breaks down cost by individual user prompt (one prompt = one task)
- **Per-model breakdown** — cost and token split across Sonnet / Opus / Haiku
- **Per-project breakdown** — which projects consumed the most tokens and cost

### Activity Heatmap
- **Day-of-week × hour grid** — see exactly when you use Claude Code most
- Toggle between **cost** and **message count** views
- Reflects your local timezone

### Tool Usage
- **Call frequency** per tool (Bash, Edit, Read, Write, etc.)
- **Average output tokens** per tool call

### Regression Alerts — the core of TokenWatcher
- **Baseline vs. current** — compares a trailing **7-day** window against an
  **EWMA baseline** over the preceding 30 days, so the baseline tracks how you
  actually work rather than a fixed constant
- **Z-score severity** — a metric drifting 2.5σ from baseline raises a
  `warning`; 4σ upgrades it to `critical`
- **Guarded against noise** — requires a minimum number of baseline days and
  current tasks before it will alert, so one bad afternoon doesn't fire
- **Metrics watched** — cost per task, and the overall quality-flag rate (the
  share of tasks tripping any of the six flags below)
- **Only worsening moves alert** — an equally large improvement is ignored

> **Status:** alerts are computed on every scan and shipped in the
> `/api/stats` and SSE payloads as `regressionAlerts`, but the dashboard does
> not render them yet. Until it does, read them from the API:
> `curl -s localhost:3737/api/stats | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(JSON.parse(d).regressionAlerts))"`

### Refusal Detection
- Flags assistant turns matching seven conservative refusal patterns, and feeds
  those flags into the regression baseline above

### Quality Flags (configurable thresholds)
- 🚨 **Runaway outputs** — flags responses over a token threshold (default 8,000)
- 🔁 **Edit thrash** — flags files edited repeatedly in the same session (default 4×)
- 🐛 **Debug loops** — flags tasks with an unusually high tool-call count (default 8+)
- 📈 **Tool-call spikes** — flags tasks using several times the median tool calls (default 3×)
- 💸 **Cost outliers** — flags tasks costing several times the median (default 4×)

All five thresholds are adjustable live with sliders — no restart needed. The
sliders re-filter data already in the browser; the server's regression baseline
uses the fixed defaults above, which are kept in sync with the slider defaults.

---

## Ways to run it

| Command | What it does |
|---------|--------------|
| `npm start` | Web dashboard on `http://localhost:3737`, opens your browser |
| `npm run terminal` | Same data rendered in the terminal, no browser |
| `PORT=4000 npm start` | Web dashboard on a port of your choosing |
| `npm link` then `tokenwatcher` / `tokenwatcher-terminal` | Run either mode from anywhere as a global command |

---

## Troubleshooting

**"Cannot GET /" or page won't load**
- Make sure the server is still running in your terminal (`npm start`)
- Confirm you're visiting `http://localhost:3737` — not `https://`

**"No data / 0 sessions"**
- You need [Claude Code](https://claude.ai/code) installed and used at least once so there's session data to read
- Session files live at `~/.claude/projects/` — check that folder exists

**Port already in use**
- Another process is on port 3737. Start on a free port instead: `PORT=4000 npm start`, then visit `http://localhost:4000`

**Charts don't render**
- The dashboard loads Chart.js from a CDN, so the page needs network access on first load. Your session data still never leaves the machine.

---

## How It Works

```
Claude Code writes to → ~/.claude/projects/*.jsonl
                                  ↓
            server.js watches those files (chokidar)
                                  ↓
     parses token usage, tool calls, file edits, timestamps
                                  ↓
          aggregates tasks, heatmap, burn rate, flags
                                  ↓
        pushes update to connected browsers via SSE
                                  ↓
         index.html re-renders the live dashboard
```

### File Structure

| File | Purpose |
|------|---------|
| `server.js` | Express backend — scans JSONL session files, computes analytics, watches for changes, streams via SSE, and renders terminal mode |
| `public/index.html` | Dashboard UI — Chart.js charts, heatmap, quality flags, otherwise vanilla JS |
| `bin/cli.js`, `bin/terminal.js` | Thin wrappers so the two modes can be installed as global commands |
| `docs/` | [Landing page](docs/index.html), [architecture notes](docs/ARCHITECTURE.md), screenshot |
| `license-server/` | Standalone Express + SQLite licensing service for a Pro tier. Not started by `npm start`, and the dashboard does not call it today — see [ARCHITECTURE.md §8](docs/ARCHITECTURE.md) |

---

## Key Concepts

| Concept | What it is |
|---------|-----------|
| **JSONL** | JSON Lines — one JSON object per line. Claude Code appends a record to these files after every response. |
| **SSE** | Server-Sent Events — one-way real-time push from server → browser. Simpler than WebSockets for a read-only feed. |
| **chokidar** | Node.js filesystem watcher. Fires an event the moment a session file changes, triggering a rescan. |
| **Deduplication** | Claude Code writes the same API response to multiple nodes in its conversation tree. We track `message.id` to count each response exactly once. |
| **Task segmentation** | Each user prompt starts a new "task." All tokens until the next user message are attributed to that task, giving a per-prompt cost breakdown. |
| **Burn rate** | Cost of all assistant messages in the last 60 minutes, expressed as $/hr. Falls back to average $/active-hour when there's been no recent activity. |

---

## Notes & Limitations

- **Cost is an estimate** based on public Anthropic API pricing. If you're on a flat-rate plan (Pro/Max), the cost shown is what the same usage *would* cost on the raw API — not your actual bill.
- **Plan token limits are community estimates** — Anthropic does not publish exact daily caps.
- **Task detection is a heuristic** — edge cases exist in Claude Code's conversation-tree format; treat per-task costs as close estimates.
- Only reads session files currently present in `~/.claude/projects/` on this machine.
- **Regression alerts are API-only for now** — computed and served, not yet drawn in the dashboard.
- **The dashboard loads Chart.js from a CDN**, so the page needs network access even though your data stays local.
- **Every refresh re-reads the full history** — there is no incremental parse, so first scan time grows with your Claude Code history.

---

## Contributing

Issues and pull requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md)
for setup, what to verify by hand, and the parts of `server.js` worth knowing
about before you patch them.

---

## License

MIT — free to use and modify.
