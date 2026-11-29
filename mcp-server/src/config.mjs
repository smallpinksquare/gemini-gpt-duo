import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const VALID_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"];
export const VALID_DOMAINS = ["math_theory", "engineering_design", "general_deep"];
export const VALID_DEFECT_TAGS = [
  "over_engineering",
  "missed_requirement",
  "scope_creep",
  "constraint_violation",
  "test_failure",
  "poor_structure",
  "math_error",
  "env_blocker",
  "other",
];
export const VALID_FEEDBACK_BLAMES = [
  "gpt",
  "gemini",
  "router",
  "translation",
  "env",
  "none",
];

const CANDIDATE_CODEX_PATHS = [
  "/opt/homebrew/bin/codex",
  "/usr/local/bin/codex",
  "/usr/bin/codex",
  path.join(os.homedir(), ".local", "bin", "codex"),
  path.join(os.homedir(), ".npm-global", "bin", "codex"),
  path.join(os.homedir(), ".volta", "bin", "codex"),
  path.join(os.homedir(), ".bun", "bin", "codex"),
  path.join(os.homedir(), ".pnpm-global", "bin", "codex"),
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
];

function isExecutable(filePath) {
  if (!filePath) return false;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findNvmCodexBins() {
  const nvmDir = path.join(os.homedir(), ".nvm", "versions", "node");
  if (!fs.existsSync(nvmDir)) return [];
  try {
    return fs
      .readdirSync(nvmDir)
      .sort()
      .reverse()
      .map((ver) => path.join(nvmDir, ver, "bin", "codex"));
  } catch {
    return [];
  }
}

export function resolveCodexBin(env = process.env) {
  if (env.CODEX_BIN && isExecutable(env.CODEX_BIN)) {
    return env.CODEX_BIN;
  }
  // Prefer user's active PATH first (cross-platform: macOS / Linux / WSL)
  const pathDirs = (env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, "codex");
    if (isExecutable(candidate)) {
      return candidate;
    }
  }
  for (const candidate of [...CANDIDATE_CODEX_PATHS, ...findNvmCodexBins()]) {
    if (isExecutable(candidate)) {
      return candidate;
    }
  }
  return env.CODEX_BIN || "codex";
}

function parsePositiveInt(raw, fallback, min, max) {
  const n = Number.parseInt(String(raw ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function loadConfig(env = process.env) {
  const archiveDir =
    env.DUO_ARCHIVE_DIR ||
    path.join(os.homedir(), ".gemini", "codex-duo", "runs");
  const baseDir = env.DUO_ARCHIVE_DIR
    ? path.dirname(archiveDir)
    : path.join(os.homedir(), ".gemini", "codex-duo");
  const activePointerPath =
    env.DUO_ACTIVE_FILE || path.join(baseDir, "active.json");
  const metricsPath =
    env.DUO_METRICS_FILE || path.join(baseDir, "metrics.jsonl");
  const feedbackPath =
    env.DUO_FEEDBACK_FILE || path.join(baseDir, "feedback.jsonl");

  return {
    codexBin: resolveCodexBin(env),
    defaultModel: env.DUO_DEFAULT_MODEL || "gpt-6.2-astra",
    defaultEffort: VALID_EFFORTS.includes(env.DUO_DEFAULT_EFFORT)
      ? env.DUO_DEFAULT_EFFORT
      : "xhigh",
    disableFast: String(env.DUO_DISABLE_FAST ?? "true").toLowerCase() !== "false",
    ignoreUserConfig:
      String(env.DUO_IGNORE_USER_CONFIG ?? "true").toLowerCase() !== "false",
    reasoningSummary:
      env.DUO_REASONING_SUMMARY !== undefined
        ? env.DUO_REASONING_SUMMARY
        : "concise",
    archiveDir,
    activePointerPath,
    metricsPath,
    feedbackPath,
    defaultSyncWaitSec: parsePositiveInt(env.DUO_SYNC_WAIT_SEC, 120, 5, 300),
    maxRuntimeSec: parsePositiveInt(env.DUO_MAX_RUNTIME_SEC, 14400, 60, 43200),
    stallWarnSecThink: parsePositiveInt(env.DUO_STALL_WARN_SEC_THINK, 360, 60, 3600),
    stallWarnSecExec: parsePositiveInt(env.DUO_STALL_WARN_SEC_EXEC, 300, 30, 3600),
    stallWarnSecCmd: parsePositiveInt(env.DUO_STALL_WARN_SEC_CMD, 1800, 60, 14400),
    maxCallbackRounds: parsePositiveInt(env.DUO_MAX_CALLBACK_ROUNDS, 2, 1, 5),
    maxInterventions: parsePositiveInt(env.DUO_MAX_INTERVENTIONS, 2, 1, 5),
    maxInlineOutputChars: parsePositiveInt(
      env.DUO_MAX_INLINE_OUTPUT_CHARS,
      40000,
      4000,
      200000
    ),
  };
}

function buildSharedModelFlags(config, model, reasoningEffort) {
  const resolvedModel = model || config.defaultModel;
  const resolvedEffort = VALID_EFFORTS.includes(reasoningEffort)
    ? reasoningEffort
    : config.defaultEffort;

  const args = [
    "-m",
    resolvedModel,
    "-c",
    `model_reasoning_effort=${resolvedEffort}`,
  ];

  if (config.disableFast) {
    args.push("-c", "service_tier=default", "--disable", "fast_mode");
  }

  if (config.ignoreUserConfig) {
    args.push("--ignore-user-config");
  }

  if (config.reasoningSummary) {
    args.push("-c", `model_reasoning_summary=${config.reasoningSummary}`);
  }

  return { args, resolvedModel, resolvedEffort };
}

export function buildExecArgs(config, options) {
  const {
    model,
    reasoningEffort,
    sandbox = "read-only",
    cwd,
    outputFile,
  } = options;

  const { args: shared, resolvedModel, resolvedEffort } = buildSharedModelFlags(
    config,
    model,
    reasoningEffort
  );

  const args = [
    "exec",
    ...shared,
    "--sandbox",
    sandbox,
    "--json",
    "--skip-git-repo-check",
    "--color",
    "never",
  ];

  if (cwd) {
    args.push("-C", cwd);
  }
  if (outputFile) {
    args.push("-o", outputFile);
  }
  // Read prompt cleanly from stdin
  args.push("-");

  return { args, resolvedModel, resolvedEffort };
}

export function buildResumeArgs(config, options) {
  const { threadId, model, reasoningEffort, outputFile } = options;

  const { args: shared, resolvedModel, resolvedEffort } = buildSharedModelFlags(
    config,
    model,
    reasoningEffort
  );

  const args = [
    "exec",
    "resume",
    ...shared,
    "--json",
    "--skip-git-repo-check",
  ];

  if (outputFile) {
    args.push("-o", outputFile);
  }
  args.push(threadId, "-");

  return { args, resolvedModel, resolvedEffort };
}
