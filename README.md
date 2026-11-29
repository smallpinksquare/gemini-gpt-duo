<div align="center">

<img src="./plugin/assets/logo.svg" alt="Gemini × GPT Duo Logo" width="96" height="96" />

# Gemini × GPT Duo

**让 Gemini 做“说人话、听得懂指令、执行干脆”的前台主脑，让 GPT (Codex CLI) 做“深思熟虑、数理严谨、重度编码”的后台引擎。**

[![CI](https://github.com/smallpinksquare/gemini-gpt-duo/actions/workflows/ci.yml/badge.svg)](https://github.com/smallpinksquare/gemini-gpt-duo/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](#)
[![OS](https://img.shields.io/badge/OS-macOS%20%7C%20Linux%20%7C%20Windows-4F8CFF)](#)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**简体中文** | [English](./README.en.md)

</div>

---

## 为什么做这个插件？

市面上大多数多模型桥接工具都是反过来的（让 Codex / Claude 去调 Gemini 当后台工人），但日常协作里，真正贴合两种模型性格的分工恰恰相反：

| 维度 | 只用 Gemini | 只用 GPT / Codex | **Gemini × GPT Duo（本插件）** |
| :--- | :--- | :--- | :--- |
| **日常交互与简单改动** | 快、干脆、懂人话 | 慢，启动重，容易杀鸡用牛刀 | **L0 直出**：Gemini 直接干脆完成，不惊动 Codex |
| **数学推导 / 理论分析** | 偶尔深度或严谨度不够 | 推导极深极严谨，但常“不说人话” | **L1 深思保真**：GPT 满血推导（零干预）→ Gemini 无损转译成人话 + 附原文链接 |
| **架构与工程设计** | 克制清爽 | 深入但常**过度设计**（套多余抽象层） | **L2 回调监督**：先放手让 GPT 设计，**看到过复杂再手术刀回调精简**（事前绝不瞎指挥） |
| **重度编码与科研复现** | 超长链路易漏边界 | 严谨扎实，但长跑时易卡环境或盲探 | **L3 委托验收**：Gemini 剥离轻活+排雷 → Codex 写码自测 → 本地零 Token 实时盯盘 → Diff 验收 |

这不是一个每次要手动想起的临时 Skill，而是一个 **Antigravity 全局常驻 Plugin**：装好后在所有工作区全天候生效，也可以在 Antigravity Customizations 页面一键总开关。

---

## 核心架构与机制

```mermaid
flowchart TD
    U["用户自然语言输入"] --> G["Antigravity 主控 (Gemini)<br/>常驻协议 rules/AGENTS.md"]

    G -->|"L0 轻任务 / 明确杂活"| D["Gemini 秒回 / 直接改"]
    G -->|"L1 数学 / 理论"| T1["duo_think (read-only)"]
    G -->|"L2 架构 / 工程设计"| T2["duo_think (read-only)"]
    G -->|"L3 重度编程 / Debug"| C["duo_code (workspace-write)"]

    subgraph MCP["零依赖 MCP Server: duo-codex (Node 20+)"]
        R["Codex 进程管理器<br/>零 Token 事件驱动监控 · 单写者锁 · 自动早停"]
        CLI["codex exec / resume --json<br/>gpt-6.2-astra · xhigh · fast=off"]
        ARC["~/.gemini/codex-duo/<br/>runs/ 原文+Diff · active.json · metrics.jsonl"]
        R --> CLI
        R --> ARC
    end

    T1 --> R
    T2 --> R
    C --> R

    ARC -. "0 Token 实时镜像" .-> W["duo-watch<br/>纯终端 CLI 看板 (按 r 进原生 TUI)"]
    ARC -. "0 Token 体检诊断" .-> A["duo-analyze<br/>耗时、Token 与无用功分析"]

    CLI -->|"L1 原始输出"| TR["Gemini 保真转译<br/>(L1 默认 0 干预)"]
    CLI -->|"L2 / L3 输出 + Git Diff"| REV{"事后静默审视<br/>(5 条客观红线)"}
    REV -->|"无硬伤"| TR
    REV -->|"命中红线 (如过度设计)"| CB["duo_followup<br/>手术刀式回调 (最多 2 轮)"]
    CB --> R
    TR --> OUT["双轨交付<br/>Gemini 人话严谨成稿 + 可点击 GPT 原文与 Diff 链接"]
```

### 四大核心特性

1. **按领域分闸的「事后回调式指导」（Post-hoc Callback）**
   - **事前零瞎指挥**：首轮只传事实、目标、环境排雷与用户硬约束，绝不凭臆测提前指手画脚。
   - **L1 数学/理论推导**：默认关闭内容级回调，绝不因语言拗口打回 GPT；由 Gemini 负责无损转译（严禁删减前提、边界条件、反例或关键证明步）。
   - **L2/L3 工程设计与编码**：收到方案与自动抓取的 `git diff` 后，按 5 条客观红线（过度设计、漏需求/越界、违反约束、结构硬伤、验证未闭环）审视，只有真命中才发三段式手术刀回调（保留部分 + 精确病灶 + 收敛目标），上限 2 轮熔断。
2. **零 Token 本地事件驱动监控 + 毫秒级异常早停（Early-Wake）**
   - 本地 Node 进程实时逐行解析 `codex exec --json` 事件流（0 额外推理消耗）。
   - 健康运行时默认每 `120s` 同步一次精简增量状态（长科研实验总上限 `4 小时`，单条运行中命令静默容忍 `30 分钟`，绝不误杀长实验）；一旦检测到**任务完成、同一命令连败 3 次（`loop_warning`）、致命报错或真假死**，毫秒级提前唤醒 Gemini，必要时通过 `duo_intervene` 优雅中止并带要求续跑。
3. **纯终端 Codex CLI 实时看板：`duo-watch`（无需网页）**
   - 随时在 Antigravity 底部终端或 iTerm2 开一个常驻标签页跑 `duo-watch`，自动跨任务跟随，实时滚屏看到 Codex 的思考摘要、每条 Shell 命令与退出码、文件修改和 Token 统计。
   - 任务完成后按 **`r` 键**即可无缝切入 **100% 原生 `codex resume <thread_id>` TUI** 接管会话。
4. **全量运行留档与弊病体检：`duo-analyze`**
   - 每轮自动落盘完整原文（`raw-rN.md`）、Git Diff（`diff-rN.patch`）、事件流和精确官方 GPT Token / 缓存命中率 / 回调归因标签 / 无用功绕路统计（`metrics.jsonl`）。
   - 对话里直接说“分析运行数据，找弊病给改进方案”，即可基于真实数据持续迭代协作协议。

---

## 终端实机效果

### `duo-watch`（纯终端实时追踪）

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

### `duo-analyze`（零 Token 运行体检与弊病诊断）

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

## 30 秒快速开始

### 前置条件
- **Google Antigravity**（macOS / Linux / Windows 原生支持）
- **Node.js >= 20**（零第三方 npm 依赖，无需 `npm install`）
- 已安装并登录 **OpenAI Codex CLI**（自动探测 `PATH`、npm/pnpm/volta/nvm/scoop 及 macOS `ChatGPT.app` 内置的 `codex`，原生兼容 Windows `codex.exe` 与 `codex.cmd`）

### 安装

#### macOS / Linux

```bash
git clone https://github.com/smallpinksquare/gemini-gpt-duo.git
cd gemini-gpt-duo
./install.sh
```

自定义参数示例：

```bash
DUO_MODEL=gpt-6.2-sol DUO_EFFORT=high ./install.sh   # 自定义默认模型与推理深度
CODEX_BIN=/path/to/codex ./install.sh                # 指定 codex 路径
./install.sh --dev                                   # 开发者模式（直连仓库源码）
```

#### Windows (PowerShell)

```powershell
git clone https://github.com/smallpinksquare/gemini-gpt-duo.git
cd gemini-gpt-duo
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

自定义参数示例：

```powershell
.\install.ps1 -Model gpt-6.2-sol -Effort high         # 自定义默认模型与推理深度
.\install.ps1 -CodexBin "C:\path\to\codex.cmd"        # 指定 codex 路径
.\install.ps1 -Dev                                    # 开发者模式（直连仓库源码）
```

> **自包含安装**：安装脚本会自动跑完单元测试、探测 `node` 与 `codex` 绝对路径，并将插件与零依赖服务端完整复制到 `~/.gemini/config/plugins/gemini-gpt-duo/`（Windows 下为 `%USERPROFILE%\.gemini\config\plugins\gemini-gpt-duo\`），同时注册全局命令 `duo-watch` 与 `duo-analyze`。安装完成后**移动或删掉克隆目录均不影响使用**。

安装完成后，**新开一个 Antigravity 对话**（或在 Antigravity 的 Customizations 页面确认 `Gemini × GPT Duo` 为开启状态）即可自动生效。

### 卸载

```bash
# macOS / Linux
./uninstall.sh                # 移除插件与 CLI，保留 ~/.gemini/codex-duo/ 历史归档
./uninstall.sh --purge-data   # 连同历史归档与指标一并清空
```

```powershell
# Windows (PowerShell)
.\uninstall.ps1               # 移除插件与 CLI，保留历史归档
.\uninstall.ps1 -PurgeData    # 连同历史归档与指标一并清空
```

---

## 日常使用与覆盖口令

平时**直接像正常一样提需求即可**，Gemini 会自动静默分流（L0/L1/L2/L3）。任何时候你都可以用自然口令手动接管：

| 口令 | 效果 |
| :--- | :--- |
| `直接答` / `Gemini 来` | 强制走 **L0**，跳过 Codex，Gemini 直接回复 |
| `让 GPT 想` / `深度思考` | 强制走 **L1 / L2**，调用只读满血 GPT 深思并保真转译 |
| `给 Codex 写` | 强制走 **L3**，委派给 Codex 落盘写代码并看 Diff 验收 |
| `不要指导` / `原样转译` | 跳过事后 Callback 审视，直接转译首版输出 |
| `看 GPT 原文` | 调出对应运行的完整 `raw-rN.md` 原文 |
| `分析运行数据` / `看看模型弊病` | 调用 `duo_manage(action="analytics")` 生成体检与改进方案 |
| `记一下：这次 GPT 过度设计了` | 调用 `duo_manage(action="record_feedback")` 记录人工归因反馈 |

### 配套终端命令

```bash
duo-watch              # 实时跟随所有后台 Codex 任务（自动切换新任务，按 r 进原生 TUI）
duo-watch --last       # 回放最近一次任务的完整 CLI 过程
duo-watch --list       # 列出最近归档记录
duo-watch --resume     # 直接打开原生 codex resume TUI 接管最近会话

duo-analyze            # 查看近 30 天运行体检与 Token 统计
duo-analyze --days 7   # 查看近 7 天（--days 0 为全量）
duo-analyze --json     # 输出完整结构化 JSON
```

---

## 环境变量与调优

安装后配置文件位于 `~/.gemini/config/plugins/gemini-gpt-duo/mcp_config.json`，可按需调整 `env`：

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `CODEX_BIN` | 自动探测 | `codex` 可执行文件绝对路径 |
| `DUO_DEFAULT_MODEL` | `gpt-6.2-astra` | 默认 Codex 模型 |
| `DUO_DEFAULT_EFFORT` | `xhigh` | 默认推理深度（`low` / `medium` / `high` / `xhigh` / `max` / `ultra`） |
| `DUO_DISABLE_FAST` | `true` | 强制关闭 fast 模式（`-c service_tier=default --disable fast_mode`） |
| `DUO_IGNORE_USER_CONFIG` | `true` | 跳过 `~/.codex/config.toml` 中无关外部 MCP，避免启动超时噪声（仍用 `~/.codex/auth.json`） |
| `DUO_REASONING_SUMMARY` | `concise` | 推理摘要模式（设为空字符串可关闭） |
| `DUO_SYNC_WAIT_SEC` | `120` | 健康态单次等待分片（秒）；异常或完成时毫秒级早停 |
| `DUO_MAX_RUNTIME_SEC` | `14400` | 单轮硬超时上限（默认 4 小时，适配长科研实验，最高可配 12 小时） |
| `DUO_STALL_WARN_SEC_CMD` | `1800` | 运行单条长 Shell 命令时的静默容忍阈值（默认 30 分钟） |
| `DUO_STALL_WARN_SEC_THINK` | `360` | 纯深度思考期无事件告警阈值（默认 6 分钟） |
| `DUO_ARCHIVE_DIR` | `~/.gemini/codex-duo/runs` | GPT 原文与 Diff 全局留档目录（零污染 Git 仓库） |

---

## 仓库目录结构

```text
gemini-gpt-duo/
├── install.sh                    # macOS / Linux 自包含安装脚本（支持 --dev）
├── uninstall.sh                  # macOS / Linux 卸载脚本（支持 --purge-data）
├── install.ps1                   # Windows PowerShell 自包含安装脚本（支持 -Dev）
├── uninstall.ps1                 # Windows PowerShell 卸载脚本（支持 -PurgeData）
├── mcp-server/
│   ├── src/
│   │   ├── server.mjs            # MCP 入口：注册 6 个正交工具 (duo_think/code/wait/intervene/followup/manage)
│   │   ├── mcp-stdio.mjs         # 零依赖 JSON-RPC 2.0 MCP Stdio 传输层
│   │   ├── codex-runner.mjs      # Codex 进程管理、JSONL 实时巡检、早停唤醒与中途纠偏
│   │   ├── analytics.mjs         # 本地零 Token 运行体检与弊病诊断引擎
│   │   ├── archive.mjs           # 原文归档、active.json 与 JSONL 指标持久化
│   │   ├── git-audit.mjs         # 单写者目录锁与执行前后 Git Diff 审计
│   │   ├── config.mjs            # 跨平台路径解析与模型参数构造
│   │   ├── watch-cli.mjs         # duo-watch 纯终端实时看板 + 一键原生 TUI 接管
│   │   └── analyze-cli.mjs       # duo-analyze 命令行诊断入口
│   └── test/
│       ├── runner.test.mjs       # 8 项自动化单元测试（无需网络）
│       └── e2e-live.mjs          # 真机 Codex CLI 端到端联调脚本
└── plugin/
    ├── plugin.json               # Antigravity 插件清单
    ├── assets/logo.svg           # 双核矢量图标
    ├── rules/AGENTS.md           # Always-On 常驻协作、回调与保真转译协议
    ├── mcp_config.json.template  # MCP 配置模板
    ├── hooks.json.template       # SessionStart 轻量自检钩子模板
    └── scripts/session-check.mjs # <100ms 启动自检脚本（健康时静默 0 消耗）
```

## 开发与测试

```bash
# 运行全部本地单元测试（零外部依赖，离线可跑）
node --test mcp-server/test/runner.test.mjs

# 可选：对真实登录的 Codex CLI 跑一次端到端联调
node mcp-server/test/e2e-live.mjs
```

## License

[MIT](./LICENSE) © [smallpinksquare](https://github.com/smallpinksquare)
