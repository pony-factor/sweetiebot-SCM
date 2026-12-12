"use strict";

const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { access } = require("node:fs/promises");
const { constants } = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const execute = promisify(execFile);

function environment(source = process.env) {
  const env = { ...source, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(?:COUNT|PARAMETERS|(?:KEY|VALUE)_\d+)$/.test(key) ||
        ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE",
          "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE",
          "GIT_PREFIX"].includes(key)) delete env[key];
  }
  return env;
}

// NUL-delimited porcelain preserves spaces, tabs, and newlines in filenames.
// Renames are disabled at the command boundary: both sides remain visible.
function parseStatus(output) {
  return output.split("\0").filter(Boolean).map(record => {
    if (record.length < 4 || record[2] !== " ") throw new Error("Unexpected Git status record.");
    const index = record[0], worktree = record[1], file = record.slice(3);
    const conflict = index === "U" || worktree === "U" || ["DD", "AA"].includes(index + worktree);
    return { file, index, worktree, conflict,
      staged: !conflict && ![" ", "?", "!"].includes(index),
      changed: !conflict && ![" ", "!"].includes(worktree) };
  });
}

function literal(file) {
  if (typeof file !== "string" || !file || file.includes("\0") ||
      path.isAbsolute(file) || file.split("/").some(part => part === ".." || part === ".git")) {
    throw new Error("Invalid repository path.");
  }
  return ":(literal)" + file;
}

function createGit({ run = execute, wrapper = process.env.SCM_TOOLKIT_AI_WRAPPER_PATH ||
    path.join(os.homedir(), ".local", "bin", "scm-toolkit-git"),
    checkWrapper = file => access(file, constants.X_OK) } = {}) {
  async function call(root, args, write = false) {
    const executable = write ? wrapper : (process.env.SCM_TOOLKIT_REAL_GIT || "git");
    if (write) {
      if (!path.isAbsolute(executable)) throw new Error("Sweetiebot Git wrapper must be an absolute path.");
      try { await checkWrapper(executable); }
      catch { throw new Error("Sweetiebot Git wrapper is unavailable; install or repair it before changing a repository."); }
    }
    const { stdout } = await run(executable, args, {
      cwd: root, env: environment(), timeout: write ? 540000 : 15000, maxBuffer: 8 * 1024 * 1024
    });
    return stdout;
  }
  async function rootAt(folder) {
    try {
      return (await call(folder, ["rev-parse", "--show-toplevel"])).replace(/\r?\n$/, "");
    } catch (error) {
      if (error.code === 128 && /not a git repository|must be run in a work tree/.test(error.stderr || "")) return null;
      throw error;
    }
  }
  async function status(root) {
    const [raw, branch] = await Promise.all([
      call(root, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]),
      call(root, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(async error => {
        if (error.code !== 128) throw error;
        return call(root, ["symbolic-ref", "--short", "HEAD"]);
      })
    ]);
    return { branch: branch.trim(), files: parseStatus(raw) };
  }
  async function change(root, action, file) {
    const current = (await status(root)).files.find(item => item.file === file);
    if (!current || current.conflict) throw new Error("File status changed or is conflicted; refresh before acting.");
    const spec = literal(file);
    if (action === "stage" && current.changed) return call(root, ["add", "--", spec], true);
    if (action === "unstage" && current.staged) {
      let unborn = false;
      try { await call(root, ["rev-parse", "--verify", "HEAD"]); }
      catch (error) { if (error.code !== 128) throw error; unborn = true; }
      return call(root, unborn ? ["rm", "--cached", "-f", "--", spec] :
        ["restore", "--staged", "--", spec], true);
    }
    throw new Error("File is no longer eligible for this action.");
  }
  async function commit(root, message) {
    if (typeof message !== "string" || !message.trim() || message.includes("\0")) throw new Error("Enter a commit message.");
    const { files } = await status(root);
    if (files.some(file => file.conflict) || !files.some(file => file.staged)) {
      throw new Error("Stage changes and resolve conflicts before committing.");
    }
    return call(root, ["commit", "-m", message], true);
  }
  async function push(root) {
    // Use the installed wrapper so publication cannot bypass its protection or
    // pending commit coordination. Never force-push or silently set upstream.
    await call(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
    return call(root, ["push"], true);
  }
  return { rootAt, status, change, commit, push };
}
module.exports = { environment, parseStatus, literal, createGit };
