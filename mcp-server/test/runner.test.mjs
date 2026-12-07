import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  CodexRunner,
  composeCodePrompt,
  composeThinkPrompt,
  extractMarkdownOutline,
  extractOutputStats,
} from "../src/codex-runner.mjs";
import {
  getDigestSchemaSpec,
  validateDigestPayload,
} from "../src/digest-schema.mjs";
import {
  buildExecArgs,
  buildResumeArgs,
  isBundledChatGptCodexPath,
  loadConfig,
  prepareCodexSpawn,
  resolveCodexBin,
} from "../src/config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, "../src/server.mjs");
const WATCH_PATH = path.resolve(__dirname, "../src/watch-cli.mjs");
const ANALYZE_PATH = path.resolve(__dirname, "../src/analyze-cli.mjs");

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeMockCodexScript(dir, body) {
  const scriptPath = path.join(dir, "mock-codex.mjs");
  fs.writeFileSync(scriptPath, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  if (process.platform === "win32") {
    const cmdPath = path.join(dir, "mock-codex.cmd");
    fs.writeFileSync(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "%~dp0mock-codex.mjs" %*\r\n`,
      "utf8"
    );
    return cmdPath;
  }
  return scriptPath;
}

test("config builds exact gpt-6.2-astra xhigh non-fast args and handles Windows .cmd spawn", () => {
  const cfg = loadConfig({
    CODEX_BIN: process.execPath,
    DUO_ARCHIVE_DIR: path.join(os.tmpdir(), "duo-test"),
  });
  assert.equal(cfg.defaultModel, "gpt-6.2-astra");
  assert.equal(cfg.defaultEffort, "xhigh");
  assert.equal(cfg.disableFast, true);
  assert.equal(cfg.ignoreUserConfig, true);

  const winCmd = prepareCodexSpawn(
    "C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\codex.cmd",
    ["exec", "-C", "C:\\My Projects\\repo", "-"],
    "win32"
  );
  assert.match(winCmd.command, /cmd\.exe$/i);
  assert.equal(winCmd.extraOptions.windowsVerbatimArguments, true);
  assert.equal(winCmd.args[0], "/d");
  assert.equal(winCmd.args[2], "/c");
  assert.match(winCmd.args[3], /"C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\codex\.cmd"/);
  assert.match(winCmd.args[3], /"C:\\My Projects\\repo"/);

  const winExe = prepareCodexSpawn("C:\\tools\\codex.exe", ["exec", "-"], "win32");
  assert.equal(winExe.command, "C:\\tools\\codex.exe");
  assert.equal(winExe.extraOptions.windowsHide, true);

  const execBuilt = buildExecArgs(cfg, {
    sandbox: "read-only",
    cwd: "/tmp",
    outputFile: "/tmp/out.md",
  });
  assert.deepEqual(execBuilt.args, [
    "exec",
    "-m",
    "gpt-6.2-astra",
    "-c",
    "model_reasoning_effort=xhigh",
    "-c",
    "service_tier=default",
    "--disable",
    "fast_mode",
    "--ignore-user-config",
    "-c",
    "model_reasoning_summary=concise",
    "--sandbox",
    "read-only",
    "--json",
    "--skip-git-repo-check",
    "--color",
    "never",
    "-C",
    "/tmp",
    "-o",
    "/tmp/out.md",
    "-",
  ]);

  const resumeBuilt = buildResumeArgs(cfg, {
    threadId: "tid-123",
    outputFile: "/tmp/out2.md",
  });
  assert.ok(resumeBuilt.args.includes("resume"));
  assert.ok(resumeBuilt.args.includes("--ignore-user-config"));
  assert.ok(resumeBuilt.args.includes("--disable"));
  assert.ok(resumeBuilt.args.includes("fast_mode"));
  assert.equal(resumeBuilt.args.at(-2), "tid-123");
  assert.equal(resumeBuilt.args.at(-1), "-");
});

test("duo_think archives verbatim raw output and ignores benign stderr noise", async () => {
  const tmp = makeTmpDir("duo-think-");
  const archiveDir = path.join(tmp, "runs");
  const mockBin = writeMockCodexScript(
    tmp,
    `
    import fs from "node:fs";
    const args = process.argv.slice(2);
    const outIdx = args.indexOf("-o");
    const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
    process.stderr.write("2026-11-19T15:05:03Z ERROR codex_models_manager::manager: failed to refresh available models: request timed out\\n");
    process.stderr.write("2026-11-19T15:05:04Z ERROR rmcp::transport::worker: worker quit with fatal\\n");
    console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-math-001" }));
    console.log(JSON.stringify({ type: "turn.started" }));
    const body = "## 定理证明\\n前提：设 X 满足独立同分布条件。结论成立。";
    if (outFile) fs.writeFileSync(outFile, body, "utf8");
    console.log(JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: body } }));
    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 120, output_tokens: 45, reasoning_output_tokens: 300 } }));
    `
  );

  const cfg = loadConfig({ CODEX_BIN: mockBin, DUO_ARCHIVE_DIR: archiveDir });
  const runner = new CodexRunner(cfg);

  const res = await runner.startThink({
    prompt: "证明中心极限定理的边界条件",
    domain: "math_theory",
    cwd: tmp,
    waitSec: 10,
  });

  assert.equal(res.status, "completed");
  assert.equal(res.thread_id, "thread-math-001");
  assert.equal(res.fast_mode, false);
  assert.equal(res.telemetry.health, "healthy_thinking");
  assert.equal(res.telemetry.warnings.length, 0);
  assert.match(res.raw_output, /定理证明/);
  assert.ok(fs.existsSync(res.raw_output_path));
  const archived = fs.readFileSync(res.raw_output_path, "utf8");
  assert.match(archived, /GPT 原始输出留档/);
  assert.match(archived, /thread-math-001/);
  assert.match(archived, /定理证明/);
});

test("duo_wait detects failing command loop and duo_intervene falls back to fresh handoff cleanly", async () => {
  const tmp = makeTmpDir("duo-loop-");
  const archiveDir = path.join(tmp, "runs");
  const mockBin = writeMockCodexScript(
    tmp,
    `
    import fs from "node:fs";
    const args = process.argv.slice(2);
    const isResume = args[1] === "resume";
    const outIdx = args.indexOf("-o");
    const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
    const stdinData = fs.readFileSync(0, "utf8");

    if (isResume) {
      // Simulate interrupted rollout failing resume so fallback triggers
      process.stderr.write("Error: cannot resume interrupted rollout\\n");
      process.exit(2);
    }

    if (stdinData.includes("中途纠偏指令")) {
      console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-fresh-002" }));
      console.log(JSON.stringify({ type: "turn.started" }));
      const ok = "已按纠偏要求绕过失败命令并完成。";
      if (outFile) fs.writeFileSync(outFile, ok, "utf8");
      console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: ok } }));
      console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 50, output_tokens: 20 } }));
      process.exit(0);
    }

    // Initial run: emit 3 consecutive failing commands then stay alive
    console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-stuck-001" }));
    console.log(JSON.stringify({ type: "turn.started" }));
    for (let i = 1; i <= 3; i++) {
      console.log(JSON.stringify({ type: "item.started", item: { id: "c" + i, type: "command_execution", command: "pytest tests/bad.py" } }));
      console.log(JSON.stringify({ type: "item.completed", item: { id: "c" + i, type: "command_execution", command: "pytest tests/bad.py", exit_code: 1 } }));
    }
    setTimeout(() => {}, 60000);
    `
  );

  const cfg = loadConfig({ CODEX_BIN: mockBin, DUO_ARCHIVE_DIR: archiveDir });
  const runner = new CodexRunner(cfg);

  try {
    let first = await runner.startThink({
      prompt: "排查测试问题",
      domain: "engineering_design",
      cwd: tmp,
      waitSec: 1,
    });

    // Under heavy CPU load, wait up to 4 more seconds for mock child to emit all 3 failures
    for (let i = 0; i < 4 && first.telemetry.counts.command_failures < 3; i++) {
      first = await runner.waitForJob(first.job_id, 1);
    }

    assert.equal(first.status, "running");
    assert.equal(first.telemetry.health, "loop_warning");
    assert.equal(first.telemetry.counts.command_failures, 3);
    assert.ok(first.telemetry.warnings.some((w) => w.includes("Repeated failing command")));

    const corrected = await runner.interveneJob({
      jobId: first.job_id,
      correctionMessage: "不要重复跑 pytest tests/bad.py，先修复 fixture 导入路径。",
      reason: "loop",
      waitSec: 10,
    });

    assert.equal(corrected.status, "completed");
    assert.equal(corrected.intervention_strategy, "fresh_handoff_fallback");
    assert.equal(corrected.thread_id, "thread-fresh-002");
    assert.match(corrected.raw_output, /已按纠偏要求/);
  } finally {
    runner.shutdownAll();
  }
});

test("duo_followup enforces callback cap guardrail after 2 rounds", async () => {
  const tmp = makeTmpDir("duo-cb-");
  const archiveDir = path.join(tmp, "runs");
  const mockBin = writeMockCodexScript(
    tmp,
    `
    import fs from "node:fs";
    const args = process.argv.slice(2);
    const outIdx = args.indexOf("-o");
    const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
    console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-cb-001" }));
    console.log(JSON.stringify({ type: "turn.started" }));
    const body = "round done";
    if (outFile) fs.writeFileSync(outFile, body, "utf8");
    console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: body } }));
    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));
    `
  );

  const cfg = loadConfig({ CODEX_BIN: mockBin, DUO_ARCHIVE_DIR: archiveDir });
  const runner = new CodexRunner(cfg);

  const r1 = await runner.startThink({
    prompt: "设计模块",
    domain: "engineering_design",
    cwd: tmp,
    waitSec: 10,
  });
  assert.equal(r1.status, "completed");

  const cb1 = await runner.followupRun({
    runId: r1.run_id,
    message: "收敛多余抽象层",
    purpose: "callback_guidance",
    waitSec: 10,
  });
  assert.equal(cb1.callback_count, 1);
  assert.equal(cb1.guardrail_warning, undefined);

  const cb2 = await runner.followupRun({
    runId: r1.run_id,
    message: "补充单测",
    purpose: "callback_guidance",
    waitSec: 10,
  });
  assert.equal(cb2.callback_count, 2);
  assert.equal(cb2.guardrail_warning, undefined);

  const cb3 = await runner.followupRun({
    runId: r1.run_id,
    message: "再改一次",
    purpose: "callback_guidance",
    waitSec: 10,
  });
  assert.equal(cb3.callback_count, 3);
  assert.match(cb3.guardrail_warning, /exceeding recommended cap/);
});

test("MCP stdio server handshake, tools/list, and health tool work end-to-end", async () => {
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: { ...process.env, CODEX_BIN: process.execPath },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const responses = [];
  let buf = "";
  const waiters = new Map();

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      responses.push(msg);
      const w = waiters.get(msg.id);
      if (w) {
        waiters.delete(msg.id);
        w(msg);
      }
    }
  });

  function rpc(id, method, params = {}) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 5000);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  const initRes = await rpc(1, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test-client", version: "0.1.0" },
  });
  assert.equal(initRes.result.serverInfo.name, "duo-codex");
  assert.equal(initRes.result.protocolVersion, "2025-03-26");

  // Send notification (no id -> must not error)
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

  const listRes = await rpc(2, "tools/list");
  const toolNames = listRes.result.tools.map((t) => t.name).sort();
  assert.deepEqual(toolNames, [
    "duo_code",
    "duo_followup",
    "duo_intervene",
    "duo_manage",
    "duo_think",
    "duo_wait",
  ]);

  const healthRes = await rpc(3, "tools/call", {
    name: "duo_manage",
    arguments: { action: "health" },
  });
  const healthPayload = JSON.parse(healthRes.result.content[0].text);
  assert.equal(healthPayload.default_model, "gpt-6.2-astra");
  assert.equal(healthPayload.default_effort, "xhigh");
  assert.equal(healthPayload.disable_fast, true);
  assert.equal(healthPayload.ignore_user_config, true);
  assert.equal(healthPayload.isolation_mode, "digest_only");
  assert.equal(healthPayload.inline_threshold_chars, 800);

  const schemaRes = await rpc(4, "tools/call", {
    name: "duo_manage",
    arguments: { action: "get_digest_schema", domain: "engineering_code" },
  });
  const schemaPayload = JSON.parse(schemaRes.result.content[0].text);
  assert.equal(schemaPayload.schema_version, "2.1");
  assert.equal(schemaPayload.domain, "engineering_code");
  assert.ok(Array.isArray(schemaPayload.template.core_content.artifacts));

  const badValidateRes = await rpc(5, "tools/call", {
    name: "duo_manage",
    arguments: {
      action: "validate_digest",
      digest: { schema_version: "2.1", domain: "math_theory" },
    },
  });
  const badValidatePayload = JSON.parse(badValidateRes.result.content[0].text);
  assert.equal(badValidatePayload.valid, false);
  assert.ok(badValidatePayload.violations.length > 0);

  child.stdin.end();
  child.kill("SIGTERM");
});

test("duo_code captures git diff audit and enforces single-writer repo lock", async () => {
  const { execFileSync } = await import("node:child_process");
  const tmp = makeTmpDir("duo-code-");
  const repoDir = path.join(tmp, "repo");
  const archiveDir = path.join(tmp, "runs");
  fs.mkdirSync(repoDir);

  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "app.txt"), "hello\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

  // Pre-existing untracked dirty file before Codex runs
  fs.writeFileSync(path.join(repoDir, "user-notes.txt"), "keep\n", "utf8");

  const mockBin = writeMockCodexScript(
    tmp,
    `
    import fs from "node:fs";
    import path from "node:path";
    const args = process.argv.slice(2);
    const cwdIdx = args.indexOf("-C");
    const cwd = args[cwdIdx + 1];
    const outIdx = args.indexOf("-o");
    const outFile = args[outIdx + 1];
    console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-code-001" }));
    console.log(JSON.stringify({ type: "turn.started" }));
    fs.writeFileSync(path.join(cwd, "app.txt"), "hello world\\n", "utf8");
    fs.writeFileSync(path.join(cwd, "new-mod.js"), "export const x = 1;\\n", "utf8");
    console.log(JSON.stringify({ type: "item.completed", item: { id: "f1", type: "file_change", changes: [{ path: "app.txt", kind: "update" }, { path: "new-mod.js", kind: "create" }] } }));
    const summary = "Updated app.txt and created new-mod.js.";
    if (outFile) fs.writeFileSync(outFile, summary, "utf8");
    console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: summary } }));
    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 40, output_tokens: 15 } }));
    setTimeout(() => process.exit(0), 250);
    `
  );

  const cfg = loadConfig({ CODEX_BIN: mockBin, DUO_ARCHIVE_DIR: archiveDir });
  const runner = new CodexRunner(cfg);

  // Launch first coding job and immediately test concurrent lock rejection
  const p1 = runner.startCode({
    task: "Update app.txt",
    cwd: repoDir,
    waitSec: 10,
  });

  // Yield a tick so job 1 acquires lock
  await new Promise((r) => setTimeout(r, 30));
  const concurrent = await runner.startCode({
    task: "Conflicting edit",
    cwd: repoDir,
    waitSec: 5,
  });
  assert.equal(concurrent.status, "error");
  assert.match(concurrent.error, /currently locked/);

  const r1 = await p1;
  assert.equal(r1.status, "completed");
  assert.equal(r1.git_audit.is_git_repo, true);
  assert.ok(r1.git_audit.changed_files.includes("app.txt"));
  assert.ok(r1.git_audit.changed_files.includes("new-mod.js"));
  assert.ok(r1.git_audit.pre_existing_dirty_files.includes("user-notes.txt"));
  assert.ok(r1.git_audit.diff_path && fs.existsSync(r1.git_audit.diff_path));
  assert.match(r1.git_audit.git_diff_preview, /hello world/);
});

test("event-driven early-wake returns immediately on loop anomaly, avoids spin on acked warning, and writes active.json for duo-watch", async () => {
  const { execFileSync } = await import("node:child_process");
  const tmp = makeTmpDir("duo-early-");
  const archiveDir = path.join(tmp, "runs");
  const activeFile = path.join(tmp, "active.json");

  const mockBin = writeMockCodexScript(
    tmp,
    `
    import fs from "node:fs";
    const args = process.argv.slice(2);
    const outIdx = args.indexOf("-o");
    const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
    console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-watch-999" }));
    console.log(JSON.stringify({ type: "turn.started" }));
    console.log(JSON.stringify({ type: "item.completed", item: { id: "r1", type: "reasoning", text: "Checking failing build script" } }));
    setTimeout(() => {
      for (let i = 1; i <= 3; i++) {
        console.log(JSON.stringify({ type: "item.started", item: { id: "c" + i, type: "command_execution", command: "npm run broken" } }));
        console.log(JSON.stringify({ type: "item.completed", item: { id: "c" + i, type: "command_execution", command: "npm run broken", exit_code: 2 } }));
      }
    }, 150);
    setTimeout(() => {
      const msg = "Eventually recovered.";
      if (outFile) fs.writeFileSync(outFile, msg, "utf8");
      console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: msg } }));
      console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 30, output_tokens: 10, reasoning_output_tokens: 12 } }));
      process.exit(0);
    }, 2500);
    `
  );

  const cfg = loadConfig({
    CODEX_BIN: mockBin,
    DUO_ARCHIVE_DIR: archiveDir,
    DUO_ACTIVE_FILE: activeFile,
  });
  const runner = new CodexRunner(cfg);

  try {
    const t0 = Date.now();
    // Ask for a long 30s wait: must early-wake in < 2s when 3rd failure arrives!
    const early = await runner.startThink({
      prompt: "Debug build",
      domain: "engineering_design",
      cwd: tmp,
      waitSec: 30,
    });
    const elapsedMs = Date.now() - t0;

    assert.equal(early.status, "running");
    assert.equal(early.wake_reason, "anomaly_loop");
    assert.equal(early.telemetry.health, "loop_warning");
    assert.ok(elapsedMs < 3500, `Expected instant early-wake (<3.5s), took ${elapsedMs}ms`);

    // Active pointer should be updated live for duo-watch
    assert.ok(fs.existsSync(activeFile));
    const activeBefore = JSON.parse(fs.readFileSync(activeFile, "utf8"));
    assert.equal(activeBefore.status, "running");
    assert.equal(activeBefore.thread_id, "thread-watch-999");

    // Calling compact duo_wait again after acknowledging the same warning must NOT spin-wake immediately;
    // it waits ~1s cleanly and returns compact delta payload (no redundant model/events_path)
    const t1 = Date.now();
    const secondWait = await runner.waitForJob(early.job_id, 1, null, { compact: true });
    const wait2Ms = Date.now() - t1;
    assert.equal(secondWait.status, "running");
    assert.equal(secondWait.wake_reason, "wait_slice_elapsed");
    assert.ok(wait2Ms >= 800, `Expected full 1s wait without spin, got ${wait2Ms}ms`);
    assert.equal(secondWait.model, undefined);
    assert.ok(Array.isArray(secondWait.telemetry.new_actions));

    // Wait for completion
    const done = await runner.waitForJob(early.job_id, 10, null, { compact: true });
    assert.equal(done.status, "completed");

    // Verify duo-watch --last replays cleanly in Codex CLI style
    const watchOut = execFileSync(process.execPath, [WATCH_PATH, "--last"], {
      env: {
        ...process.env,
        DUO_ARCHIVE_DIR: archiveDir,
        DUO_ACTIVE_FILE: activeFile,
        NO_COLOR: "1",
      },
      encoding: "utf8",
    });
    assert.match(watchOut, /Codex CLI Live/);
    assert.match(watchOut, /npm run broken/);
    assert.match(watchOut, /Eventually recovered\./);
    assert.match(watchOut, /codex resume thread-watch-999/);
  } finally {
    runner.shutdownAll();
  }
});

test("metrics.jsonl records exact GPT tokens, defect tags, feedback, and duo-analyze aggregates cleanly", async () => {
  const { execFileSync } = await import("node:child_process");
  const { analyzeDuoHistory } = await import("../src/analytics.mjs");
  const { appendJsonl, readJsonl } = await import("../src/archive.mjs");

  const tmp = makeTmpDir("duo-metrics-");
  const archiveDir = path.join(tmp, "runs");
  const mockBin = writeMockCodexScript(
    tmp,
    `
    import fs from "node:fs";
    const args = process.argv.slice(2);
    const outIdx = args.indexOf("-o");
    const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
    console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-m-001" }));
    console.log(JSON.stringify({ type: "turn.started" }));
    console.log(JSON.stringify({ type: "item.started", item: { id: "c1", type: "command_execution", command: "pytest tests/fail.py" } }));
    console.log(JSON.stringify({ type: "item.completed", item: { id: "c1", type: "command_execution", command: "pytest tests/fail.py", exit_code: 1 } }));
    const body = "done";
    if (outFile) fs.writeFileSync(outFile, body, "utf8");
    console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: body } }));
    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10000, cached_input_tokens: 6000, cache_write_input_tokens: 0, output_tokens: 500, reasoning_output_tokens: 200 } }));
    `
  );

  const cfg = loadConfig({ CODEX_BIN: mockBin, DUO_ARCHIVE_DIR: archiveDir });
  const runner = new CodexRunner(cfg);

  const r1 = await runner.startThink({
    prompt: "设计模块",
    domain: "engineering_design",
    cwd: tmp,
    waitSec: 10,
  });
  assert.equal(r1.status, "completed");

  const cb1 = await runner.followupRun({
    runId: r1.run_id,
    message: "砍掉多余工厂层",
    purpose: "callback_guidance",
    defectTags: ["over_engineering"],
    defectSummary: "Unnecessary factory wrapper for single implementation",
    waitSec: 10,
  });
  assert.equal(cb1.status, "completed");

  const metricsRows = readJsonl(cfg.metricsPath);
  assert.equal(metricsRows.length, 2);
  assert.equal(metricsRows[0].gpt_tokens.input_tokens, 10000);
  assert.equal(metricsRows[0].gpt_tokens.cached_input_tokens, 6000);
  assert.equal(metricsRows[0].gpt_tokens.uncached_input_tokens, 4000);
  assert.equal(metricsRows[0].gpt_tokens.reasoning_output_tokens, 200);
  assert.equal(metricsRows[0].gpt_tokens.cache_hit_ratio, 0.6);
  assert.deepEqual(metricsRows[1].defect_tags, ["over_engineering"]);
  assert.match(metricsRows[1].defect_summary, /factory wrapper/);

  appendJsonl(cfg.feedbackPath, {
    recorded_at: new Date().toISOString(),
    run_id: r1.run_id,
    rating: "mixed",
    blame: "gpt",
    tags: ["over_engineering"],
    note: "Initial design was too complex",
  });

  const report = analyzeDuoHistory({
    archiveDir: cfg.archiveDir,
    metricsPath: cfg.metricsPath,
    feedbackPath: cfg.feedbackPath,
    days: 30,
  });
  assert.equal(report.overview.total_runs, 1);
  assert.equal(report.overview.total_rounds, 2);
  assert.equal(report.overview.gpt_tokens_total.input_tokens, 20000);
  assert.equal(report.overview.gpt_tokens_total.cached_input_tokens, 12000);
  assert.equal(report.overview.gpt_tokens_total.output_tokens, 1000);
  assert.equal(report.overview.gpt_tokens_total.reasoning_output_tokens, 400);
  assert.equal(report.flaw_signals.defect_tag_counts[0].item, "over_engineering");
  assert.equal(report.flaw_signals.top_failed_commands[0].item, "pytest tests/fail.py");
  assert.equal(report.user_feedback.total, 1);

  const cliOut = execFileSync(process.execPath, [ANALYZE_PATH, "--days", "30"], {
    env: { ...process.env, DUO_ARCHIVE_DIR: archiveDir },
    encoding: "utf8",
  });
  assert.match(cliOut, /Token 消耗统计/);
  assert.match(cliOut, /20,000/);
  assert.match(cliOut, /over_engineering/);
});

test("resolveCodexBin skips ChatGPT.app under auto mode while allowing explicit override", () => {
  assert.equal(
    isBundledChatGptCodexPath("/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex"),
    true
  );
  assert.equal(
    isBundledChatGptCodexPath("C:\\Temp\\ChatGPT.app\\Contents\\Resources\\codex-cli\\bin\\codex.cmd"),
    true
  );
  assert.equal(isBundledChatGptCodexPath("/opt/homebrew/bin/codex"), false);

  const tmp = makeTmpDir("duo-resolve-");
  const fakeBundleDir = path.join(tmp, "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin");
  const fakeStandaloneDir = path.join(tmp, "standalone");
  fs.mkdirSync(fakeBundleDir, { recursive: true });
  fs.mkdirSync(fakeStandaloneDir, { recursive: true });

  const binName = process.platform === "win32" ? "codex.cmd" : "codex";
  const bundledBin = path.join(fakeBundleDir, binName);
  const standaloneBin = path.join(fakeStandaloneDir, binName);
  fs.writeFileSync(bundledBin, "#!/bin/sh\necho bundled\n", { mode: 0o755 });
  fs.writeFileSync(standaloneBin, "#!/bin/sh\necho standalone\n", { mode: 0o755 });

  // Under auto mode, bundled ChatGPT.app path in PATH is skipped in favor of standalone CLI
  const resolvedAuto = resolveCodexBin({
    CODEX_BIN: "auto",
    PATH: [fakeBundleDir, fakeStandaloneDir].join(path.delimiter),
  });
  assert.equal(resolvedAuto, standaloneBin);

  // Explicit CODEX_BIN override still works if user consciously sets it
  const resolvedExplicit = resolveCodexBin({
    CODEX_BIN: bundledBin,
    PATH: fakeStandaloneDir,
  });
  assert.equal(resolvedExplicit, bundledBin);
});

test("long outputs switch to subagent_digest with numeric stats only (threshold 800), and L2/L3 use high-density AI prompts while L1 stays normal", async () => {
  const mathPrompt = composeThinkPrompt("证明大数定律", "math_theory");
  assert.doesNotMatch(mathPrompt, /面向 AI 审阅的高信息密度输出说明/);
  assert.match(mathPrompt, /正常数学推导方式/);

  const designPrompt = composeThinkPrompt("设计缓存层", "engineering_design");
  assert.match(designPrompt, /面向 AI 审阅的高信息密度输出说明/);
  assert.match(designPrompt, /放开信息带宽/);

  const codePrompt = composeCodePrompt("修复并发竞争", "src/", "npm test");
  assert.match(codePrompt, /高信息密度/);

  const sampleMd =
    "# 总览\n## 模块拆解\n```js\n# not a heading\n```\n$$\nx^2 + y^2 = z^2\n$$\n| A | B |\n|---|---|\n| 1 | 2 |\n### 风险与边界\n";
  const outline = extractMarkdownOutline(sampleMd);
  assert.deepEqual(outline.headings, ["# 总览", "## 模块拆解", "### 风险与边界"]);
  const stats = extractOutputStats(sampleMd);
  assert.equal(stats.heading_count, 3);
  assert.equal(stats.code_blocks, 1);
  assert.equal(stats.math_blocks, 1);
  assert.equal(stats.table_blocks, 1);

  const tmp = makeTmpDir("duo-long-");
  const archiveDir = path.join(tmp, "runs");
  const mockBin = writeMockCodexScript(
    tmp,
    `
    import fs from "node:fs";
    const args = process.argv.slice(2);
    const outIdx = args.indexOf("-o");
    const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
    console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-long-001" }));
    console.log(JSON.stringify({ type: "turn.started" }));
    const body = "# 方案结论\\n\\n## 详细推理\\n" + "这是一个包含完整技术细节的段落。".repeat(80) + "\\n\\n## 边界条件\\n存在并发限制。";
    if (outFile) fs.writeFileSync(outFile, body, "utf8");
    console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: body } }));
    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 500, output_tokens: 1800 } }));
    `
  );

  // Uses default 800-char threshold
  const cfg = loadConfig({
    CODEX_BIN: mockBin,
    DUO_ARCHIVE_DIR: archiveDir,
  });
  assert.equal(cfg.inlineOutputThresholdChars, 800);
  assert.equal(cfg.isolationMode, "digest_only");

  const runner = new CodexRunner(cfg);
  const res = await runner.startThink({
    prompt: "设计高吞吐流水线",
    domain: "engineering_design",
    cwd: tmp,
    waitSec: 10,
  });

  assert.equal(res.status, "completed");
  assert.equal(res.delivery_mode, "subagent_digest");
  assert.equal(res.raw_output, null);
  assert.equal(res.raw_output_truncated, true);
  assert.ok(res.raw_chars > 800);
  assert.equal(res.output_outline, undefined);
  assert.equal(res.output_stats.heading_count, 3);
  assert.match(res.digest_note, /duo-digest/);
  assert.match(res.digest_note, /validate_digest/);
  assert.ok(fs.existsSync(res.raw_output_path));
  const archived = fs.readFileSync(res.raw_output_path, "utf8");
  assert.match(archived, /存在并发限制/);
});

test("loadConfig supports 0-char threshold and full_proxy mode, and clarification followup does not bump callback_count", async () => {
  const proxyCfg = loadConfig({
    CODEX_BIN: process.execPath,
    DUO_ISOLATION_MODE: "full_proxy",
    DUO_INLINE_THRESHOLD_CHARS: "0",
  });
  assert.equal(proxyCfg.isolationMode, "full_proxy");
  assert.equal(proxyCfg.inlineOutputThresholdChars, 0);

  const tmp = makeTmpDir("duo-clarify-");
  const archiveDir = path.join(tmp, "runs");
  const mockBin = writeMockCodexScript(
    tmp,
    `
    import fs from "node:fs";
    const args = process.argv.slice(2);
    const outIdx = args.indexOf("-o");
    const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
    const isResume = args[1] === "resume";
    console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-clarify-001" }));
    console.log(JSON.stringify({ type: "turn.started" }));
    const body = isResume ? "Clarified." : "Short ok.";
    if (outFile) fs.writeFileSync(outFile, body, "utf8");
    console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: body } }));
    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));
    `
  );

  const runner = new CodexRunner(
    loadConfig({
      CODEX_BIN: mockBin,
      DUO_ARCHIVE_DIR: archiveDir,
      DUO_INLINE_THRESHOLD_CHARS: "0",
    })
  );
  const r1 = await runner.startThink({
    prompt: "Check tiny prompt",
    domain: "engineering_design",
    cwd: tmp,
    waitSec: 10,
  });
  assert.equal(r1.delivery_mode, "subagent_digest");
  assert.equal(r1.callback_count, 0);

  const c1 = await runner.followupRun({
    runId: r1.run_id,
    message: "Please clarify edge case X",
    purpose: "clarification",
    waitSec: 10,
  });
  assert.equal(c1.status, "completed");
  assert.equal(c1.trigger, "clarification");
  assert.equal(c1.callback_count, 0);
});

test("digest-schema v2.1 validates clean L1/L2/L3 digests, blocks style leaks, and emits raw-coverage warnings", () => {
  const tmp = makeTmpDir("duo-schema-");
  const rawFile = path.join(tmp, "raw-r1.md");
  const diffFile = path.join(tmp, "diff-r1.patch");
  fs.writeFileSync(
    rawFile,
    "# Header\n\n---\n\n$$\nx^2 + y^2 = z^2\n$$\n\n| ColA | ColB |\n|---|---|\n| 1 | 2 |\n",
    "utf8"
  );
  fs.writeFileSync(diffFile, "diff --git a/a.js b/a.js\n+console.log(1);\n", "utf8");

  const mathSpec = getDigestSchemaSpec("math_theory");
  assert.equal(mathSpec.schema_version, "2.1");

  const validCodeDigest = {
    schema_version: "2.1",
    domain: "engineering_code",
    run_meta: {
      run_id: "r-code-1",
      raw_output_path: rawFile,
      diff_path: diffFile,
    },
    direct_answers: [
      { topic_or_question: "是否通过验证", answer: "两项单元测试全部通过。", confidence: "high" },
    ],
    definitions_and_premises: [],
    core_content: {
      root_cause_or_objective: "修复边界条件下的空指针异常。",
      file_changes: [
        {
          file: "a.js",
          change_type: "modify",
          lines_or_symbols: "L10-L15",
          what_changed: "补充空值检查。",
          why: "避免未初始化输入抛出异常。",
        },
      ],
      artifacts: [
        {
          path: "results/summary.csv",
          kind: "results",
          summary: "保存完整汇总指标。",
          checksum_or_scale: "",
        },
      ],
      verification: [
        { command: "npm test", passed: true, summary: "全部测试通过。", key_output: "2 passing" },
      ],
      experiment_findings: [],
      untested_or_followup_items: [],
    },
    tables: [{ title: "对照表", notes: "数值来源为本地运行。", columns: ["ColA", "ColB"], rows: [["1", "2"]] }],
    referenced_files: [{ path: "a.js", lines: "L10", role: "目标修复文件" }],
    boundaries_and_risks: [],
    clarifications_resolved: [],
    supplementary_facts: [],
    audit: { needs_callback: false, triggered_rules: [], keep_parts: ["实现简洁"], defects: [] },
  };
  const okCode = validateDigestPayload(validCodeDigest);
  assert.equal(okCode.valid, true);
  assert.equal(okCode.violations.length, 0);
  assert.equal(okCode.warnings.length, 0);

  // Leakage & missing coverage check on math_theory
  const leakyDigest = {
    schema_version: "2.1",
    domain: "math_theory",
    run_meta: { run_id: "r-math-1", raw_output_path: rawFile },
    direct_answers: [
      {
        topic_or_question: "Q1",
        answer: "GPT指出结论如下：**核心要点：**这里做了落盘。\n# 标题\n- 项目一\n- 项目二",
        confidence: "high",
      },
    ],
    definitions_and_premises: [],
    core_content: {
      theorems_or_claims: [{ id: "T1", statement: "a".repeat(380), formula: "" }],
      derivation_steps: [],
      worked_examples_or_special_cases: [],
      numerical_or_empirical_checks: [],
    },
    tables: [],
    referenced_files: [],
    boundaries_and_risks: [],
    clarifications_resolved: [],
    supplementary_facts: [],
    audit: { needs_callback: false, triggered_rules: [], keep_parts: [], defects: [] },
  };
  const badRes = validateDigestPayload(leakyDigest);
  assert.equal(badRes.valid, false);
  const codes = new Set(badRes.violations.map((v) => v.code));
  assert.ok(codes.has("markdown_heading_leak"));
  assert.ok(codes.has("bold_colon_fragment_leak"));
  assert.ok(codes.has("nested_list_leak"));
  assert.ok(codes.has("third_person_meta_framing"));
  assert.ok(codes.has("prose_blob_too_long"));
  // Should warn on slang ('落盘'), missing table, missing verbatim formula, and JSON bloat
  assert.ok(badRes.warnings.some((w) => w.includes("落盘")));
  assert.ok(badRes.warnings.some((w) => w.includes("Markdown table")));
  assert.ok(badRes.warnings.some((w) => w.includes("display equations")));
});



