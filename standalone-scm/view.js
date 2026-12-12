"use strict";
const vscode = acquireVsCodeApi();
const $ = id => document.getElementById(id);
let root, busy = false, files = [];
const drafts = vscode.getState()?.drafts || {};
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
}
$("repo").addEventListener("change", () => send("select", { root: $("repo").value }));
$("message").addEventListener("input", () => {
  if (root) { drafts[root] = $("message").value; save(); }
  render();
});
for (const id of ["commit", "both", "push", "refresh"]) {
  $(id).addEventListener("click", () => send(id, { message: $("message").value }));
}
window.addEventListener("message", ({ data }) => {
  if (data.type === "state") {
    if (data.root !== root) $("message").value = drafts[data.root] || "";
    root = data.root;
    files = data.files;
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
    delete drafts[data.root];
    save();
    if (root === data.root) $("message").value = "";
  } else if (data.type === "notice") {
    $("notice").textContent = data.text;
    $("notice").classList.toggle("error", !!data.error);
  }
  render();
});
render();
send("ready");
