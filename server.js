const express = require('express');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const chokidar = require('chokidar');
const os = require('os');

const TERMINAL_MODE = process.argv.includes('--terminal') || process.argv.includes('-t');

const app = express();
const PORT = Number(process.env.PORT) || 3737;
const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');

const PRICING = {
  'claude-sonnet-4-6': { input: 3.00, output: 15.00, cacheWrite: 3.75, cacheRead: 0.30 },
  'claude-sonnet-4-5': { input: 3.00, output: 15.00, cacheWrite: 3.75, cacheRead: 0.30 },
  'claude-opus-4-8':   { input: 15.00, output: 75.00, cacheWrite: 18.75, cacheRead: 1.50 },
  'claude-opus-4-7':   { input: 15.00, output: 75.00, cacheWrite: 18.75, cacheRead: 1.50 },
  'claude-opus-4-6':   { input: 15.00, output: 75.00, cacheWrite: 18.75, cacheRead: 1.50 },
  'claude-haiku-4-5':  { input: 0.80,  output: 4.00,  cacheWrite: 1.00,  cacheRead: 0.08 },
  default:             { input: 3.00,  output: 15.00, cacheWrite: 3.75,  cacheRead: 0.30 },
};

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

// Quality-flag heuristic: phrases that typically show up when the assistant
// declines/refuses a request outright, as opposed to a normal caveat or
// partial-completion note. Intentionally conservative (word-boundary'd,
// multi-word) to keep false positives low — this feeds a review list, not
// an auto-block, so an occasional miss/over-match is an acceptable tradeoff.
const REFUSAL_PATTERNS = [
  /\bi (?:can(?:'|no)?t|cannot|won'?t|am not able to|am unable to)\s+(?:help|assist|do that|comply|continue|provide|write|create|generate|complete|proceed)\b/i,
  /\bi'm (?:sorry|afraid),?\s*(?:but\s*)?i (?:can'?t|cannot|won'?t|am not able)\b/i,
  /\bi (?:must|have to|will) (?:decline|refuse)\b/i,
  /\bi'm not (?:able|going|willing) to (?:help|assist) with (?:that|this)\b/i,
  /\bthis (?:request|task) (?:goes against|violates|falls outside) (?:my|the) (?:guidelines|policy|policies)\b/i,
  /\bi don'?t (?:think i should|feel comfortable) (?:doing|with)\b/i,
  /\bas an ai(?:,? i)? (?:can'?t|cannot|am not able)\b/i,
];

// Regression Alerts (AgentWatch merge, layer 2): fixed thresholds used to
// decide whether a *task* counts as "flagged" for the rolling quality-flag-
// rate baseline computed below. These intentionally mirror the default
// slider values in public/index.html so the server-computed baseline lines
// up with what a user sees at default settings — the sliders only control
// what's *displayed* client-side; they don't (and can't, since there's no
// per-client server state) feed back into this statistical baseline.
const RUNAWAY_DEFAULT = 8000;
const THRASH_DEFAULT = 4;
const DEBUG_DEFAULT = 8;
const TOOLSPIKE_MULT_DEFAULT = 3;
const COSTOUTLIER_MULT_DEFAULT = 4;

function getPricing(model) {
  if (!model) return PRICING.default;
  for (const [key, val] of Object.entries(PRICING)) {
    if (model.startsWith(key)) return val;
  }
  return PRICING.default;
}

function calcCost(usage, model) {
  const p = getPricing(model);
  const M = 1_000_000;
  return (
    (usage.input_tokens || 0) / M * p.input +
    (usage.output_tokens || 0) / M * p.output +
    (usage.cache_creation_input_tokens || 0) / M * p.cacheWrite +
    (usage.cache_read_input_tokens || 0) / M * p.cacheRead
  );
}

// Convert a ~/.claude/projects folder name into a readable project name.
// Folder format: absolute path with every / replaced by -, e.g. -Users-ron-Coding-Practice
function projectDisplayName(folderName) {
  const homeEncoded = os.homedir().slice(1).replace(/\//g, '-');
  let name = folderName.startsWith('-' + homeEncoded + '-')
    ? folderName.slice(homeEncoded.length + 2)
    : folderName;
  name = name.replace(/--claude-worktrees-[\w-]+$/, '');
  name = name.replace(/^Coding-Projects-/, '').replace(/^Coding-/, '');
  return name || folderName;
}

const emptyHeatmap = () => Array.from({ length: 7 }, () => new Array(24).fill(0));

// Pull readable text out of a user message; '' if it's a tool result / non-text.
function userPromptText(msg) {
  const c = msg.content;
  if (typeof c === 'string') return c.trim();
  if (Array.isArray(c)) {
    const texts = c.filter(b => b && b.type === 'text').map(b => b.text || '');
    return texts.join(' ').trim();
  }
  return '';
}

// Pull readable text out of an assistant message; '' if it's tool-use-only.
function assistantText(msg) {
  const c = msg.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.filter(b => b && b.type === 'text').map(b => b.text || '').join(' ');
  return '';
}

// Rule-based assertion: does this assistant text read like an outright
// refusal? Returns a short snippet around the match for display, or null.
function detectRefusal(text) {
  if (!text) return null;
  for (const re of REFUSAL_PATTERNS) {
    const m = re.exec(text);
    if (m) {
      const start = Math.max(0, m.index - 20);
      return text.slice(start, start + 140).replace(/\s+/g, ' ').trim();
    }
  }
  return null;
}

// A "real" user prompt = a typed message, not a tool_result and not a system-injected block.
function isUserPrompt(record) {
  const msg = record.message;
  if (!msg || msg.role !== 'user') return false;
  if (record.isSidechain || record.isMeta) return false;
  const text = userPromptText(msg);
  if (!text) return false;
  // Skip slash-command wrappers and harness-injected blocks
  if (/^<(command|local-command|user-prompt-submit)/i.test(text)) return false;
  if (/^Caveat: The messages below/i.test(text)) return false;
  return true;
}

async function parseSessionFile(filePath, projectName) {
  const sessions = {};
  const daily = {};
  const tasks = [];
  const messages = [];          // assistant messages: { sid, project, ts, out, cost }
  const toolCounts = {};        // name -> { count, outTokens }
  const fileEdits = {};         // `${sid}::${file}` -> { sid, project, file, edits }
  const heatmapCost = emptyHeatmap();
  const heatmapMsgs = emptyHeatmap();
  const seenMsgIds = new Set();
  const seenPrompts = new Set();

  let currentTask = null;
  const closeTask = () => {
    if (currentTask && (currentTask.cost > 0 || currentTask.toolCalls > 0)) {
      // Debug-loop flag can only be decided once the task's final tool-call
      // count is known, i.e. right when it closes.
      if (currentTask.toolCalls >= DEBUG_DEFAULT) currentTask.flags.debug = true;
      tasks.push(currentTask);
    }
    currentTask = null;
  };

  const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  for await (const line of rl) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }

    const sessionId = record.sessionId || 'unknown';
    const ts = record.timestamp || null;

    // ── User prompt → starts a new task ──────────────────────────────────────
    if (isUserPrompt(record)) {
      const text = userPromptText(record.message);
      const key = sessionId + '::' + text.slice(0, 120);
      if (seenPrompts.has(key)) continue; // dedup branch-duplicated prompts
      seenPrompts.add(key);
      closeTask();
      currentTask = {
        sid: sessionId, project: projectName, ts,
        promptPreview: text.replace(/\s+/g, ' ').slice(0, 90),
        cost: 0, inputTokens: 0, outputTokens: 0,
        toolCalls: 0, assistantTurns: 0, endTs: ts,
        // Rule-assertion outcomes for this task (Regression Alerts feeds off
        // these). `spike`/`outlier` are filled in later in aggregateStats,
        // once the global avg-per-task baselines they're relative to exist.
        flags: { runaway: false, thrash: false, refusal: false, debug: false, spike: false, outlier: false },
      };
      continue;
    }

    // ── Assistant message with usage ─────────────────────────────────────────
    const msg = record.message;
    if (!msg || !msg.usage) continue;
    if (msg.id) {
      if (seenMsgIds.has(msg.id)) continue; // dedup branch-duplicated responses
      seenMsgIds.add(msg.id);
    }

    const model = msg.model || 'unknown';
    const usage = msg.usage;
    const out = usage.output_tokens || 0;
    const cost = calcCost(usage, model);

    // Session rollup
    if (!sessions[sessionId]) {
      sessions[sessionId] = {
        sessionId, model, firstSeen: ts, lastSeen: ts,
        inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0,
        cacheReadTokens: 0, totalCost: 0, messageCount: 0, project: projectName,
      };
    }
    const s = sessions[sessionId];
    s.inputTokens += usage.input_tokens || 0;
    s.outputTokens += out;
    s.cacheWriteTokens += usage.cache_creation_input_tokens || 0;
    s.cacheReadTokens += usage.cache_read_input_tokens || 0;
    s.totalCost += cost;
    s.messageCount++;

    // Tool calls in this assistant message
    const toolUses = Array.isArray(msg.content)
      ? msg.content.filter(b => b && b.type === 'tool_use')
      : [];
    const nTools = toolUses.length;
    const perToolOut = nTools ? out / nTools : 0;
    for (const tu of toolUses) {
      const name = tu.name || 'unknown';
      if (!toolCounts[name]) toolCounts[name] = { count: 0, outTokens: 0 };
      toolCounts[name].count++;
      toolCounts[name].outTokens += perToolOut;

      if (EDIT_TOOLS.has(name)) {
        const file = (tu.input && (tu.input.file_path || tu.input.notebook_path)) || 'unknown';
        const fk = sessionId + '::' + file;
        if (!fileEdits[fk]) fileEdits[fk] = { sid: sessionId, project: projectName, file, edits: 0 };
        fileEdits[fk].edits++;
        if (currentTask && fileEdits[fk].edits >= THRASH_DEFAULT) currentTask.flags.thrash = true;
      }
    }

    // Per-message record (runaway detection + live burn rate + refusal detection)
    const refusal = detectRefusal(assistantText(msg));
    messages.push({ sid: sessionId, project: projectName, ts, out, cost, tools: nTools, refusal });

    // Attach to the open task
    if (currentTask) {
      currentTask.cost += cost;
      currentTask.inputTokens += usage.input_tokens || 0;
      currentTask.outputTokens += out;
      currentTask.toolCalls += nTools;
      currentTask.assistantTurns++;
      if (ts) currentTask.endTs = ts;
      if (out >= RUNAWAY_DEFAULT) currentTask.flags.runaway = true;
      if (refusal) currentTask.flags.refusal = true;
    }

    // Time series + heatmaps
    if (ts) {
      if (!s.firstSeen || ts < s.firstSeen) s.firstSeen = ts;
      if (!s.lastSeen || ts > s.lastSeen) s.lastSeen = ts;
      const date = ts.slice(0, 10);
      if (!daily[date]) daily[date] = { date, cost: 0, inputTokens: 0, outputTokens: 0, messages: 0 };
      daily[date].cost += cost;
      daily[date].inputTokens += usage.input_tokens || 0;
      daily[date].outputTokens += out;
      daily[date].messages++;

      const d = new Date(ts);            // local time of this machine
      const dow = d.getDay(), hr = d.getHours();
      heatmapCost[dow][hr] += cost;
      heatmapMsgs[dow][hr] += 1;
    }
  }
  closeTask();

  return { sessions: Object.values(sessions), daily, tasks, messages, toolCounts, fileEdits, heatmapCost, heatmapMsgs };
}

function mergeHeatmap(target, src) {
  for (let d = 0; d < 7; d++) for (let h = 0; h < 24; h++) target[d][h] += src[d][h];
}

async function scanAll() {
  const all = {
    sessions: [], daily: {}, tasks: [], messages: [],
    toolCounts: {}, fileEdits: {},
    heatmapCost: emptyHeatmap(), heatmapMsgs: emptyHeatmap(),
  };
  if (!fs.existsSync(PROJECTS_DIR)) return all;

  for (const proj of fs.readdirSync(PROJECTS_DIR)) {
    const projPath = path.join(PROJECTS_DIR, proj);
    let files;
    try { files = fs.readdirSync(projPath); } catch { continue; }
    const projectName = projectDisplayName(proj);

    for (const file of files) {
      if (!file.endsWith('.jsonl')) continue;
      try {
        const r = await parseSessionFile(path.join(projPath, file), projectName);
        all.sessions.push(...r.sessions);
        all.tasks.push(...r.tasks);
        all.messages.push(...r.messages);
        for (const [date, d] of Object.entries(r.daily)) {
          if (!all.daily[date]) all.daily[date] = { date, cost: 0, inputTokens: 0, outputTokens: 0, messages: 0 };
          all.daily[date].cost += d.cost;
          all.daily[date].inputTokens += d.inputTokens;
          all.daily[date].outputTokens += d.outputTokens;
          all.daily[date].messages += d.messages;
        }
        for (const [name, t] of Object.entries(r.toolCounts)) {
          if (!all.toolCounts[name]) all.toolCounts[name] = { count: 0, outTokens: 0 };
          all.toolCounts[name].count += t.count;
          all.toolCounts[name].outTokens += t.outTokens;
        }
        for (const [fk, fe] of Object.entries(r.fileEdits)) {
          if (!all.fileEdits[fk]) all.fileEdits[fk] = { ...fe, edits: 0 };
          all.fileEdits[fk].edits += fe.edits;
        }
        mergeHeatmap(all.heatmapCost, r.heatmapCost);
        mergeHeatmap(all.heatmapMsgs, r.heatmapMsgs);
      } catch {}
    }
  }
  return all;
}

// ── Regression Alerts (AgentWatch merge, layer 2) ───────────────────────────
// Rolling-baseline statistical comparison of each project's quality-flag
// rate and cost-per-task against its own trailing history — pure math over
// data already collected by parseSessionFile/aggregateStats above, no LLM
// calls and no new ingestion path. Because the whole event history already
// lives in ~/.claude/projects/*.jsonl and is re-read on every scan, the
// baseline is fully re-derived from source each time rather than carried as
// persisted running state — simpler and correct-by-construction (no risk of
// a stale in-memory baseline surviving a bug fix or a skipped restart).

const REGRESSION_ALPHA = 0.25;               // EWMA smoothing factor for the baseline (higher = more weight on recent days)
const REGRESSION_CURRENT_WINDOW_DAYS = 7;    // "current" = trailing 7 calendar days ("this week")
const REGRESSION_BASELINE_LOOKBACK_DAYS = 30; // baseline = the 30 days before that window
const REGRESSION_MIN_BASELINE_DAYS = 5;      // need at least this many prior active days to trust the baseline
const REGRESSION_MIN_CURRENT_TASKS = 3;      // avoid alerting off a single noisy task
const REGRESSION_Z_WARN = 2.5;               // z-score at/above this fires a 'warning' alert
const REGRESSION_Z_CRITICAL = 4;             // z-score at/above this upgrades it to 'critical'

function isoDaysAgo(n) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

// Incremental EWMA mean + variance over a chronological array of numbers.
// Standard exponential-moving-variance recurrence (same shape as Welford's
// online algorithm, with a fixed decay factor instead of 1/n weighting):
// each new point nudges the mean by alpha*diff, and the variance estimate
// decays the old variance by (1-alpha) each step. Chosen over a plain
// trailing average+stddev because it naturally weights recent baseline days
// more heavily than stale ones, matching "trailing historical average."
function ewmaMeanVar(values, alpha) {
  if (!values.length) return { mean: 0, variance: 0 };
  let mean = values[0];
  let variance = 0;
  for (let i = 1; i < values.length; i++) {
    const diff = values[i] - mean;
    const incr = alpha * diff;
    mean += incr;
    variance = (1 - alpha) * (variance + diff * incr);
  }
  return { mean, variance };
}

// tasks: full per-task list (each with a `flags` object set during parsing
// + the spike/outlier flags filled in by aggregateStats below) — must be the
// FULL list, not the top-100-by-cost slice sent to the client, or the
// baseline would be silently biased toward expensive days only.
function computeRegressionAlerts(tasks) {
  // Bucket per-project, per-calendar-day: task count, flagged-task count,
  // total cost. Bucketing by ts.slice(0,10) matches the UTC-date convention
  // already used for `daily`/`fileEdits` elsewhere in this file.
  const byProject = {};
  for (const t of tasks) {
    if (!t.ts || !t.project) continue;
    const date = t.ts.slice(0, 10);
    const days = (byProject[t.project] ||= {});
    const day = (days[date] ||= { date, taskCount: 0, flaggedCount: 0, costSum: 0 });
    day.taskCount++;
    day.costSum += t.cost;
    const f = t.flags;
    if (f && (f.runaway || f.thrash || f.refusal || f.debug || f.spike || f.outlier)) day.flaggedCount++;
  }

  const currentStart = isoDaysAgo(REGRESSION_CURRENT_WINDOW_DAYS - 1);
  const baselineStart = isoDaysAgo(REGRESSION_CURRENT_WINDOW_DAYS - 1 + REGRESSION_BASELINE_LOOKBACK_DAYS);

  const alerts = [];
  for (const [project, days] of Object.entries(byProject)) {
    // Sparse series: only calendar days with real activity are data points —
    // days with no sessions aren't treated as "0% flag rate" days, which
    // would unfairly drag the baseline mean down.
    const series = Object.values(days).sort((a, b) => a.date.localeCompare(b.date));
    const baselineDays = series.filter(d => d.date >= baselineStart && d.date < currentStart);
    const currentDays = series.filter(d => d.date >= currentStart);
    if (baselineDays.length < REGRESSION_MIN_BASELINE_DAYS) continue;

    const currentTasks = currentDays.reduce((s, d) => s + d.taskCount, 0);
    if (currentTasks < REGRESSION_MIN_CURRENT_TASKS) continue;
    const currentFlagged = currentDays.reduce((s, d) => s + d.flaggedCount, 0);
    const currentCost = currentDays.reduce((s, d) => s + d.costSum, 0);

    const metrics = [
      {
        key: 'flagRate', label: 'quality-flag rate',
        values: baselineDays.map(d => d.flaggedCount / d.taskCount),
        current: currentFlagged / currentTasks,
        floor: 0.02, // absolute floor: don't alarm on baselines with ~0 historical variance
        fmt: v => (v * 100).toFixed(1) + '%',
      },
      {
        key: 'costPerTask', label: 'cost per task',
        values: baselineDays.map(d => d.costSum / d.taskCount),
        current: currentCost / currentTasks,
        floorPct: 0.05, // relative floor: 5% of the baseline mean
        fmt: v => '$' + v.toFixed(4),
      },
    ];

    for (const m of metrics) {
      const { mean, variance } = ewmaMeanVar(m.values, REGRESSION_ALPHA);
      const stddev = Math.sqrt(variance);
      const floor = m.floor !== undefined ? m.floor : Math.max(mean * m.floorPct, 0.0005);
      const z = (m.current - mean) / Math.max(stddev, floor);

      // Only alert on a *worsening* move (rate/cost up vs. baseline) — an
      // equally large drop is an improvement, not a regression.
      if (m.current <= mean || z < REGRESSION_Z_WARN) continue;

      const severity = z >= REGRESSION_Z_CRITICAL ? 'critical' : 'warning';
      alerts.push({
        id: `${project}::${m.key}::${currentStart}`,
        project, metric: m.key, severity,
        currentValue: m.current, baselineMean: mean, baselineStdDev: stddev,
        zScore: Math.round(z * 100) / 100,
        baselineDays: baselineDays.length, currentTasks,
        windowStart: currentStart, windowDays: REGRESSION_CURRENT_WINDOW_DAYS,
        summary: `${project}: ${m.label} is ${m.fmt(m.current)} over the last ${REGRESSION_CURRENT_WINDOW_DAYS} days, vs a trailing ${baselineDays.length}-day baseline of ${m.fmt(mean)} (z=${z.toFixed(1)})`,
        createdAt: new Date().toISOString(),
      });
    }
  }

  return alerts.sort((a, b) => b.zScore - a.zScore);
}

function aggregateStats(scan) {
  const { sessions, daily, tasks, messages, toolCounts, fileEdits, heatmapCost, heatmapMsgs } = scan;

  const totals = {
    inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0,
    cacheReadTokens: 0, totalCost: 0, messageCount: 0,
    sessionCount: sessions.length,
  };
  const byModel = {};
  const byProject = {};

  for (const s of sessions) {
    totals.inputTokens += s.inputTokens;
    totals.outputTokens += s.outputTokens;
    totals.cacheWriteTokens += s.cacheWriteTokens;
    totals.cacheReadTokens += s.cacheReadTokens;
    totals.totalCost += s.totalCost;
    totals.messageCount += s.messageCount;

    const m = s.model || 'unknown';
    if (!byModel[m]) byModel[m] = { model: m, inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, totalCost: 0, sessions: 0 };
    byModel[m].inputTokens += s.inputTokens;
    byModel[m].outputTokens += s.outputTokens;
    byModel[m].cacheWriteTokens += s.cacheWriteTokens;
    byModel[m].cacheReadTokens += s.cacheReadTokens;
    byModel[m].totalCost += s.totalCost;
    byModel[m].sessions++;

    const p = s.project || 'unknown';
    if (!byProject[p]) byProject[p] = { project: p, inputTokens: 0, outputTokens: 0, totalCost: 0, sessions: 0 };
    byProject[p].inputTokens += s.inputTokens;
    byProject[p].outputTokens += s.outputTokens;
    byProject[p].totalCost += s.totalCost;
    byProject[p].sessions++;
  }

  const byTool = Object.entries(toolCounts)
    .map(([tool, t]) => ({ tool, count: t.count, avgOutputTokens: t.count ? Math.round(t.outTokens / t.count) : 0 }))
    .sort((a, b) => b.count - a.count);

  // Baseline averages across ALL tasks (not just the top-100 slice below) so
  // tool-call-spike / cost-outlier detection compares against your real
  // trailing average, not just what happens to be in the visible list.
  const avgToolCallsPerTask = tasks.length ? tasks.reduce((s, t) => s + t.toolCalls, 0) / tasks.length : 0;
  const avgCostPerTask = tasks.length ? tasks.reduce((s, t) => s + t.cost, 0) / tasks.length : 0;

  // Fill in the two flags that need a global baseline (spike/outlier) — can
  // only be decided here, once avgToolCallsPerTask/avgCostPerTask are known
  // across every parsed task, not while a single session file was streaming.
  for (const t of tasks) {
    t.flags.spike = avgToolCallsPerTask > 0 && t.toolCalls >= avgToolCallsPerTask * TOOLSPIKE_MULT_DEFAULT;
    t.flags.outlier = avgCostPerTask > 0 && t.cost >= avgCostPerTask * COSTOUTLIER_MULT_DEFAULT;
  }

  // Regression Alerts: run over the FULL task list (all projects, all time),
  // not the top-100-by-cost slice below — the baseline needs real history.
  const regressionAlerts = computeRegressionAlerts(tasks);

  // Top tasks by cost (keep payload reasonable)
  const topTasks = tasks.slice().sort((a, b) => b.cost - a.cost).slice(0, 100);

  // File edits worth sending (>= 2 so the thrash slider can go as low as 2)
  const editList = Object.values(fileEdits)
    .filter(f => f.edits >= 2)
    .sort((a, b) => b.edits - a.edits)
    .slice(0, 100);

  const dailyArr = Object.values(daily).sort((a, b) => a.date.localeCompare(b.date));

  return {
    totals,
    byModel: Object.values(byModel),
    byProject: Object.values(byProject).sort((a, b) => b.totalCost - a.totalCost),
    byTool,
    sessions,
    daily: dailyArr,
    tasks: topTasks,
    taskCount: tasks.length,
    avgToolCallsPerTask,
    avgCostPerTask,
    regressionAlerts,
    messages,
    fileEdits: editList,
    heatmap: { cost: heatmapCost, messages: heatmapMsgs },
  };
}

// ── Fallback poll ────────────────────────────────────────────────────────────
// Bug: the dashboard only updated on manual refresh, not live. Root cause:
// the SSE pipeline (this file's broadcast() → client EventSource) only fires
// off chokidar's native fs-watcher ('add'/'change' events), and native OS
// file-watching (fsevents/inotify) can silently miss events — e.g. under
// rapid successive writes, atomic rename-over-write patterns some tools use,
// or just OS-level coalescing/drops. When that happens the watcher never
// calls refresh()/termRefresh() again and the client sits on stale data
// until the user hits manual refresh (GET /api/stats).
//
// Fix: poll on a fixed cadence as a belt-and-suspenders fallback alongside
// the native watch, so a missed fs event is never more than one interval
// away from being caught. refresh()/termRefresh() already no-op via the
// `isScanning` guard if a scan triggered by chokidar is already in flight,
// so it's safe to have both firing concurrently.
const POLL_INTERVAL_MS = 7000;

const clients = new Set();

function broadcast(data) {
  const msg = `data: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) { try { res.write(msg); } catch {} }
}

let lastStats = null;
let isScanning = false;

async function refresh() {
  if (isScanning) return;
  isScanning = true;
  try {
    const scan = await scanAll();
    lastStats = { ...aggregateStats(scan), updatedAt: new Date().toISOString() };
    broadcast({ type: 'update', ...lastStats });
  } catch (err) {
    console.error('Scan error:', err.message);
  } finally {
    isScanning = false;
  }
}

app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/stats', async (req, res) => {
  if (lastStats) return res.json(lastStats);
  const scan = await scanAll();
  lastStats = { ...aggregateStats(scan), updatedAt: new Date().toISOString() };
  res.json(lastStats);
});

app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  clients.add(res);
  if (lastStats) res.write(`data: ${JSON.stringify({ type: 'update', ...lastStats })}\n\n`);
  req.on('close', () => clients.delete(res));
});

// ── Terminal UI ──────────────────────────────────────────────────────────────

const C = {
  reset:   '\x1b[0m',
  bold:    '\x1b[1m',
  dim:     '\x1b[2m',
  green:   '\x1b[32m',
  cyan:    '\x1b[36m',
  yellow:  '\x1b[33m',
  magenta: '\x1b[35m',
  blue:    '\x1b[34m',
  white:   '\x1b[37m',
  bgBlack: '\x1b[40m',
  red:     '\x1b[31m',
};

function fmt$(n)   { return `${C.green}${C.bold}$${n.toFixed(4)}${C.reset}`; }
function fmtM(n)   { return `${C.cyan}${(n / 1_000_000).toFixed(3)}M${C.reset}`; }
function bar(val, max, width = 20) {
  const filled = max > 0 ? Math.round((val / max) * width) : 0;
  return C.green + '█'.repeat(filled) + C.dim + '░'.repeat(width - filled) + C.reset;
}
function pad(str, len) {
  const plain = str.replace(/\x1b\[[0-9;]*m/g, '');
  return str + ' '.repeat(Math.max(0, len - plain.length));
}

function renderTerminal(stats) {
  const { totals, byProject, byModel, byTool, daily, sessions } = stats;
  const cols = process.stdout.columns || 80;
  const divider = C.dim + '─'.repeat(cols) + C.reset;

  const lines = [];
  const push = (...parts) => lines.push(parts.join(''));

  // Header
  push(C.bold + C.bgBlack + C.cyan, '  Claude Token Tracker  ', C.reset,
       C.dim, '  live • ', new Date().toLocaleTimeString(), C.reset);
  push(divider);

  // Totals row
  push(
    C.bold, '  Total Cost: ', fmt$(totals.totalCost), '   ',
    'Sessions: ', C.yellow, totals.sessionCount, C.reset, '   ',
    'Messages: ', C.yellow, totals.messageCount, C.reset,
  );
  push(
    '  Input: ', fmtM(totals.inputTokens), '  ',
    'Output: ', fmtM(totals.outputTokens), '  ',
    'Cache Read: ', fmtM(totals.cacheReadTokens),
  );
  push(divider);

  // Projects
  const topProjects = (byProject || []).slice(0, 8);
  if (topProjects.length) {
    const maxCost = topProjects[0].totalCost || 1;
    push(C.bold + C.white, '  Projects', C.reset);
    for (const p of topProjects) {
      push(
        '  ', pad(C.cyan + (p.project || 'unknown').slice(0, 30) + C.reset, 42),
        bar(p.totalCost, maxCost, 16), '  ',
        fmt$(p.totalCost), C.dim, `  (${p.sessions} sess)`, C.reset,
      );
    }
    push(divider);
  }

  // Models
  const topModels = (byModel || []).sort((a, b) => b.totalCost - a.totalCost).slice(0, 4);
  if (topModels.length) {
    push(C.bold + C.white, '  Models', C.reset);
    for (const m of topModels) {
      const label = (m.model || 'unknown').replace('claude-', '').slice(0, 28);
      push(
        '  ', pad(C.magenta + label + C.reset, 42),
        fmt$(m.totalCost), C.dim, `  in:${(m.inputTokens/1e6).toFixed(2)}M  out:${(m.outputTokens/1e6).toFixed(2)}M`, C.reset,
      );
    }
    push(divider);
  }

  // Top tools
  const topTools = (byTool || []).slice(0, 6);
  if (topTools.length) {
    push(C.bold + C.white, '  Top Tools', C.reset);
    const maxCount = topTools[0].count || 1;
    for (const t of topTools) {
      push(
        '  ', pad(C.yellow + (t.tool || '?').slice(0, 22) + C.reset, 34),
        bar(t.count, maxCount, 12), '  ',
        C.dim, String(t.count).padStart(5), ' calls', C.reset,
      );
    }
    push(divider);
  }

  // Recent daily costs (last 7 days)
  const recentDays = (daily || []).slice(-7);
  if (recentDays.length) {
    push(C.bold + C.white, '  Daily (last 7 days)', C.reset);
    const maxDay = Math.max(...recentDays.map(d => d.cost), 0.001);
    for (const d of recentDays) {
      push(
        '  ', C.dim, d.date, C.reset, '  ',
        bar(d.cost, maxDay, 18), '  ',
        fmt$(d.cost), C.dim, `  ${d.messages} msgs`, C.reset,
      );
    }
    push(divider);
  }

  push(C.dim, '  Press Ctrl+C to exit  •  Auto-refreshes on file change', C.reset);

  return lines.join('\n');
}

function drawTerminal(stats) {
  process.stdout.write('\x1b[2J\x1b[H'); // clear screen, cursor home
  process.stdout.write(renderTerminal(stats) + '\n');
}

// ── Launch ───────────────────────────────────────────────────────────────────

if (TERMINAL_MODE) {
  async function termRefresh() {
    if (isScanning) return;
    isScanning = true;
    try {
      const scan = await scanAll();
      lastStats = { ...aggregateStats(scan), updatedAt: new Date().toISOString() };
      drawTerminal(lastStats);
    } catch (err) {
      process.stderr.write('Scan error: ' + err.message + '\n');
    } finally {
      isScanning = false;
    }
  }

  chokidar.watch(PROJECTS_DIR, {
    ignored: /[/\\]\./,
    persistent: true,
    ignoreInitial: true,
    depth: 2,
    usePolling: false,
  }).on('add', termRefresh).on('change', termRefresh);

  // Fallback poll — see POLL_INTERVAL_MS comment above.
  setInterval(termRefresh, POLL_INTERVAL_MS);

  process.on('SIGINT', () => {
    process.stdout.write('\x1b[?25h\n');
    process.exit(0);
  });

  termRefresh();
} else {
  chokidar.watch(PROJECTS_DIR, {
    ignored: /[/\\]\./,
    persistent: true,
    ignoreInitial: true,
    depth: 2,
    usePolling: false,
  }).on('add', refresh).on('change', refresh);

  app.listen(PORT, async () => {
    const url = `http://localhost:${PORT}`;
    console.log(`Claude Token Tracker → ${url}`);
    await refresh();
    // Fallback poll — see POLL_INTERVAL_MS comment above.
    setInterval(refresh, POLL_INTERVAL_MS);
    import('open').then(m => m.default(url)).catch(() => {});
  });
}
