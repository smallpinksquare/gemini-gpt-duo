#!/usr/bin/env bash
set -euo pipefail

PLUGIN_NAME="gemini-gpt-duo"
INSTALL_DIR="${HOME}/.gemini/config/plugins/${PLUGIN_NAME}"
DATA_DIR="${HOME}/.gemini/codex-duo"
PURGE_DATA="false"

for arg in "$@"; do
  case "$arg" in
    --purge-data)
      PURGE_DATA="true"
      ;;
    -h|--help)
      cat <<'HELP'
Usage: ./uninstall.sh [OPTIONS]

Remove the gemini-gpt-duo Antigravity plugin and global CLI launchers (duo-watch, duo-analyze).
By default, preserves your archived GPT runs and metrics in ~/.gemini/codex-duo/.

Options:
  --purge-data    Also delete ~/.gemini/codex-duo/ (archived runs, metrics.jsonl, feedback.jsonl)
  -h, --help      Show this help message
HELP
      exit 0
      ;;
    *)
      echo "Unknown option: $arg (use --help for usage)" >&2
      exit 1
      ;;
  esac
done

echo "=== Gemini x GPT Duo Uninstaller ==="

if [[ -d "${INSTALL_DIR}" ]]; then
  rm -rf "${INSTALL_DIR}"
  echo "Removed plugin directory: ${INSTALL_DIR}"
else
  echo "Plugin directory not found (already removed): ${INSTALL_DIR}"
fi

remove_launcher() {
  local target="$1"
  if [[ -f "$target" ]] && grep -q "gemini-gpt-duo launcher" "$target" 2>/dev/null; then
    rm -f "$target"
    echo "Removed CLI launcher: $target"
  fi
}

CANDIDATE_DIRS=(
  "${DUO_BIN_DIR:-}"
  "/opt/homebrew/bin"
  "/usr/local/bin"
  "${HOME}/.local/bin"
)

for dir in "${CANDIDATE_DIRS[@]}"; do
  [[ -n "$dir" ]] || continue
  remove_launcher "${dir}/duo-watch"
  remove_launcher "${dir}/duo-analyze"
done

if [[ "${PURGE_DATA}" == "true" ]]; then
  if [[ -d "${DATA_DIR}" ]]; then
    rm -rf "${DATA_DIR}"
    echo "Purged data directory: ${DATA_DIR}"
  fi
else
  if [[ -d "${DATA_DIR}" ]]; then
    echo "Preserved archive & metrics data at: ${DATA_DIR} (pass --purge-data to remove)"
  fi
fi

echo ""
echo "Uninstalled cleanly."
