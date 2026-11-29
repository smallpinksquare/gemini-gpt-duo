import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const activeLocks = new Map(); // normalizedCwd -> { jobId, runId, acquiredAt }

function normalizeDir(dirPath) {
  try {
    return fs.realpathSync(dirPath);
  } catch {
    return path.resolve(dirPath);
  }
}

export function acquireRepoLock(cwd, jobId, runId) {
  const key = normalizeDir(cwd);
  const existing = activeLocks.get(key);
  if (existing) {
    return {
      ok: false,
      holder: existing,
    };
  }
  activeLocks.set(key, {
    jobId,
    runId,
    acquiredAt: new Date().toISOString(),
  });
  return { ok: true, key };
}

export function releaseRepoLock(cwd, jobId) {
  if (!cwd) return;
  const key = normalizeDir(cwd);
  const existing = activeLocks.get(key);
  if (existing && (!jobId || existing.jobId === jobId)) {
    activeLocks.delete(key);
  }
}

export function releaseAllLocks() {
  activeLocks.clear();
}

function runGit(cwd, args) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 10 * 1024 * 1024,
      timeout: 15000,
    });
  } catch {
    return null;
  }
}

function parsePorcelain(raw) {
  if (!raw) return { modified: [], untracked: [] };
  const modified = [];
  const untracked = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const status = line.slice(0, 2);
    const file = line.slice(3).trim();
    if (status === "??") {
      untracked.push(file);
    } else {
      modified.push(file);
    }
  }
  return { modified, untracked };
}

export function captureGitSnapshot(cwd) {
  if (!cwd || !fs.existsSync(cwd)) {
    return { isGitRepo: false };
  }
  const top = runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top) {
    return { isGitRepo: false };
  }
  const head = (runGit(cwd, ["rev-parse", "--short", "HEAD"]) || "").trim();
  const porcelain = runGit(cwd, ["status", "--porcelain"]) || "";
  const parsed = parsePorcelain(porcelain);
  return {
    isGitRepo: true,
    repoRoot: top.trim(),
    head: head || null,
    dirtyBefore: [...parsed.modified, ...parsed.untracked],
  };
}

export function captureGitAudit(cwd, preSnapshot, diffPath, previewLimit = 6000) {
  if (!preSnapshot?.isGitRepo) {
    return {
      is_git_repo: false,
      changed_files: [],
      untracked_files: [],
      pre_existing_dirty_files: [],
      git_diff_stat: "",
      git_diff_preview: "",
      diff_path: null,
    };
  }

  const porcelain = runGit(cwd, ["status", "--porcelain"]) || "";
  const parsed = parsePorcelain(porcelain);
  const preSet = new Set(preSnapshot.dirtyBefore || []);

  const diffStat = (runGit(cwd, ["diff", "--stat"]) || "").trim();
  const stagedStat = (runGit(cwd, ["diff", "--cached", "--stat"]) || "").trim();
  const fullDiff = runGit(cwd, ["diff"]) || "";
  const stagedDiff = runGit(cwd, ["diff", "--cached"]) || "";

  const combinedDiffSections = [];
  if (stagedDiff.trim()) {
    combinedDiffSections.push("# === STAGED DIFF ===\n" + stagedDiff.trim());
  }
  if (fullDiff.trim()) {
    combinedDiffSections.push("# === WORKING TREE DIFF ===\n" + fullDiff.trim());
  }
  if (parsed.untracked.length > 0) {
    combinedDiffSections.push(
      "# === UNTRACKED FILES ===\n" + parsed.untracked.map((f) => `+ ${f}`).join("\n")
    );
  }

  const combinedDiff = combinedDiffSections.join("\n\n") + (combinedDiffSections.length ? "\n" : "");

  let savedDiffPath = null;
  if (diffPath && combinedDiff.trim()) {
    fs.writeFileSync(diffPath, combinedDiff, "utf8");
    savedDiffPath = diffPath;
  }

  const combinedStat = [stagedStat, diffStat].filter(Boolean).join("\n");
  const newlyUntracked = parsed.untracked.filter((f) => !preSet.has(f));
  const allChanged = Array.from(new Set([...parsed.modified, ...newlyUntracked]));

  let preview = combinedDiff;
  if (preview.length > previewLimit) {
    preview = `${preview.slice(0, previewLimit)}\n\n... [truncated; full diff saved to ${savedDiffPath}]`;
  }

  return {
    is_git_repo: true,
    changed_files: allChanged,
    untracked_files: parsed.untracked,
    pre_existing_dirty_files: preSnapshot.dirtyBefore || [],
    git_diff_stat: combinedStat,
    git_diff_preview: preview,
    diff_path: savedDiffPath,
  };
}
