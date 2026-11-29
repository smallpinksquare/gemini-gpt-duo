import fs from "node:fs";
import path from "node:path";
import { readJsonl } from "./archive.mjs";

function round2(n) {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function round3(n) {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 1000) / 1000;
}

function normalizeCmdSig(cmd) {
  return String(cmd || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 96);
}

export function computeTokenStats(usage) {
  if (!usage || typeof usage !== "object") {
    return {
      input_tokens: 0,
      cached_input_tokens: 0,
      uncached_input_tokens: 0,
      cache_write_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 0,
      cache_hit_ratio: 0,
      reasoning_ratio: 0,
      has_usage: false,
    };
  }

  const input = Number(usage.input_tokens) || 0;
  const cached = Number(usage.cached_input_tokens) || 0;
  const cacheWrite = Number(usage.cache_write_input_tokens) || 0;
  const output = Number(usage.output_tokens) || 0;
  const reasoning = Number(usage.reasoning_output_tokens) || 0;
  const uncached = Math.max(0, input - cached);
  const total = input + output;

  return {
    input_tokens: input,
    cached_input_tokens: cached,
    uncached_input_tokens: uncached,
    cache_write_input_tokens: cacheWrite,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
    total_tokens: total,
    cache_hit_ratio: input > 0 ? round3(cached / input) : 0,
    reasoning_ratio: output > 0 ? round3(reasoning / output) : 0,
    has_usage: input > 0 || output > 0 || reasoning > 0,
  };
}

export function parseDiffLineStats(diffPath) {
  if (!diffPath || !fs.existsSync(diffPath)) {
    return { diff_lines_added: 0, diff_lines_deleted: 0 };
  }
  let added = 0;
  let deleted = 0;
  try {
    const text = fs.readFileSync(diffPath, "utf8");
    for (const line of text.split("\n")) {
      if (line.startsWith("+++") || line.startsWith("---")) continue;
      if (line.startsWith("+")) added += 1;
      else if (line.startsWith("-")) deleted += 1;
    }
  } catch {
    // Ignore unreadable diff
  }
  return { diff_lines_added: added, diff_lines_deleted: deleted };
}

export function extractEventsStats(eventsPath) {
  const stats = {
    events_count: 0,
    commands_run: 0,
    command_failures: 0,
    failed_command_signatures: [],
    skill_detour_commands: 0,
    env_friction_commands: 0,
    files_modified_count: 0,
    reasoning_steps: 0,
    agent_messages: 0,
    jsonl_errors: [],
  };
  if (!eventsPath || !fs.existsSync(eventsPath)) return stats;

  const seenCmds = new Set();
  const seenReasoning = new Set();
  const filesModified = new Set();

  try {
    const raw = fs.readFileSync(eventsPath, "utf8");
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let evt;
      try {
        evt = JSON.parse(trimmed);
      } catch {
        continue;
      }
      stats.events_count += 1;
      const type = evt.type || "";
      if (type === "turn.failed" || type === "error") {
        const msg = String(evt.error?.message || evt.message || "").trim();
        if (msg && !/^Reconnecting\.\.\.\s*\d+\/\d+/i.test(msg)) {
          stats.jsonl_errors.push(msg.slice(0, 180));
        }
        continue;
      }
      const item = evt.item;
      if (!item || typeof item !== "object") continue;

      if (item.type === "reasoning") {
        if (item.id && !seenReasoning.has(item.id)) {
          seenReasoning.add(item.id);
          stats.reasoning_steps += 1;
        }
      } else if (item.type === "command_execution") {
        const cmdStr = String(item.command || "");
        const outStr = String(item.aggregated_output || item.output || "");
        if (item.id && !seenCmds.has(item.id)) {
          seenCmds.add(item.id);
          stats.commands_run += 1;
          if (/(\.agents\/skills|\.codex\/skills|zotero\/scripts\/zotero\.py)/i.test(cmdStr)) {
            stats.skill_detour_commands += 1;
          }
        }
        if (
          type === "item.completed" &&
          /(pyenv: cannot rehash|cannot create temp file for here document|Operation not permitted|fatal: not a git repository)/i.test(
            outStr
          )
        ) {
          stats.env_friction_commands += 1;
        }
        if (
          type === "item.completed" &&
          typeof item.exit_code === "number" &&
          item.exit_code !== 0
        ) {
          stats.command_failures += 1;
          const sig = normalizeCmdSig(item.command);
          if (sig) stats.failed_command_signatures.push(sig);
        }
      } else if (item.type === "file_change") {
        const changes = Array.isArray(item.changes)
          ? item.changes
          : item.path
            ? [{ path: item.path }]
            : [];
        for (const ch of changes) {
          if (ch.path) filesModified.add(ch.path);
        }
      } else if (item.type === "agent_message" && type === "item.completed") {
        stats.agent_messages += 1;
      } else if (item.type === "error" && item.message) {
        stats.jsonl_errors.push(String(item.message).slice(0, 180));
      }
    }
  } catch {
    // Ignore parse failures
  }

  stats.files_modified_count = filesModified.size;
  return stats;
}

export function estimateTokensFromChars(chars) {
  if (!chars || chars <= 0) return 0;
  // Mixed CN/EN conservative estimate (~2.6 chars per token)
  return Math.round(chars / 2.6);
}

export function buildRoundMetricRecord(job) {
  const gptTokens = computeTokenStats(job.usage);
  const diffStats = parseDiffLineStats(job.gitAudit?.diff_path);
  const evtStats = extractEventsStats(job.paths?.eventsPath);
  const timeToFirstActionSec =
    job.firstActionAtMs && job.startedAtMs
      ? Math.max(0, Math.round((job.firstActionAtMs - job.startedAtMs) / 1000))
      : null;

  const promptChars = (job.promptText || "").length;
  const rawOutputChars = (job.rawBody || "").length;
  const estBridgeChars = (job.totalResponseChars || 0) + Math.min(rawOutputChars, 40000);

  return {
    schema_version: 1,
    recorded_at: new Date().toISOString(),
    date: job.meta.date || new Date().toISOString().slice(0, 10),
    run_id: job.runId,
    round: job.round,
    job_id: job.jobId,
    thread_id: job.threadId,
    kind: job.meta.kind,
    domain: job.meta.domain,
    sandbox: job.meta.sandbox,
    cwd: job.cwd,
    model: job.model,
    reasoning_effort: job.reasoningEffort,
    fast_mode: false,
    trigger: job.trigger,
    status: job.status,
    exit_code: job.exitCode,
    duration_sec: job.durationSec,
    time_to_first_action_sec: timeToFirstActionSec,
    wait_calls: job.waitCalls || 0,
    early_wake_reasons: [...(job.earlyWakeReasons || [])],
    callback_count_so_far: job.meta.callback_count || 0,
    intervention_count_so_far: job.meta.intervention_count || 0,
    defect_tags: [...(job.defectTags || [])],
    defect_summary: job.defectSummary || null,
    commands_run: job.counts?.commands_run || 0,
    command_failures: job.counts?.command_failures || 0,
    skill_detour_commands: evtStats.skill_detour_commands || 0,
    env_friction_commands: evtStats.env_friction_commands || 0,
    failed_command_signatures: [...(job.failedCommandSignatures || [])].slice(0, 30),
    files_modified_count:
      job.gitAudit?.changed_files?.length ?? job.counts?.files_modified ?? 0,
    diff_lines_added: diffStats.diff_lines_added,
    diff_lines_deleted: diffStats.diff_lines_deleted,
    reasoning_steps: job.counts?.reasoning_steps || 0,
    gpt_tokens: gptTokens,
    gemini_bridge: {
      prompt_chars: promptChars,
      raw_output_chars: rawOutputChars,
      est_injected_tokens: estimateTokensFromChars(estBridgeChars),
    },
    errors: [...(job.jsonlErrors || []), ...(job.stderrErrors || [])].slice(0, 10),
    raw_output_path: job.paths?.rawMarkdownPath || null,
    diff_path: job.gitAudit?.diff_path || null,
  };
}

function backfillFromArchive(archiveDir, existingKeys) {
  if (!archiveDir || !fs.existsSync(archiveDir)) return [];
  const backfilled = [];

  const dateDirs = fs
    .readdirSync(archiveDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  for (const dateName of dateDirs) {
    const datePath = path.join(archiveDir, dateName);
    const runDirs = fs
      .readdirSync(datePath, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();

    for (const runName of runDirs) {
      const metaPath = path.join(datePath, runName, "meta.json");
      if (!fs.existsSync(metaPath)) continue;
      let meta;
      try {
        meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      } catch {
        continue;
      }

      for (const r of meta.rounds || []) {
        const key = `${meta.run_id}#r${r.round}`;
        if (existingKeys.has(key)) continue;

        const evtStats = extractEventsStats(r.events_path);
        const diffStats = parseDiffLineStats(r.diff_path);
        const gptTokens = computeTokenStats(r.usage);
        let rawChars = 0;
        try {
          if (r.raw_output_path && fs.existsSync(r.raw_output_path)) {
            rawChars = fs.statSync(r.raw_output_path).size;
          }
        } catch {
          // Ignore
        }

        backfilled.push({
          schema_version: 1,
          backfilled: true,
          recorded_at: meta.updated_at || meta.created_at,
          date: meta.date || dateName,
          run_id: meta.run_id,
          round: r.round,
          job_id: r.job_id || null,
          thread_id: r.thread_id || meta.thread_id || null,
          kind: meta.kind,
          domain: meta.domain || "general_deep",
          sandbox: meta.sandbox,
          cwd: meta.cwd || null,
          model: r.model || meta.model,
          reasoning_effort: r.reasoning_effort || meta.reasoning_effort,
          fast_mode: false,
          trigger: r.trigger || "initial",
          status: r.status || "completed",
          exit_code: r.exit_code ?? 0,
          duration_sec: r.duration_sec || 0,
          time_to_first_action_sec: null,
          wait_calls: null,
          early_wake_reasons: [],
          callback_count_so_far: meta.callback_count || 0,
          intervention_count_so_far: meta.intervention_count || 0,
          defect_tags: r.defect_tags || [],
          defect_summary: r.defect_summary || null,
          commands_run: evtStats.commands_run,
          command_failures: evtStats.command_failures,
          skill_detour_commands: evtStats.skill_detour_commands,
          env_friction_commands: evtStats.env_friction_commands,
          failed_command_signatures: evtStats.failed_command_signatures.slice(0, 30),
          files_modified_count:
            (r.changed_files && r.changed_files.length) ||
            evtStats.files_modified_count,
          diff_lines_added: diffStats.diff_lines_added,
          diff_lines_deleted: diffStats.diff_lines_deleted,
          reasoning_steps: evtStats.reasoning_steps,
          gpt_tokens: gptTokens,
          gemini_bridge: {
            prompt_chars: null,
            raw_output_chars: rawChars,
            est_injected_tokens: estimateTokensFromChars(Math.min(rawChars, 40000)),
          },
          errors: r.errors || evtStats.jsonl_errors,
          raw_output_path: r.raw_output_path || null,
          diff_path: r.diff_path || null,
        });
      }
    }
  }
  return backfilled;
}

function percentile(sortedNums, p) {
  if (!sortedNums.length) return 0;
  const idx = Math.min(
    sortedNums.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedNums.length) - 1)
  );
  return sortedNums[idx];
}

function topCounts(map, limit = 10) {
  return Array.from(map.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([key, count]) => ({ item: key, count }));
}

export function analyzeDuoHistory({
  archiveDir,
  metricsPath,
  feedbackPath,
  days = 30,
}) {
  const rawMetrics = readJsonl(metricsPath);
  const existingKeys = new Set(rawMetrics.map((m) => `${m.run_id}#r${m.round}`));
  const backfilled = backfillFromArchive(archiveDir, existingKeys);
  const allRecords = [...rawMetrics, ...backfilled];

  const cutoffMs =
    days > 0 ? Date.now() - days * 24 * 60 * 60 * 1000 : 0;

  const records = allRecords.filter((r) => {
    if (!cutoffMs) return true;
    const ts = Date.parse(r.recorded_at || `${r.date}T00:00:00Z`);
    return !Number.isFinite(ts) || ts >= cutoffMs;
  });

  const feedbackAll = readJsonl(feedbackPath).filter((f) => {
    if (!cutoffMs) return true;
    const ts = Date.parse(f.recorded_at || "");
    return !Number.isFinite(ts) || ts >= cutoffMs;
  });

  const runIds = new Set(records.map((r) => r.run_id));
  const runsWithCallback = new Set();
  const runsWithIntervention = new Set();

  const statusCounts = {};
  const durations = [];
  let sumInput = 0;
  let sumCached = 0;
  let sumUncached = 0;
  let sumOutput = 0;
  let sumReasoning = 0;
  let sumEstGeminiTokens = 0;
  let sumWaitCalls = 0;
  let waitCallsKnownCount = 0;
  let sumCommands = 0;
  let sumCommandFailures = 0;
  let sumSkillDetours = 0;
  let sumEnvFriction = 0;
  let wastedTimeoutOrFailedSec = 0;
  let sumDiffAdded = 0;
  let sumDiffDeleted = 0;

  const byDomainMap = new Map();
  const byModelMap = new Map();
  const defectTagCounts = new Map();
  const defectSamples = [];
  const failedCmdCounts = new Map();
  const errorCounts = new Map();
  const earlyWakeCounts = new Map();

  for (const r of records) {
    statusCounts[r.status] = (statusCounts[r.status] || 0) + 1;
    if (typeof r.duration_sec === "number" && r.duration_sec > 0) {
      durations.push(r.duration_sec);
    }

    const tok = r.gpt_tokens || computeTokenStats(null);
    sumInput += tok.input_tokens || 0;
    sumCached += tok.cached_input_tokens || 0;
    sumUncached += tok.uncached_input_tokens || 0;
    sumOutput += tok.output_tokens || 0;
    sumReasoning += tok.reasoning_output_tokens || 0;
    sumEstGeminiTokens += r.gemini_bridge?.est_injected_tokens || 0;

    if (typeof r.wait_calls === "number") {
      sumWaitCalls += r.wait_calls;
      waitCallsKnownCount += 1;
    }

    sumCommands += r.commands_run || 0;
    sumCommandFailures += r.command_failures || 0;
    sumSkillDetours += r.skill_detour_commands || 0;
    sumEnvFriction += r.env_friction_commands || 0;
    if (r.status === "timeout" || r.status === "failed" || r.status === "intervened") {
      wastedTimeoutOrFailedSec += r.duration_sec || 0;
    }
    sumDiffAdded += r.diff_lines_added || 0;
    sumDiffDeleted += r.diff_lines_deleted || 0;

    if (r.trigger === "callback_guidance" || (r.callback_count_so_far || 0) > 0) {
      runsWithCallback.add(r.run_id);
    }
    if (
      String(r.trigger || "").startsWith("intervene_") ||
      (r.intervention_count_so_far || 0) > 0
    ) {
      runsWithIntervention.add(r.run_id);
    }

    for (const tag of r.defect_tags || []) {
      defectTagCounts.set(tag, (defectTagCounts.get(tag) || 0) + 1);
    }
    if (r.defect_summary) {
      defectSamples.push({
        run_id: r.run_id,
        round: r.round,
        domain: r.domain,
        tags: r.defect_tags || [],
        summary: r.defect_summary,
      });
    }

    for (const sig of r.failed_command_signatures || []) {
      failedCmdCounts.set(sig, (failedCmdCounts.get(sig) || 0) + 1);
    }
    for (const err of r.errors || []) {
      const k = String(err).slice(0, 120);
      errorCounts.set(k, (errorCounts.get(k) || 0) + 1);
    }
    for (const w of r.early_wake_reasons || []) {
      earlyWakeCounts.set(w, (earlyWakeCounts.get(w) || 0) + 1);
    }

    // Group by domain
    const domKey = r.domain || "general_deep";
    if (!byDomainMap.has(domKey)) {
      byDomainMap.set(domKey, {
        domain: domKey,
        run_ids: new Set(),
        rounds: 0,
        callback_rounds: 0,
        intervention_rounds: 0,
        durations: [],
        input_tokens: 0,
        cached_input_tokens: 0,
        output_tokens: 0,
        reasoning_output_tokens: 0,
        commands_run: 0,
        command_failures: 0,
      });
    }
    const dg = byDomainMap.get(domKey);
    dg.run_ids.add(r.run_id);
    dg.rounds += 1;
    if (r.trigger === "callback_guidance") dg.callback_rounds += 1;
    if (String(r.trigger || "").startsWith("intervene_")) dg.intervention_rounds += 1;
    if (r.duration_sec > 0) dg.durations.push(r.duration_sec);
    dg.input_tokens += tok.input_tokens || 0;
    dg.cached_input_tokens += tok.cached_input_tokens || 0;
    dg.output_tokens += tok.output_tokens || 0;
    dg.reasoning_output_tokens += tok.reasoning_output_tokens || 0;
    dg.commands_run += r.commands_run || 0;
    dg.command_failures += r.command_failures || 0;

    // Group by model + effort
    const mKey = `${r.model || "unknown"} (${r.reasoning_effort || "?"})`;
    if (!byModelMap.has(mKey)) {
      byModelMap.set(mKey, {
        model_effort: mKey,
        rounds: 0,
        durations: [],
        input_tokens: 0,
        cached_input_tokens: 0,
        output_tokens: 0,
        reasoning_output_tokens: 0,
      });
    }
    const mg = byModelMap.get(mKey);
    mg.rounds += 1;
    if (r.duration_sec > 0) mg.durations.push(r.duration_sec);
    mg.input_tokens += tok.input_tokens || 0;
    mg.cached_input_tokens += tok.cached_input_tokens || 0;
    mg.output_tokens += tok.output_tokens || 0;
    mg.reasoning_output_tokens += tok.reasoning_output_tokens || 0;
  }

  durations.sort((a, b) => a - b);
  const totalRuns = runIds.size;
  const totalRounds = records.length;
  const avgDuration = durations.length
    ? round2(durations.reduce((a, b) => a + b, 0) / durations.length)
    : 0;
  const p90Duration = percentile(durations, 90);
  const overallCacheHit = sumInput > 0 ? round3(sumCached / sumInput) : 0;
  const overallReasoningRatio =
    sumOutput > 0 ? round3(sumReasoning / sumOutput) : 0;
  const cmdFailRate =
    sumCommands > 0 ? round3(sumCommandFailures / sumCommands) : 0;

  const byDomain = Array.from(byDomainMap.values()).map((dg) => {
    dg.durations.sort((a, b) => a - b);
    const avgD = dg.durations.length
      ? round2(dg.durations.reduce((a, b) => a + b, 0) / dg.durations.length)
      : 0;
    return {
      domain: dg.domain,
      runs: dg.run_ids.size,
      rounds: dg.rounds,
      callback_rounds: dg.callback_rounds,
      intervention_rounds: dg.intervention_rounds,
      avg_duration_sec: avgD,
      p90_duration_sec: percentile(dg.durations, 90),
      gpt_tokens: {
        input_tokens: dg.input_tokens,
        cached_input_tokens: dg.cached_input_tokens,
        uncached_input_tokens: Math.max(0, dg.input_tokens - dg.cached_input_tokens),
        output_tokens: dg.output_tokens,
        reasoning_output_tokens: dg.reasoning_output_tokens,
        cache_hit_ratio:
          dg.input_tokens > 0 ? round3(dg.cached_input_tokens / dg.input_tokens) : 0,
      },
      commands_run: dg.commands_run,
      command_failures: dg.command_failures,
    };
  });

  const byModel = Array.from(byModelMap.values()).map((mg) => {
    mg.durations.sort((a, b) => a - b);
    return {
      model_effort: mg.model_effort,
      rounds: mg.rounds,
      avg_duration_sec: mg.durations.length
        ? round2(mg.durations.reduce((a, b) => a + b, 0) / mg.durations.length)
        : 0,
      input_tokens: mg.input_tokens,
      cached_input_tokens: mg.cached_input_tokens,
      output_tokens: mg.output_tokens,
      reasoning_output_tokens: mg.reasoning_output_tokens,
    };
  });

  const slowestRuns = [...records]
    .sort((a, b) => (b.duration_sec || 0) - (a.duration_sec || 0))
    .slice(0, 5)
    .map((r) => ({
      run_id: r.run_id,
      round: r.round,
      domain: r.domain,
      duration_sec: r.duration_sec,
      total_gpt_tokens: r.gpt_tokens?.total_tokens || 0,
      commands_run: r.commands_run,
      command_failures: r.command_failures,
      status: r.status,
      raw_output_path: r.raw_output_path,
    }));

  const heaviestTokenRuns = [...records]
    .sort(
      (a, b) =>
        (b.gpt_tokens?.total_tokens || 0) - (a.gpt_tokens?.total_tokens || 0)
    )
    .slice(0, 5)
    .map((r) => ({
      run_id: r.run_id,
      round: r.round,
      domain: r.domain,
      input_tokens: r.gpt_tokens?.input_tokens || 0,
      cached_input_tokens: r.gpt_tokens?.cached_input_tokens || 0,
      output_tokens: r.gpt_tokens?.output_tokens || 0,
      reasoning_output_tokens: r.gpt_tokens?.reasoning_output_tokens || 0,
      duration_sec: r.duration_sec,
      raw_output_path: r.raw_output_path,
    }));

  const highReworkRuns = records
    .filter(
      (r) =>
        r.trigger === "callback_guidance" ||
        String(r.trigger || "").startsWith("intervene_") ||
        (r.command_failures || 0) >= 3 ||
        r.status === "failed"
    )
    .slice(-10)
    .map((r) => ({
      run_id: r.run_id,
      round: r.round,
      domain: r.domain,
      trigger: r.trigger,
      status: r.status,
      command_failures: r.command_failures,
      defect_tags: r.defect_tags,
      defect_summary: r.defect_summary,
      errors: r.errors?.slice(0, 2) || [],
    }));

  // Summarize user feedback
  const feedbackByBlame = {};
  const feedbackByRating = {};
  for (const f of feedbackAll) {
    feedbackByBlame[f.blame || "none"] =
      (feedbackByBlame[f.blame || "none"] || 0) + 1;
    feedbackByRating[f.rating || "mixed"] =
      (feedbackByRating[f.rating || "mixed"] || 0) + 1;
  }

  // Deterministic diagnostic signals
  const autoFindings = [];
  if (totalRounds === 0) {
    autoFindings.push("No Codex runs recorded in the selected window yet.");
  } else {
    if (sumCommands >= 5 && cmdFailRate >= 0.25) {
      autoFindings.push(
        `High shell command failure rate (${Math.round(cmdFailRate * 100)}%: ${sumCommandFailures}/${sumCommands}). Check top_failed_commands for recurring sandbox/env issues.`
      );
    }
    if (totalRuns >= 3 && runsWithCallback.size / totalRuns >= 0.4) {
      autoFindings.push(
        `High post-hoc callback rate (${runsWithCallback.size}/${totalRuns} runs). Review top defect_tags to tighten prompt framing or rules.`
      );
    }
    if (sumInput >= 100000 && overallCacheHit < 0.3) {
      autoFindings.push(
        `Low prompt cache hit ratio (${Math.round(overallCacheHit * 100)}%). Multi-step or resumed threads may be resetting prefix context too often.`
      );
    }
    if (waitCallsKnownCount > 0 && sumWaitCalls / waitCallsKnownCount > 3) {
      autoFindings.push(
        `Average Gemini duo_wait wakeups per round is ${round2(sumWaitCalls / waitCallsKnownCount)}. Consider raising DUO_SYNC_WAIT_SEC if runs are consistently long and healthy.`
      );
    }
    for (const r of records) {
      if (r.domain === "math_theory" && r.trigger === "callback_guidance") {
        autoFindings.push(
          `Callback triggered on L1 math_theory run ${r.run_id} (round ${r.round}). Verify it was an objective math error rather than wording polish.`
        );
        break;
      }
    }
    const bloatedFollowups = records.filter(
      (r) =>
        r.round > 1 &&
        (r.gpt_tokens?.input_tokens || 0) >= 4000000
    );
    if (bloatedFollowups.length > 0) {
      autoFindings.push(
        `Detected ${bloatedFollowups.length} bloated thread resume(s) burning >= 4M input tokens (e.g., ${bloatedFollowups[0].run_id}#r${bloatedFollowups[0].round}: ${fmtNum(bloatedFollowups[0].gpt_tokens.input_tokens)} in). Start a fresh scoped run or let Gemini handle small follow-up edits directly.`
      );
    }
  }

  return {
    window_days: days,
    generated_at: new Date().toISOString(),
    data_sources: {
      metrics_jsonl_records: rawMetrics.length,
      backfilled_archive_records: backfilled.length,
      feedback_records: feedbackAll.length,
    },
    overview: {
      total_runs: totalRuns,
      total_rounds: totalRounds,
      status_counts: statusCounts,
      callback_runs: runsWithCallback.size,
      callback_rate: totalRuns > 0 ? round3(runsWithCallback.size / totalRuns) : 0,
      intervention_runs: runsWithIntervention.size,
      avg_duration_sec: avgDuration,
      p90_duration_sec: p90Duration,
      avg_wait_calls_per_round:
        waitCallsKnownCount > 0
          ? round2(sumWaitCalls / waitCallsKnownCount)
          : null,
      commands_run: sumCommands,
      command_failures: sumCommandFailures,
      command_failure_rate: cmdFailRate,
      skill_detour_commands: sumSkillDetours,
      env_friction_commands: sumEnvFriction,
      wasted_timeout_or_failed_sec: wastedTimeoutOrFailedSec,
      diff_lines_added: sumDiffAdded,
      diff_lines_deleted: sumDiffDeleted,
      gpt_tokens_total: {
        input_tokens: sumInput,
        cached_input_tokens: sumCached,
        uncached_input_tokens: sumUncached,
        output_tokens: sumOutput,
        reasoning_output_tokens: sumReasoning,
        total_tokens: sumInput + sumOutput,
        overall_cache_hit_ratio: overallCacheHit,
        overall_reasoning_ratio: overallReasoningRatio,
      },
      gemini_bridge_est_injected_tokens: sumEstGeminiTokens,
    },
    by_domain: byDomain,
    by_model_effort: byModel,
    flaw_signals: {
      defect_tag_counts: topCounts(defectTagCounts, 10),
      defect_samples: defectSamples.slice(-10),
      early_wake_counts: topCounts(earlyWakeCounts, 8),
      top_failed_commands: topCounts(failedCmdCounts, 10),
      top_errors: topCounts(errorCounts, 8),
      slowest_runs: slowestRuns,
      heaviest_token_runs: heaviestTokenRuns,
      high_rework_runs: highReworkRuns,
    },
    user_feedback: {
      total: feedbackAll.length,
      by_rating: feedbackByRating,
      by_blame: feedbackByBlame,
      recent: feedbackAll.slice(-10),
    },
    auto_findings: autoFindings,
  };
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString("en-US");
}

function fmtDur(sec) {
  if (!sec || sec <= 0) return "0s";
  if (sec < 60) return `${Math.round(sec)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m ${s}s`;
}

export function formatAnalyticsReport(report) {
  const o = report.overview;
  const t = o.gpt_tokens_total;
  const lines = [
    `=== Gemini x GPT Duo 运行体检报告（近 ${report.window_days} 天）===`,
    `样本量: ${o.total_runs} 次任务 / ${o.total_rounds} 轮执行（metrics.jsonl=${report.data_sources.metrics_jsonl_records}, 历史回填=${report.data_sources.backfilled_archive_records}, 人工反馈=${report.data_sources.feedback_records}）`,
    "",
    "【1. 耗时与稳定性】",
    `  状态分布     : ${JSON.stringify(o.status_counts)}`,
    `  平均 / P90 耗时: ${fmtDur(o.avg_duration_sec)} / ${fmtDur(o.p90_duration_sec)}`,
    `  事后回调率   : ${o.callback_runs}/${o.total_runs} (${Math.round(o.callback_rate * 100)}%) | 中途纠偏任务: ${o.intervention_runs}`,
    `  Shell 命令   : ${o.commands_run} 次运行, ${o.command_failures} 次失败 (失败率 ${Math.round(o.command_failure_rate * 100)}%)`,
    `  无用功与摩擦 : 全局Skill/外部工具绕路=${o.skill_detour_commands} 次 | 环境/沙箱报错摩擦=${o.env_friction_commands} 次 | 超时/中断损耗时长=${fmtDur(o.wasted_timeout_or_failed_sec)}`,
    `  代码 Diff    : +${o.diff_lines_added} / -${o.diff_lines_deleted} 行`,
    `  Gemini 平均轮询唤醒: ${o.avg_wait_calls_per_round ?? "N/A (旧样本未统计)"} 次/轮`,
    "",
    "【2. Token 消耗统计】",
    `  GPT 总输入   : ${fmtNum(t.input_tokens)} (缓存命中 ${fmtNum(t.cached_input_tokens)} = ${Math.round(t.overall_cache_hit_ratio * 100)}%, 新增输入 ${fmtNum(t.uncached_input_tokens)})`,
    `  GPT 总输出   : ${fmtNum(t.output_tokens)} (其中推理 reasoning=${fmtNum(t.reasoning_output_tokens)}, 占比 ${Math.round(t.overall_reasoning_ratio * 100)}%)`,
    `  GPT 合计     : ${fmtNum(t.total_tokens)} tokens`,
    `  Gemini 桥接注入估算: ~${fmtNum(o.gemini_bridge_est_injected_tokens)} tokens`,
  ];

  if (report.by_domain.length > 0) {
    lines.push("", "【3. 分领域表现】");
    for (const d of report.by_domain) {
      lines.push(
        `  - ${d.domain}: ${d.runs} runs / ${d.rounds} rounds | avg=${fmtDur(d.avg_duration_sec)} p90=${fmtDur(d.p90_duration_sec)} | in=${fmtNum(d.gpt_tokens.input_tokens)} (cache ${Math.round(d.gpt_tokens.cache_hit_ratio * 100)}%) out=${fmtNum(d.gpt_tokens.output_tokens)} reason=${fmtNum(d.gpt_tokens.reasoning_output_tokens)} | cb=${d.callback_rounds} cmdFail=${d.command_failures}/${d.commands_run}`
      );
    }
  }

  if (report.flaw_signals.defect_tag_counts.length > 0) {
    lines.push("", "【4. 回调弊病标签排行】");
    for (const item of report.flaw_signals.defect_tag_counts) {
      lines.push(`  - ${item.item}: ${item.count} 次`);
    }
  }

  if (report.flaw_signals.top_failed_commands.length > 0) {
    lines.push("", "【5. 高频失败命令 Top】");
    for (const item of report.flaw_signals.top_failed_commands.slice(0, 6)) {
      lines.push(`  - (${item.count}x) ${item.item}`);
    }
  }

  if (report.flaw_signals.heaviest_token_runs.length > 0) {
    lines.push("", "【6. Token 消耗最高记录 Top】");
    for (const r of report.flaw_signals.heaviest_token_runs.slice(0, 5)) {
      lines.push(
        `  - ${r.run_id}#r${r.round} [${r.domain}] ${fmtDur(r.duration_sec)} | in=${fmtNum(r.input_tokens)} (cache=${fmtNum(r.cached_input_tokens)}) out=${fmtNum(r.output_tokens)} reason=${fmtNum(r.reasoning_output_tokens)}`
      );
    }
  }

  if (report.user_feedback.total > 0) {
    lines.push(
      "",
      `【7. 人工反馈】共 ${report.user_feedback.total} 条 | 评分=${JSON.stringify(report.user_feedback.by_rating)} | 归因=${JSON.stringify(report.user_feedback.by_blame)}`
    );
  }

  if (report.auto_findings.length > 0) {
    lines.push("", "【自动体检提示】");
    for (const f of report.auto_findings) {
      lines.push(`  ! ${f}`);
    }
  }

  return `${lines.join("\n")}\n`;
}
