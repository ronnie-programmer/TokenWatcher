# Contributing to TokenWatcher

Thanks for taking a look. TokenWatcher is a small, dependency-light project —
three runtime dependencies and two source files that matter — so getting from
"cloned it" to "changed something" should take a few minutes.

## Getting set up

```bash
git clone https://github.com/ronnie-programmer/TokenWatcher.git
cd TokenWatcher
npm install
npm start          # dashboard on http://localhost:3737
npm run terminal   # same data, rendered in the terminal
```

You need Node.js 16+ and at least one Claude Code session on this machine, so
that `~/.claude/projects/` contains `.jsonl` files to read. Everything is read
from that directory; TokenWatcher never writes to it.

To run on a different port: `PORT=4000 npm start`.

## Where things live

| Path | What it is |
|------|------------|
| `server.js` | The whole backend: JSONL parsing, cost math, task segmentation, quality flags, regression alerts, SSE, and the terminal renderer |
| `public/index.html` | The whole dashboard: markup, CSS, and vanilla JS in one file |
| `bin/cli.js`, `bin/terminal.js` | Thin wrappers that `require('../server.js')` |
| `license-server/` | A separate Express + SQLite service for TokenWatcher Pro licensing. Not started by `npm start`, and the dashboard does not talk to it today |
| `docs/` | Landing page (`index.html`), architecture notes, screenshot |

`docs/ARCHITECTURE.md` explains the data flow in more detail; read it before
changing anything in the parsing or aggregation path.

## Testing your change

There is no test suite for the tracker yet. Verify by hand:

1. `npm start`, confirm the dashboard loads and the KPI cards are populated.
2. Use Claude Code in another terminal, and confirm the dashboard updates on
   its own within a few seconds (SSE push, or the 7-second fallback poll).
3. `npm run terminal` and confirm the terminal view still renders.
4. `curl -s localhost:3737/api/stats | head -c 400` to eyeball the payload.

The license server does have tests:

```bash
cd license-server
npm install
npm test          # smoke_test.js + webhook_test.js
```

If you add logic to `server.js` that is pure (pricing, z-scores, refusal
matching, task segmentation), a small test alongside it is very welcome — that
code is the part most worth protecting.

## Things worth knowing before you patch `server.js`

- **Deduplication is load-bearing.** Claude Code writes the same API response
  to multiple nodes of its conversation tree. `seenMsgIds` / `seenPrompts`
  keep each response and prompt counted once. Removing either inflates every
  cost number.
- **Costs are estimates.** The `PRICING` table is public Anthropic API pricing.
  If you add a model, add it there; unknown models fall back to Sonnet pricing.
- **The regression baseline needs the full task list**, not the top-100 slice
  that goes to the client. `computeRegressionAlerts` runs before that slice for
  exactly this reason.
- **Threshold sliders are display-only.** They re-filter data already in the
  browser. The server's baseline uses the fixed `*_DEFAULT` constants, which
  are deliberately kept in sync with the slider defaults.

## Pull requests

- Branch off `master`, keep the change focused, and describe what you saw before
  and after. Screenshots help a lot for UI changes.
- Match the surrounding style: no build step, no framework, no new runtime
  dependency unless there is no reasonable alternative. Comments in this
  codebase explain *why*, not *what* — keep that habit.
- Do not commit anything read out of `~/.claude/projects/`. Session files
  contain your real prompts and code.

## Reporting bugs

Open an issue using the bug report template. The most useful details are your
Node version, OS, whether you were in web or terminal mode, and any error
printed by the server. Please redact prompt text before pasting log output.
