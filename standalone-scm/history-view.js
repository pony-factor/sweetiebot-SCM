"use strict";
const vscode = acquireVsCodeApi();
const $ = id => document.getElementById(id);
const ns = "http://www.w3.org/2000/svg";
const palette = ["#6297e8", "#d29a54", "#8dbd70", "#bb8ce8", "#df7d8e", "#54bcb6", "#d3bd53", "#9b9bb9"];
let rows = [], lanes = 1, selected, loading = false, hasMore = false, matches = [], matchIndex = -1;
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
  $("copy").disabled = false;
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
window.addEventListener("message", ({ data }) => {
  if (data.type === "loading") {
    loading = data.value;
    $("refresh").disabled = $("scope").disabled = loading;
    $("more").disabled = loading || !hasMore;
    if (loading) {
      $("status").textContent = "Reading Git history…";
      $("detailStatus").textContent = "";
      $("detail").textContent = "";
      $("copy").disabled = true;
      $("detailTitle").textContent = "Select a commit";
    }
    $("prev").disabled = $("next").disabled = loading || !matches.length;
  } else if (data.type === "history") {
    const prior = selected;
    rows = data.rows;
    lanes = data.width;
    hasMore = data.hasMore;
    selected = undefined;
    $("repo").textContent = data.root;
    $("status").textContent = rows.length + " commits loaded" + (data.capped ? " (display limit reached)" : "") +
      (data.continuation ? " · ancestry continues below" : "");
    $("more").hidden = !hasMore;
    render();
    // A refresh invalidates old details; explicitly reselect after loading.
    if (prior && rows.some(row => row.sha === prior)) {
      $("status").textContent += " · select a commit to reload its details";
    }
  } else if (data.type === "detail" && data.sha === selected) {
    $("detail").textContent = data.text;
    $("detailStatus").textContent = data.truncated ? "Patch preview truncated." : "Read-only commit and first-parent diff";
  } else if (data.type === "detailError" && data.sha === selected) {
    $("detailStatus").textContent = data.text;
  } else if (data.type === "error") {
    rows = []; selected = undefined; hasMore = false; render();
    $("status").textContent = data.text;
    $("more").hidden = true;
  }
});
send("ready");
