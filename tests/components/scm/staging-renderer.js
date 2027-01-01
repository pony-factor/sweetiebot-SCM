"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

test("standalone renders three stages and sends only scoped stage actions", () => {
  function element() {
    return {
      textContent: "", value: "", children: [], attributes: {}, events: {}, disabled: false,
      classList: { toggle() {} },
      setAttribute(key, value) { this.attributes[key] = value; },
      replaceChildren() { this.children.length = 0; },
      append(...children) { this.children.push(...children); },
      addEventListener(name, callback) { this.events[name] = callback; },
      click() { if (!this.disabled) this.events.click?.(); }
    };
  }
  const ids = new Map();
  const byId = id => {
    if (!ids.has(id)) ids.set(id, element());
    return ids.get(id);
  };
  const messages = [];
  let receive, persisted;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../../../components/scm/view.js"), "utf8"), {
    document: { createElement: element, getElementById: byId },
    window: { addEventListener(_name, listener) { receive = data => listener({ data }); } },
    acquireVsCodeApi: () => ({
      postMessage: value => messages.push(value),
      getState: () => ({ drafts: { '["/repo","work"]': "Saved work draft", "/repo": "Unscoped old draft" } }),
      setState(value) { persisted = JSON.parse(JSON.stringify(value)); }
    })
  });
  const root = "/repo";
  const state = { type: "state", roots: [root], root, branch: "work", detached: false,
    files: [{ file: "one", staged: true, changed: true }], grouped: true,
    stages: { token: "snapshot", entries: [
      { key: "one", paths: ["one"], number: 1, promote: true, demote: false, revert: true },
      { key: "old\0new", paths: ["old", "new"], number: 2, promote: true, demote: true },
      { key: "three", paths: ["three"], number: 3, promote: false, demote: true }
    ] }
  };
  receive(state);
  assert.equal(byId("message").value, "Saved work draft");
  receive({ ...state, branch: "main" });
  assert.equal(byId("message").value, "", "Do not import legacy unscoped drafts into main");
  receive(state);
  assert.equal(byId("message").value, "Saved work draft");
  byId("message").value = "";
  byId("message").events.input();
  assert.equal(byId("plainStaged").hidden, true);
  assert.equal(byId("commit").hidden, true);
  assert.equal(byId("both").disabled, true);
  assert.equal(byId("push").disabled, false);
  const group = byId("stageGroups");
  assert.deepEqual([group.children[1], group.children[3], group.children[5]].map(el => el.textContent),
    ["Staged 3", "Staged 2", "Staged 1"]);
  const controls = i => group.children[i].children[0].children[1].children;
  assert.deepEqual(group.children[1].children.map(button => button.textContent), ["−"]);
  const back = group.children[3].children[1];
  assert.equal(back.textContent, "−");
  back.click();
  assert.deepEqual({ ...messages.at(-1) }, { type: "stageMove", root, token: "snapshot", direction: -1, number: 2 });
  const advance = group.children[5].children[0];
  const unstage = group.children[5].children[1];
  assert.equal(unstage.textContent, "−");
  unstage.click();
  assert.deepEqual({ ...messages.at(-1) }, { type: "stageUnstage", root, token: "snapshot", number: 1 });
  assert.equal(advance.textContent, "+");
  advance.click();
  assert.deepEqual({ ...messages.at(-1) }, { type: "stageMove", root, token: "snapshot", direction: 1, number: 1 });
  assert.equal(controls(6)[0].attributes["aria-label"], "Increase Stage for one");
  assert.deepEqual(controls(6).map(button => button.textContent), ["+", "−"]);
  assert.deepEqual(controls(4).map(button => button.textContent), ["+", "−"]);
  assert.deepEqual(controls(2).map(button => button.textContent), ["−"]);
  group.children[6].children[0].children[0].click();
  assert.deepEqual({ ...messages.at(-1) }, { type: "stageDiff", root, token: "snapshot", key: "one" });
  controls(6)[0].click();
  assert.deepEqual({ ...messages.at(-1) }, { type: "stageMove", root, token: "snapshot", direction: 1, key: "one" });
  controls(6)[1].click();
  assert.deepEqual({ ...messages.at(-1) }, { type: "stageUnstage", root, token: "snapshot", key: "one" });
  controls(4)[1].click();
  assert.deepEqual({ ...messages.at(-1) }, { type: "stageMove", root, token: "snapshot", direction: -1, key: "old\0new" });
  controls(2)[0].click();
  assert.deepEqual({ ...messages.at(-1) }, { type: "stageMove", root, token: "snapshot", direction: -1, key: "three" });
  const commitControls = () => group.children[0].children;
  assert.equal(commitControls()[0].attributes["aria-label"], "Stage to commit");
  assert.equal(commitControls()[0].value, "1");
  assert.equal(commitControls()[1].disabled, true);
  byId("message").value = "scope";
  byId("message").events.input();
  commitControls()[0].value = "2";
  commitControls()[0].events.change();
  commitControls()[1].click();
  assert.deepEqual({ ...messages.at(-1) }, { type: "stageCommit", root, token: "snapshot", number: 2, message: "scope" });
  receive({ ...state, stages: { ...state.stages, entries: state.stages.entries.filter(entry => entry.number !== 2) } });
  assert.equal(commitControls()[0].value, "1");
  assert.equal(commitControls()[0].children[1].disabled, true);
  assert.equal(commitControls()[1].disabled, false);
  receive({ ...state, branch: "new" });
  assert.equal(byId("message").value, "", "Another branch starts with its own empty draft");
  assert.equal(commitControls()[0].value, "1");
  receive(state);
  assert.equal(byId("message").value, "scope");
  assert.equal(persisted.drafts['["/repo","work"]'], "scope");
  receive({ ...state, branch: "new" });
  receive({ ...state, stages: undefined });
  assert.equal(byId("both").disabled, true);
  receive({ ...state, grouped: false });
  assert.equal(group.hidden, true);
  assert.equal(byId("plainStaged").hidden, false);
  assert.equal(byId("both").disabled, false);
});
