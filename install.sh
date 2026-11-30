#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_NAME="gemini-gpt-duo"
INSTALL_DIR="${HOME}/.gemini/config/plugins/${PLUGIN_NAME}"
DATA_DIR="${HOME}/.gemini/codex-duo"
ARCHIVE_DIR="${DATA_DIR}/runs"
ACTIVE_FILE="${DATA_DIR}/active.json"
METRICS_FILE="${DATA_DIR}/metrics.jsonl"
FEEDBACK_FILE="${DATA_DIR}/feedback.jsonl"

DEFAULT_MODEL="${DUO_MODEL:-gpt-6.2-astra}"
DEFAULT_EFFORT="${DUO_EFFORT:-xhigh}"
DEV_MODE="false"
SKIP_TESTS="false"

for arg in "$@"; do
  case "$arg" in
    --dev|--link)
      DEV_MODE="true"
      ;;
    --skip-tests)
      SKIP_TESTS="true"
      ;;
    -h|--help)
      cat <<'HELP'
Usage: ./install.sh [OPTIONS]

Install the gemini-gpt-duo Antigravity plugin and global CLI tools (duo-watch, duo-analyze).
By default, installs a self-contained copy into ~/.gemini/config/plugins/gemini-gpt-duo/
so you can safely move or delete the cloned repository afterward.

Options:
  --dev, --link   Point MCP & CLI tools directly to this repo's mcp-server/src/ (for local development)
  --skip-tests    Skip running unit tests before install
  -h, --help      Show this help message

Environment overrides:
  CODEX_BIN       Explicit path to codex executable
  NODE_BIN        Explicit path to node (>= 20) executable
  DUO_MODEL       Default Codex model (default: gpt-6.2-astra)
  DUO_EFFORT      Default reasoning effort (default: xhigh)
  DUO_BIN_DIR     Target bin directory for duo-watch and duo-analyze
HELP
      exit 0
      ;;
    *)
      echo "Unknown option: $arg (use --help for usage)" >&2
      exit 1
      ;;
  esac
done

resolve_node() {
  for candidate in \
    "${NODE_BIN:-}" \
    "$(command -v node 2>/dev/null || true)" \
    "/opt/homebrew/bin/node" \
    "/usr/local/bin/node" \
    "/usr/bin/node"; do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      echo "$candidate"
      return 0
    fi
  done
  echo "ERROR: Could not find an executable node binary (Node.js >= 20 required)." >&2
  exit 1
}

resolve_codex() {
  local explicit="${CODEX_BIN:-}"
  if [[ -n "$explicit" && "$explicit" != "auto" ]]; then
    if [[ -x "$explicit" ]]; then
      echo "$explicit"
      return 0
    fi
    echo "ERROR: Specified CODEX_BIN is not executable: ${explicit}" >&2
    exit 1
  fi

  local path_codex
  path_codex="$(command -v codex 2>/dev/null || true)"
  if [[ -n "$path_codex" && "$path_codex" == *"ChatGPT.app/Contents/Resources/codex-cli"* ]]; then
    path_codex=""
  fi

  local candidates=(
    "${path_codex}"
    "/opt/homebrew/bin/codex"
    "/usr/local/bin/codex"
    "/usr/bin/codex"
    "${HOME}/.local/bin/codex"
    "${HOME}/.npm-global/bin/codex"
    "${HOME}/.volta/bin/codex"
    "${HOME}/.bun/bin/codex"
    "${HOME}/.pnpm-global/bin/codex"
    "${HOME}/.cargo/bin/codex"
  )

  # Also scan nvm installations if present
  if [[ -d "${HOME}/.nvm/versions/node" ]]; then
    while IFS= read -r p; do
      candidates+=("$p")
    done < <(ls -1d "${HOME}/.nvm/versions/node"/*/bin/codex 2>/dev/null | sort -r || true)
  fi

  for candidate in "${candidates[@]}"; do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      echo "$candidate"
      return 0
    fi
  done
  echo "ERROR: Could not find a standalone codex CLI binary." >&2
  echo "Install OpenAI Codex CLI (e.g. 'brew install --cask codex' or 'npm install -g @openai/codex') and retry, or pass CODEX_BIN=/abs/path/to/codex." >&2
  exit 1
}

resolve_bin_dir() {
  if [[ -n "${DUO_BIN_DIR:-}" ]]; then
    mkdir -p "${DUO_BIN_DIR}"
    echo "${DUO_BIN_DIR}"
    return 0
  fi
  if [[ -d "/opt/homebrew/bin" && -w "/opt/homebrew/bin" ]]; then
    echo "/opt/homebrew/bin"
    return 0
  fi
  if [[ -d "/usr/local/bin" && -w "/usr/local/bin" ]]; then
    echo "/usr/local/bin"
    return 0
  fi
  mkdir -p "${HOME}/.local/bin"
  echo "${HOME}/.local/bin"
}

NODE_BIN="$(resolve_node)"
DETECTED_CODEX_BIN="$(resolve_codex)"
CONFIG_CODEX_BIN="${CODEX_BIN:-auto}"
BIN_DIR="$(resolve_bin_dir)"

NODE_MAJOR="$("${NODE_BIN}" -p 'Number(process.versions.node.split(".")[0])')"
if [[ "${NODE_MAJOR}" -lt 20 ]]; then
  echo "ERROR: Node.js >= 20 is required (found $("${NODE_BIN}" --version))." >&2
  exit 1
fi

CODEX_VERSION="$("${DETECTED_CODEX_BIN}" --version 2>/dev/null | tail -n 1 || echo "unknown")"

echo "=== Gemini x GPT Duo Installer ==="
echo "Source repo   : ${SCRIPT_DIR}"
echo "Install mode  : $([[ "${DEV_MODE}" == "true" ]] && echo "dev (linked to repo)" || echo "self-contained copy")"
echo "Node binary   : ${NODE_BIN} ($("${NODE_BIN}" --version))"
echo "Codex binary  : ${DETECTED_CODEX_BIN} (${CODEX_VERSION})"
echo "CODEX_BIN cfg : ${CONFIG_CODEX_BIN}"
echo "Default model : ${DEFAULT_MODEL} (effort=${DEFAULT_EFFORT}, fast=off)"
echo "Plugin dir    : ${INSTALL_DIR}"
echo "CLI bin dir   : ${BIN_DIR}"
echo "Archive dir   : ${ARCHIVE_DIR}"

if [[ "${SKIP_TESTS}" != "true" ]]; then
  echo ""
  echo "[1/5] Running MCP server unit tests..."
  "${NODE_BIN}" --test "${SCRIPT_DIR}/mcp-server/test/runner.test.mjs"
else
  echo ""
  echo "[1/5] Skipping unit tests (--skip-tests)."
fi

echo ""
echo "[2/5] Preparing global plugin & archive directories..."
mkdir -p "${INSTALL_DIR}/rules" "${INSTALL_DIR}/scripts" "${INSTALL_DIR}/assets" "${ARCHIVE_DIR}"

if [[ "${DEV_MODE}" == "true" ]]; then
  SERVER_ENTRY="${SCRIPT_DIR}/mcp-server/src/server.mjs"
  WATCH_ENTRY="${SCRIPT_DIR}/mcp-server/src/watch-cli.mjs"
  ANALYZE_ENTRY="${SCRIPT_DIR}/mcp-server/src/analyze-cli.mjs"
else
  mkdir -p "${INSTALL_DIR}/server"
  cp "${SCRIPT_DIR}"/mcp-server/src/*.mjs "${INSTALL_DIR}/server/"
  SERVER_ENTRY="${INSTALL_DIR}/server/server.mjs"
  WATCH_ENTRY="${INSTALL_DIR}/server/watch-cli.mjs"
  ANALYZE_ENTRY="${INSTALL_DIR}/server/analyze-cli.mjs"
fi

echo "[3/5] Installing plugin manifest, logo, rules, hook script, and rendered configs..."
cp "${SCRIPT_DIR}/plugin/plugin.json" "${INSTALL_DIR}/plugin.json"
cp "${SCRIPT_DIR}/plugin/assets/logo.svg" "${INSTALL_DIR}/assets/logo.svg"
cp "${SCRIPT_DIR}/plugin/rules/AGENTS.md" "${INSTALL_DIR}/rules/AGENTS.md"
cp "${SCRIPT_DIR}/plugin/scripts/session-check.mjs" "${INSTALL_DIR}/scripts/session-check.mjs"
chmod +x "${INSTALL_DIR}/scripts/session-check.mjs" "${SERVER_ENTRY}" "${WATCH_ENTRY}" "${ANALYZE_ENTRY}"

# Render templates safely via Node (handles special characters like '&' or spaces in paths)
"${NODE_BIN}" -e '
const fs = require("fs");
const [
  tplPath,
  outPath,
  nodeBin,
  codexBin,
  serverEntry,
  defaultModel,
  defaultEffort,
  archiveDir,
  activeFile,
  metricsFile,
  feedbackFile
] = process.argv.slice(1);
let text = fs.readFileSync(tplPath, "utf8");
text = text
  .replaceAll("__NODE_BIN__", nodeBin)
  .replaceAll("__CODEX_BIN__", codexBin)
  .replaceAll("__SERVER_ENTRY__", serverEntry)
  .replaceAll("__DEFAULT_MODEL__", defaultModel)
  .replaceAll("__DEFAULT_EFFORT__", defaultEffort)
  .replaceAll("__ARCHIVE_DIR__", archiveDir)
  .replaceAll("__ACTIVE_FILE__", activeFile)
  .replaceAll("__METRICS_FILE__", metricsFile)
  .replaceAll("__FEEDBACK_FILE__", feedbackFile);
fs.writeFileSync(outPath, text, "utf8");
' "${SCRIPT_DIR}/plugin/mcp_config.json.template" "${INSTALL_DIR}/mcp_config.json" \
  "${NODE_BIN}" "${CONFIG_CODEX_BIN}" "${SERVER_ENTRY}" "${DEFAULT_MODEL}" "${DEFAULT_EFFORT}" \
  "${ARCHIVE_DIR}" "${ACTIVE_FILE}" "${METRICS_FILE}" "${FEEDBACK_FILE}"

"${NODE_BIN}" -e '
const fs = require("fs");
const [tplPath, outPath, nodeBin] = process.argv.slice(1);
let text = fs.readFileSync(tplPath, "utf8").replaceAll("__NODE_BIN__", nodeBin);
fs.writeFileSync(outPath, text, "utf8");
' "${SCRIPT_DIR}/plugin/hooks.json.template" "${INSTALL_DIR}/hooks.json" "${NODE_BIN}"

echo "[4/5] Installing global CLI commands (duo-watch, duo-analyze)..."
cat > "${BIN_DIR}/duo-watch" <<EOF
#!/usr/bin/env bash
# gemini-gpt-duo launcher
exec "${NODE_BIN}" "${WATCH_ENTRY}" "\$@"
EOF
cat > "${BIN_DIR}/duo-analyze" <<EOF
#!/usr/bin/env bash
# gemini-gpt-duo launcher
exec "${NODE_BIN}" "${ANALYZE_ENTRY}" "\$@"
EOF
chmod +x "${BIN_DIR}/duo-watch" "${BIN_DIR}/duo-analyze"
echo "  Installed CLI: ${BIN_DIR}/duo-watch"
echo "  Installed CLI: ${BIN_DIR}/duo-analyze"

echo "[5/5] Validating generated JSON configs, SessionStart hook, and CLI tools..."
"${NODE_BIN}" -e '
const fs = require("fs");
for (const p of process.argv.slice(1)) {
  JSON.parse(fs.readFileSync(p, "utf8"));
  console.log("  OK:", p);
}
' "${INSTALL_DIR}/plugin.json" "${INSTALL_DIR}/mcp_config.json" "${INSTALL_DIR}/hooks.json"

HOOK_OUT="$(cd "${INSTALL_DIR}" && printf "{}" | "${NODE_BIN}" ./scripts/session-check.mjs)"
echo "  SessionStart hook output: ${HOOK_OUT}"
"${BIN_DIR}/duo-watch" --help >/dev/null
echo "  duo-watch --help: OK"
"${BIN_DIR}/duo-analyze" --help >/dev/null
echo "  duo-analyze --help: OK"

if [[ ":${PATH}:" != *":${BIN_DIR}:"* ]]; then
  echo ""
  echo "NOTE: ${BIN_DIR} is not currently in your PATH. Add this line to your ~/.zshrc or ~/.bashrc:"
  echo "  export PATH=\"${BIN_DIR}:\$PATH\""
fi

echo ""
echo "Installed successfully!"
echo "Antigravity discovers ${INSTALL_DIR} automatically across all workspaces."
echo "Open a new Antigravity conversation (or toggle gemini-gpt-duo in Customizations) to activate."
