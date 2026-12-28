"use strict";

const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { environment } = require("./git");
const execute = promisify(execFile);
const PAGE = 100;
const MAX = 5000;
const MAX_BLOB = 1024 * 1024;
const oid = value => typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);

function parseLog(raw) {
  const fields = String(raw).split("\0");
  if (fields.at(-1) === "") fields.pop();
  if (fields.length % 6) throw new Error("Unexpected Git history format.");
  const commits = [];
  for (let i = 0; i < fields.length; i += 6) {
    const [sha, parentText, author, date, refs, subject] = fields.slice(i, i + 6);
    const parents = parentText ? parentText.split(" ") : [];
    if (!oid(sha) || !parents.every(oid)) throw new Error("Unexpected commit identifier.");
    commits.push({ sha, parents, author, date, refs, subject });
  }
  return commits;
}

// Each lane holds the next ancestor on that path. At a merge, the first
// parent continues the lane; other parents join existing lanes or open new
// ones. Unloaded ancestors remain as lines at the bottom, not false roots.
function layout(commits) {
  let lanes = [], serial = 0, width = 1;
  const rows = [];
  for (const commit of commits) {
    let lane = lanes.findIndex(item => item.sha === commit.sha);
    const incoming = lane !== -1;
    if (!incoming) {
      lane = lanes.length;
      lanes.push({ sha: commit.sha, color: serial++ % 8 });
    }
    const before = lanes.slice();
    const color = before[lane].color;
    const after = before.filter((_, i) => i !== lane);
    for (const [i, parent] of [...new Set(commit.parents)].entries()) {
      if (after.some(item => item.sha === parent)) continue;
      after.splice(Math.min(lane + i, after.length), 0,
        { sha: parent, color: i === 0 ? color : serial++ % 8 });
    }
    const edges = [];
    before.forEach((item, i) => {
      if (i !== lane) edges.push({ from: i, to: after.findIndex(next => next.sha === item.sha), color: item.color, kind: "carry" });
    });
    for (const parent of new Set(commit.parents)) {
      const to = after.findIndex(item => item.sha === parent);
      edges.push({ from: lane, to, color: after[to].color, kind: "parent" });
    }
    width = Math.max(width, before.length, after.length);
    rows.push({ ...commit, lane, color, incoming, edges });
    lanes = after;
  }
  return { rows, width, continuation: lanes.length };
}
function parseFiles(raw) {
  const fields = String(raw).split("\0");
  if (fields.at(-1) === "") fields.pop();
  if (fields.length % 2) throw new Error("Unexpected changed-file format.");
  const files = [];
  for (let i = 0; i < fields.length; i += 2) {
    const [status, file] = fields.slice(i, i + 2);
    if (!/^[ADMT]$/.test(status) || !file) throw new Error("Unexpected changed-file record.");
    files.push({ status, file });
  }
  return files;
}
function createHistory({ run = execute } = {}) {
  async function read(root, args, encoding = "utf8") {
    const { stdout } = await run(process.env.SCM_TOOLKIT_REAL_GIT || "git",
      ["--no-pager", "--no-replace-objects", ...args], {
        windowsHide: true,
        cwd: root, env: { ...environment(), GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" },
        timeout: 20000, maxBuffer: 8 * 1024 * 1024, encoding
      });
    return encoding === "buffer" ? stdout : String(stdout);
  }
  async function list(root, count = PAGE, scope = "all") {
    if (!Number.isInteger(count) || count < 1 || count > MAX ||
        !["all", "current"].includes(scope)) throw new Error("Invalid history range.");
    const args = ["log", "--topo-order", "--no-color", "--decorate=short", "-z",
      "--format=%H%x00%P%x00%an%x00%aI%x00%D%x00%s", "--max-count=" + (count + 1)];
    if (scope === "all") args.push("--all");
    else {
      try { await read(root, ["rev-parse", "--verify", "--quiet", "HEAD"]); }
      catch (error) {
        if (error.code === 1) return { ...layout([]), hasMore: false, count, capped: false };
        throw error;
      }
      args.push("HEAD");
    }
    const records = parseLog(await read(root, [...args, "--"]));
    const more = records.length > count;
    return { ...layout(records.slice(0, count)), hasMore: more && count < MAX,
      capped: more && count === MAX, count };
  }
  async function details(root, sha) {
    if (!oid(sha)) throw new Error("Invalid commit identifier.");
    const output = await read(root, ["show", "--no-color", "--no-ext-diff", "--no-textconv",
      "--format=fuller", "--stat", "--patch", "--first-parent", "--diff-merges=first-parent", sha, "--"]);
    const limit = 250000;
    return { text: output.slice(0, limit), truncated: output.length > limit };
  }
  async function changedFiles(root, sha, parent) {
    if (!oid(sha) || (parent !== null && !oid(parent))) throw new Error("Invalid commit comparison.");
    const common = ["--no-commit-id", "--name-status", "-r", "-z", "--no-renames", "--no-ext-diff", "--no-textconv"];
    const args = parent === null ? ["diff-tree", "--root", ...common, sha, "--"] :
      ["diff-tree", ...common, parent, sha, "--"];
    return parseFiles(await read(root, args));
  }
  async function blob(root, sha, file) {
    if (!oid(sha) || typeof file !== "string" || !file || file.includes("\0"))
      throw new Error("Invalid historical file.");
    // Resolve exactly the tree entry, not a user-supplied revision expression.
    const raw = await read(root, ["--literal-pathspecs", "ls-tree", "-z", "--full-tree", sha, "--", file]);
    const entry = raw.split("\0").filter(Boolean).find(line => line.slice(line.indexOf("\t") + 1) === file);
    if (!entry) return "";
    const match = /^([0-7]+) blob ([a-f0-9]{40,64})\t/.exec(entry);
    if (!match || !oid(match[2]) || !["100644", "100755"].includes(match[1]))
      throw new Error("Only regular historical files support text diff.");
    const size = Number((await read(root, ["cat-file", "-s", match[2]])).trim());
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_BLOB) throw new Error("Historical file exceeds the 1 MiB text diff limit.");
    const data = await read(root, ["cat-file", "blob", match[2]], "buffer");
    if (data.length !== size || data.includes(0)) throw new Error("Binary or incomplete historical file.");
    try { return new TextDecoder("utf-8", { fatal: true }).decode(data); }
    catch { throw new Error("Historical file is not valid UTF-8."); }
  }
  async function fileDiff(root, sha, parent, file) {
    const files = await changedFiles(root, sha, parent);
    const match = files.find(item => item.file === file);
    if (!match) throw new Error("File is not part of this comparison.");
    const [before, after] = await Promise.all([
      parent === null || match.status === "A" ? "" : blob(root, parent, file),
      match.status === "D" ? "" : blob(root, sha, file)
    ]);
    return { before, after };
  }
  return { list, details, changedFiles, fileDiff };
}
module.exports = { PAGE, MAX, parseLog, parseFiles, layout, createHistory };
