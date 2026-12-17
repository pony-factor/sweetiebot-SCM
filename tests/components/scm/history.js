"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { parseLog, parseFiles, layout, createHistory } = require("../../../components/scm/history");
const ids = ["a", "b", "c", "d", "e"].map(value => value.repeat(40));
const [a, b, c, d, e] = ids;
function record(sha, parents = [], subject = "subject") {
  return [sha, parents.join(" "), "Author", "2026-12-12T12:00:00Z", "", subject].join("\0") + "\0";
}
test("log parsing retains empty parents, refs, and unusual subject text", () => {
  const rows = parseLog(record(a, [b], "Subject\twith tabs") + record(b));
  assert.deepEqual(rows[0].parents, [b]);
  assert.equal(rows[0].subject, "Subject\twith tabs");
  assert.deepEqual(rows[1].parents, []);
  assert.deepEqual(parseLog(""), []);
  assert.throws(() => parseLog("broken\0"));
});
test("merge topology joins both parent paths without duplicate ancestor lanes", () => {
  const graph = layout(parseLog(record(a, [b, c]) + record(b, [d]) + record(c, [d]) + record(d)));
  assert.equal(graph.width, 2);
  assert.equal(graph.rows[0].edges.filter(edge => edge.kind === "parent").length, 2);
  assert.equal(graph.rows[2].edges.filter(edge => edge.to === 0).length, 2);
  assert.equal(graph.continuation, 0);
});
test("unrelated tips, octopus merge, and truncated history remain distinct", () => {
  const graph = layout(parseLog(record(a, [b, c, d]) + record(e)));
  assert.equal(graph.width, 4);
  assert.equal(graph.continuation, 3);
  assert.equal(graph.rows[1].incoming, false);
});
test("history reads bounded refs and rejects arbitrary revision arguments", async () => {
  const calls = [];
  const history = createHistory({ run: async (exe, args, options) => {
    calls.push({ args, options });
    return { stdout: args.includes("log") ? record(a, [b]) + record(b) : "commit details" };
  } });
  const page = await history.list("/repo", 1);
  assert.equal(page.rows.length, 1);
  assert.equal(page.hasMore, true);
  assert.equal(page.continuation, 1);
  assert.ok(calls[0].args.includes("--all"));
  assert.ok(calls[0].args.includes("--max-count=2"));
  await assert.rejects(history.list("/repo", 5001), /Invalid history range/);
  await assert.rejects(history.details("/repo", "--all"), /Invalid commit identifier/);
  assert.equal((await history.details("/repo", a)).text, "commit details");
  assert.ok(calls.at(-1).args.includes("--no-ext-diff"));
  assert.ok(calls.at(-1).args.includes("--no-textconv"));
});

test("changed file parsing preserves exact names, including newlines", () => {
  assert.deepEqual(parseFiles("M\0a b\nc\0A\0--flag\0"), [
    { status: "M", file: "a b\nc" }, { status: "A", file: "--flag" }
  ]);
  assert.throws(() => parseFiles("R100\0old\0new\0"));
});
test("root comparison and file membership are validated", async () => {
  const calls = [];
  const history = createHistory({ run: async (_, args) => {
    calls.push(args);
    return { stdout: "A\0a file\0" };
  } });
  assert.deepEqual(await history.changedFiles("/repo", a, null), [{ status: "A", file: "a file" }]);
  assert.ok(calls[0].includes("--root"));
  await assert.rejects(history.fileDiff("/repo", a, null, "other"), /not part of/);
  await assert.rejects(history.changedFiles("/repo", a, "--all"), /Invalid commit comparison/);
});
