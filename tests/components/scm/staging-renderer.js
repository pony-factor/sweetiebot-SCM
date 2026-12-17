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
  let receive;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../../../components/scm/view.js"), "utf8"), {
    document: { createElement: element, getElementById: byId },
    window: { addEventListener(_name, listener) { receive = data => listener({ data }); } },
    acquireVsCodeApi: () => ({ postMessage: value => messages.push(value), getState() {}, setState() {} })
  });
  const root = "/repo";
  const state = { type: "state", roots: [root], root, branch: "work", detached: false,
    files: [{ file: "one", staged: true }], grouped: true,
    stages: { token: "snapshot", entries: [
      { key: "one", paths: ["one"], number: 1, promote: true, demote: false },
      { key: "old\0new", paths: ["old", "new"], number: 2, promote: true, demote: true },
      { key: "three", paths: ["three"], number: 3, promote: false, demote: true }
    ] }
  };
  receive(state);
  assert.equal(byId("plainStaged").hidden, true);
  assert.equal(byId("commit").hidden, true);
  assert.equal(byId("both").disabled, true);
  assert.equal(byId("push").disabled, false);
  const group = byId("stageGroups");
  assert.deepEqual([group.children[0], group.children[3], group.children[6]].map(el => el.textContent),
    ["Staged Changes 1", "Staged Changes 2", "Staged Changes 3"]);
  const controls = i => group.children[i].children[0].children[1].children;
  assert.equal(controls(1)[0].attributes["aria-label"], "Increase Stage for one");
  assert.equal(controls(1)[1].disabled, true);
  assert.equal(controls(4)[2].disabled, true);
  assert.equal(controls(7)[0].disabled, true);
  controls(1)[0].click();
  assert.deepEqual({ ...messages.at(-1) }, { type: "stageMove", root, token: "snapshot", direction: 1, key: "one" });
  assert.equal(group.children[5].disabled, true);
  byId("message").value = "scope";
  byId("message").events.input();
  group.children[5].click();
  assert.deepEqual({ ...messages.at(-1) }, { type: "stageCommit", root, token: "snapshot", number: 2, message: "scope" });
  receive({ ...state, stages: undefined });
  assert.equal(byId("both").disabled, true);
  receive({ ...state, grouped: false });
  assert.equal(group.hidden, true);
  assert.equal(byId("plainStaged").hidden, false);
  assert.equal(byId("both").disabled, false);
});
