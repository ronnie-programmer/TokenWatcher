# TokenWatcher Architecture

How the pieces actually fit together, grounded in the code as it stands.
Line references are to `server.js` unless stated otherwise.

```
~/.claude/projects/<encoded-project>/<session>.jsonl
                    │
                    │  chokidar watch (depth 2) + 7s fallback poll
                    ▼
            scanAll()  ──►  parseSessionFile()   one pass per file
                    │
                    ▼
            aggregateStats()  ──►  computeRegressionAlerts()
                    │
        ┌───────────┴────────────┐
        ▼                        ▼
  GET /api/stats            GET /api/events (SSE)
        │                        │
        └────────► public/index.html (vanilla JS + Chart.js)
```

There is no database, no cache, and no persisted state in the tracker. Every
refresh re-reads every session file from disk and recomputes everything. That
is deliberate: the full event history already lives in the JSONL files, so
re-deriving from source removes any chance of a stale in-memory baseline
surviving a bug fix or a missed restart. It also means startup cost scales with
your Claude Code history.

---

## 1. Input: Claude Code session files

Claude Code writes one JSON object per line (JSONL) into
`~/.claude/projects/`. One directory per working directory, one `.jsonl` file
per session. The directory name is the absolute path with `/` replaced by `-`,
which `projectDisplayName()` decodes back into a readable label (it also strips
the `--claude-worktrees-*` suffix and a leading `Coding-`/`Coding-Projects-`).

`PROJECTS_DIR` is `path.join(os.homedir(), '.claude', 'projects')` and is only
ever opened for reading. If the directory does not exist, `scanAll()` returns
empty structures rather than failing.

Each line is parsed with a `try/catch` that skips unparseable lines, so a
half-written line at the tail of a live session file is harmless.

### Records that matter

Two record shapes drive everything:

**User prompts** — `isUserPrompt()` accepts a record only when
`message.role === 'user'`, it is not `isSidechain` or `isMeta`, it has real
text content (not a `tool_result` block), and the text is not a slash-command
wrapper (`<command…`, `<local-command…`, `<user-prompt-submit…`) or a
`Caveat: The messages below…` harness injection. Everything else is ignored.

**Assistant messages with usage** — any record whose `message.usage` exists.
From it TokenWatcher reads `input_tokens`, `output_tokens`,
`cache_creation_input_tokens`, `cache_read_input_tokens`, the `model`, and the
`tool_use` blocks in `message.content`.

### Deduplication

Claude Code stores conversations as a tree and writes the same API response
under multiple nodes. Two guards keep counts honest inside a file:

- `seenMsgIds` — a `Set` of `message.id`; a repeat is skipped entirely.
- `seenPrompts` — `sessionId::firstOneHundredTwentyChars`; a repeat prompt does
  not open a second task.

Without these, cost and token totals inflate by whatever the branching factor
of your session happened to be.

---

## 2. Cost model

`PRICING` is a hardcoded table of public Anthropic API per-million-token rates
for Sonnet, Opus, and Haiku, with separate cache-write and cache-read rates.
`getPricing()` matches by model-ID prefix, so `claude-sonnet-4-5-20250101`
resolves to the `claude-sonnet-4-5` row; anything unrecognised falls back to
Sonnet-class pricing. `calcCost()` is the obvious sum of the four token classes
divided by 1,000,000.

This is an *estimate of API-equivalent cost*. On a Pro/Max flat-rate plan it is
what the same usage would have cost on the raw API, not your bill.

---

## 3. Task segmentation

A "task" is one user prompt and everything the assistant did in response to it.
`parseSessionFile()` keeps a `currentTask` open; the next qualifying user prompt
closes it (`closeTask()`) and opens a new one. A task is only kept if it
accumulated cost or tool calls, which drops empty/aborted turns.

Each task carries: session id, project, timestamp and end timestamp, a 90-char
prompt preview, cost, input/output tokens, tool-call count, assistant-turn
count, and a `flags` object.

This is a heuristic. Claude Code's conversation tree has edge cases, so
per-task costs are close estimates rather than exact attributions.

---

## 4. Detectors

Six per-task flags. Four are decided while parsing; two need a global baseline
and are filled in later in `aggregateStats()`.

| Flag | Rule | Constant |
|------|------|----------|
| `runaway` | any single assistant message emits ≥ 8,000 output tokens | `RUNAWAY_DEFAULT` |
| `thrash` | the same file is touched by `Edit`/`Write`/`MultiEdit`/`NotebookEdit` ≥ 4 times in a session | `THRASH_DEFAULT` |
| `debug` | the task closes with ≥ 8 tool calls | `DEBUG_DEFAULT` |
| `refusal` | any assistant text in the task matches a refusal pattern | `REFUSAL_PATTERNS` |
| `spike` | task tool calls ≥ 3× the mean tool calls per task, across all tasks | `TOOLSPIKE_MULT_DEFAULT` |
| `outlier` | task cost ≥ 4× the mean cost per task, across all tasks | `COSTOUTLIER_MULT_DEFAULT` |

`spike` and `outlier` cannot be decided during streaming — they are relative to
`avgToolCallsPerTask` / `avgCostPerTask`, which only exist once every file has
been read.

### Refusal detection

`REFUSAL_PATTERNS` is seven word-boundaried regexes over the assistant's *text*
blocks (tool-use-only turns are skipped), matching outright declines — "I can't
help with", "I'm sorry, but I can't", "I must decline", and similar. It is
deliberately conservative: multi-word, anchored patterns, so ordinary caveats
("I can't be sure whether…") do not trip it. `detectRefusal()` returns a
~140-character snippet around the match for display. This is a rule-based
assertion, not a model call — there is no LLM anywhere in TokenWatcher.

### Threshold sliders

`public/index.html` exposes five sliders (runaway tokens, thrash count, debug
tool calls, spike multiplier, cost-outlier multiplier). They re-filter data
already delivered to the browser and take effect without a restart. They do
**not** feed back into the server-side baseline — there is no per-client server
state — which is why the `*_DEFAULT` constants are kept equal to the slider
defaults, so the server's view matches what a user sees at default settings.

---

## 5. Regression alerts

`computeRegressionAlerts(tasks)` is the layer that turns per-task flags into
"is this getting worse?". It runs over the **full** task list, before the
top-100-by-cost slice that goes to the client, so the baseline is not biased
toward expensive days.

1. **Bucket** every task by project and UTC calendar day into
   `{ taskCount, flaggedCount, costSum }`. A task counts as flagged if any of
   the six flags is set.
2. **Split** the series into a current window (trailing 7 days) and a baseline
   window (the 30 days before it). Only days with activity are data points —
   idle days are not treated as zero, which would drag the baseline down.
3. **Guard**: skip the project unless the baseline has ≥ 5 active days and the
   current window has ≥ 3 tasks.
4. **Baseline**: `ewmaMeanVar()` computes an exponentially-weighted mean and
   variance with `alpha = 0.25` — the same recurrence shape as Welford's online
   algorithm but with fixed decay, so recent days weigh more than stale ones.
5. **Score**: `z = (current - mean) / max(stddev, floor)`. The floor is
   absolute for flag rate (0.02) and relative for cost per task (5% of the
   baseline mean, minimum 0.0005), which stops a near-zero-variance baseline
   from manufacturing enormous z-scores.
6. **Alert** only on a worsening move (`current > mean`): z ≥ 2.5 is a
   `warning`, z ≥ 4 upgrades to `critical`. An equally large drop is an
   improvement and is silently ignored.

Two metrics are watched today: quality-flag rate and cost per task. Alerts are
returned sorted by z-score, each with a plain-English `summary`.

> **Current status:** alerts are computed and shipped in the `/api/stats` and
> SSE payloads as `regressionAlerts`, but `public/index.html` does not render
> them yet. Today you see them by reading the API:
> `curl -s localhost:3737/api/stats | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(JSON.parse(d).regressionAlerts))"`

---

## 6. Delivery: SSE plus a fallback poll

`refresh()` rescans, rebuilds `lastStats`, and broadcasts to every connected
`GET /api/events` client as a Server-Sent Event. An `isScanning` guard makes
concurrent triggers a no-op rather than a pile-up.

Two things trigger a refresh:

- **chokidar** watching `PROJECTS_DIR` (`depth: 2`, `ignoreInitial: true`) on
  `add` and `change`.
- **A 7-second interval poll** (`POLL_INTERVAL_MS`). Native OS file watching
  (FSEvents/inotify) can silently drop events under rapid writes or
  atomic rename-over-write patterns; when that happened the dashboard sat on
  stale data until a manual refresh. The poll bounds staleness at one interval.

`GET /api/stats` serves `lastStats` if present, otherwise scans on demand.

### Endpoints

| Route | Purpose |
|-------|---------|
| `GET /` (static) | `public/index.html` |
| `GET /api/stats` | Full aggregate snapshot as JSON |
| `GET /api/events` | SSE stream; pushes the same snapshot on every refresh |

The payload contains `totals`, `byModel`, `byProject`, `byTool`, `sessions`,
`daily`, `tasks` (top 100 by cost), `taskCount`, `avgToolCallsPerTask`,
`avgCostPerTask`, `regressionAlerts`, `messages`, `fileEdits` (top 100 with ≥ 2
edits), `heatmap`, and `updatedAt`.

---

## 7. Terminal mode

`--terminal` / `-t` (also `npm run terminal`, or the `tokenwatcher-terminal` bin)
skips Express entirely. Same `scanAll()` / `aggregateStats()` pipeline, same
chokidar watch and fallback poll; `renderTerminal()` draws totals, projects,
models, top tools, and the last seven days with ANSI colours and block-character
bars, redrawing the whole screen on each refresh.

---

## 8. The license server

`license-server/` is a **separate** Express + SQLite service (`PORT` 4141 by
default). It is not started by `npm start`, it is not a dependency of the
tracker, and nothing in `server.js` or `public/index.html` currently calls it.
It exists to support a paid "Pro" tier; the client-side half of that has not
been built.

**Storage** (`db.js`, better-sqlite3, WAL mode): a `licenses` table (email,
plan, seats, issued/expiry, Stripe customer + session ids, revocation) and an
`activations` table (one row per license × machine id, unique). A partial
unique index on `stripe_session_id` dedupes webhook redelivery while letting
admin-issued licenses share a `NULL`.

**Key handling** (`auth.js`): keys look like `TW-XXXXX-XXXXX-XXXXX-XXXXX` and
are generated from `crypto.randomBytes`. Two digests are stored per key — a
salted PBKDF2-SHA256 hash (200,000 iterations) that is the only thing trusted
for verification, and an unsalted SHA-256 `lookup_hash`, indexed and unique,
used purely to find the candidate row in O(1). Because keys are
server-generated with high entropy rather than user-chosen, the unsalted lookup
digest does not reintroduce a rainbow-table risk. Admin-secret and Stripe
signature checks both use `timingSafeEqual`.

**Endpoints** (`server.js`):

| Route | Auth | Purpose |
|-------|------|---------|
| `GET /version` | public | Latest published version, from `version.json` or the `LATEST_VERSION` env var, for a client auto-update check |
| `POST /licenses/validate` | public | `{key, machine_id}` → `{valid, plan, expires_at, seats}` or `{valid:false, reason}`. Registers/touches an activation and enforces the seat limit |
| `POST /admin/licenses` | admin secret | Manual issuance; returns the raw key exactly once |
| `GET /admin/licenses` | admin secret | List licenses plus activation summary; never returns either hash |
| `POST /admin/licenses/:id/revoke` | admin secret | Set `revoked_at` |
| `POST /webhooks/stripe` | Stripe signature | On `checkout.session.completed`, issue a license for the customer email, taking `plan`/`seats` from session metadata |

Validation deliberately answers `200 {valid:false, reason}` for every business
rejection (not found, revoked, expired, seat limit) so a client can distinguish
"the server said no" from "the server is unreachable" and only fail soft on the
latter.

**Secrets**: `TOKENWATCHER_ADMIN_SECRET` and `STRIPE_WEBHOOK_SECRET` (names
still carry the pre-rename prefix). Both have hardcoded dev fallbacks so the
server boots locally, and both warn loudly on startup when the fallback is in
use. The admin secret is the only gate on license issuance, so the fallback is
unsafe anywhere reachable. See `license-server/.env.example`.

**Tests**: `npm test` in `license-server/` runs `smoke_test.js` and
`webhook_test.js`.

---

## Known limits

- Costs are estimates from public API pricing, not billing data.
- Plan-usage limits in the dashboard are community estimates; Anthropic does
  not publish exact caps.
- Task segmentation is heuristic.
- Every refresh re-reads the entire history; there is no incremental parse.
- The dashboard loads Chart.js from a CDN, so the UI needs network access on
  first load even though all data stays local.
- Regression alerts have no UI yet (see section 5).
