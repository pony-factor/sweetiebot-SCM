"use strict";
const assert = require("node:assert/strict");
const { renderConversationMarkdown } = require("../../extension/codex/experimental-sidebar-markdown");
const { sidebarHtml } = require("../../extension/codex/experimental-sidebar-view");

class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.attributes = {}; this.textContent = ""; }
  append(...children) { this.children.push(...children); }
  setAttribute(name, value) { this.attributes[name] = value; }
}
const document = { createElement: tag => new Element(tag), createElementNS: (_ns, tag) => new Element(tag) };
const all = (node, tag) => [...(node.tag === tag ? [node] : []), ...node.children.flatMap(child => all(child, tag))];
const textOf = node => node.textContent + node.children.map(textOf).join("");
const root = new Element("div"), copied = [], opened = [];
const tick = String.fromCharCode(96);
const source = [
  "# Heading", "", "**bold** and _italic_ and ~~removed~~", "", "| Name | Value |", "| --- | ---: |", "| alpha | 12 |", "",
  "- [x] Done", "- [ ] Next", "", tick.repeat(3) + "js", "const x = 12; // comment", tick.repeat(3), "",
  "$x_1^2 + \\frac{1}{2}$", "", "\\[\\sqrt{4}\\]", "", "$\\unknown{a}$", "",
  "[file](src/example.js#L12) [bad](command:git.push) ![image](https://example.com/image.png)", "",
  "<script>literal</script>", "", tick.repeat(3) + "python", "print('partial')"
].join("\n");
renderConversationMarkdown(document, root, source, { copy: value => copied.push(value), openFile: value => opened.push(value) });
assert.equal(all(root, "h1").length, 1);
assert.equal(all(root, "strong")[0].textContent, "bold");
assert.equal(all(root, "em")[0].textContent, "italic");
assert.equal(all(root, "s")[0].textContent, "removed");
assert.equal(all(root, "table").length, 1);
assert.equal(all(root, "td")[1].className, "align-right");
assert.deepEqual(all(root, "input").map(x => [x.disabled, x.checked]), [[true, true], [true, false]]);
assert.equal(all(root, "math").length, 2);
assert.equal(all(root, "mfrac").length, 1);
assert.equal(all(root, "msubsup").length, 1);
assert.equal(all(root, "msqrt").length, 1);
assert.ok(all(root, "code").some(x => x.className === "math-source" && x.textContent === "\\unknown{a}"));
assert.ok(all(root, "span").some(x => x.className === "syntax-keyword" && x.textContent === "const"));
assert.ok(all(root, "span").some(x => x.className === "syntax-comment"));
assert.equal(all(root, "script").length, 0);
assert.equal(all(root, "img").length, 0);
assert.equal(all(root, "a").length, 0);
assert.ok(textOf(root).includes("<script>literal</script>"));
assert.ok(textOf(root).includes("command:git.push"));
const buttons = all(root, "button");
buttons.find(x => x.className === "file-link").onclick();
assert.deepEqual(opened, ["src/example.js#L12"]);
for (const button of buttons.filter(x => x.textContent === "Copy code")) button.onclick();
assert.deepEqual(copied, ["const x = 12; // comment", "print('partial')"]);
const html = sidebarHtml();
assert.ok(html.includes("default-src &#39;none&#39;"));
assert.ok(html.includes("renderConversationMarkdown"));
assert.ok(!html.includes("unsafe-inline"));
const scripts = [...html.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)];
assert.equal(scripts.length, 1);
new Function(scripts[0][1]);
console.log("Safe rich conversation Markdown regression checks passed");
