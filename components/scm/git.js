"use strict";

const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { access } = require("node:fs/promises");
const { constants } = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const execute = promisify(execFile);
const { parseWorktrees } = require("./worktrees");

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
  const python = process.env.SWEETIEBOT_PYTHON || (process.platform === "win32" ? "python" : "python3");
  async function call(root, args, write = false) {
    const executable = write ? wrapper : (process.env.SCM_TOOLKIT_REAL_GIT || "git");
    if (write) {
      if (!path.isAbsolute(executable)) throw new Error("Sweetiebot Git wrapper must be an absolute path.");
      try { await checkWrapper(executable); }
      catch { throw new Error("Sweetiebot Git wrapper is unavailable; install or repair it before changing a repository."); }
    }
    const usePython = write && process.platform === "win32";
    const { stdout } = await run(usePython ? python : executable, usePython ? ["-X", "utf8", executable, ...args] : args, {
      windowsHide: true,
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
    const named = await call(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(error => {
      if (error.code !== 1) throw error;
      return "";
    });
    return { branch: named.trim() || branch.trim(), detached: !named.trim(), files: parseStatus(raw) };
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
  async function branches(root) {
    return (await call(root, ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"]))
      .split(/\r?\n/).filter(Boolean);
  }
  async function checkBranch(root, name) {
    if (typeof name !== "string" || !name || name.startsWith("-") || name.includes("@{") ||
        /[\x00-\x20\x7f]/.test(name) ||
        (await call(root, ["check-ref-format", "--branch", name])).trim() !== name) {
      throw new Error("Invalid branch name.");
    }
    return name;
  }
  async function requireClean(root) {
    if ((await status(root)).files.length) throw new Error("Commit or stash changes before switching or syncing branches.");
  }
  async function switchBranch(root, name, create = false) {
    await checkBranch(root, name);
    const exists = (await branches(root)).includes(name);
    if (exists === create) throw new Error(create ? "Branch already exists." : "Local branch no longer exists.");
    await requireClean(root);
    return call(root, create ? ["switch", "-c", name] : ["switch", "--no-guess", name], true);
  }
  async function sync(root) {
    await requireClean(root);
    const state = await status(root);
    if (state.detached) throw new Error("Select a named branch before syncing.");
    await call(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
    return call(root, ["pull", "--ff-only", "--no-rebase", "--no-autostash"], true);
  }
  async function remotes(root) {
    return (await call(root, ["remote"])).split(/\r?\n/).filter(Boolean);
  }
  async function currentBranch(root) {
    const state = await status(root);
    if (state.detached) throw new Error("Select a named branch first.");
    return checkBranch(root, state.branch);
  }
  async function publish(root, remote) {
    if (typeof remote !== "string" || remote.startsWith("-") || !(await remotes(root)).includes(remote))
      throw new Error("Select an existing Git remote.");
    const branch = await currentBranch(root);
    return call(root, ["push", "--set-upstream", remote, "refs/heads/" + branch + ":refs/heads/" + branch], true);
  }
  async function remoteInfo(root, remote) {
    if (typeof remote !== "string" || remote.startsWith("-") || !(await remotes(root)).includes(remote))
      throw new Error("Select an existing Git remote.");
    const [fetch, push] = await Promise.all([
      call(root, ["remote", "get-url", remote]), call(root, ["remote", "get-url", "--push", remote])
    ]);
    return { fetch: fetch.trim(), push: push.trim() };
  }
  async function publishedHead(root, remote, branch) {
    await checkBranch(root, branch);
    await remoteInfo(root, remote);
    const ref = "refs/heads/" + branch;
    const raw = await call(root, ["ls-remote", "--heads", remote, ref]);
    const match = raw.split(/\r?\n/).map(line => line.split("\t")).find(row => row[1] === ref);
    if (!match || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(match[0])) throw new Error("Publish the branch before creating a PR.");
    return match[0];
  }
  async function head(root) {
    return (await call(root, ["rev-parse", "--verify", "HEAD"])).trim();
  }
  async function snapshot(root) {
    const [index, ref, tip] = await Promise.all([
      call(root, ["ls-files", "--stage", "-z"]),
      call(root, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => ""),
      head(root).catch(() => "")
    ]);
    return JSON.stringify([index, ref, tip]);
  }
  async function suggest(root) {
    const state = await status(root);
    if (state.files.some(file => file.conflict) || !state.files.some(file => file.staged))
      throw new Error("Stage changes and resolve conflicts before generating a title.");
    if (!path.isAbsolute(wrapper)) throw new Error("Sweetiebot Git wrapper must be an absolute path.");
    try { await checkWrapper(wrapper); }
    catch { throw new Error("Install or repair the Sweetiebot Git wrapper before generating a title."); }
    const before = await snapshot(root);
    const args = [path.join(__dirname, "generate-title.py"), wrapper];
    if (process.platform === "win32") args.unshift("-X", "utf8");
    const result = await run(python, args, {
      windowsHide: true,
      cwd: root, env: environment(), timeout: 540000, maxBuffer: 1024 * 1024
    });
    if (await snapshot(root) !== before) throw new Error("Staged changes or branch changed during generation. Try again.");
    const data = JSON.parse(result.stdout);
    if (typeof data.title !== "string" || !data.title.trim() || /[\r\n\x00]/.test(data.title) ||
        typeof data.description !== "string" || data.description.includes("\0")) throw new Error("Invalid generated commit message.");
    return [data.title, data.description].filter(Boolean).join("\n\n");
  }
  async function worktrees(root) {
    return parseWorktrees(await call(root, ["worktree", "list", "--porcelain", "-z"]));
  }
  return { rootAt, status, change, commit, push, branches, switchBranch, sync, remotes, currentBranch, worktrees,
    publish, remoteInfo, publishedHead, head, suggest, checkBranch };
}
module.exports = { environment, parseStatus, literal, createGit };
