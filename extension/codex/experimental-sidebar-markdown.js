"use strict";

// This function is serialized into the nonce-protected webview. It must be
// self-contained, use only explicit DOM elements, and never interpret HTML.
function renderConversationMarkdown(document, parent, source, actions = {}) {
  const tick = String.fromCharCode(96);
  const text = String(source || "").slice(0, 100000);
  const node = (parent, tag, value, cls) => {
    const child = document.createElement(tag);
    if (value !== undefined) child.textContent = value;
    if (cls) child.className = cls;
    parent.append(child);
    return child;
  };
  const button = (parent, label, click, cls) => {
    const child = node(parent, "button", label, cls);
    child.type = "button";
    child.onclick = click;
    return child;
  };
  const math = (parent, value, block) => {
    // Small native MathML subset. Unknown commands fall back to literal TeX.
    // No user-provided attributes, HTML, macros, URLs, or CSS.
    const fallback = () => node(parent, block ? "pre" : "code", value, "math-source");
    if (!document.createElementNS || value.length > 2000) return fallback();
    const ns = "http://www.w3.org/1998/Math/MathML";
    const element = (tag, content) => {
      const el = document.createElementNS(ns, tag);
      if (content !== undefined) el.textContent = content;
      return el;
    };
    const symbols = { alpha:"α", beta:"β", gamma:"γ", delta:"δ", theta:"θ", lambda:"λ", mu:"μ", pi:"π", sigma:"σ", phi:"φ", omega:"ω", Gamma:"Γ", Delta:"Δ", Sigma:"Σ", Omega:"Ω", times:"×", cdot:"·", pm:"±", leq:"≤", geq:"≥", neq:"≠", infty:"∞", sum:"∑", int:"∫", partial:"∂", sqrt:"√" };
    let i = 0, count = 0;
    const whitespace = () => { while (i < value.length && /\s/.test(value[i])) i++; };
    function atom(depth) {
      if (depth > 12 || ++count > 400) throw Error("Math limit");
      whitespace();
      const ch = value[i++];
      if (!ch || ch === "}" || ch === "^" || ch === "_") throw Error("Invalid math");
      if (ch === "{") {
        const row = sequence(depth + 1);
        if (value[i++] !== "}") throw Error("Unclosed group");
        return row;
      }
      if (ch === "\\") {
        const command = /^[A-Za-z]+/.exec(value.slice(i))?.[0];
        if (!command) throw Error("Unknown math command");
        i += command.length;
        if (command === "frac" || command === "sqrt") {
          const result = element(command === "frac" ? "mfrac" : "msqrt");
          result.append(atom(depth + 1));
          if (command === "frac") result.append(atom(depth + 1));
          return result;
        }
        if (!Object.prototype.hasOwnProperty.call(symbols, command)) throw Error("Unsupported math command");
        return element(/^(?:times|cdot|pm|leq|geq|neq|sum|int)$/.test(command) ? "mo" : "mi", symbols[command]);
      }
      if (/\d/.test(ch)) {
        const rest = /^\d*(?:\.\d+)?/.exec(value.slice(i))[0];
        i += rest.length;
        return element("mn", ch + rest);
      }
      return element(/[A-Za-z]/.test(ch) ? "mi" : "mo", ch);
    }
    function sequence(depth) {
      const row = element("mrow");
      whitespace();
      while (i < value.length && value[i] !== "}") {
        let base = atom(depth);
        whitespace();
        let sub, sup;
        while (value[i] === "^" || value[i] === "_") {
          const marker = value[i++];
          if (marker === "^") { if (sup) throw Error("Duplicate exponent"); sup = atom(depth + 1); }
          else { if (sub) throw Error("Duplicate subscript"); sub = atom(depth + 1); }
          whitespace();
        }
        if (sub || sup) {
          const script = element(sub && sup ? "msubsup" : sub ? "msub" : "msup");
          script.append(base);
          if (sub) script.append(sub);
          if (sup) script.append(sup);
          base = script;
        }
        row.append(base);
      }
      return row;
    }
    try {
      const formula = element("math");
      formula.setAttribute("display", block ? "block" : "inline");
      formula.setAttribute("aria-label", value);
      formula.append(sequence(0));
      if (i !== value.length) throw Error("Unexpected group");
      parent.append(formula);
    } catch { fallback(); }
  };
  function inline(parent, value, depth = 0) {
    if (depth > 6) { node(parent, "span", value); return; }
    // Bounded tokenization: unmatched delimiters stay plain text while streaming.
    const tokens = /(!?\[[^\]\n]{1,512}\]\([^)\n]{1,4096}\)|\x60[^\x60\n]+\x60|\\\([^\n]{1,2000}?\\\)|(?<!\\)\$[^$\n]{1,2000}\$|\*\*\*[^*\n]+\*\*\*|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\*[^*\n]+\*|(?<![\w])_[^_\n]+_(?![\w]))/g;
    let start = 0;
    for (const match of value.matchAll(tokens)) {
      if (match.index > start) node(parent, "span", value.slice(start, match.index));
      const token = match[0];
      start = match.index + token.length;
      const link = /^(!?)\[([^\]\n]+)\]\(([^)\n]+)\)$/.exec(token);
      if (link) {
        const ref = link[3];
        if (!link[1] && !/^[a-z][a-z0-9+.-]*:/i.test(ref) && !ref.startsWith("//") && !/[\s\x00-\x1f]/.test(ref)) {
          const el = button(parent, link[2], () => actions.openFile?.(ref), "file-link");
          el.title = "Open workspace reference " + ref;
        } else node(parent, "span", token);
      } else if (token.startsWith(tick)) node(parent, "code", token.slice(1, -1));
      else if (token.startsWith("\\(")) math(parent, token.slice(2, -2), false);
      else if (token.startsWith("$")) math(parent, token.slice(1, -1), false);
      else if (token.startsWith("***")) node(node(parent, "strong"), "em", token.slice(3, -3));
      else if (token.startsWith("**") || token.startsWith("__")) node(parent, "strong", token.slice(2, -2));
      else if (token.startsWith("~~")) node(parent, "s", token.slice(2, -2));
      else node(parent, "em", token.slice(1, -1));
    }
    if (start < value.length) node(parent, "span", value.slice(start));
  }
  const keywords = new Set(("async await break case catch class const continue def del do else elif enum except export false False finally fn for from func function if impl import in interface let match mod mut new None null package pass private pub public raise return self static struct super switch this throw true True try type typeof use var void while with yield").split(" "));
  function codeBlock(parent, code, lang) {
    const shell = node(parent, "div", undefined, "code-block");
    const bar = node(shell, "div", undefined, "code-toolbar");
    node(bar, "span", lang || "Text", "muted");
    button(bar, "Copy code", () => actions.copy?.(code));
    const out = node(node(shell, "pre"), "code");
    const highlight = /^(?:js|javascript|jsx|ts|typescript|tsx|py|python|rs|rust|go|java|c|cpp|csharp|cs|json|sh|bash|shell|zsh|sql|diff)$/i.test(lang);
    if (!highlight || code.length > 20000) { out.textContent = code; return; }
    const pattern = /(?:\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b)/g;
    let last = 0, parts = 0;
    for (const match of code.matchAll(pattern)) {
      if (++parts > 2000) { node(out, "span", code.slice(last)); return; }
      if (match.index > last) node(out, "span", code.slice(last, match.index));
      const word = match[0];
      const cls = /^(?:\/\/|#|\/\*)/.test(word) ? "syntax-comment" : /^["']/.test(word) ? "syntax-string" : /^\d/.test(word) ? "syntax-number" : keywords.has(word) ? "syntax-keyword" : "";
      node(out, "span", word, cls);
      last = match.index + word.length;
    }
    if (last < code.length) node(out, "span", code.slice(last));
  }
  const rows = text.replace(/\r\n?/g, "\n").split("\n");
  const fence = line => /^ {0,3}(\x60{3,}|~{3,})\s*([A-Za-z0-9_+.-]{0,32})[^\n]*$/.exec(line);
  const cells = line => line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, "|"));
  const divider = line => line?.includes("|") && cells(line).every(cell => /^:?-{3,}:?$/.test(cell));
  const listItem = line => /^ {0,3}(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/.exec(line);
  const special = line => fence(line) || /^ {0,3}(?:#{1,6}\s+|>|(?:-{3,}|\*{3,}|_{3,})\s*$|\$\$|\\\[)/.test(line) || listItem(line);
  for (let i = 0; i < rows.length;) {
    const line = rows[i];
    if (!line.trim()) { i++; continue; }
    const marker = fence(line);
    if (marker) {
      const body = [];
      const closing = new RegExp("^ {0,3}" + marker[1][0] + "{" + marker[1].length + ",}\\s*$");
      i++;
      while (i < rows.length && !closing.test(rows[i])) body.push(rows[i++]);
      if (i < rows.length) i++;
      codeBlock(parent, body.join("\n"), marker[2]);
      continue;
    }
    const blockMath = /^\s*(\$\$|\\\[)(.*)$/.exec(line);
    if (blockMath) {
      const end = blockMath[1] === "$$" ? "$$" : "\\]";
      const body = [blockMath[2]];
      i++;
      while (!body.at(-1).trimEnd().endsWith(end) && i < rows.length) body.push(rows[i++]);
      if (body.at(-1).trimEnd().endsWith(end)) math(parent, body.join("\n").trimEnd().slice(0, -end.length).trim(), true);
      else node(parent, "pre", blockMath[1] + body.join("\n"), "math-source");
      continue;
    }
    const heading = /^ {0,3}(#{1,6})\s+(.*)$/.exec(line);
    if (heading) { inline(node(parent, "h" + heading[1].length), heading[2]); i++; continue; }
    if (/^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { node(parent, "hr"); i++; continue; }
    if (line.includes("|") && divider(rows[i + 1])) {
      const headers = cells(line), alignment = cells(rows[i + 1]);
      if (headers.length === alignment.length && headers.length <= 20) {
        const table = node(node(parent, "div", undefined, "table-scroll"), "table");
        const head = node(node(table, "thead"), "tr");
        const addCell = (row, tag, value, col) => {
          const cell = node(row, tag);
          cell.className = alignment[col].endsWith(":") ? alignment[col].startsWith(":") ? "align-center" : "align-right" : "";
          inline(cell, value || "");
        };
        headers.forEach((value, col) => addCell(head, "th", value, col));
        const body = node(table, "tbody");
        i += 2;
        while (i < rows.length && rows[i].trim() && rows[i].includes("|") && !special(rows[i])) {
          const values = cells(rows[i++]);
          const row = node(body, "tr");
          headers.forEach((_, col) => addCell(row, "td", values[col], col));
        }
        continue;
      }
    }
    if (/^ {0,3}>/.test(line)) {
      const quote = node(parent, "blockquote");
      while (i < rows.length && /^ {0,3}>/.test(rows[i])) inline(node(quote, "p"), rows[i++].replace(/^ {0,3}>\s?/, ""));
      continue;
    }
    const bullet = listItem(line);
    if (bullet) {
      const list = node(parent, bullet[2] ? "ol" : "ul");
      if (bullet[2]) list.setAttribute("start", bullet[2]);
      while (i < rows.length) {
        const item = listItem(rows[i]);
        if (!item || Boolean(item[2]) !== Boolean(bullet[2])) break;
        const li = node(list, "li");
        const task = /^\[([ xX])\]\s+(.*)$/.exec(item[3]);
        if (task) {
          const check = node(li, "input");
          check.type = "checkbox"; check.disabled = true; check.checked = task[1].toLowerCase() === "x";
          inline(li, task[2]);
        } else inline(li, item[3]);
        i++;
      }
      continue;
    }
    const body = [line];
    i++;
    while (i < rows.length && rows[i].trim() && !special(rows[i]) && !(rows[i].includes("|") && divider(rows[i + 1]))) body.push(rows[i++]);
    inline(node(parent, "p"), body.join("\n"));
  }
}

module.exports = { renderConversationMarkdown };
