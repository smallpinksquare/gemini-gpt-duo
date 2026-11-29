#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Drain stdin (Antigravity sends SessionStart metadata JSON on stdin)
try {
  fs.readFileSync(0, "utf8");
} catch {
  // Ignore empty stdin
}

const IS_WIN = process.platform === "win32";

function isExecutable(p) {
  if (!p) return false;
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    if (!IS_WIN) {
      fs.accessSync(p, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findCodex() {
  if (isExecutable(process.env.CODEX_BIN)) return process.env.CODEX_BIN;

  const pathKey =
    Object.keys(process.env).find((k) => k.toLowerCase() === "path") || "PATH";
  const pathDirs = (process.env[pathKey] || "").split(path.delimiter).filter(Boolean);
  const binNames = IS_WIN
    ? ["codex.exe", "codex.cmd", "codex.bat", "codex"]
    : ["codex"];

  for (const dir of pathDirs) {
    for (const name of binNames) {
      const candidate = path.join(dir, name);
      if (isExecutable(candidate)) return candidate;
    }
  }

  const home = os.homedir();
  const fallbacks = IS_WIN
    ? [
        path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "npm", "codex.exe"),
        path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "npm", "codex.cmd"),
        path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "pnpm", "codex.exe"),
        path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "pnpm", "codex.cmd"),
        path.join(home, ".volta", "bin", "codex.exe"),
        path.join(home, ".bun", "bin", "codex.exe"),
        path.join(home, "scoop", "shims", "codex.exe"),
        path.join(home, "scoop", "shims", "codex.cmd"),
        path.join(home, ".local", "bin", "codex.exe"),
        path.join(home, ".local", "bin", "codex.cmd"),
      ]
    : [
        "/opt/homebrew/bin/codex",
        "/usr/local/bin/codex",
        "/usr/bin/codex",
        path.join(home, ".local", "bin", "codex"),
        path.join(home, ".npm-global", "bin", "codex"),
        path.join(home, ".volta", "bin", "codex"),
        path.join(home, ".bun", "bin", "codex"),
        "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
        "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
      ];

  if (!IS_WIN) {
    const nvmDir = path.join(home, ".nvm", "versions", "node");
    if (fs.existsSync(nvmDir)) {
      try {
        for (const ver of fs.readdirSync(nvmDir).sort().reverse()) {
          fallbacks.push(path.join(nvmDir, ver, "bin", "codex"));
        }
      } catch {
        // Ignore
      }
    }
  }

  return fallbacks.find((p) => isExecutable(p)) || null;
}

const foundCodex = findCodex();
const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const hasAuth =
  fs.existsSync(path.join(codexHome, "auth.json")) ||
  Boolean(process.env.OPENAI_API_KEY);

const issues = [];
if (!foundCodex) {
  issues.push(
    "未检测到可执行的 `codex` CLI（请安装 OpenAI Codex CLI 或设置 CODEX_BIN 后重新运行 install.sh / install.ps1）。"
  );
}
if (!hasAuth) {
  issues.push(
    `未检测到 \`${path.join(codexHome, "auth.json")}\` 或 OPENAI_API_KEY，请先运行 \`codex login\` 完成登录。`
  );
}

if (issues.length === 0) {
  // Healthy: stay completely silent so zero context tokens are consumed.
  process.stdout.write("{}\n");
} else {
  const msg = `[gemini-gpt-duo 启动自检警告] ${issues.join(" ")} 深度思考/委托编程工具在修复前可能不可用。`;
  process.stdout.write(
    `${JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: msg,
          },
        },
      ],
    })}\n`
  );
}
