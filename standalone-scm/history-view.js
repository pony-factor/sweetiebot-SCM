"use strict";
const vscode = acquireVsCodeApi();
const $ = id => document.getElementById(id);
const ns = "http://www.w3.org/2000/svg";
const palette = ["#6297e8", "#d29a54", "#8dbd70", "#bb8ce8", "#df7d8e", "#54bcb6", "#d3bd53", "#9b9bb9"];
let rows = [], lanes = 1, selected, loading = false, hasMore = false, matches = [], matchIndex = -1;
let restoreSelection, selectedParent;
function send(type, data = {}) { vscode.postMessage({ type, ...data }); }
function element(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function svgNode(tag, attrs) {
  const node = document.createElementNS(ns, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}
function draw(row) {
  const step = 14, x = lane => 8 + step * lane, width = 16 + step * Math.max(0, lanes - 1);
  const svg = svgNode("svg", { width, height: 30, viewBox: "0 0 " + width + " 30", "aria-hidden": "true" });
  for (const edge of row.edges) {
    const start = edge.kind === "parent" ? 15 : 0;
    const a = x(edge.from), b = x(edge.to);
    svg.append(svgNode("path", { d: "M " + a + " " + start + " C " + a + " 17 " + b + " 18 " + b + " 30",
      fill: "none", stroke: palette[edge.color], "stroke-width": 1.8 }));
  }
  if (row.incoming) svg.append(svgNode("path", { d: "M " + x(row.lane) + " 0 V 15",
    stroke: palette[row.color], "stroke-width": 1.8 }));
  svg.append(svgNode("circle", { cx: x(row.lane), cy: 15, r: row.parents.length > 1 ? 4.5 : 3.5,
    fill: palette[row.color], stroke: "var(--vscode-editor-background)", "stroke-width": 1 }));
  return svg;
}
function select(sha) {
  const row = rows.find(item => item.sha === sha);
  if (!row || loading) return;
  selected = sha;
  for (const node of $("graph").children) node.setAttribute("aria-selected", String(node.dataset.sha === sha));
  $("detailTitle").textContent = row.subject || "(no subject)";
  $("detail").textContent = "";
  $("detailStatus").textContent = "Loading commit…";
  $("copy").disabled = $("copySubject").disabled = false;
  $("parent").replaceChildren();
  const parents = row.parents.length ? row.parents : [null];
  for (const [index, parent] of parents.entries()) {
    const option = element("option", parent ? (index + 1) + ": " + parent.slice(0, 12) : "Empty tree");
    option.value = parent || "";
    $("parent").append(option);
  }
  selectedParent = parents[0];
  $("parent").disabled = parents.length < 2;
  $("files").replaceChildren();
  send("select", { sha });
}
function render() {
  $("graph").replaceChildren();
  $("graph").setAttribute("role", "listbox");
  $("graph").setAttribute("aria-label", "Commits in topological order");
  const fragment = document.createDocumentFragment();
  for (const row of rows) {
    const button = element("button", undefined, "commit-row");
    button.dataset.sha = row.sha;
    button.setAttribute("role", "option");
    button.setAttribute("aria-selected", String(selected === row.sha));
    button.title = row.sha + "\n" + row.subject;
    const subject = element("span", row.subject || "(no subject)", "subject");
    const refs = element("span", undefined, "refs");
    if (row.refs) refs.append(element("span", row.refs, "ref"));
    const author = element("span", row.author, "author");
    const date = element("time", row.date.slice(0, 10), "date");
    date.dateTime = row.date;
    date.title = row.date;
    button.append(draw(row), element("span", row.sha.slice(0, 8), "sha"), subject, refs, author, date);
    button.addEventListener("click", () => select(row.sha));
    button.addEventListener("keydown", event => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const next = event.key === "ArrowDown" ? button.nextElementSibling : button.previousElementSibling;
        next?.focus();
      }
    });
    fragment.append(button);
  }
  $("graph").append(fragment);
  search();
}
function search() {
  const needle = $("search").value.trim().toLowerCase();
  matches = needle ? rows.filter(row => [row.sha, row.subject, row.author, row.refs].some(value => value.toLowerCase().includes(needle))) : [];
  const set = new Set(matches.map(row => row.sha));
  for (const node of $("graph").children) node.classList.toggle("match", set.has(node.dataset.sha));
  matchIndex = -1;
  $("matches").textContent = needle ? matches.length + " matches" : "";
  $("prev").disabled = $("next").disabled = !matches.length || loading;
}
function navigate(step) {
  if (!matches.length || loading) return;
  matchIndex = matchIndex < 0 ? (step > 0 ? 0 : matches.length - 1) : (matchIndex + step + matches.length) % matches.length;
  const sha = matches[matchIndex].sha;
  const node = [...$("graph").children].find(item => item.dataset.sha === sha);
  node?.scrollIntoView({ block: "nearest" });
  select(sha);
  $("matches").textContent = (matchIndex + 1) + " / " + matches.length;
}
$("search").addEventListener("input", search);
$("search").addEventListener("keydown", event => { if (event.key === "Enter") navigate(event.shiftKey ? -1 : 1); });
$("prev").addEventListener("click", () => navigate(-1));
$("next").addEventListener("click", () => navigate(1));
$("refresh").addEventListener("click", () => send("refresh"));
$("detach").addEventListener("click", () => send("detach"));
$("scope").addEventListener("change", () => send("scope", { scope: $("scope").value }));
$("more").addEventListener("click", () => send("more"));
$("copy").addEventListener("click", () => { if (selected) send("copy", { sha: selected }); });
$("copySubject").addEventListener("click", () => { if (selected) send("copySubject", { sha: selected }); });
$("audit").addEventListener("click", () => send("audit"));
$("parent").addEventListener("change", () => {
  if (!selected || loading) return;
  selectedParent = $("parent").value || null;
  $("files").replaceChildren();
  $("detailStatus").textContent = "Loading comparison…";
  send("parent", { sha: selected, parent: selectedParent });
});
window.addEventListener("message", ({ data }) => {
  if (data.type === "loading") {
    loading = data.value;
    $("refresh").disabled = $("scope").disabled = loading;
    $("more").disabled = loading || !hasMore;
    if (loading) {
      $("status").textContent = "Reading Git history…";
      $("detailStatus").textContent = "";
      $("detail").textContent = "";
      $("copy").disabled = $("copySubject").disabled = $("parent").disabled = true;
      $("files").replaceChildren();
      restoreSelection = selected;
      $("detailTitle").textContent = "Select a commit";
    }
    $("prev").disabled = $("next").disabled = loading || !matches.length;
    if (!loading && restoreSelection) {
      const sha = restoreSelection;
      restoreSelection = undefined;
      if (rows.some(row => row.sha === sha)) select(sha);
    }
  } else if (data.type === "history") {
    rows = data.rows;
    lanes = data.width;
    hasMore = data.hasMore;
    selected = undefined;
    $("repo").textContent = data.root;
    $("status").textContent = rows.length + " commits loaded" + (data.capped ? " (display limit reached)" : "") +
      (data.continuation ? " · ancestry continues below" : "");
    $("more").hidden = !hasMore;
    render();
    if (!rows.length) $("status").textContent = "No commits in this history scope.";
  } else if (data.type === "files" && data.sha === selected && data.parent === selectedParent) {
    $("files").replaceChildren();
    for (const file of data.files) {
      const button = element("button", undefined, "changed-file");
      button.append(element("span", file.status, "file-status"), element("span", file.file));
      button.title = "Open historical diff: " + file.file;
      button.addEventListener("click", () => send("diff", { sha: data.sha, parent: data.parent, file: file.file }));
      $("files").append(button);
    }
    if (!data.files.length) $("files").append(element("p", "No changed files."));
  } else if (data.type === "detail" && data.sha === selected) {
    $("detail").textContent = data.text;
    $("detailStatus").textContent = data.truncated ? "Patch preview truncated." : "Commit metadata and first-parent patch (file list follows selected parent).";
  } else if (data.type === "detailError" && data.sha === selected) {
    $("detailStatus").textContent = data.text;
  } else if (data.type === "error") {
    rows = []; selected = undefined; restoreSelection = undefined; hasMore = false; render();
    $("status").textContent = data.text;
    $("more").hidden = true;
  }
});
send("ready");
