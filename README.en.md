<div align="center">

<img src="./plugin/assets/logo.svg" alt="Gemini × GPT Duo Logo" width="96" height="96" />

# Gemini × GPT Duo

**Gemini leads, communicates clearly, and executes crisply in the foreground; GPT (OpenAI Codex CLI) thinks deeply, proves rigorously, and codes heavily in the background.**

[![CI](https://github.com/smallpinksquare/gemini-gpt-duo/actions/workflows/ci.yml/badge.svg)](https://github.com/smallpinksquare/gemini-gpt-duo/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](#)
[![OS](https://img.shields.io/badge/OS-macOS%20%7C%20Linux%20%7C%20Windows-4F8CFF)](#)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

[简体中文](./README.md) | **English**

</div>

---

## Why This Direction?

Most multi-CLI bridges go the opposite way (Codex or Claude orchestrating Gemini as a worker). In day-to-day engineering and research, the reverse division of labor matches each model's real strengths far better:

| Scenario | Gemini Alone | GPT / Codex Alone | **Gemini × GPT Duo** |
| :--- | :--- | :--- | :--- |
| **Everyday Q&A & small edits** | Fast, direct, clear | Heavy startup latency, overkill | **L0 Direct**: Gemini handles it immediately with zero Codex overhead |
| **Math proofs & formal theory** | Occasionally misses edge depth | Deep & rigorous, often dense/stiff | **L1 Deep Think + Structured Isolation**: GPT derives freely (no meddling) → isolated subagent compiles lossless v2.1 JSON → Gemini delivers clear prose with all premises & edge cases + links raw output |
| **System & architecture design** | Clean and pragmatic | Thorough, prone to **over-engineering** | **L2 Post-hoc Callback**: Let GPT design first; **send a targeted 3-part callback only if real bloat/defects appear** (zero premature micromanagement) |
| **Heavy coding & research repro** | Long chains can drift | Strong implementation, can stall on env/sandbox | **L3 Delegated Coding**: Gemini strips trivial chores & documents env limits → Codex implements & tests → zero-token live watcher → Git diff audit |

Rather than an on-demand skill you have to remember to invoke, **Gemini × GPT Duo** ships as an **always-on global Antigravity Plugin** with a single toggle in Antigravity Customizations.

---

## Architecture & Core Mechanisms

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/architecture-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/architecture-en-light.svg" />
    <img alt="Gemini × GPT Duo Architecture" src="./docs/architecture-en-light.svg" width="100%" />
  </picture>
</p>

### Five Key Design Pillars

1. **Domain-Gated Post-hoc Callback Governance**
   - **Zero Premature Micromanagement**: Round 1 passes facts, goals, env constraints, and explicit user requirements—never speculative architectural lecturing.
   - **L1 Math / Formal Theory**: Content-level callbacks are **off by default**. Dense wording is handled via structured digestion and Gemini rewriting, never bounced back to GPT unless there is an objective error.
   - **L2/L3 Engineering & Coding**: After inspecting GPT's plan and auto-captured `git diff`, Gemini triggers a structured 3-part callback (*what to keep* + *exact defect with evidence* + *clear convergence target*) **only** when hitting one of 5 objective red lines (over-engineering, missed requirement/scope creep, constraint violation, structural flaw, or missing verification), capped at 2 rounds.
2. **Dual-Mode Structured Context Isolation (v2.1 Lossless JSON Barrier)**
   - **800-Char Inline Split**: Outputs up to `800` chars return inline; anything longer withholds raw GPT prose and headings from the main conversation, returning only paths, numeric `output_stats`, and `git_audit`.
   - **Mode A (`digest_only`, default)**: Main Gemini runs `duo_think`/`duo_code` and `duo_wait`, then invokes the read-only `duo-digest` subagent (`Model: "inherit"`) to read archives/Diffs, verify unclear codebase claims or send up to 2 internal `purpose="clarification"` follow-ups (without bumping `callback_count`), compile a lossless, zero-duplication, anti-fabrication v2.1 JSON, validate it via `duo_manage(action="validate_digest")`, and return pure JSON.
   - **Mode B (`full_proxy`)**: The isolated `duo-bridge` subagent owns the full Codex lifecycle (`duo_think`/`duo_code` → `duo_wait` → verification & clarification → L2/L3 callback if triggered → v2.1 JSON validation), returning only a single validated JSON object to keep main-chat context completely clean. Switch anytime via `DUO_ISOLATION_MODE` or `Use Mode A` / `Use Mode B`.
3. **Zero-Token Event-Driven Monitoring + Instant Anomaly Early-Wake**
   - The local Node MCP server tails `codex exec --json` in real time at **zero token cost**.
   - While healthy, it sleeps quietly up to `120s` per wait slice (supporting up to **4-hour** scientific runs and **30-minute** single in-flight shell commands without false stall alerts). The millisecond Codex **finishes, hits 3 repeated command failures (`loop_warning`), errors fatally, or genuinely stalls**, the watcher immediately wakes for targeted `duo_intervene` course correction.
4. **Pure-Terminal Live CLI Viewer: `duo-watch` (No Web UI Needed)**
   - Keep a single terminal tab open running `duo-watch` (in Antigravity's integrated terminal or iTerm2). It automatically follows every background Codex job across workspaces, rendering reasoning summaries, commands + exit codes, file edits, and token usage live.
   - Press **`r`** after a turn finishes to drop straight into the **100% native `codex resume <thread_id>` TUI**.
5. **Verbatim Archiving & Flaw Analytics: `duo-analyze`**
   - Every round archives verbatim GPT output (`raw-rN.md`), full Git diff (`diff-rN.patch`), JSONL traces, exact official GPT token usage (input / cached / output / reasoning), callback defect tags, and time-waste/friction metrics into `~/.gemini/codex-duo/metrics.jsonl`.

---

## Terminal Previews

### `duo-watch` (Live Terminal Stream)

```text
╭─ Codex CLI Live ──────────────────────────────────────────────────────────
│ Model  : gpt-6.2-astra (effort=xhigh, fast=off, sandbox=workspace-write)
│ Run    : 135700-my_project-d227 (Round 1 · engineering_code · running)
│ Workdir: /path/to/your/workspace
│ Thread : 01a1f787-9659-7d03-bb7c-3fd70559d5da
╰──────────────────────────────────────────────────────────────────────────────
◆ Codex thinking (gpt-6.2-astra · xhigh)...
$ python3 -m unittest discover -s tests
  ✓ exit 0 python3 -m unittest discover -s tests
  ~ update src/kernel.c
  ~ update src/core.py
── turn completed (2m 14s) · tokens: in=1,075,944 (cached=968,320) out=19,392 reasoning=4,592 ──
● Status: completed (2m 14s)
  Raw archive : ~/.gemini/codex-duo/runs/2026-11-29/.../raw-r1.md
  Git diff    : ~/.gemini/codex-duo/runs/2026-11-29/.../diff-r1.patch
  Native TUI  : codex resume 01a1f787-9659-7d03-bb7c-3fd70559d5da (or press [r])
```

### `duo-analyze` (Zero-Token Diagnostics)

```text
=== Gemini x GPT Duo 运行体检报告（近 30 天）===
样本量: 5 次任务 / 6 轮执行（metrics.jsonl=6, 历史回填=0, 人工反馈=1）

【1. 耗时与稳定性】
  状态分布     : {"completed":5,"intervened":1}
  平均 / P90 耗时: 6m 18s / 14m 20s
  事后回调率   : 1/5 (20%) | 中途纠偏任务: 1
  Shell 命令   : 82 次运行, 4 次失败 (失败率 5%)
  无用功与摩擦 : 全局Skill/外部工具绕路=0 次 | 环境/沙箱报错摩擦=0 次 | 超时/中断损耗时长=0s

【2. Token 消耗统计】
  GPT 总输入   : 3,420,110 (缓存命中 3,146,501 = 92%, 新增输入 273,609)
  GPT 总输出   : 48,920 (其中推理 reasoning=14,120, 占比 29%)
  GPT 合计     : 3,469,030 tokens
```

---

## 30-Second Quick Start

### Prerequisites
- **Google Antigravity** (macOS / Linux / Windows)
- **Node.js >= 20** (zero third-party npm packages required)
- Standalone **OpenAI Codex CLI** installed and logged in (e.g. `brew install --cask codex` or `npm install -g @openai/codex`; `CODEX_BIN=auto` dynamically resolves standalone CLI binaries on startup without relying on `ChatGPT.app` internals, and natively supports Windows `codex.exe` / `codex.cmd`)

### Install

#### macOS / Linux

```bash
git clone https://github.com/smallpinksquare/gemini-gpt-duo.git
cd gemini-gpt-duo
./install.sh
```

Custom options:

```bash
DUO_MODEL=gpt-6.2-sol DUO_EFFORT=high ./install.sh   # Override default model & effort
CODEX_BIN=/path/to/codex ./install.sh                # Explicit codex path
./install.sh --dev                                   # Dev mode (linked directly to repo)
```

#### Windows (PowerShell)

```powershell
git clone https://github.com/smallpinksquare/gemini-gpt-duo.git
cd gemini-gpt-duo
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

Custom options:

```powershell
.\install.ps1 -Model gpt-6.2-sol -Effort high        # Override default model & effort
.\install.ps1 -CodexBin "C:\path\to\codex.cmd"       # Explicit codex path
.\install.ps1 -Dev                                   # Dev mode (linked directly to repo)
```

> **Self-contained install**: Both installers run unit tests, resolve `node` and verify a standalone `codex` CLI (defaulting `CODEX_BIN` to `"auto"` so startup dynamically resolves standalone CLI without relying on `ChatGPT.app`), copy the zero-dependency MCP server into `~/.gemini/config/plugins/gemini-gpt-duo/server/` (`%USERPROFILE%\.gemini\config\plugins\gemini-gpt-duo\server\` on Windows), and install `duo-watch` & `duo-analyze`. You can safely move or delete the cloned repo afterward.

Open a **new Antigravity conversation** (or verify `Gemini × GPT Duo` in Antigravity Customizations) and the collaboration mode is live across all workspaces.

### Uninstall

```bash
# macOS / Linux
./uninstall.sh                # Removes plugin & CLI launchers, keeps ~/.gemini/codex-duo/ archives
./uninstall.sh --purge-data   # Also removes archived runs and metrics
```

```powershell
# Windows (PowerShell)
.\uninstall.ps1               # Removes plugin & CLI launchers, keeps archives
.\uninstall.ps1 -PurgeData    # Also removes archived runs and metrics
```

---

## Everyday Usage & Overrides

Just talk naturally—Gemini automatically classifies each turn into `L0 / L1 / L2 / L3`. Override routing anytime with natural phrases:

| Phrase (CN / EN) | Behavior |
| :--- | :--- |
| `直接答` / `Gemini 来` / `Answer directly` | Force **L0** (Gemini only, skip Codex) |
| `让 GPT 想` / `深度思考` / `Ask GPT to think` | Force **L1 / L2** (read-only deep reasoning + natural synthesis) |
| `给 Codex 写` / `Delegate to Codex` | Force **L3** (workspace-write implementation + Git diff audit) |
| `用模式 A` / `仅消化隔离` / `Use Mode A` | Use **Mode A (`digest_only`)**: main agent manages Codex; subagent digests long outputs into validated JSON |
| `用模式 B` / `全流程隔离` / `Use Mode B` | Use **Mode B (`full_proxy`)**: isolated subagent runs the full Codex lifecycle and returns only validated JSON |
| `不要指导` / `Skip callback` | Skip post-hoc callback review; deliver first-round synthesis directly |
| `看 GPT 原文` / `Show raw GPT output` | Read/display the archived `raw-rN.md` |
| `分析运行数据` / `Analyze Duo metrics` | Run `duo_manage(action="analytics")` and propose targeted improvements |
| `记一下：...` / `Record feedback: ...` | Log user feedback via `duo_manage(action="record_feedback")` |

### Companion CLI Commands

```bash
duo-watch              # Live-follow active and future Codex jobs (press [r] for native Codex TUI)
duo-watch --last       # Replay the latest run in CLI format
duo-watch --list       # List recent archived runs
duo-watch --resume     # Jump straight into native `codex resume` for the latest thread

duo-analyze            # 30-day diagnostics & exact GPT token summary
duo-analyze --days 7   # Last 7 days (--days 0 for all time)
duo-analyze --json     # Structured JSON report
```

---

## Configuration Reference

Edit `env` inside `~/.gemini/config/plugins/gemini-gpt-duo/mcp_config.json` to customize behavior:

| Variable | Default | Description |
| :--- | :--- | :--- |
| `CODEX_BIN` | `auto` | Dynamically resolves standalone `codex` CLI on startup (excludes `ChatGPT.app` bundled binary); set an absolute path to pin explicitly |
| `DUO_DEFAULT_MODEL` | `gpt-6.2-astra` | Default Codex model slug |
| `DUO_DEFAULT_EFFORT` | `xhigh` | Reasoning effort (`low` / `medium` / `high` / `xhigh` / `max` / `ultra`) |
| `DUO_DISABLE_FAST` | `true` | Forces standard tier (`-c service_tier=default --disable fast_mode`) |
| `DUO_IGNORE_USER_CONFIG` | `true` | Skips unrelated MCPs in `~/.codex/config.toml` while keeping `~/.codex/auth.json` |
| `DUO_REASONING_SUMMARY` | `concise` | Live reasoning summaries (set `""` to disable) |
| `DUO_SYNC_WAIT_SEC` | `120` | Healthy wait slice in seconds (anomalies/completion wake immediately) |
| `DUO_MAX_RUNTIME_SEC` | `14400` | Hard runtime ceiling (default 4h for long research jobs; max 12h) |
| `DUO_STALL_WARN_SEC_CMD` | `1800` | Quiet tolerance while a single shell command is actively running (30m) |
| `DUO_STALL_WARN_SEC_THINK` | `360` | Quiet tolerance during pure reasoning phase (6m) |
| `DUO_ISOLATION_MODE` | `digest_only` | Isolation mode: `digest_only` (Mode A, digest-stage isolation) or `full_proxy` (Mode B, full-lifecycle subagent isolation) |
| `DUO_INLINE_THRESHOLD_CHARS` | `800` | Character threshold for inline `raw_output`; longer outputs omit raw text/headings from main chat and switch to `subagent_digest` v2.1 JSON compilation (`0` enforces isolation on every run) |
| `DUO_ARCHIVE_DIR` | `~/.gemini/codex-duo/runs` | Global archive directory (zero Git pollution in workspaces) |

---

## Repository Layout

```text
gemini-gpt-duo/
├── install.sh                    # macOS / Linux self-contained installer (supports --dev)
├── uninstall.sh                  # macOS / Linux uninstaller (supports --purge-data)
├── install.ps1                   # Windows PowerShell self-contained installer (supports -Dev)
├── uninstall.ps1                 # Windows PowerShell uninstaller (supports -PurgeData)
├── docs/                         # Bilingual light/dark vector architecture diagrams (SVG)
├── mcp-server/
│   ├── src/
│   │   ├── server.mjs            # MCP entry: 6 orthogonal tools (duo_think/code/wait/intervene/followup/manage)
│   │   ├── mcp-stdio.mjs         # Zero-dependency JSON-RPC 2.0 MCP Stdio server
│   │   ├── codex-runner.mjs      # Process runner, live JSONL telemetry, early-wake & intervention
│   │   ├── digest-schema.mjs     # Lossless v2.1 structured digest schema & zero-cost leakage validator
│   │   ├── analytics.mjs         # Zero-token local diagnostics & flaw analytics engine
│   │   ├── archive.mjs           # Verbatim Markdown archiving, active.json & metrics JSONL
│   │   ├── git-audit.mjs         # Single-writer repo lock & pre/post Git diff auditing
│   │   ├── config.mjs            # Cross-platform binary discovery & CLI flag builder
│   │   ├── watch-cli.mjs         # duo-watch live terminal viewer + native TUI takeover
│   │   └── analyze-cli.mjs       # duo-analyze CLI entry
│   └── test/
│       ├── runner.test.mjs       # 12 offline unit tests
│       └── e2e-live.mjs          # Optional live Codex CLI E2E test
└── plugin/
    ├── plugin.json               # Antigravity plugin manifest
    ├── assets/logo.svg           # Dual-core SVG icon
    ├── rules/AGENTS.md           # Always-on routing, callback & fidelity-rewrite protocol
    ├── mcp_config.json.template  # MCP server template
    ├── hooks.json.template       # SessionStart health-check hook template
    └── scripts/session-check.mjs # <100ms preflight check (silent when healthy)
```

## Development & Testing

```bash
# Run all unit tests (zero dependencies, works offline)
node --test mcp-server/test/runner.test.mjs

# Optional: run live E2E test against your logged-in Codex CLI
node mcp-server/test/e2e-live.mjs
```

## License

[MIT](./LICENSE) © [smallpinksquare](https://github.com/smallpinksquare)
