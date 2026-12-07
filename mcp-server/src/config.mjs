import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const VALID_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"];
export const VALID_DOMAINS = ["math_theory", "engineering_design", "general_deep"];
export const VALID_ISOLATION_MODES = ["digest_only", "full_proxy"];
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

const IS_WIN = process.platform === "win32";

function isExecutable(filePath) {
  if (!filePath) return false;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (!IS_WIN) {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function isBundledChatGptCodexPath(filePath) {
  if (!filePath) return false;
  return /ChatGPT\.app[\\/]Contents[\\/]Resources[\\/]codex-cli/i.test(String(filePath));
}

function getUnixCandidateCodexPaths() {
  const home = os.homedir();
  const list = [
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
    "/usr/bin/codex",
    path.join(home, ".local", "bin", "codex"),
    path.join(home, ".npm-global", "bin", "codex"),
    path.join(home, ".volta", "bin", "codex"),
    path.join(home, ".bun", "bin", "codex"),
    path.join(home, ".pnpm-global", "bin", "codex"),
    path.join(home, ".cargo", "bin", "codex"),
  ];
  const nvmDir = path.join(home, ".nvm", "versions", "node");
  if (fs.existsSync(nvmDir)) {
    try {
      for (const ver of fs.readdirSync(nvmDir).sort().reverse()) {
        list.push(path.join(nvmDir, ver, "bin", "codex"));
      }
    } catch {
      // Ignore
    }
  }
  return list;
}

function getWindowsCandidateCodexPaths(env = process.env) {
  const home = os.homedir();
  const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
  const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  return [
    path.join(appData, "npm", "codex.exe"),
    path.join(appData, "npm", "codex.cmd"),
    path.join(localAppData, "pnpm", "codex.exe"),
    path.join(localAppData, "pnpm", "codex.cmd"),
    path.join(home, ".volta", "bin", "codex.exe"),
    path.join(home, ".volta", "bin", "codex.cmd"),
    path.join(home, ".bun", "bin", "codex.exe"),
    path.join(home, "scoop", "shims", "codex.exe"),
    path.join(home, "scoop", "shims", "codex.cmd"),
    path.join(home, ".cargo", "bin", "codex.exe"),
    path.join(home, ".local", "bin", "codex.exe"),
    path.join(home, ".local", "bin", "codex.cmd"),
  ];
}

export function resolveCodexBin(env = process.env) {
  const rawExplicit = String(env.CODEX_BIN ?? "").trim();
  const isAuto = !rawExplicit || rawExplicit.toLowerCase() === "auto";
  if (!isAuto && isExecutable(rawExplicit)) {
    return rawExplicit;
  }

  // Prefer standalone CLI on user's active PATH first (excluding ChatGPT.app bundled binary)
  const pathKey =
    Object.keys(env).find((k) => k.toLowerCase() === "path") || "PATH";
  const pathDirs = (env[pathKey] || "").split(path.delimiter).filter(Boolean);
  const binNames = IS_WIN
    ? ["codex.exe", "codex.cmd", "codex.bat", "codex"]
    : ["codex"];

  for (const dir of pathDirs) {
    for (const name of binNames) {
      const candidate = path.join(dir, name);
      if (!isBundledChatGptCodexPath(candidate) && isExecutable(candidate)) {
        return candidate;
      }
    }
  }

  const fallbacks = IS_WIN
    ? getWindowsCandidateCodexPaths(env)
    : getUnixCandidateCodexPaths();
  for (const candidate of fallbacks) {
    if (isExecutable(candidate)) {
      return candidate;
    }
  }
  return isAuto ? "codex" : rawExplicit;
}

/**
 * Quote a single argument safely for Windows cmd.exe when spawning .cmd/.bat shims.
 */
export function quoteWinCmdArg(arg) {
  const str = String(arg);
  if (/^[a-zA-Z0-9_./:=+-]+$/.test(str)) {
    return str;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

/**
 * Build cross-platform spawn command & args for executing codex CLI.
 * On Windows, .cmd/.bat wrappers (e.g. npm global shims) cannot be spawned directly
 * without cmd.exe on Node 20+; we invoke cmd.exe /d /s /c cleanly with quoted args
 * (and always feed user prompts via stdin so prompt text never touches cmd parsing).
 */
export function prepareCodexSpawn(codexBin, args, platform = process.platform) {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(codexBin)) {
    const comspec = process.env.ComSpec || "cmd.exe";
    const cmdLine = [quoteWinCmdArg(codexBin), ...args.map(quoteWinCmdArg)].join(" ");
    return {
      command: comspec,
      args: ["/d", "/s", "/c", `"${cmdLine}"`],
      extraOptions: { windowsVerbatimArguments: true, windowsHide: true },
    };
  }
  return {
    command: codexBin,
    args,
    extraOptions: platform === "win32" ? { windowsHide: true } : {},
  };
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
    isolationMode: VALID_ISOLATION_MODES.includes(env.DUO_ISOLATION_MODE)
      ? env.DUO_ISOLATION_MODE
      : "digest_only",
    inlineOutputThresholdChars: parsePositiveInt(
      env.DUO_INLINE_THRESHOLD_CHARS,
      800,
      0,
      200000
    ),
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
