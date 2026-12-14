"use strict";

const assert = require("node:assert/strict");
const { createComposerState } = require("../../extension/agents/composer");
const { createConversationRenderer } = require("../../extension/agents/view");
const { renderConversationMarkdown } = require("../../extension/agents/markdown");

const composer = createComposerState();
const tab = { messages: [{ role: "You", text: "Earlier" }, { role: "You", text: "Skip [Attachment: file]" }, { role: "Assistant", text: "Reply" }] };
assert.deepEqual(composer.promptHistory(tab), ["Earlier"]);
composer.drafts.set("claude", "Claude draft");
composer.drafts.set("codex", "Codex draft");
assert.equal(composer.recall("claude", tab, "Claude draft", -1), "Earlier");
assert.equal(composer.drafts.get("codex"), "Codex draft");
assert.equal(composer.recall("claude", tab, "Earlier", 1), "Claude draft");
assert.equal(composer.accept("claude", "Earlier"), false);
assert.equal(composer.accept("claude", "Claude draft"), true);
assert.equal(composer.drafts.get("codex"), "Codex draft");
assert.equal(composer.drafts.get("claude"), "");

class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.attributes = {}; this.dataset = {}; this.textContent = ""; this.value = ""; this.scrollTop = 0; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(key, value) { this.attributes[key] = value; }
}
const elements = { filter: new Element("input"), tabs: new Element("div") };
const document = { createElement: tag => new Element(tag), getElementById: id => elements[id] };
const renderer = createConversationRenderer(document, renderConversationMarkdown);
const selected = [];
renderer.renderSessions([
  { key: "one", providerLabel: "Codex", label: "Same", canSend: true },
  { key: "two", providerLabel: "Claude", label: "Same", busy: true },
  { key: "three", providerLabel: "Antigravity", label: "Same", recovery: true }
], "two", key => selected.push(key));
assert.deepEqual(elements.tabs.children.map(x => x.children[0].textContent), ["Codex · Same", "Claude · Same", "Antigravity · Same"]);
assert.equal(elements.tabs.children[1].attributes["aria-pressed"], "true");
assert.equal(elements.tabs.children[2].children[1].textContent, "Review");
elements.tabs.children[2].onclick();
assert.deepEqual(selected, ["three"]);
const copied = [];
const message = { role: "Assistant", text: "**Hello** [file](src/a.js)", files: ["src/a.js"] };
const node = renderer.renderMessage(message, "two", 0, null, new Map(), { providerLabel: "Claude", copy: value => copied.push(value) }).node;
assert.equal(node.children[0].textContent, "Claude");
assert.equal(node.children[1].children[0].children[0].tag, "strong");
assert.equal(node.children.length, 3);
node.children[2].onclick();
assert.deepEqual(copied, [message.text]);
const opened = [];
const codex = renderer.renderMessage({ ...message, role: "Codex" }, "one", 0, null, new Map(), { providerLabel: "Codex", copy() {}, openFile: ref => opened.push(ref), openArtifact: (path, diff) => opened.push([path, diff]) }).node;
assert.equal(codex.children.length, 4);
codex.children[3].children[0].onclick();
assert.deepEqual(opened, [["src/a.js", false]]);
