import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function pad2(n) {
  return String(n).padStart(2, "0");
}

function localDateStamp(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function localTimeStamp(date = new Date()) {
  return `${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
}

function slugifyProject(cwd) {
  if (!cwd) return "global";
  const base = path.basename(cwd).toLowerCase();
  const cleaned = base.replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return (cleaned || "workspace").slice(0, 24);
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

export function createRunArchive(archiveRoot, metaInput) {
  const now = new Date();
  const dateFolder = localDateStamp(now);
  const rand = crypto.randomBytes(2).toString("hex");
  const projectSlug = slugifyProject(metaInput.cwd);
  const runId = `${localTimeStamp(now)}-${projectSlug}-${rand}`;
  const runDir = path.join(archiveRoot, dateFolder, runId);
  ensureDir(runDir);

  const meta = {
    run_id: runId,
    date: dateFolder,
    run_dir: runDir,
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
    kind: metaInput.kind, // "think" | "code"
    domain: metaInput.domain || "general_deep",
    sandbox: metaInput.sandbox,
    cwd: metaInput.cwd || null,
    model: metaInput.model,
    reasoning_effort: metaInput.reasoning_effort,
    fast_mode: false,
    thread_id: null,
    callback_count: 0,
    intervention_count: 0,
    rounds: [],
  };

  saveRunMeta(runDir, meta);
  return { runId, runDir, meta };
}

export function saveRunMeta(runDir, meta) {
  meta.updated_at = new Date().toISOString();
  const target = path.join(runDir, "meta.json");
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, target);
}

export function writeActivePointer(activePointerPath, payload) {
  if (!activePointerPath) return;
  try {
    ensureDir(path.dirname(activePointerPath));
    const data = {
      updated_at: new Date().toISOString(),
      ...payload,
    };
    const tmp = `${activePointerPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, activePointerPath);
  } catch {
    // Non-fatal: active pointer is purely observational for duo-watch
  }
}

export function appendJsonl(filePath, record) {
  if (!filePath) return;
  try {
    ensureDir(path.dirname(filePath));
    fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
  } catch {
    // Non-fatal: telemetry persistence must not crash tool calls
  }
}

export function readJsonl(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, "utf8");
  const out = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // Skip malformed line
    }
  }
  return out;
}

export function findRunDir(archiveRoot, runId) {
  if (!runId || !fs.existsSync(archiveRoot)) return null;
  // Direct date-folder scan (newest first)
  const dateDirs = fs
    .readdirSync(archiveRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .reverse();

  for (const dateName of dateDirs) {
    const candidate = path.join(archiveRoot, dateName, runId);
    if (fs.existsSync(path.join(candidate, "meta.json"))) {
      return candidate;
    }
  }
  return null;
}

export function loadRunMeta(archiveRoot, runId) {
  const runDir = findRunDir(archiveRoot, runId);
  if (!runDir) return null;
  const raw = fs.readFileSync(path.join(runDir, "meta.json"), "utf8");
  return { runDir, meta: JSON.parse(raw) };
}

export function roundArtifactPaths(runDir, roundNum) {
  const tag = `r${roundNum}`;
  return {
    promptPath: path.join(runDir, `prompt-${tag}.md`),
    rawBodyPath: path.join(runDir, `raw-${tag}.body.md`),
    rawMarkdownPath: path.join(runDir, `raw-${tag}.md`),
    eventsPath: path.join(runDir, `events-${tag}.jsonl`),
    stderrPath: path.join(runDir, `stderr-${tag}.log`),
    diffPath: path.join(runDir, `diff-${tag}.patch`),
  };
}

export function writePromptFile(promptPath, promptText) {
  fs.writeFileSync(promptPath, promptText, "utf8");
}

export function writeRawArchiveMarkdown(rawMarkdownPath, headerMeta, rawBody) {
  const usage = headerMeta.usage || {};
  const lines = [
    `# GPT 原始输出留档（Round ${headerMeta.round}）`,
    "",
    "| 字段 | 值 |",
    "| :--- | :--- |",
    `| Run ID | \`${headerMeta.run_id}\` |`,
    `| Thread ID | \`${headerMeta.thread_id || "unknown"}\` |`,
    `| 类型 / 领域 | \`${headerMeta.kind}\` / \`${headerMeta.domain}\` |`,
    `| 触发原因 | \`${headerMeta.trigger || "initial"}\` |`,
    `| 模型配置 | \`${headerMeta.model}\` · effort=\`${headerMeta.reasoning_effort}\` · fast=\`false\` |`,
    `| 沙箱 / 目录 | \`${headerMeta.sandbox}\` · \`${headerMeta.cwd || "N/A"}\` |`,
    `| 耗时 | \`${headerMeta.duration_sec}s\` |`,
    `| Token 用量 | input=\`${usage.input_tokens ?? "?"}\`, cached=\`${usage.cached_input_tokens ?? "?"}\`, output=\`${usage.output_tokens ?? "?"}\`, reasoning=\`${usage.reasoning_output_tokens ?? "?"}\` |`,
    `| 完成时间 | \`${new Date().toISOString()}\` |`,
    "",
    "---",
    "",
    rawBody || "_(无正文输出)_",
    "",
  ];
  fs.writeFileSync(rawMarkdownPath, lines.join("\n"), "utf8");
}

export function listRecentRuns(archiveRoot, limit = 10) {
  if (!fs.existsSync(archiveRoot)) return [];
  const results = [];
  const dateDirs = fs
    .readdirSync(archiveRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .reverse();

  for (const dateName of dateDirs) {
    const datePath = path.join(archiveRoot, dateName);
    const runDirs = fs
      .readdirSync(datePath, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .reverse();

    for (const runName of runDirs) {
      const metaPath = path.join(datePath, runName, "meta.json");
      if (!fs.existsSync(metaPath)) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        const latestRound = meta.rounds?.[meta.rounds.length - 1] || null;
        results.push({
          run_id: meta.run_id,
          created_at: meta.created_at,
          kind: meta.kind,
          domain: meta.domain,
          model: meta.model,
          reasoning_effort: meta.reasoning_effort,
          cwd: meta.cwd,
          thread_id: meta.thread_id,
          rounds: meta.rounds?.length || 0,
          callback_count: meta.callback_count || 0,
          intervention_count: meta.intervention_count || 0,
          latest_raw_path: latestRound?.raw_output_path || null,
          latest_diff_path: latestRound?.diff_path || null,
        });
      } catch {
        // Ignore corrupted meta entries
      }
      if (results.length >= limit) return results;
    }
  }
  return results;
}
