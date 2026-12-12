"use strict";
const vscode = acquireVsCodeApi();
const $ = id => document.getElementById(id);
let root, branch, detached = true, busy = false, files = [];
const drafts = Object.assign(Object.create(null), vscode.getState()?.drafts || {});
const draftKey = (repo, name) => JSON.stringify([repo, name]);
const save = () => vscode.setState({ drafts });
function send(type, extra = {}) { vscode.postMessage({ type, root, ...extra }); }
function render() {
  for (const [id, predicate, action] of [
    ["staged", file => file.staged, "unstage"],
    ["changed", file => file.changed, "stage"],
    ["conflicts", file => file.conflict, null]
  ]) {
    const list = $(id);
    list.replaceChildren();
    for (const file of files.filter(predicate)) {
      const row = document.createElement("li");
      const label = document.createElement("span");
      label.textContent = file.file;
      label.title = file.file;
      row.append(label);
      if (action) {
        const button = document.createElement("button");
        button.textContent = action === "stage" ? "+" : "−";
        button.setAttribute("aria-label", action + " " + file.file);
        button.disabled = busy;
        button.addEventListener("click", () => send(action, { file: file.file }));
        row.append(button);
      }
      list.append(row);
    }
    if (!list.children.length) {
      const empty = document.createElement("li");
      empty.textContent = "None";
      list.append(empty);
    }
  }
  const canCommit = !!root && files.some(file => file.staged) && !files.some(file => file.conflict) && !!$("message").value.trim();
  $("commit").disabled = $("both").disabled = busy || !canCommit;
  $("push").disabled = busy || !root;
  $("repo").disabled = busy;
  $("message").disabled = busy || !root;
  $("refresh").disabled = busy;
  $("suggest").disabled = busy || !root || !files.some(file => file.staged) || files.some(file => file.conflict);
  $("switch").disabled = busy || !root || !!files.length || !$("branches").value || $("branches").value === branch;
  $("newBranch").disabled = busy || !root || !!files.length;
  $("sync").disabled = busy || !root || detached || !!files.length;
  for (const id of ["publish", "findPr", "createPr"]) $(id).disabled = busy || !root || detached;
  $("branches").disabled = busy || !root;
}
$("repo").addEventListener("change", () => send("select", { root: $("repo").value }));
$("message").addEventListener("input", () => {
  if (root) { drafts[draftKey(root, branch)] = $("message").value; save(); }
  render();
});
$("branches").addEventListener("change", render);
$("switch").addEventListener("click", () => send("switch", { branch: $("branches").value }));
for (const id of ["commit", "both", "push", "refresh", "suggest", "newBranch", "sync", "publish", "findPr", "createPr"]) {
  $(id).addEventListener("click", () => send(id, { message: $("message").value }));
}
window.addEventListener("message", ({ data }) => {
  if (data.type === "state") {
    if (data.root !== root || data.branch !== branch) {
      $("message").value = drafts[draftKey(data.root, data.branch)] || drafts[data.root] || "";
      if (data.root && Object.hasOwn(drafts, data.root)) {
        drafts[draftKey(data.root, data.branch)] = $("message").value;
        delete drafts[data.root];
        save();
      }
      $("prStatus").textContent = "";
    }
    root = data.root;
    branch = data.branch;
    detached = data.detached;
    files = data.files;
    const selectedBranch = $("branches").value;
    $("branches").replaceChildren();
    for (const name of data.branches || []) {
      const option = document.createElement("option");
      option.value = option.textContent = name;
      $("branches").append(option);
    }
    $("branches").value = (data.branches || []).includes(selectedBranch) ? selectedBranch : branch;
    $("repo").replaceChildren();
    for (const repo of data.roots) {
      const option = document.createElement("option");
      option.value = repo;
      option.textContent = repo;
      $("repo").append(option);
    }
    $("repo").value = root || "";
    $("branch").textContent = root ? data.branch : "No Git repository in this workspace.";
  } else if (data.type === "busy") busy = data.value;
  else if (data.type === "committed") {
    delete drafts[draftKey(data.root, data.branch)];
    save();
    if (root === data.root && branch === data.branch) $("message").value = "";
  } else if (data.type === "suggested" && root === data.root && branch === data.branch) {
    $("message").value = data.draft;
    drafts[draftKey(root, branch)] = data.draft;
    save();
  } else if (data.type === "prStatus" && root === data.root) {
    $("prStatus").textContent = data.text;
  } else if (data.type === "notice") {
    $("notice").textContent = data.text;
    $("notice").classList.toggle("error", !!data.error);
  }
  render();
});
render();
send("ready");
