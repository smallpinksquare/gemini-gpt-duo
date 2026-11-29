#!/usr/bin/env node
/**
 * duo-watch: Zero-dependency pure CLI live viewer for Gemini x GPT Duo Codex runs.
 * Watches ~/.gemini/codex-duo/active.json and streams events-rN.jsonl in Codex CLI style.
 * Press 'r' after a run to open native `codex resume <thread_id>` directly in this terminal.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listRecentRuns, loadRunMeta } from "./archive.mjs";
import { loadConfig, prepareCodexSpawn } from "./config.mjs";

const config = loadConfig();
const ACTIVE_PATH =
  process.env.DUO_ACTIVE_FILE ||
  path.join(os.homedir(), ".gemini", "codex-duo", "active.json");

const USE_COLOR = process.stdout.isTTY && !process.env.NO_COLOR;
const c = {
  reset: USE_COLOR ? "\x1b[0m" : "",
  bold: USE_COLOR ? "\x1b[1m" : "",
  dim: USE_COLOR ? "\x1b[2m" : "",
  italic: USE_COLOR ? "\x1b[3m" : "",
  red: USE_COLOR ? "\x1b[31m" : "",
  green: USE_COLOR ? "\x1b[32m" : "",
  yellow: USE_COLOR ? "\x1b[33m" : "",
  blue: USE_COLOR ? "\x1b[34m" : "",
  magenta: USE_COLOR ? "\x1b[35m" : "",
  cyan: USE_COLOR ? "\x1b[36m" : "",
  gray: USE_COLOR ? "\x1b[90m" : "",
};

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function formatDuration(sec) {
  if (typeof sec !== "number" || !Number.isFinite(sec)) return "?";
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${s}s`;
}

function truncateLines(text, maxLines = 8, maxChars = 600) {
  if (!text) return "";
  const trimmed = String(text).trim();
  if (!trimmed) return "";
  const clipped =
    trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}…` : trimmed;
  const lines = clipped.split("\n");
  if (lines.length <= maxLines) return lines.join("\n");
  return `${lines.slice(0, maxLines).join("\n")}\n... (${lines.length - maxLines} more lines)`;
}

function clearSpinnerLine(state) {
  if (state.spinnerVisible && process.stdout.isTTY) {
    process.stdout.write("\r\x1b[2K");
    state.spinnerVisible = false;
  }
}

function writeLine(state, text = "") {
  clearSpinnerLine(state);
  process.stdout.write(`${text}\n`);
}

function printBanner(state, active) {
  const width = Math.min(84, process.stdout.columns || 80);
  const bar = "─".repeat(Math.max(10, width - 22));
  const statusColor =
    active.status === "running"
      ? c.cyan
      : active.status === "completed"
        ? c.green
        : c.red;

  writeLine(state, "");
  writeLine(state, `${c.bold}${c.blue}╭─ Codex CLI Live ${bar}${c.reset}`);
  writeLine(
    state,
    `${c.blue}│${c.reset} ${c.bold}Model  :${c.reset} ${c.cyan}${active.model || "gpt-6.2-astra"}${c.reset} ${c.dim}(effort=${active.reasoning_effort || "xhigh"}, fast=off, sandbox=${active.sandbox || "read-only"})${c.reset}`
  );
  writeLine(
    state,
    `${c.blue}│${c.reset} ${c.bold}Run    :${c.reset} ${active.run_id} ${c.dim}(Round ${active.round || 1} · ${active.domain || active.kind || "duo"} · ${statusColor}${active.status || "running"}${c.reset}${c.dim})${c.reset}`
  );
  if (active.cwd) {
    writeLine(
      state,
      `${c.blue}│${c.reset} ${c.bold}Workdir:${c.reset} ${c.dim}${active.cwd}${c.reset}`
    );
  }
  if (active.thread_id) {
    writeLine(
      state,
      `${c.blue}│${c.reset} ${c.bold}Thread :${c.reset} ${c.dim}${active.thread_id}${c.reset}`
    );
  }
  writeLine(
    state,
    `${c.blue}╰${"─".repeat(Math.max(20, width - 2))}${c.reset}`
  );
}

function renderEvent(state, evt) {
  const type = evt.type || "";

  if (type === "thread.started" && evt.thread_id) {
    state.threadId = evt.thread_id;
    writeLine(
      state,
      `${c.gray}• thread ${evt.thread_id}${c.reset}`
    );
    return;
  }

  if (type === "turn.started") {
    state.phase = "thinking";
    writeLine(state, `${c.magenta}◆ Codex thinking (${state.model} · ${state.effort})...${c.reset}`);
    return;
  }

  if (type === "turn.completed") {
    state.phase = "done";
    const u = evt.usage || {};
    const elapsed = state.startedAtMs
      ? Math.max(1, Math.round((Date.now() - state.startedAtMs) / 1000))
      : null;
    writeLine(
      state,
      `${c.dim}── turn completed${elapsed ? ` (${formatDuration(elapsed)})` : ""} · tokens: in=${u.input_tokens ?? "?"} (cached=${u.cached_input_tokens ?? "?"}) out=${u.output_tokens ?? "?"} reasoning=${u.reasoning_output_tokens ?? "?"} ──${c.reset}`
    );
    return;
  }

  if (type === "turn.failed" || type === "error") {
    const msg =
      evt.error?.message || evt.message || JSON.stringify(evt.error || evt);
    writeLine(state, `${c.bold}${c.red}✖ ERROR: ${msg}${c.reset}`);
    return;
  }

  if (
    type === "item.started" ||
    type === "item.updated" ||
    type === "item.completed"
  ) {
    const item = evt.item || {};
    const itemType = item.type || "";

    if (itemType === "reasoning") {
      state.phase = "thinking";
      const text = item.text || item.summary || "";
      if (text && type === "item.completed") {
        writeLine(state, `${c.dim}${c.italic}💭 ${text.trim()}${c.reset}`);
      }
      return;
    }

    if (itemType === "command_execution") {
      state.phase = "executing";
      const cmd = item.command || "";
      if (type === "item.started") {
        writeLine(state, `${c.cyan}$ ${cmd}${c.reset}`);
      } else if (type === "item.completed") {
        const code = item.exit_code ?? 0;
        const badge =
          code === 0
            ? `${c.green}✓ exit 0${c.reset}`
            : `${c.bold}${c.red}✗ exit ${code}${c.reset}`;
        writeLine(state, `  ${badge} ${c.dim}${cmd.slice(0, 90)}${c.reset}`);
        const out = truncateLines(item.aggregated_output || item.output || "", 6, 480);
        if (out) {
          for (const line of out.split("\n")) {
            writeLine(state, `  ${c.gray}│ ${line}${c.reset}`);
          }
        }
      }
      return;
    }

    if (itemType === "file_change") {
      state.phase = "editing";
      if (type === "item.updated") return;
      const changes = Array.isArray(item.changes)
        ? item.changes
        : item.path
          ? [{ path: item.path, kind: item.kind || "update" }]
          : [];
      for (const ch of changes) {
        const kind = ch.kind || "update";
        const icon =
          kind === "create" || kind === "add"
            ? `${c.green}+${c.reset}`
            : kind === "delete"
              ? `${c.red}-${c.reset}`
              : `${c.yellow}~${c.reset}`;
        writeLine(state, `  ${icon} ${c.bold}${kind}${c.reset} ${ch.path}`);
      }
      return;
    }

    if (itemType === "agent_message") {
      if (type === "item.completed" && item.text) {
        writeLine(state, "");
        writeLine(state, `${c.bold}${c.green}▸ Codex Output:${c.reset}`);
        writeLine(state, item.text.trim());
        writeLine(state, "");
      }
      return;
    }

    if (itemType === "error") {
      writeLine(
        state,
        `${c.red}✖ ${item.message || JSON.stringify(item)}${c.reset}`
      );
      return;
    }

    if (itemType && (type === "item.started" || type === "item.completed")) {
      writeLine(state, `${c.gray}• ${itemType} (${type.split(".")[1]})${c.reset}`);
    }
  }
}

function drainEventsFile(state) {
  if (!state.eventsPath || !fs.existsSync(state.eventsPath)) return;
  let stat;
  try {
    stat = fs.statSync(state.eventsPath);
  } catch {
    return;
  }
  if (stat.size <= state.byteOffset) return;

  const length = stat.size - state.byteOffset;
  const buf = Buffer.alloc(length);
  const fd = fs.openSync(state.eventsPath, "r");
  try {
    fs.readSync(fd, buf, 0, length, state.byteOffset);
  } finally {
    fs.closeSync(fd);
  }
  state.byteOffset = stat.size;

  state.lineRemainder += buf.toString("utf8");
  const lines = state.lineRemainder.split("\n");
  state.lineRemainder = lines.pop() ?? "";
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const evt = JSON.parse(trimmed);
      renderEvent(state, evt);
    } catch {
      // Ignore partial or malformed lines
    }
  }
}

function printCompletionFooter(state, active) {
  const statusColor = active.status === "completed" ? c.green : c.red;
  writeLine(
    state,
    `${statusColor}● Status: ${active.status}${c.reset}${active.duration_sec ? ` (${formatDuration(active.duration_sec)})` : ""}`
  );
  if (active.raw_output_path) {
    writeLine(state, `${c.dim}  Raw archive : ${active.raw_output_path}${c.reset}`);
  }
  if (active.diff_path) {
    writeLine(state, `${c.dim}  Git diff    : ${active.diff_path}${c.reset}`);
  }
  const tid = active.thread_id || state.threadId;
  if (tid) {
    writeLine(
      state,
      `${c.dim}  Native TUI  : ${c.reset}${c.cyan}codex resume ${tid}${c.reset}${process.stdin.isTTY ? ` ${c.dim}(or press [r])${c.reset}` : ""}`
    );
  }
  writeLine(state, "");
}

function launchNativeResume(codexBin, threadId, cwd) {
  if (!threadId) {
    console.log(`${c.yellow}No thread_id available to resume.${c.reset}`);
    return;
  }
  const bin = codexBin || config.codexBin;
  console.log(
    `\n${c.cyan}Launching native Codex CLI TUI: ${bin} resume ${threadId}${c.reset}\n`
  );
  const prepared = prepareCodexSpawn(bin, ["resume", threadId]);
  spawnSync(prepared.command, prepared.args, {
    cwd: cwd && fs.existsSync(cwd) ? cwd : process.cwd(),
    stdio: "inherit",
    env: { ...process.env },
    ...(prepared.extraOptions?.windowsVerbatimArguments
      ? { windowsVerbatimArguments: true }
      : {}),
  });
}

function printRecentList() {
  const runs = listRecentRuns(config.archiveDir, 8);
  if (runs.length === 0) {
    console.log(`${c.dim}No archived Codex runs yet (${config.archiveDir}).${c.reset}`);
    return;
  }
  console.log(`\n${c.bold}Recent Codex Duo Runs:${c.reset}`);
  for (const r of runs) {
    console.log(
      `  ${c.cyan}${r.run_id}${c.reset}  ${c.dim}[${r.kind}/${r.domain}]${c.reset}  rounds=${r.rounds}  cb=${r.callback_count}  thread=${r.thread_id || "n/a"}`
    );
  }
  console.log("");
}

function replayOneRun(runId) {
  const loaded = loadRunMeta(config.archiveDir, runId);
  if (!loaded) {
    console.error(`Run "${runId}" not found in ${config.archiveDir}`);
    process.exit(1);
  }
  const { meta } = loaded;
  for (const round of meta.rounds || []) {
    const state = {
      eventsPath: round.events_path,
      byteOffset: 0,
      lineRemainder: "",
      spinnerVisible: false,
      model: round.model || meta.model,
      effort: round.reasoning_effort || meta.reasoning_effort,
      threadId: round.thread_id || meta.thread_id,
      startedAtMs: null,
      phase: "done",
    };
    printBanner(state, {
      ...meta,
      round: round.round,
      status: round.status,
      thread_id: round.thread_id || meta.thread_id,
    });
    drainEventsFile(state);
    printCompletionFooter(state, {
      ...round,
      thread_id: round.thread_id || meta.thread_id,
    });
  }
}

// Parse CLI arguments
const argv = process.argv.slice(2);
if (argv.includes("-h") || argv.includes("--help")) {
  console.log(`duo-watch — Pure terminal live viewer for Gemini x GPT Duo Codex runs

Usage:
  duo-watch                 Live-follow active and future Codex runs (default)
  duo-watch --last          Replay the latest run and exit
  duo-watch --run <run_id>  Replay a specific archived run and exit
  duo-watch --list          List recent archived runs
  duo-watch --resume        Open native Codex CLI TUI for the latest thread

Interactive keys while watching:
  r   Open native Codex CLI TUI (codex resume <thread_id>) for current/last run
  l   Show recent runs
  q   Quit
`);
  process.exit(0);
}

if (argv.includes("--list")) {
  printRecentList();
  process.exit(0);
}

const runIdx = argv.indexOf("--run");
if (runIdx >= 0 && argv[runIdx + 1]) {
  replayOneRun(argv[runIdx + 1]);
  process.exit(0);
}

if (argv.includes("--last")) {
  const active = readJsonSafe(ACTIVE_PATH);
  const activeExists =
    active?.run_id && loadRunMeta(config.archiveDir, active.run_id);
  const targetId = activeExists
    ? active.run_id
    : listRecentRuns(config.archiveDir, 1)[0]?.run_id;
  if (!targetId) {
    console.log("No archived runs found yet.");
    process.exit(0);
  }
  replayOneRun(targetId);
  process.exit(0);
}

if (argv.includes("--resume")) {
  const active = readJsonSafe(ACTIVE_PATH);
  const latest = active?.thread_id
    ? active
    : listRecentRuns(config.archiveDir, 1)[0];
  launchNativeResume(active?.codex_bin, latest?.thread_id, latest?.cwd);
  process.exit(0);
}

// === Default Live Follow Mode ===
const state = {
  activeKey: null,
  activeStatus: null,
  activeObj: null,
  eventsPath: null,
  byteOffset: 0,
  lineRemainder: "",
  spinnerVisible: false,
  spinnerFrame: 0,
  startedAtMs: null,
  model: config.defaultModel,
  effort: config.defaultEffort,
  threadId: null,
  phase: "idle",
  footerPrinted: false,
};

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

console.log(
  `${c.bold}${c.cyan}duo-watch${c.reset} ${c.dim}listening on ${ACTIVE_PATH}${c.reset}`
);
console.log(
  `${c.dim}Keys: [r] native codex resume · [l] recent runs · [q/Ctrl+C] quit${c.reset}`
);

function syncActiveState() {
  const active = readJsonSafe(ACTIVE_PATH);
  if (!active || !active.run_id) {
    return;
  }

  const key = `${active.run_id}#r${active.round || 1}`;
  state.activeObj = active;

  if (key !== state.activeKey) {
    state.activeKey = key;
    state.activeStatus = active.status;
    state.eventsPath = active.events_path;
    state.byteOffset = 0;
    state.lineRemainder = "";
    state.model = active.model || config.defaultModel;
    state.effort = active.reasoning_effort || config.defaultEffort;
    state.threadId = active.thread_id || null;
    state.startedAtMs = active.started_at
      ? Date.parse(active.started_at)
      : Date.now();
    state.phase = active.status === "running" ? "thinking" : "done";
    state.footerPrinted = false;

    printBanner(state, active);
  } else if (active.thread_id && !state.threadId) {
    state.threadId = active.thread_id;
  }

  drainEventsFile(state);

  if (active.status !== "running" && !state.footerPrinted) {
    state.activeStatus = active.status;
    state.phase = "done";
    state.footerPrinted = true;
    printCompletionFooter(state, active);
    writeLine(
      state,
      `${c.dim}⏳ Waiting for next Codex run... (press [r] for native Codex TUI, [q] to quit)${c.reset}`
    );
  } else {
    state.activeStatus = active.status;
  }
}

syncActiveState();
if (!state.activeKey) {
  writeLine(
    state,
    `\n${c.dim}⏳ Waiting for next Codex run... (Antigravity will trigger automatically on L1/L2/L3 tasks)${c.reset}`
  );
}

const pollTimer = setInterval(() => {
  syncActiveState();
  if (state.activeStatus === "running" && process.stdout.isTTY) {
    const frame = SPINNER[state.spinnerFrame % SPINNER.length];
    state.spinnerFrame += 1;
    const elapsed = state.startedAtMs
      ? Math.max(0, Math.round((Date.now() - state.startedAtMs) / 1000))
      : 0;
    process.stdout.write(
      `\r\x1b[2K${c.cyan}${frame}${c.reset} ${c.dim}${state.phase} · ${formatDuration(elapsed)} elapsed${state.threadId ? ` · thread ${state.threadId.slice(0, 8)}` : ""}${c.reset}`
    );
    state.spinnerVisible = true;
  }
}, 400);

// Watch directory for instant wakeup on active.json atomic rename
const watchDir = path.dirname(ACTIVE_PATH);
fs.mkdirSync(watchDir, { recursive: true });
let fsWatcher = null;
try {
  fsWatcher = fs.watch(watchDir, () => {
    syncActiveState();
  });
} catch {
  // Polling timer handles fallback cleanly
}

function setRawModeSafe(enabled) {
  if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
    try {
      process.stdin.setRawMode(enabled);
    } catch {
      // Ignore
    }
  }
}

function cleanupAndExit(code = 0) {
  clearInterval(pollTimer);
  fsWatcher?.close();
  clearSpinnerLine(state);
  setRawModeSafe(false);
  process.exit(code);
}

if (process.stdin.isTTY) {
  setRawModeSafe(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (key) => {
    if (key === "\u0003" || key === "q" || key === "Q") {
      cleanupAndExit(0);
      return;
    }
    if (key === "l" || key === "L") {
      clearSpinnerLine(state);
      printRecentList();
      return;
    }
    if (key === "r" || key === "R") {
      if (state.activeStatus === "running") {
        writeLine(
          state,
          `${c.yellow}Codex is still writing to this thread right now; wait until it finishes before opening native codex resume.${c.reset}`
        );
        return;
      }
      const tid = state.activeObj?.thread_id || state.threadId;
      if (!tid) {
        writeLine(state, `${c.yellow}No completed thread yet to resume.${c.reset}`);
        return;
      }
      clearSpinnerLine(state);
      setRawModeSafe(false);
      process.stdin.pause();
      launchNativeResume(state.activeObj?.codex_bin, tid, state.activeObj?.cwd);
      process.stdin.resume();
      setRawModeSafe(true);
      writeLine(
        state,
        `${c.dim}Returned to duo-watch. Waiting for next Codex run...${c.reset}`
      );
    }
  });
}

process.on("SIGINT", () => cleanupAndExit(0));
process.on("SIGTERM", () => cleanupAndExit(0));
