import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import {
  appendJsonl,
  createRunArchive,
  loadRunMeta,
  roundArtifactPaths,
  saveRunMeta,
  writeActivePointer,
  writePromptFile,
  writeRawArchiveMarkdown,
} from "./archive.mjs";
import { buildRoundMetricRecord } from "./analytics.mjs";
import { buildExecArgs, buildResumeArgs, prepareCodexSpawn } from "./config.mjs";
import {
  acquireRepoLock,
  captureGitAudit,
  captureGitSnapshot,
  releaseAllLocks,
  releaseRepoLock,
} from "./git-audit.mjs";

const IGNORED_STDERR_PATTERNS = [
  /codex_models_manager::manager/i,
  /rmcp::transport::worker/i,
  /could not create PATH aliases/i,
  /^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+(INFO|DEBUG|TRACE|WARN)\b/,
];

const FATAL_STDERR_PATTERNS = [
  /\b(401|403|429)\b/,
  /unauthorized|authentication|not logged in|login required/i,
  /error loading config|model .* not found|invalid value|unknown variant/i,
  /quota|insufficient_quota|billing/i,
  /^Error:/i,
];

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function truncateText(text, maxLen = 140) {
  if (!text) return "";
  const single = String(text).replace(/\s+/g, " ").trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, maxLen - 1)}…`;
}

function normalizeCommandSignature(cmd) {
  return String(cmd || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 96);
}

export function extractOutputStats(rawText) {
  if (!rawText) {
    return {
      line_count: 0,
      heading_count: 0,
      code_blocks: 0,
      math_blocks: 0,
      table_blocks: 0,
    };
  }
  const lines = String(rawText).split(/\r?\n/);
  let headingCount = 0;
  let inCodeFence = false;
  let codeBlocks = 0;
  let mathBlocks = 0;
  let tableBlocks = 0;
  let inTable = false;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      inTable = false;
      if (!inCodeFence) {
        codeBlocks += 1;
        inCodeFence = true;
      } else {
        inCodeFence = false;
      }
      continue;
    }
    if (inCodeFence) continue;

    if (trimmed === "$$" || trimmed.startsWith("$$") || trimmed.startsWith("\\[")) {
      mathBlocks += 1;
    }
    if (/^(#{1,6})\s+\S/.test(trimmed)) {
      headingCount += 1;
    }
    if (
      /^\|[^\n]+\|$/.test(trimmed) &&
      i + 1 < lines.length &&
      /^\|\s*:?-{3,}/.test(lines[i + 1].trim())
    ) {
      if (!inTable) {
        tableBlocks += 1;
        inTable = true;
      }
    } else if (!trimmed.startsWith("|")) {
      inTable = false;
    }
  }

  return {
    line_count: lines.length,
    heading_count: headingCount,
    code_blocks: codeBlocks,
    math_blocks: Math.ceil(mathBlocks / 2),
    table_blocks: tableBlocks,
  };
}

export function extractMarkdownOutline(rawText) {
  if (!rawText) {
    return { line_count: 0, headings: [], code_blocks: 0, math_blocks: 0 };
  }
  const lines = String(rawText).split(/\r?\n/);
  const headings = [];
  let inCodeFence = false;
  let codeBlocks = 0;
  let mathBlocks = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      if (!inCodeFence) {
        codeBlocks += 1;
        inCodeFence = true;
      } else {
        inCodeFence = false;
      }
      continue;
    }
    if (inCodeFence) continue;

    if (trimmed === "$$" || trimmed.startsWith("$$") || trimmed.startsWith("\\[")) {
      mathBlocks += 1;
    }
    const h = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (h && headings.length < 24) {
      headings.push(`${h[1]} ${h[2].trim().slice(0, 100)}`);
    }
  }

  return {
    line_count: lines.length,
    headings,
    code_blocks: codeBlocks,
    math_blocks: Math.ceil(mathBlocks / 2),
  };
}

export function composeThinkPrompt(userPrompt, domain) {
  const noDetourRule =
    "【执行效率说明】请直接针对下文提供的问题、公式与指定文件开展分析。不要读取 `~/.agents/skills/` 或 `~/.codex/skills/` 下的通用技能文档（如 pdf/zotero/experiment-log 等），也不要重复检索下文中已经给出的材料。";
  let skeletonHint = "";
  if (domain === "math_theory") {
    skeletonHint = [
      "---",
      noDetourRule,
      "[输出说明（不限制你的正常数学推导方式）]",
      "请给出完整、严谨的数学推导与结论，明确写出核心结论、符号定义与全部前提假设、完整推导步骤、适用边界条件，以及可能的特例或反例。",
    ].join("\n");
  } else if (domain === "engineering_design") {
    skeletonHint = [
      "---",
      noDetourRule,
      "[面向 AI 审阅的高信息密度输出说明]",
      "这份回复直接交由上游 AI 完整消化和验收，不需要照顾人类读者的阅读节奏。请放开信息带宽，尽量提供高信息密度的技术内容：充分写出核心设计结论、模块与接口细节、备选方案对比与取舍依据、引入各组件的必要性、具体文件路径与行号引用、边界条件及潜在风险。不要重复用户已经提供的背景，不要写客套开场白、泛泛的总结套话或空洞的免责声明。",
    ].join("\n");
  } else {
    skeletonHint = [
      "---",
      noDetourRule,
      "[面向 AI 审阅的高信息密度输出说明]",
      "这份回复直接交由上游 AI 完整消化，请保持高信息密度，充分展开核心结论、完整论证链条、关键证据、前提与适用边界、不确定项以及潜在风险；省略背景复述、客套话和无实际信息的总结套话。",
    ].join("\n");
  }
  return `${userPrompt.trim()}\n\n${skeletonHint}\n`;
}

export function composeCodePrompt(task, scopeHint, verificationHint) {
  const parts = [task.trim()];
  if (scopeHint) {
    parts.push(`\n[范围说明]\n${scopeHint.trim()}`);
  }
  if (verificationHint) {
    parts.push(`\n[验证要求]\n${verificationHint.trim()}`);
  }
  parts.push(
    "\n[执行效率与面向 AI 的高密度交付说明]\n1. 请直接针对上述目标文件和要求开展编码与验证，不要读取 `~/.agents/skills/` 或 `~/.codex/skills/` 下的通用技能文档，不做无关目录的全盘扫描。\n2. 你的最终汇报直接交由上游 AI 审阅和验收，不需要写成面向人类读者的展示文章。请保持高信息密度：详尽说明实际修改的文件与关键行号、根因分析与设计取舍、边界条件与未覆盖风险、以及运行过的验证命令与真实输出；不要重复已有背景，也不要写客套话或泛泛的总结套话。"
  );
  return `${parts.join("\n")}\n`;
}

export class CodexRunner {
  constructor(config, spawnFn = spawn) {
    this.config = config;
    this.spawnFn = spawnFn;
    this.jobs = new Map(); // jobId -> JobState
  }

  _syncActivePointer(job) {
    writeActivePointer(this.config.activePointerPath, {
      run_id: job.runId,
      job_id: job.jobId,
      round: job.round,
      trigger: job.trigger,
      status: job.status,
      kind: job.meta.kind,
      domain: job.meta.domain,
      sandbox: job.meta.sandbox,
      model: job.model,
      reasoning_effort: job.reasoningEffort,
      fast_mode: false,
      cwd: job.cwd,
      thread_id: job.threadId,
      started_at: new Date(job.startedAtMs).toISOString(),
      duration_sec: job.finalized ? job.durationSec : null,
      usage: job.usage,
      events_path: job.paths.eventsPath,
      stderr_path: job.paths.stderrPath,
      raw_output_path: job.paths.rawMarkdownPath,
      diff_path: job.gitAudit?.diff_path || null,
      codex_bin: this.config.codexBin,
    });
  }

  _pushAction(job, text) {
    const elapsed = Math.max(0, Math.round((Date.now() - job.startedAtMs) / 1000));
    const entry = `[+${elapsed}s] ${text}`;
    job.allActions.push(entry);
    // Bound unbounded memory for extremely long runs while preserving cursor math
    if (job.allActions.length > 300) {
      const drop = job.allActions.length - 300;
      job.allActions.splice(0, drop);
      job.deliveredActionCursor = Math.max(0, job.deliveredActionCursor - drop);
    }
  }

  _wakeWaiters(job, wakeReason) {
    if (!job.waiters || job.waiters.length === 0) return;
    const pending = job.waiters.splice(0, job.waiters.length);
    for (const wake of pending) {
      wake(wakeReason);
    }
  }

  _getStallThresholdSec(job) {
    if (job.inFlightCommands && job.inFlightCommands.size > 0) {
      return this.config.stallWarnSecCmd || 1800;
    }
    const isThinkingPhase =
      job.phase === "starting" || job.phase === "reasoning";
    return isThinkingPhase
      ? this.config.stallWarnSecThink
      : this.config.stallWarnSecExec;
  }

  _checkUnackedAnomaly(job) {
    const totalErrors = job.jsonlErrors.length + job.stderrErrors.length;
    if (totalErrors > job.ackedErrorCount) {
      return "anomaly_error";
    }
    if (job.loopWarnings.length > job.ackedLoopCount) {
      return "anomaly_loop";
    }
    const secSinceLastEvent = Math.max(
      0,
      Math.round((Date.now() - job.lastEventAtMs) / 1000)
    );
    const stallThreshold = this._getStallThresholdSec(job);
    if (
      job.status === "running" &&
      secSinceLastEvent >= stallThreshold &&
      !job.ackedStall
    ) {
      return "anomaly_stalled";
    }
    return null;
  }

  _acknowledgeCurrentTelemetry(job) {
    job.ackedErrorCount = job.jsonlErrors.length + job.stderrErrors.length;
    job.ackedLoopCount = job.loopWarnings.length;
    const secSinceLastEvent = Math.max(
      0,
      Math.round((Date.now() - job.lastEventAtMs) / 1000)
    );
    const stallThreshold = this._getStallThresholdSec(job);
    job.ackedStall = secSinceLastEvent >= stallThreshold;
  }

  _handleJsonlLine(job, rawLine) {
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    if (job.eventsStream) {
      job.eventsStream.write(`${trimmed}\n`);
    }

    let evt;
    try {
      evt = JSON.parse(trimmed);
    } catch {
      return;
    }

    job.lastEventAtMs = Date.now();
    job.ackedStall = false;
    job.counts.events += 1;

    const type = evt.type || "";
    if (type === "thread.started" && evt.thread_id) {
      job.threadId = evt.thread_id;
      job.meta.thread_id = evt.thread_id;
      saveRunMeta(job.runDir, job.meta);
      this._syncActivePointer(job);
      this._pushAction(job, `thread started (${evt.thread_id.slice(0, 8)})`);
      return;
    }

    if (type === "turn.started") {
      job.phase = "reasoning";
      this._pushAction(job, "turn started (thinking)");
      return;
    }

    if (type === "turn.completed") {
      if (evt.usage) {
        job.usage = evt.usage;
      }
      job.phase = "completed";
      this._pushAction(job, "turn completed");
      return;
    }

    if (type === "turn.failed" || type === "error") {
      const msg =
        evt.error?.message || evt.message || JSON.stringify(evt.error || evt);
      // Transient auto-reconnect notices ("Reconnecting... 2/5") are non-fatal progress events,
      // not terminal errors; do not poison job status or trigger premature anomaly_error wakeups.
      if (/^Reconnecting\.\.\.\s*\d+\/\d+/i.test(String(msg).trim())) {
        this._pushAction(job, `network: ${truncateText(msg, 110)}`);
        return;
      }
      job.jsonlErrors.push(truncateText(msg, 220));
      this._pushAction(job, `ERROR: ${truncateText(msg, 120)}`);
      this._wakeWaiters(job, "anomaly_error");
      return;
    }

    if (
      type === "item.started" ||
      type === "item.updated" ||
      type === "item.completed"
    ) {
      const item = evt.item || {};
      const itemType = item.type || "";
      const itemId = item.id || null;
      if (!job.firstActionAtMs) {
        job.firstActionAtMs = Date.now();
      }

      if (itemType === "reasoning") {
        job.phase = "reasoning";
        if (itemId && !job.seenReasoningIds.has(itemId)) {
          job.seenReasoningIds.add(itemId);
          job.counts.reasoning_steps += 1;
        }
        const summary = item.text || item.summary || "";
        if (summary && type === "item.completed") {
          this._pushAction(job, `reasoning: ${truncateText(summary, 110)}`);
        }
        return;
      }

      if (itemType === "command_execution") {
        job.phase = "command_execution";
        const cmdText = item.command || "";
        const sig = normalizeCommandSignature(cmdText);
        if (type === "item.started") {
          if (itemId && !job.seenCommandIds.has(itemId)) {
            job.seenCommandIds.add(itemId);
            job.counts.commands_run += 1;
          }
          if (itemId) {
            job.inFlightCommands.set(itemId, truncateText(cmdText, 120));
          }
          this._pushAction(job, `cmd running: ${truncateText(cmdText, 100)}`);
        } else if (type === "item.completed") {
          if (itemId) {
            job.inFlightCommands.delete(itemId);
          }
          if (itemId && !job.seenCommandIds.has(itemId)) {
            job.seenCommandIds.add(itemId);
            job.counts.commands_run += 1;
          }
          const exitCode = item.exit_code;
          if (typeof exitCode === "number" && exitCode !== 0) {
            job.counts.command_failures += 1;
            if (sig && job.failedCommandSignatures.length < 30) {
              job.failedCommandSignatures.push(sig);
            }
            const prevFails = job.failedCommandCounts.get(sig) || 0;
            const nextFails = prevFails + 1;
            job.failedCommandCounts.set(sig, nextFails);
            this._pushAction(
              job,
              `cmd FAILED (exit ${exitCode}): ${truncateText(cmdText, 95)}`
            );
            if (nextFails >= 3) {
              const warning = `Repeated failing command (${nextFails}x, exit ${exitCode}): ${truncateText(cmdText, 90)}`;
              if (!job.loopWarnings.includes(warning)) {
                job.loopWarnings.push(warning);
                // Immediately wake waiting Gemini on newly detected failure loop!
                this._wakeWaiters(job, "anomaly_loop");
              }
            }
          } else {
            if (sig) job.failedCommandCounts.delete(sig);
            this._pushAction(
              job,
              `cmd ok (exit ${exitCode ?? 0}): ${truncateText(cmdText, 95)}`
            );
          }
        }
        return;
      }

      if (itemType === "file_change") {
        job.phase = "file_change";
        const changes = Array.isArray(item.changes)
          ? item.changes
          : item.path
            ? [{ path: item.path, kind: item.kind || "update" }]
            : [];
        for (const ch of changes) {
          if (ch.path) {
            job.filesModified.add(ch.path);
          }
        }
        job.counts.files_modified = job.filesModified.size;
        if (changes.length > 0 && type !== "item.updated") {
          const summary = changes
            .slice(0, 3)
            .map((c) => `${c.kind || "edit"}:${c.path}`)
            .join(", ");
          this._pushAction(job, `file_change: ${truncateText(summary, 110)}`);
        }
        return;
      }

      if (itemType === "agent_message") {
        if (item.text) {
          job.lastAgentMessage = item.text;
        }
        if (type === "item.completed") {
          this._pushAction(job, "agent_message completed");
        }
        return;
      }

      if (itemType === "error") {
        const msg = item.message || JSON.stringify(item);
        job.jsonlErrors.push(truncateText(msg, 220));
        this._pushAction(job, `item error: ${truncateText(msg, 120)}`);
        this._wakeWaiters(job, "anomaly_error");
        return;
      }

      if (itemType) {
        job.phase = "tool_call";
        if (type === "item.started" || type === "item.completed") {
          this._pushAction(job, `${itemType} (${type.split(".")[1]})`);
        }
      }
    }
  }

  _handleStderrChunk(job, text) {
    if (job.stderrStream) {
      job.stderrStream.write(text);
    }
    let addedFatal = false;
    for (const rawLine of text.split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      if (IGNORED_STDERR_PATTERNS.some((re) => re.test(line))) {
        continue;
      }
      if (FATAL_STDERR_PATTERNS.some((re) => re.test(line))) {
        if (job.stderrErrors.length < 10) {
          job.stderrErrors.push(truncateText(line, 220));
          addedFatal = true;
        }
      }
    }
    if (addedFatal) {
      this._wakeWaiters(job, "anomaly_error");
    }
  }

  buildTelemetry(job, { deltaOnly = false } = {}) {
    const now = Date.now();
    const elapsedSec = Math.max(0, Math.round((now - job.startedAtMs) / 1000));
    const secSinceLastEvent = Math.max(
      0,
      Math.round((now - job.lastEventAtMs) / 1000)
    );

    const warnings = [...job.loopWarnings];
    if (job.jsonlErrors.length > 0) {
      warnings.push(...job.jsonlErrors.map((e) => `codex error: ${e}`));
    }
    if (job.stderrErrors.length > 0) {
      warnings.push(...job.stderrErrors.map((e) => `stderr error: ${e}`));
    }

    const stallThreshold = this._getStallThresholdSec(job);
    const activeCommands = job.inFlightCommands
      ? Array.from(job.inFlightCommands.values())
      : [];

    let health;
    if (job.jsonlErrors.length > 0 || job.stderrErrors.length > 0) {
      health = "error_detected";
    } else if (job.loopWarnings.length > 0) {
      health = "loop_warning";
    } else if (job.status === "running" && secSinceLastEvent >= stallThreshold) {
      health = "stalled_warning";
      warnings.push(
        `No new JSONL events for ${secSinceLastEvent}s while in phase=${job.phase} (threshold ${stallThreshold}s).`
      );
    } else if (
      activeCommands.length > 0 ||
      job.phase === "command_execution" ||
      job.phase === "file_change" ||
      job.phase === "tool_call"
    ) {
      health = "healthy_executing";
    } else {
      health = "healthy_thinking";
    }

    const actions = deltaOnly
      ? job.allActions.slice(job.deliveredActionCursor).slice(-12)
      : job.allActions.slice(-10);

    return {
      elapsed_sec: elapsedSec,
      seconds_since_last_event: secSinceLastEvent,
      phase: activeCommands.length > 0 ? "command_running" : job.phase,
      ...(activeCommands.length > 0 ? { active_commands: activeCommands } : {}),
      health,
      counts: { ...job.counts },
      files_modified_list: Array.from(job.filesModified).slice(0, 30),
      ...(deltaOnly ? { new_actions: actions } : { recent_actions: actions }),
      warnings: warnings.slice(-8),
    };
  }

  _formatInlineOutput(rawText, rawMarkdownPath, diffPath = null, domain = "general_deep") {
    const text = rawText || "";
    const rawChars = text.length;
    const inlineThreshold = this.config.inlineOutputThresholdChars;

    if (rawChars <= inlineThreshold) {
      return {
        delivery_mode: "inline",
        raw_chars: rawChars,
        raw_output: text,
        raw_output_truncated: false,
      };
    }

    return {
      delivery_mode: "subagent_digest",
      raw_chars: rawChars,
      raw_output: null,
      raw_output_truncated: true,
      output_stats: extractOutputStats(text),
      digest_note: `Output (${rawChars} chars) exceeds inline threshold (${inlineThreshold}). Do NOT read raw_output_path directly into the main conversation. Invoke the duo-digest subagent (Model: "inherit", EnableMCPTools: true, EnableWriteTools: false) to read ${rawMarkdownPath}${diffPath ? ` and ${diffPath}` : ""}, verify unclear points via codebase inspection or duo_followup(purpose="clarification"), validate via duo_manage(action="validate_digest"), and return ONLY the validated v2.1 JSON object (domain="${domain}").`,
    };
  }

  _finalizeJob(job, exitCode, signal) {
    if (job.finalized) return;
    job.finalized = true;

    if (job.hardTimeoutTimer) {
      clearTimeout(job.hardTimeoutTimer);
      job.hardTimeoutTimer = null;
    }

    if (job.stdoutBuf.trim()) {
      this._handleJsonlLine(job, job.stdoutBuf);
      job.stdoutBuf = "";
    }

    if (job.eventsStream) {
      job.eventsStream.end();
      job.eventsStream = null;
    }
    if (job.stderrStream) {
      job.stderrStream.end();
      job.stderrStream = null;
    }

    const durationSec = Math.max(
      1,
      Math.round((Date.now() - job.startedAtMs) / 1000)
    );
    job.durationSec = durationSec;
    job.exitCode = exitCode;
    job.signal = signal;

    // Prefer -o output file; fall back to last JSONL agent_message
    let rawBody = "";
    if (fs.existsSync(job.paths.rawBodyPath)) {
      rawBody = fs.readFileSync(job.paths.rawBodyPath, "utf8").trim();
      try {
        fs.unlinkSync(job.paths.rawBodyPath);
      } catch {
        // Ignore temp cleanup failure
      }
    }
    if (!rawBody && job.lastAgentMessage) {
      rawBody = job.lastAgentMessage.trim();
    }
    job.rawBody = rawBody;

    writeRawArchiveMarkdown(
      job.paths.rawMarkdownPath,
      {
        run_id: job.runId,
        round: job.round,
        thread_id: job.threadId,
        kind: job.meta.kind,
        domain: job.meta.domain,
        trigger: job.trigger,
        model: job.model,
        reasoning_effort: job.reasoningEffort,
        sandbox: job.meta.sandbox,
        cwd: job.cwd,
        duration_sec: durationSec,
        usage: job.usage,
      },
      rawBody
    );

    let gitAudit = null;
    if (job.meta.kind === "code" && job.cwd) {
      gitAudit = captureGitAudit(
        job.cwd,
        job.preGitSnapshot,
        job.paths.diffPath
      );
      releaseRepoLock(job.cwd, job.jobId);
      job.hasLock = false;
    }
    job.gitAudit = gitAudit;

    if (job.cancelRequested) {
      job.status = job.interveneRequested ? "intervened" : "cancelled";
    } else if (job.timedOutHard) {
      job.status = "timeout";
    } else if (exitCode === 0 && job.jsonlErrors.length === 0) {
      job.status = "completed";
    } else {
      job.status = "failed";
    }

    const roundRecord = {
      round: job.round,
      job_id: job.jobId,
      trigger: job.trigger,
      status: job.status,
      exit_code: exitCode,
      signal: signal || null,
      thread_id: job.threadId,
      model: job.model,
      reasoning_effort: job.reasoningEffort,
      duration_sec: durationSec,
      usage: job.usage || null,
      raw_output_path: job.paths.rawMarkdownPath,
      events_path: job.paths.eventsPath,
      stderr_path: job.paths.stderrPath,
      diff_path: gitAudit?.diff_path || null,
      changed_files: gitAudit?.changed_files || [],
      defect_tags: job.defectTags,
      defect_summary: job.defectSummary,
      wait_calls: job.waitCalls,
      errors: [...job.jsonlErrors, ...job.stderrErrors],
    };

    job.meta.rounds.push(roundRecord);
    if (job.threadId) {
      job.meta.thread_id = job.threadId;
    }
    saveRunMeta(job.runDir, job.meta);
    this._syncActivePointer(job);
    appendJsonl(this.config.metricsPath, buildRoundMetricRecord(job));

    // Wake all pending waiters + finalization listeners
    this._wakeWaiters(job, "finished");
    const fin = job.finalizedResolvers.splice(0, job.finalizedResolvers.length);
    for (const resolve of fin) {
      resolve(job);
    }
  }

  _launchCodexProcess({
    meta,
    runDir,
    round,
    trigger,
    promptText,
    cwd,
    model,
    reasoningEffort,
    resumeThreadId = null,
    extraNote = null,
    defectTags = [],
    defectSummary = null,
  }) {
    const jobId = `job-${nowSec()}-${crypto.randomBytes(3).toString("hex")}`;
    const paths = roundArtifactPaths(runDir, round);
    writePromptFile(paths.promptPath, promptText);

    let hasLock = false;
    let preGitSnapshot = null;
    if (meta.kind === "code" && cwd) {
      const lock = acquireRepoLock(cwd, jobId, meta.run_id);
      if (!lock.ok) {
        return {
          error: `Workspace "${cwd}" is currently locked by active coding job ${lock.holder.jobId} (run ${lock.holder.runId}). Wait for it to finish or cancel it first to avoid concurrent file edits.`,
        };
      }
      hasLock = true;
      preGitSnapshot = captureGitSnapshot(cwd);
    }

    const built = resumeThreadId
      ? buildResumeArgs(this.config, {
          threadId: resumeThreadId,
          model,
          reasoningEffort,
          outputFile: paths.rawBodyPath,
        })
      : buildExecArgs(this.config, {
          model,
          reasoningEffort,
          sandbox: meta.sandbox,
          cwd,
          outputFile: paths.rawBodyPath,
        });

    const spawnCwd = cwd && fs.existsSync(cwd) ? cwd : process.cwd();
    const childEnv =
      process.platform === "win32"
        ? { ...process.env }
        : {
            ...process.env,
            PYENV_REHASH_SKIP: "1",
            TMPDIR: "/tmp",
          };
    const prepared = prepareCodexSpawn(this.config.codexBin, built.args);
    const child = this.spawnFn(prepared.command, prepared.args, {
      cwd: spawnCwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      ...prepared.extraOptions,
    });

    const job = {
      jobId,
      runId: meta.run_id,
      runDir,
      meta,
      round,
      trigger,
      cwd: cwd || null,
      model: built.resolvedModel,
      reasoningEffort: built.resolvedEffort,
      promptText,
      paths,
      child,
      hasLock,
      preGitSnapshot,
      gitAudit: null,
      status: "running",
      phase: "starting",
      threadId: resumeThreadId || meta.thread_id || null,
      startedAtMs: Date.now(),
      lastEventAtMs: Date.now(),
      firstActionAtMs: null,
      waitCalls: 0,
      earlyWakeReasons: [],
      totalResponseChars: 0,
      defectTags: Array.isArray(defectTags) ? defectTags : [],
      defectSummary: defectSummary || null,
      failedCommandSignatures: [],
      stdoutBuf: "",
      eventsStream: fs.createWriteStream(paths.eventsPath, { flags: "a" }),
      stderrStream: fs.createWriteStream(paths.stderrPath, { flags: "a" }),
      counts: {
        events: 0,
        reasoning_steps: 0,
        commands_run: 0,
        command_failures: 0,
        files_modified: 0,
      },
      seenReasoningIds: new Set(),
      seenCommandIds: new Set(),
      inFlightCommands: new Map(),
      failedCommandCounts: new Map(),
      filesModified: new Set(),
      allActions: [],
      deliveredActionCursor: 0,
      ackedErrorCount: 0,
      ackedLoopCount: 0,
      ackedStall: false,
      loopWarnings: [],
      jsonlErrors: [],
      stderrErrors: [],
      lastAgentMessage: "",
      rawBody: "",
      usage: null,
      durationSec: 0,
      exitCode: null,
      signal: null,
      cancelRequested: false,
      interveneRequested: false,
      timedOutHard: false,
      finalized: false,
      hardTimeoutTimer: null,
      waiters: [],
      finalizedResolvers: [],
      extraNote,
    };

    this.jobs.set(jobId, job);
    this._syncActivePointer(job);

    // Feed prompt cleanly via stdin
    child.stdin.on("error", () => {});
    child.stdin.write(promptText);
    child.stdin.end();

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      job.stdoutBuf += chunk;
      const lines = job.stdoutBuf.split("\n");
      job.stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        this._handleJsonlLine(job, line);
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      this._handleStderrChunk(job, chunk);
    });

    child.on("error", (err) => {
      job.stderrErrors.push(`spawn error: ${err.message}`);
      this._finalizeJob(job, -1, null);
    });

    child.on("close", (code, signal) => {
      this._finalizeJob(job, code, signal);
    });

    // Hard safety ceiling (default 30 min) so wedged processes cannot hang forever
    job.hardTimeoutTimer = setTimeout(() => {
      if (job.finalized) return;
      job.timedOutHard = true;
      job.jsonlErrors.push(
        `Hard runtime ceiling (${this.config.maxRuntimeSec}s) reached; process terminated.`
      );
      this._terminateChild(job);
    }, this.config.maxRuntimeSec * 1000);

    return { job };
  }

  _terminateChild(job) {
    if (!job?.child || job.finalized) return;
    if (process.platform === "win32" && job.child.pid) {
      // On Windows, tree-kill so .cmd wrapper children (codex.exe) never leak as orphans
      try {
        spawn("taskkill", ["/PID", String(job.child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
      } catch {
        // Fall through to child.kill()
      }
    }
    try {
      job.child.kill("SIGTERM");
    } catch {
      return;
    }
    const killTimer = setTimeout(() => {
      if (!job.finalized) {
        try {
          job.child.kill("SIGKILL");
        } catch {
          // Process already gone
        }
      }
    }, 4500);
    killTimer.unref?.();
  }

  formatJobResult(job, { compact = false, wakeReason = null } = {}) {
    if (job.status === "running") {
      const telemetry = this.buildTelemetry(job, { deltaOnly: compact });
      // Advance cursor + acknowledge currently visible anomalies so next duo_wait doesn't spin
      job.deliveredActionCursor = job.allActions.length;
      this._acknowledgeCurrentTelemetry(job);

      const isHealthy =
        telemetry.health === "healthy_thinking" ||
        telemetry.health === "healthy_executing";
      const nextAction = isHealthy
        ? "Healthy progress. Call duo_wait(job_id) to continue waiting; local watcher will auto-wake immediately on completion or anomaly."
        : "Anomaly detected early by local watcher. Inspect warnings/actions and either call duo_intervene(job_id, correction_message, reason) or call duo_wait(job_id) once more to confirm.";

      if (compact) {
        const res = {
          status: "running",
          job_id: job.jobId,
          thread_id: job.threadId,
          wake_reason: wakeReason || "wait_slice_elapsed",
          telemetry,
          next_action: nextAction,
        };
        job.totalResponseChars += JSON.stringify(res).length;
        return res;
      }

      const fullRunning = {
        status: "running",
        job_id: job.jobId,
        run_id: job.runId,
        thread_id: job.threadId,
        round: job.round,
        kind: job.meta.kind,
        domain: job.meta.domain,
        model: job.model,
        reasoning_effort: job.reasoningEffort,
        fast_mode: false,
        wake_reason: wakeReason || "wait_slice_elapsed",
        raw_output_path: job.paths.rawMarkdownPath,
        events_path: job.paths.eventsPath,
        telemetry,
        next_action: nextAction,
      };
      job.totalResponseChars += JSON.stringify(fullRunning).length;
      return fullRunning;
    }

    const telemetry = this.buildTelemetry(job, { deltaOnly: false });
    const outputDelivery = this._formatInlineOutput(
      job.rawBody,
      job.paths.rawMarkdownPath,
      job.gitAudit?.diff_path || null,
      job.meta.domain
    );

    const payload = {
      status: job.status,
      job_id: job.jobId,
      run_id: job.runId,
      thread_id: job.threadId,
      round: job.round,
      trigger: job.trigger,
      kind: job.meta.kind,
      domain: job.meta.domain,
      model: job.model,
      reasoning_effort: job.reasoningEffort,
      fast_mode: false,
      duration_sec: job.durationSec,
      exit_code: job.exitCode,
      usage: job.usage,
      callback_count: job.meta.callback_count || 0,
      intervention_count: job.meta.intervention_count || 0,
      delivery_mode: outputDelivery.delivery_mode,
      raw_chars: outputDelivery.raw_chars,
      raw_output: outputDelivery.raw_output,
      raw_output_truncated: outputDelivery.raw_output_truncated,
      ...(outputDelivery.output_stats
        ? { output_stats: outputDelivery.output_stats }
        : {}),
      ...(outputDelivery.digest_note
        ? { digest_note: outputDelivery.digest_note }
        : {}),
      raw_output_path: job.paths.rawMarkdownPath,
      events_path: job.paths.eventsPath,
      telemetry,
    };

    if (job.gitAudit) {
      payload.git_audit = job.gitAudit;
    }

    if (job.status === "failed" || job.status === "timeout") {
      payload.errors = [...job.jsonlErrors, ...job.stderrErrors];
      payload.stderr_path = job.paths.stderrPath;
    }

    if (job.extraNote) {
      payload.note = job.extraNote;
    }

    return payload;
  }

  async waitForJob(jobId, waitSec, onProgress = null, { compact = false } = {}) {
    const job = this.jobs.get(jobId);
    if (!job) {
      return {
        status: "not_found",
        error: `Unknown job_id "${jobId}". Active jobs do not survive MCP server restarts; use duo_manage(action="recent_runs") to inspect archived runs.`,
      };
    }

    if (job.finalized) {
      return this.formatJobResult(job, { compact: false, wakeReason: "finished" });
    }

    if (compact) {
      job.waitCalls += 1;
    }

    // Immediate early-wake if an unacknowledged anomaly arrived before duo_wait was called
    const pendingAnomaly = this._checkUnackedAnomaly(job);
    if (pendingAnomaly) {
      job.earlyWakeReasons.push(pendingAnomaly);
      return this.formatJobResult(job, { compact, wakeReason: pendingAnomaly });
    }

    const clampedWait = Math.max(
      1,
      Math.min(300, Number(waitSec) || this.config.defaultSyncWaitSec)
    );

    let heartbeatCount = 0;
    let monitorTimer = null;

    const wakeReason = await new Promise((resolve) => {
      let settled = false;
      const finish = (reason) => {
        if (settled) return;
        settled = true;
        clearTimeout(sliceTimer);
        if (monitorTimer) clearInterval(monitorTimer);
        const idx = job.waiters.indexOf(finish);
        if (idx >= 0) job.waiters.splice(idx, 1);
        resolve(reason);
      };

      const sliceTimer = setTimeout(() => finish("wait_slice_elapsed"), clampedWait * 1000);
      job.waiters.push(finish);

      // Zero-token local 10s heartbeat + stall detector
      monitorTimer = setInterval(() => {
        if (job.finalized || settled) return;
        const anomaly = this._checkUnackedAnomaly(job);
        if (anomaly) {
          finish(anomaly);
          return;
        }
        if (typeof onProgress === "function") {
          heartbeatCount += 1;
          const t = this.buildTelemetry(job);
          const lastAct =
            (t.recent_actions && t.recent_actions[t.recent_actions.length - 1]) ||
            t.phase;
          try {
            onProgress({
              progress: heartbeatCount,
              message: `[${t.elapsed_sec}s | ${t.health}] ${lastAct}`,
            });
          } catch {
            // Ignore progress notification errors
          }
        }
      }, 10000);
    });

    if (String(wakeReason).startsWith("anomaly_")) {
      job.earlyWakeReasons.push(wakeReason);
    }
    return this.formatJobResult(job, { compact, wakeReason });
  }

  async startThink({
    prompt,
    domain = "general_deep",
    cwd,
    model,
    reasoningEffort,
    waitSec,
    onProgress,
  }) {
    const resolvedModel = model || this.config.defaultModel;
    const resolvedEffort = reasoningEffort || this.config.defaultEffort;
    const { runDir, meta } = createRunArchive(this.config.archiveDir, {
      kind: "think",
      domain,
      sandbox: "read-only",
      cwd,
      model: resolvedModel,
      reasoning_effort: resolvedEffort,
    });

    const composedPrompt = composeThinkPrompt(prompt, domain);
    const launched = this._launchCodexProcess({
      meta,
      runDir,
      round: 1,
      trigger: "initial",
      promptText: composedPrompt,
      cwd,
      model: resolvedModel,
      reasoningEffort: resolvedEffort,
    });
    if (launched.error) {
      return { status: "error", error: launched.error };
    }
    return this.waitForJob(launched.job.jobId, waitSec, onProgress, {
      compact: false,
    });
  }

  async startCode({
    task,
    cwd,
    scopeHint,
    verificationHint,
    model,
    reasoningEffort,
    waitSec,
    onProgress,
  }) {
    if (!cwd || !fs.existsSync(cwd)) {
      return {
        status: "error",
        error: `duo_code requires an existing workspace cwd; got "${cwd || ""}".`,
      };
    }
    const resolvedModel = model || this.config.defaultModel;
    const resolvedEffort = reasoningEffort || this.config.defaultEffort;
    const { runDir, meta } = createRunArchive(this.config.archiveDir, {
      kind: "code",
      domain: "engineering_code",
      sandbox: "workspace-write",
      cwd,
      model: resolvedModel,
      reasoning_effort: resolvedEffort,
    });

    const composedPrompt = composeCodePrompt(task, scopeHint, verificationHint);
    const launched = this._launchCodexProcess({
      meta,
      runDir,
      round: 1,
      trigger: "initial",
      promptText: composedPrompt,
      cwd,
      model: resolvedModel,
      reasoningEffort: resolvedEffort,
    });
    if (launched.error) {
      return { status: "error", error: launched.error };
    }
    return this.waitForJob(launched.job.jobId, waitSec, onProgress, {
      compact: false,
    });
  }

  async followupRun({
    runId,
    threadId,
    message,
    purpose = "user_followup",
    defectTags = [],
    defectSummary = null,
    cwd,
    model,
    reasoningEffort,
    waitSec,
    onProgress,
  }) {
    const loaded = loadRunMeta(this.config.archiveDir, runId);
    if (!loaded) {
      return {
        status: "error",
        error: `Run "${runId}" not found in archive "${this.config.archiveDir}".`,
      };
    }
    const { runDir, meta } = loaded;
    const effectiveThreadId = threadId || meta.thread_id;
    if (!effectiveThreadId) {
      return {
        status: "error",
        error: `Run "${runId}" has no recorded thread_id to resume.`,
      };
    }

    let guardrailWarning = null;
    if (purpose === "callback_guidance") {
      meta.callback_count = (meta.callback_count || 0) + 1;
      if (meta.callback_count > this.config.maxCallbackRounds) {
        guardrailWarning = `Callback count is now ${meta.callback_count}, exceeding recommended cap (${this.config.maxCallbackRounds}). Converge after this round or present remaining tradeoffs directly to the user.`;
      }
      saveRunMeta(runDir, meta);
    }

    const nextRound = (meta.rounds?.length || 0) + 1;
    const launched = this._launchCodexProcess({
      meta,
      runDir,
      round: nextRound,
      trigger: purpose,
      promptText: `${message.trim()}\n`,
      cwd: cwd || meta.cwd,
      model: model || meta.model,
      reasoningEffort: reasoningEffort || meta.reasoning_effort,
      resumeThreadId: effectiveThreadId,
      extraNote: guardrailWarning,
      defectTags,
      defectSummary,
    });
    if (launched.error) {
      return { status: "error", error: launched.error };
    }
    const res = await this.waitForJob(launched.job.jobId, waitSec, onProgress, {
      compact: false,
    });
    if (guardrailWarning) {
      res.guardrail_warning = guardrailWarning;
    }
    return res;
  }

  async interveneJob({
    jobId,
    correctionMessage,
    reason = "error",
    waitSec,
    onProgress,
  }) {
    const oldJob = this.jobs.get(jobId);
    if (!oldJob) {
      return {
        status: "error",
        error: `Unknown job_id "${jobId}".`,
      };
    }

    const preTelemetry = this.buildTelemetry(oldJob);

    // Gracefully stop running child first
    if (!oldJob.finalized) {
      oldJob.cancelRequested = true;
      oldJob.interveneRequested = true;
      this._terminateChild(oldJob);
      await new Promise((resolve) => {
        if (oldJob.finalized) return resolve();
        oldJob.finalizedResolvers.push(resolve);
      });
    }

    const { meta, runDir } = oldJob;
    meta.intervention_count = (meta.intervention_count || 0) + 1;
    let guardrailWarning = null;
    if (meta.intervention_count > this.config.maxInterventions) {
      guardrailWarning = `Intervention count is now ${meta.intervention_count}, exceeding cap (${this.config.maxInterventions}). Avoid repeated restarts; escalate blockers directly to the user if this round fails.`;
    }
    saveRunMeta(runDir, meta);

    const correctionEnvelope = [
      `[中途纠偏指令 | 触发原因: ${reason}]`,
      "刚才的执行因检测到异常而被中止。请勿推倒重来已正确的部分，请严格基于以下纠偏要求继续推进并完成任务：",
      "",
      correctionMessage.trim(),
      "",
    ].join("\n");

    const nextRound = (meta.rounds?.length || 0) + 1;

    // Strategy 1: Try resuming the interrupted thread_id first
    if (oldJob.threadId) {
      const resumed = this._launchCodexProcess({
        meta,
        runDir,
        round: nextRound,
        trigger: `intervene_resume:${reason}`,
        promptText: correctionEnvelope,
        cwd: oldJob.cwd,
        model: oldJob.model,
        reasoningEffort: oldJob.reasoningEffort,
        resumeThreadId: oldJob.threadId,
        extraNote: guardrailWarning,
      });

      if (!resumed.error) {
        const probeWait = Math.min(15, Number(waitSec) || this.config.defaultSyncWaitSec);
        let firstCheck = await this.waitForJob(
          resumed.job.jobId,
          probeWait,
          onProgress,
          { compact: false }
        );

        // If an error woke the probe early right before process exit, wait briefly for exit
        // so a dying resume process cleanly falls through to fresh handoff.
        if (
          firstCheck.status === "running" &&
          firstCheck.wake_reason === "anomaly_error"
        ) {
          firstCheck = await this.waitForJob(resumed.job.jobId, 2, onProgress, {
            compact: false,
          });
        }

        if (firstCheck.status === "completed") {
          if (guardrailWarning) firstCheck.guardrail_warning = guardrailWarning;
          firstCheck.intervention_strategy = "resumed_thread";
          return firstCheck;
        }
        if (firstCheck.status === "running") {
          const remaining = Math.max(
            0,
            (Number(waitSec) || this.config.defaultSyncWaitSec) - probeWait
          );
          const result =
            remaining > 0
              ? await this.waitForJob(resumed.job.jobId, remaining, onProgress, {
                  compact: false,
                })
              : firstCheck;
          if (guardrailWarning) result.guardrail_warning = guardrailWarning;
          result.intervention_strategy = "resumed_thread";
          return result;
        }
        // Resume failed quickly -> fall through to fresh handoff
      }
    }

    // Strategy 2: Seamless fresh thread handoff with full prior progress + diff summary
    const fallbackRound = (meta.rounds?.length || 0) + 1;
    const progressSummary = [
      "你是接力处理一个因中途异常被中止的任务。以下是完整现场交接：",
      "",
      "## 1. 原始任务",
      oldJob.promptText.trim(),
      "",
      "## 2. 中止前已执行的步骤摘要",
      preTelemetry.recent_actions.length
        ? preTelemetry.recent_actions.join("\n")
        : "(无记录)",
      oldJob.gitAudit?.git_diff_stat
        ? `\n## 3. 当前工作区已有改动 (git diff --stat)\n${oldJob.gitAudit.git_diff_stat}`
        : "",
      "",
      "## 4. 纠偏要求（务必遵守）",
      correctionEnvelope,
    ]
      .filter(Boolean)
      .join("\n");

    const fallbackLaunched = this._launchCodexProcess({
      meta,
      runDir,
      round: fallbackRound,
      trigger: `intervene_fresh:${reason}`,
      promptText: `${progressSummary}\n`,
      cwd: oldJob.cwd,
      model: oldJob.model,
      reasoningEffort: oldJob.reasoningEffort,
      resumeThreadId: null,
      extraNote:
        guardrailWarning ||
        "Interrupted thread could not be resumed cleanly; automatically started a fresh handoff thread with prior progress and diff context.",
    });

    if (fallbackLaunched.error) {
      return { status: "error", error: fallbackLaunched.error };
    }

    const res = await this.waitForJob(
      fallbackLaunched.job.jobId,
      waitSec,
      onProgress,
      { compact: false }
    );
    res.intervention_strategy = "fresh_handoff_fallback";
    if (guardrailWarning) res.guardrail_warning = guardrailWarning;
    return res;
  }

  async cancelJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) {
      return { status: "not_found", error: `Unknown job_id "${jobId}".` };
    }
    if (job.finalized) {
      return {
        status: job.status,
        job_id: jobId,
        note: "Job had already finished.",
      };
    }
    job.cancelRequested = true;
    this._terminateChild(job);
    await new Promise((resolve) => {
      if (job.finalized) return resolve();
      job.finalizedResolvers.push(resolve);
    });
    return this.formatJobResult(job);
  }

  getJobStatus(jobId) {
    if (!jobId) {
      const list = Array.from(this.jobs.values()).map((j) => ({
        job_id: j.jobId,
        run_id: j.runId,
        status: j.status,
        round: j.round,
        kind: j.meta.kind,
        thread_id: j.threadId,
        telemetry: this.buildTelemetry(j),
      }));
      return { active_and_recent_jobs: list };
    }
    const job = this.jobs.get(jobId);
    if (!job) {
      return { status: "not_found", error: `Unknown job_id "${jobId}".` };
    }
    return this.formatJobResult(job);
  }

  shutdownAll() {
    for (const job of this.jobs.values()) {
      if (!job.finalized) {
        job.cancelRequested = true;
        this._terminateChild(job);
      }
    }
    releaseAllLocks();
  }
}
