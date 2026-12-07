#!/usr/bin/env node
import fs from "node:fs";
import { analyzeDuoHistory } from "./analytics.mjs";
import { appendJsonl, listRecentRuns, loadRunMeta } from "./archive.mjs";
import { CodexRunner } from "./codex-runner.mjs";
import {
  getDigestSchemaSpec,
  VALID_DIGEST_DOMAINS,
  validateDigestPayload,
} from "./digest-schema.mjs";
import {
  loadConfig,
  VALID_DEFECT_TAGS,
  VALID_DOMAINS,
  VALID_EFFORTS,
  VALID_FEEDBACK_BLAMES,
} from "./config.mjs";
import { StdioMcpServer } from "./mcp-stdio.mjs";

const config = loadConfig();
const runner = new CodexRunner(config);
const server = new StdioMcpServer({
  name: "duo-codex",
  version: "1.0.0",
});

function toToolResponse(payload, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [
      {
        type: "text",
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function requireNonEmptyString(val, fieldName) {
  if (typeof val !== "string" || !val.trim()) {
    throw new Error(`Missing or invalid required string parameter "${fieldName}".`);
  }
  return val;
}

server.registerTool(
  {
    name: "duo_think",
    description:
      "Delegate deep reasoning, math/theory derivation, or engineering/architecture design to OpenAI Codex CLI (default: gpt-6.2-astra, xhigh reasoning, fast disabled) in strict read-only sandbox. Archives verbatim raw output and returns either completed result or live running telemetry.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["prompt"],
      properties: {
        prompt: {
          type: "string",
          description:
            "Clean, factual task brief containing user intent, relevant context, and explicit user constraints. Do NOT inject premature micromanagement.",
        },
        domain: {
          type: "string",
          enum: VALID_DOMAINS,
          default: "general_deep",
          description:
            "math_theory (L1: derivation/proof/logic, no unsolicited callback), engineering_design (L2: architecture/design, post-hoc callback enabled), or general_deep.",
        },
        cwd: {
          type: "string",
          description: "Optional workspace directory for Codex to inspect read-only.",
        },
        model: {
          type: "string",
          description: "Optional model override (defaults to gpt-6.2-astra).",
        },
        reasoning_effort: {
          type: "string",
          enum: VALID_EFFORTS,
          description: "Optional reasoning effort override (defaults to xhigh).",
        },
        wait_sec: {
          type: "integer",
          minimum: 5,
          maximum: 300,
          description:
            "Initial synchronous wait chunk in seconds (default 120). Local watcher wakes immediately on completion or anomaly.",
        },
      },
    },
  },
  async (args, ctx) => {
    const prompt = requireNonEmptyString(args.prompt, "prompt");
    const domain = VALID_DOMAINS.includes(args.domain) ? args.domain : "general_deep";
    const result = await runner.startThink({
      prompt,
      domain,
      cwd: args.cwd,
      model: args.model,
      reasoningEffort: args.reasoning_effort,
      waitSec: args.wait_sec,
      onProgress: ctx.sendProgress,
    });
    return toToolResponse(result);
  }
);

server.registerTool(
  {
    name: "duo_code",
    description:
      "Delegate substantive coding, refactoring, debugging, and test verification to OpenAI Codex CLI (default: gpt-6.2-astra, xhigh, non-fast) with workspace-write sandbox, single-writer directory lock, and automatic pre/post git diff auditing.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["task", "cwd"],
      properties: {
        task: {
          type: "string",
          description:
            "Clear engineering task description, user constraints, and expected behavior.",
        },
        cwd: {
          type: "string",
          description: "Absolute path to the workspace directory where Codex should work.",
        },
        scope_hint: {
          type: "string",
          description: "Optional file/module scope boundaries.",
        },
        verification_hint: {
          type: "string",
          description: "Optional test or build commands Codex should run to verify.",
        },
        model: {
          type: "string",
          description: "Optional model override (defaults to gpt-6.2-astra).",
        },
        reasoning_effort: {
          type: "string",
          enum: VALID_EFFORTS,
          description: "Optional reasoning effort override (defaults to xhigh).",
        },
        wait_sec: {
          type: "integer",
          minimum: 5,
          maximum: 300,
          description: "Initial synchronous wait chunk in seconds (default 120).",
        },
      },
    },
  },
  async (args, ctx) => {
    const task = requireNonEmptyString(args.task, "task");
    const cwd = requireNonEmptyString(args.cwd, "cwd");
    const result = await runner.startCode({
      task,
      cwd,
      scopeHint: args.scope_hint,
      verificationHint: args.verification_hint,
      model: args.model,
      reasoningEffort: args.reasoning_effort,
      waitSec: args.wait_sec,
      onProgress: ctx.sendProgress,
    });
    return toToolResponse(result);
  }
);

server.registerTool(
  {
    name: "duo_wait",
    description:
      "Wait patiently for a running Codex job while the zero-token local watcher monitors JSONL events in real time. Returns immediately on completion or new anomaly (loop/error/stall); otherwise sleeps up to wait_sec (default 120s) and returns a compact delta snapshot.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["job_id"],
      properties: {
        job_id: {
          type: "string",
          description:
            "The job_id returned by duo_think, duo_code, duo_followup, or duo_intervene.",
        },
        wait_sec: {
          type: "integer",
          minimum: 5,
          maximum: 300,
          description: "Max wait chunk in seconds when healthy (default 120).",
        },
      },
    },
  },
  async (args, ctx) => {
    const jobId = requireNonEmptyString(args.job_id, "job_id");
    const result = await runner.waitForJob(jobId, args.wait_sec, ctx.sendProgress, {
      compact: true,
    });
    return toToolResponse(result);
  }
);

server.registerTool(
  {
    name: "duo_intervene",
    description:
      "ONLY use when live telemetry from duo_wait reveals a real anomaly (repeated failing command loop, clear scope drift, fatal error/permission blocker, or genuine stall). Gracefully stops the stuck Codex process and resumes/hands off with surgical correction instructions. NEVER use to interrupt healthy xhigh thinking.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["job_id", "correction_message", "reason"],
      properties: {
        job_id: {
          type: "string",
          description: "The running job_id exhibiting an anomaly.",
        },
        correction_message: {
          type: "string",
          description:
            "Surgical correction specifying what went wrong, what good progress to preserve, and exact course correction.",
        },
        reason: {
          type: "string",
          enum: ["loop", "scope_drift", "error", "stalled"],
          description: "Objective anomaly trigger observed in telemetry.",
        },
        wait_sec: {
          type: "integer",
          minimum: 5,
          maximum: 300,
          description: "Wait chunk in seconds for the resumed/handoff run (default 120).",
        },
      },
    },
  },
  async (args, ctx) => {
    const jobId = requireNonEmptyString(args.job_id, "job_id");
    const correctionMessage = requireNonEmptyString(
      args.correction_message,
      "correction_message"
    );
    const reason = ["loop", "scope_drift", "error", "stalled"].includes(args.reason)
      ? args.reason
      : "error";
    const result = await runner.interveneJob({
      jobId,
      correctionMessage,
      reason,
      waitSec: args.wait_sec,
      onProgress: ctx.sendProgress,
    });
    return toToolResponse(result);
  }
);

server.registerTool(
  {
    name: "duo_followup",
    description:
      "Continue a completed Codex thread via codex exec resume. Use purpose='callback_guidance' ONLY for evidence-backed post-hoc engineering/code corrections (e.g. over-engineering, missed requirement, failed tests; max 2 rounds; avoid on L1 math unless objective error). Use purpose='user_followup' for normal multi-turn user follow-ups.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["run_id", "message"],
      properties: {
        run_id: {
          type: "string",
          description: "The run_id of the completed run.",
        },
        thread_id: {
          type: "string",
          description: "Optional thread_id override (defaults to run meta thread_id).",
        },
        message: {
          type: "string",
          description:
            "For callback_guidance: include (1) what to keep intact, (2) exact defect + evidence, (3) clear convergence target.",
        },
        purpose: {
          type: "string",
          enum: ["callback_guidance", "user_followup", "clarification"],
          default: "user_followup",
          description:
            "Whether this is a post-hoc engineering callback, a user follow-up, or an internal subagent clarification question.",
        },
        defect_tags: {
          type: "array",
          items: { type: "string", enum: VALID_DEFECT_TAGS },
          description:
            "For callback_guidance: structured defect categories observed in GPT's prior round (logged to metrics.jsonl for flaw analytics).",
        },
        defect_summary: {
          type: "string",
          description:
            "For callback_guidance: concise one-sentence summary of the defect being corrected.",
        },
        cwd: {
          type: "string",
          description: "Optional working directory override.",
        },
        model: {
          type: "string",
          description: "Optional model override.",
        },
        reasoning_effort: {
          type: "string",
          enum: VALID_EFFORTS,
          description: "Optional reasoning effort override.",
        },
        wait_sec: {
          type: "integer",
          minimum: 5,
          maximum: 300,
          description: "Wait chunk in seconds (default 120).",
        },
      },
    },
  },
  async (args, ctx) => {
    const runId = requireNonEmptyString(args.run_id, "run_id");
    const message = requireNonEmptyString(args.message, "message");
    const purpose = ["callback_guidance", "user_followup", "clarification"].includes(
      args.purpose
    )
      ? args.purpose
      : "user_followup";
    const defectTags = Array.isArray(args.defect_tags)
      ? args.defect_tags.filter((t) => VALID_DEFECT_TAGS.includes(t))
      : [];
    const result = await runner.followupRun({
      runId,
      threadId: args.thread_id,
      message,
      purpose,
      defectTags,
      defectSummary: typeof args.defect_summary === "string" ? args.defect_summary.trim() : null,
      cwd: args.cwd,
      model: args.model,
      reasoningEffort: args.reasoning_effort,
      waitSec: args.wait_sec,
      onProgress: ctx.sendProgress,
    });
    return toToolResponse(result);
  }
);

server.registerTool(
  {
    name: "duo_manage",
    description:
      "Inspect active jobs, check server health, cancel a running job, list/read archived GPT runs, run zero-token historical analytics (including exact GPT token counts & flaw diagnostics), or record user feedback for a run.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: [
            "status",
            "cancel",
            "recent_runs",
            "read_run",
            "health",
            "analytics",
            "record_feedback",
            "get_digest_schema",
            "validate_digest",
          ],
          description: "Management action to perform.",
        },
        domain: {
          type: "string",
          enum: VALID_DIGEST_DOMAINS,
          description: "Target domain for get_digest_schema.",
        },
        digest: {
          description:
            "v2.1 digest JSON object or JSON string to validate with validate_digest.",
        },
        job_id: {
          type: "string",
          description: "Target job_id for status/cancel.",
        },
        run_id: {
          type: "string",
          description: "Target run_id for read_run or record_feedback.",
        },
        round: {
          type: "integer",
          minimum: 1,
          description: "Optional round number for read_run (defaults to latest round).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description: "Max runs to list for recent_runs (default 10).",
        },
        days: {
          type: "integer",
          minimum: 0,
          maximum: 365,
          description: "Lookback window in days for analytics (default 30; 0 = all time).",
        },
        rating: {
          type: "string",
          enum: ["good", "mixed", "bad"],
          description: "User satisfaction rating for record_feedback.",
        },
        blame: {
          type: "string",
          enum: VALID_FEEDBACK_BLAMES,
          description: "Primary source of issue for record_feedback (gpt/gemini/router/translation/env/none).",
        },
        tags: {
          type: "array",
          items: { type: "string", enum: VALID_DEFECT_TAGS },
          description: "Optional defect tags for record_feedback.",
        },
        note: {
          type: "string",
          description: "User feedback note for record_feedback.",
        },
      },
    },
  },
  async (args) => {
    if (args.action === "health") {
      return toToolResponse({
        codex_bin: config.codexBin,
        codex_bin_exists: fs.existsSync(config.codexBin),
        default_model: config.defaultModel,
        default_effort: config.defaultEffort,
        disable_fast: config.disableFast,
        ignore_user_config: config.ignoreUserConfig,
        reasoning_summary: config.reasoningSummary,
        isolation_mode: config.isolationMode,
        inline_threshold_chars: config.inlineOutputThresholdChars,
        archive_dir: config.archiveDir,
        active_file: config.activePointerPath,
        metrics_file: config.metricsPath,
        feedback_file: config.feedbackPath,
        sync_wait_sec: config.defaultSyncWaitSec,
      });
    }

    if (args.action === "get_digest_schema") {
      return toToolResponse(
        getDigestSchemaSpec(args.domain || "engineering_design")
      );
    }

    if (args.action === "validate_digest") {
      if (args.digest === undefined || args.digest === null) {
        return toToolResponse(
          { status: "error", error: "validate_digest requires a digest payload." },
          true
        );
      }
      return toToolResponse(validateDigestPayload(args.digest));
    }

    if (args.action === "analytics") {
      const days =
        typeof args.days === "number" && Number.isFinite(args.days)
          ? args.days
          : 30;
      const report = analyzeDuoHistory({
        archiveDir: config.archiveDir,
        metricsPath: config.metricsPath,
        feedbackPath: config.feedbackPath,
        days,
      });
      return toToolResponse(report);
    }

    if (args.action === "record_feedback") {
      const note = typeof args.note === "string" ? args.note.trim() : "";
      if (!note) {
        return toToolResponse(
          { status: "error", error: "record_feedback requires a non-empty note." },
          true
        );
      }
      const entry = {
        recorded_at: new Date().toISOString(),
        run_id: args.run_id || null,
        rating: ["good", "mixed", "bad"].includes(args.rating) ? args.rating : "mixed",
        blame: VALID_FEEDBACK_BLAMES.includes(args.blame) ? args.blame : "none",
        tags: Array.isArray(args.tags)
          ? args.tags.filter((t) => VALID_DEFECT_TAGS.includes(t))
          : [],
        note,
      };
      appendJsonl(config.feedbackPath, entry);
      return toToolResponse({
        status: "recorded",
        feedback_file: config.feedbackPath,
        entry,
      });
    }

    if (args.action === "status") {
      return toToolResponse(runner.getJobStatus(args.job_id));
    }

    if (args.action === "cancel") {
      if (!args.job_id) {
        return toToolResponse({ status: "error", error: "cancel requires job_id." }, true);
      }
      return toToolResponse(await runner.cancelJob(args.job_id));
    }

    if (args.action === "recent_runs") {
      return toToolResponse({
        archive_dir: config.archiveDir,
        runs: listRecentRuns(config.archiveDir, args.limit || 10),
      });
    }

    if (args.action === "read_run") {
      if (!args.run_id) {
        return toToolResponse({ status: "error", error: "read_run requires run_id." }, true);
      }
      const loaded = loadRunMeta(config.archiveDir, args.run_id);
      if (!loaded) {
        return toToolResponse({
          status: "not_found",
          error: `Run "${args.run_id}" not found.`,
        });
      }
      const { meta } = loaded;
      const targetRound = args.round
        ? meta.rounds.find((r) => r.round === args.round)
        : meta.rounds[meta.rounds.length - 1];
      if (!targetRound || !fs.existsSync(targetRound.raw_output_path)) {
        return toToolResponse({
          status: "not_found",
          error: `Raw archive for run "${args.run_id}" round ${args.round || "latest"} not found.`,
          meta,
        });
      }
      const content = fs.readFileSync(targetRound.raw_output_path, "utf8");
      return toToolResponse({
        status: "ok",
        run_id: meta.run_id,
        round: targetRound.round,
        raw_output_path: targetRound.raw_output_path,
        diff_path: targetRound.diff_path,
        content,
      });
    }

    return toToolResponse({ status: "error", error: `Unknown action "${args.action}".` }, true);
  }
);

function cleanupAndExit(code = 0) {
  runner.shutdownAll();
  process.exit(code);
}

process.on("SIGINT", () => cleanupAndExit(0));
process.on("SIGTERM", () => cleanupAndExit(0));

server.start({
  onClose: () => {
    runner.shutdownAll();
  },
});
