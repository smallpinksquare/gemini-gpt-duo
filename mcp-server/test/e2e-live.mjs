#!/usr/bin/env node
/**
 * Live end-to-end smoke test against the real installed Codex CLI (gpt-6.2-astra, xhigh, non-fast)
 * through our MCP stdio server. Run manually: node mcp-server/test/e2e-live.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, "../src/server.mjs");
const EFFORT = process.env.E2E_EFFORT || "xhigh";

const child = spawn(process.execPath, [SERVER_PATH], {
  env: { ...process.env },
  stdio: ["pipe", "pipe", "inherit"],
});

let buf = "";
const waiters = new Map();
let nextId = 1;

child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  buf += chunk;
  const lines = buf.split("\n");
  buf = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "notifications/progress") {
      console.log(`  [progress] ${msg.params?.message}`);
      continue;
    }
    const w = waiters.get(msg.id);
    if (w) {
      waiters.delete(msg.id);
      w(msg);
    }
  }
});

function rpc(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 130000);
    waiters.set(id, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
}

try {
  const init = await rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "e2e-live", version: "1.0.0" },
  });
  assert.equal(init.result.serverInfo.name, "duo-codex");
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

  const health = await rpc("tools/call", {
    name: "duo_manage",
    arguments: { action: "health" },
  });
  const healthObj = JSON.parse(health.result.content[0].text);
  console.log("[1] Health:", JSON.stringify(healthObj));
  assert.equal(healthObj.codex_bin_exists, true);
  assert.equal(healthObj.default_model, "gpt-6.2-astra");
  assert.equal(healthObj.default_effort, "xhigh");
  assert.equal(healthObj.disable_fast, true);

  console.log(`[2] Calling duo_think (gpt-6.2-astra, effort=${EFFORT}, fast=off)...`);
  const startCall = await rpc("tools/call", {
    name: "duo_think",
    arguments: {
      prompt: "简短严格证明：若正整数 n 满足 n^2 是偶数，则 n 是偶数。控制在 6 行以内。",
      domain: "math_theory",
      cwd: path.resolve(__dirname, "../.."),
      reasoning_effort: EFFORT,
      wait_sec: 45,
    },
    _meta: { progressToken: "e2e-think-1" },
  });

  let payload = JSON.parse(startCall.result.content[0].text);
  while (payload.status === "running") {
    console.log(
      `  [running] elapsed=${payload.telemetry.elapsed_sec}s health=${payload.telemetry.health} phase=${payload.telemetry.phase}`
    );
    const waitRes = await rpc("tools/call", {
      name: "duo_wait",
      arguments: { job_id: payload.job_id, wait_sec: 45 },
      _meta: { progressToken: `e2e-wait-${Date.now()}` },
    });
    payload = JSON.parse(waitRes.result.content[0].text);
  }

  console.log(
    `[3] Completed: status=${payload.status}, duration=${payload.duration_sec}s, thread=${payload.thread_id}`
  );
  if (payload.status !== "completed") {
    console.error("    Full payload:", JSON.stringify(payload, null, 2));
    process.exit(1);
  }
  console.log(`    Usage: ${JSON.stringify(payload.usage)}`);
  console.log(`    Archive: ${payload.raw_output_path}`);
  console.log(`    Output preview:\n${(payload.raw_output || "").slice(0, 400)}`);

  assert.equal(payload.status, "completed");
  assert.equal(payload.model, "gpt-6.2-astra");
  assert.equal(payload.fast_mode, false);
  assert.ok(payload.thread_id);
  assert.ok(fs.existsSync(payload.raw_output_path));

  const recent = await rpc("tools/call", {
    name: "duo_manage",
    arguments: { action: "recent_runs", limit: 3 },
  });
  const recentObj = JSON.parse(recent.result.content[0].text);
  assert.ok(recentObj.runs.some((r) => r.run_id === payload.run_id));
  console.log("[4] Archive verification PASSED!");
} finally {
  child.stdin.end();
  child.kill("SIGTERM");
}
