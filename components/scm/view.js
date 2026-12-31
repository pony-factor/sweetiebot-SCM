"use strict";
const vscode = acquireVsCodeApi();
const $ = id => document.getElementById(id);
let root, branch, detached = true, busy = false, files = [], branches = [], worktrees = [], managed = false;
let grouped = false, stages, stageError, stageScope, selectedStage;
const drafts = Object.assign(Object.create(null), vscode.getState()?.drafts || {});
const draftKey = (repo, name) => JSON.stringify([repo, name]);
const save = () => vscode.setState({ drafts });
function send(type, extra = {}) { vscode.postMessage({ type, root, ...extra }); }
function renderStageGroups() {
  $("plainStaged").hidden = grouped;
  const parent = $("stageGroups");
  parent.hidden = !grouped;
  parent.replaceChildren();
  if (!grouped) return;
  if (!stages) {
    const message = document.createElement("p");
    message.textContent = stageError || "Loading staging groups…";
    parent.append(message);
    return;
  }
  const { token, entries } = stages;
  const numbers = [1, 2, 3];
  const stageEntries = new Map(numbers.map(number => [number, entries.filter(entry => entry.number === number)]));
  const scope = JSON.stringify([root, branch]);
  if (scope !== stageScope) {
    stageScope = scope;
    selectedStage = undefined;
  }
  if (!stageEntries.get(selectedStage)?.length) selectedStage = numbers.find(number => stageEntries.get(number).length);
  const controls = document.createElement("div");
  controls.className = "actions stage-commit";
  const target = document.createElement("select");
  target.setAttribute("aria-label", "Stage to commit");
  for (const number of numbers) {
    const option = document.createElement("option");
    option.value = String(number);
    const count = stageEntries.get(number).length;
    option.textContent = "Stage " + number + " (" + count + ")";
    option.disabled = !count;
    target.append(option);
  }
  target.disabled = busy || !entries.length;
  target.value = selectedStage === undefined ? "" : String(selectedStage);
  const commit = document.createElement("button");
  commit.textContent = "Commit";
  function updateCommit() {
    commit.disabled = busy || !stageEntries.get(selectedStage)?.length ||
      files.some(file => file.conflict) || !$("message").value.trim();
  }
  target.addEventListener("change", () => {
    selectedStage = Number(target.value);
    updateCommit();
  });
  commit.addEventListener("click", () =>
    send("stageCommit", { token, number: selectedStage, message: $("message").value }));
  updateCommit();
  controls.append(target, commit);
  parent.append(controls);
  for (const number of [...numbers].reverse()) {
    const title = document.createElement("h3");
    title.textContent = "Staged " + number;
    const list = document.createElement("ul");
    list.setAttribute("aria-label", title.textContent);
    const group = stageEntries.get(number);
    for (const direction of [1, -1]) {
      const target = number + direction;
      if (!group.length || target > 3) continue;
      const button = document.createElement("button");
      button.textContent = direction === 1 ? "+" : "−";
      button.title = target === 0 ? "Unstage all files in Staged 1" :
        "Move all files in Staged " + number + " to Staged " + target;
      button.setAttribute("aria-label", button.title);
      button.disabled = busy;
      button.addEventListener("click", () => target === 0
        ? send("stageUnstage", { token, number })
        : send("stageMove", { token, number, direction }));
      title.append(button);
    }
    for (const entry of group) {
      const row = document.createElement("li");
      const label = document.createElement("button");
      label.className = "stage-file";
      label.textContent = entry.paths.join(" → ");
      label.title = "Open staged diff: " + label.textContent;
      label.disabled = busy;
      label.addEventListener("click", () => send("stageDiff", { token, key: entry.key }));
      const actions = document.createElement("div");
      actions.className = "stage-actions";
      for (const [direction, name, symbol, allowed] of [
        [1, "Increase Stage", "+", entry.promote], [-1, "Decrease Stage", "−", entry.demote]
      ]) {
        const button = document.createElement("button");
        button.textContent = symbol;
        button.title = name;
        button.setAttribute("aria-label", name + " for " + label.textContent);
        button.disabled = busy || !allowed;
        button.addEventListener("click", () => send("stageMove", { token, direction, key: entry.key }));
        actions.append(button);
      }
      const unstage = document.createElement("button");
      unstage.textContent = "Unstage";
      unstage.setAttribute("aria-label", "Unstage " + label.textContent);
      unstage.disabled = busy;
      unstage.addEventListener("click", () => send("stageUnstage", { token, key: entry.key }));
      const revert = document.createElement("button");
      revert.textContent = "Revert";
      revert.setAttribute("aria-label", "Revert unstaged edits to " + label.textContent);
      revert.disabled = busy || !entry.revert || !files.some(file => file.file === entry.paths.at(-1) && file.changed);
      revert.addEventListener("click", () => send("stageRevert", { token, key: entry.key }));
      actions.append(unstage, revert);
      row.append(label, actions);
      list.append(row);
    }
    if (!group.length) {
      const empty = document.createElement("li");
      empty.textContent = "None";
      list.append(empty);
    }
    parent.append(title, list);
  }
}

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
  $("commit").hidden = $("both").hidden = grouped;
  $("commit").disabled = $("both").disabled = busy || grouped || !canCommit;
  renderStageGroups();
  $("push").disabled = busy || !root;
  $("repo").disabled = busy;
  $("message").disabled = busy || !root;
  $("refresh").disabled = busy;
  $("history").disabled = busy || !root;
  $("suggest").disabled = busy || !root || !files.some(file => file.staged) || files.some(file => file.conflict);
  $("branch").disabled = busy || !root;
  $("home").disabled = busy || !root || !managed;
  $("managedNew").disabled = busy || !root || !managed || detached || files.some(file => file.conflict);
  $("newBranch").disabled = busy || !root || !!files.length;
  $("newBranch").hidden = managed;
  $("filter").disabled = busy || !root;
  renderBranches();
  renderWorktrees();
  $("sync").disabled = busy || !root || detached || !!files.length;
  for (const id of ["publish", "findPr", "createPr"]) $(id).disabled = busy || !root || detached;

}
$("repo").addEventListener("change", () => send("select", { root: $("repo").value }));
$("message").addEventListener("input", () => {
  if (root) { drafts[draftKey(root, branch)] = $("message").value; save(); }
  render();
});
function closePicker() {
  $("branchPicker").hidden = true;
  $("branch").setAttribute("aria-expanded", "false");
  $("filter").value = "";
}
function renderBranches() {
  const list = $("branches");
  list.replaceChildren();
  const query = $("filter").value.trim().toLowerCase();
  for (const name of branches.filter(name => name.toLowerCase().includes(query))) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.className = "branch-row";
    button.textContent = name;
    const checkout = worktrees.find(tree => tree.branch === name && !tree.prunable);
    if (checkout) {
      const badge = document.createElement("span");
      badge.className = "hint";
      badge.textContent = name === branch ? "Current" : "Worktree";
      button.append(badge);
    }
    button.setAttribute("aria-current", name === branch ? "true" : "false");
    button.disabled = busy || name === branch || (!managed && (!!files.length || !!checkout));
    button.addEventListener("click", () => {
      closePicker();
      send("switch", { branch: name });
    });
    item.append(button);
    list.append(item);
  }
}
function renderWorktrees() {
  $("worktreeCount").textContent = String(worktrees.length);
  $("worktreeHint").textContent = managed ? "" : "Enable existing Sweetiebot for managed worktree actions.";
  const list = $("worktrees");
  list.replaceChildren();
  for (const tree of worktrees) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.className = "branch-row";
    const title = document.createElement("span");
    title.textContent = tree.branch || (tree.detached ? "Detached HEAD" : "Worktree");
    const detail = document.createElement("span");
    detail.className = "hint";
    const current = tree.branch === branch && !detached;
    detail.textContent = current ? "Current" : tree.prunable ? "Stale" : tree.locked ? "Locked" : "Open";
    button.title = tree.directory;
    button.append(title, detail);
    button.disabled = busy || !managed || current || tree.prunable || tree.bare || !tree.branch;
    button.addEventListener("click", () => send("openWorktree", { branch: tree.branch }));
    item.append(button);
    list.append(item);
  }
}
$("branch").addEventListener("click", () => {
  if (!$("branchPicker").hidden) return closePicker();
  $("branchPicker").hidden = false;
  $("branch").setAttribute("aria-expanded", "true");
  $("filter").focus();
  renderBranches();
});
$("filter").addEventListener("input", renderBranches);
$("filter").addEventListener("keydown", event => {
  if (event.key === "Escape") { closePicker(); $("branch").focus(); }
});
for (const id of ["commit", "both", "push", "refresh", "suggest", "newBranch", "sync", "publish", "findPr", "createPr", "home", "managedNew", "history"]) {
  $(id).addEventListener("click", () => send(id, { message: $("message").value }));
}
window.addEventListener("message", ({ data }) => {
  if (data?.type === "historyEnabled") { $("history").hidden = !data.value; return; }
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
    branches = data.branches || [];
    worktrees = data.worktrees || [];
    managed = !!data.managed;
    grouped = !!data.grouped;
    stages = data.stages;
    stageError = data.stageError;
    $("repo").replaceChildren();
    for (const repo of data.roots) {
      const option = document.createElement("option");
      option.value = repo;
      option.textContent = repo;
      $("repo").append(option);
    }
    $("repo").value = root || "";
    $("branch").textContent = root ? "⑂ " + data.branch + " ▾" : "No Git repository";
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
