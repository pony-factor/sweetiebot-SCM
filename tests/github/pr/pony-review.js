"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { Writable } = require("node:stream");
const { COMMAND, parseTarget, verifyPR, verifyTurnRevision, checkoutMatches, overlaps, withReviewLock,
  reportText, createReviewRequest, registerPonyReview } = require("../../../extension/github/pony-review");
const { scanText, screenCheckout, screenPrompt } = require("../../../extension/github/pony-review-screen");

const target = parseTarget("https://github.com/owner/upstream/pull/42");
const head = "a".repeat(40), base = "b".repeat(40), ancestor = "c".repeat(40);
const pr = { state: "open", number: 42, html_url: target.url,
  head: { sha: head, ref: "topic", repo: { full_name: "fork/project" } },
  base: { sha: base, repo: { full_name: target.repository } } };

async function main() {
  assert.deepEqual(target, { repository: "owner/upstream", number: 42, url: "https://github.com/owner/upstream/pull/42" });
  for (const url of ["https://example.org/owner/upstream/pull/42", target.url + "/files", target.url + "?x=1", target.url + "0/../42"])
    assert.throws(() => parseTarget(url), /exact GitHub URL/);
  assert.equal(verifyPR(target, pr), pr);
  assert.throws(() => verifyPR(target, { ...pr, state: "closed" }), /open PR/);
  assert.throws(() => verifyPR(target, { ...pr, base: { ...pr.base, sha: ancestor } }, pr), /revisions changed/);
  assert.throws(() => verifyPR(target, { ...pr, head: { ...pr.head, repo: { full_name: "other/project" } } }, pr), /revisions changed/);

  const index = { head, base, ancestor };
  for (const [kind, evidence] of [["understand", { head, ancestor }], ["review", { head, base, ancestor }],
    ["review", { head }], ["summary", { head, base }], ["verify", { head, base, ancestor }]]) {
    assert.doesNotThrow(() => verifyTurnRevision({ kind, prompt: "Instruction\n" + JSON.stringify(evidence) }, index));
    assert.throws(() => verifyTurnRevision({ kind, prompt: "Instruction\n" + JSON.stringify({ ...evidence, head: base }) }, index), /different Git revisions/);
  }
  assert.throws(() => verifyTurnRevision({ kind: "understand", prompt: "Instruction\n" + JSON.stringify({ head }) }, index), /different Git revisions/);
  assert.throws(() => verifyTurnRevision({ kind: "summary", prompt: "Instruction\n" + JSON.stringify({ head, base: ancestor }) }, index), /different Git revisions/);
  assert.throws(() => verifyTurnRevision({ kind: "review", prompt: "Not JSON" }, index), /bind/);
  assert.throws(() => verifyTurnRevision({ kind: "verify", prompt: "Instruction\n" + JSON.stringify({ head, base }) }, index), /different Git revisions/);
  assert.throws(() => verifyTurnRevision({ kind: "reproduce", prompt: "{}" }, index), /turn type/);

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "sweetiebot-pony-review-test-"));
  try {
    const root = await fs.realpath(tmp);
    const commands = [];
    let dirty = false, remote = "git@github.com:fork/project.git", localHead = head, replacements = "";
    const read = async (directory, ...args) => {
      assert.equal(directory, root); commands.push(args);
      if (args[0] === "status") return dirty ? "?? local.txt" : "";
      if (args[0] === "symbolic-ref") return "topic";
      if (args[0] === "for-each-ref") return replacements;
      if (args[0] === "remote") return args.length === 1 ? "origin" : remote;
      if (args.includes("--show-toplevel")) return root;
      if (args.includes("--verify")) return base;
      if (args.includes("HEAD")) return localHead;
      throw Error("Unexpected Git command");
    };
    assert.equal(await checkoutMatches(root, pr, read), true);
    dirty = true; assert.equal(await checkoutMatches(root, pr, read), false); dirty = false;
    remote = "https://github.com/owner/upstream"; assert.equal(await checkoutMatches(root, pr, read), false); remote = "git@github.com:fork/project.git";
    localHead = base; assert.equal(await checkoutMatches(root, pr, read), false); localHead = head;
    replacements = "refs/replace/" + head; assert.equal(await checkoutMatches(root, pr, read), false);
    assert(commands.some(args => args[0] === "remote"));
    assert(overlaps(root, path.join(root, "nested")));
    assert(!overlaps(root, root + "-other"));

    // Two windows cannot concurrently publish for one PR.
    let release, entered;
    const inside = new Promise(resolve => { entered = resolve; });
    const work = withReviewLock(root, target, async () => {
      entered(); await new Promise(resolve => { release = resolve; });
    });
    await inside;
    await assert.rejects(withReviewLock(root, target, async () => {}), /already running/);
    await withReviewLock(root, { ...target, number: 43 }, async () => {});
    release(); await work;
    await assert.rejects(withReviewLock(root, target, async () => { throw Error("failed"); }), /failed/);
    await withReviewLock(root, target, async () => {});
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }

  const route = "repos/owner/upstream/pulls/42";
  const body = { event: "COMMENT", commit_id: head, body: "Review", comments: [] };
  const calls = [], scanned = [];
  let live = pr;
  const request = async (endpoint, options) => {
    calls.push([endpoint, options]); return endpoint === route ? live : { id: 1 };
  };
  const controller = new AbortController();
  const guarded = createReviewRequest(request, target, pr, controller.signal, async value => scanned.push(JSON.parse(value)));
  await guarded(route);
  await guarded(route + "/reviews?per_page=100&page=1");
  await assert.rejects(guarded(route + "/merge", { method: "PUT", body }), /blocked/);
  await assert.rejects(guarded(route + "/reviews", { method: "POST", body: { ...body, event: "APPROVE" } }), /blocked/);
  await assert.rejects(guarded(route + "/reviews", { method: "POST", body: { ...body, commit_id: base } }), /blocked/);
  assert.equal(calls.length, 2);
  await guarded(route + "/reviews", { method: "POST", body });
  assert.deepEqual(scanned, [body]);
  assert.deepEqual(calls.slice(-2), [[route, undefined], [route + "/reviews", { method: "POST", body }]]);
  await assert.rejects(guarded(route + "/reviews", { method: "POST", body }), /blocked/);
  const blocked = createReviewRequest(request, target, pr, controller.signal, async () => { throw Error("possible secret"); });
  await assert.rejects(blocked(route + "/reviews", { method: "POST", body }), /possible secret/);
  live = { ...pr, head: { ...pr.head, sha: ancestor } };
  const stale = createReviewRequest(request, target, pr, controller.signal, async () => {});
  await assert.rejects(stale(route + "/reviews", { method: "POST", body }), /revisions changed/);
  live = pr;
  const cancelling = createReviewRequest(request, target, pr, controller.signal, async () => controller.abort());
  await assert.rejects(cancelling(route + "/reviews", { method: "POST", body }), /abort/i);
  assert.equal(calls.filter(([, options]) => options?.method === "POST").length, 1);

  // Review inputs include both immutable versions and unchanged context;
  // protected/binary files never enter the scanner's source batch.
  const reads = [], batches = [], screened = [];
  const manifest = [
    { name: "code.js", sha: head, readable: true },
    { name: "hidden.env", sha: base, readable: false },
    { name: "image.png", sha: "d".repeat(40), readable: true }
  ];
  const mockIndex = { manifest, baseManifest: [
    { name: "same.js", sha: head, readable: true }, { name: "removed.js", sha: ancestor, readable: true }
  ], async read(name, version) {
    reads.push([name, version]);
    return name === "image.png" ? { omitted: "Binary file" } : { text: "source " + name };
  }, async assertCurrent() { reads.push("checked"); } };
  const signal = new AbortController().signal;
  await screenCheckout(mockIndex, "/trusted/gitleaks", signal, async (_binary, data) => batches.push(data), value => screened.push(value));
  assert.deepEqual(screened, [{ files: 2, bytes: Buffer.byteLength(batches.join("")) }]);
  assert.deepEqual(reads, [["code.js", "head"], ["image.png", "head"], ["removed.js", "base"], "checked"]);
  assert.match(batches.join(""), /source code\.js/);
  assert.match(batches.join(""), /source removed\.js/);
  assert.doesNotMatch(batches.join(""), /hidden\.env|image\.png/);
  await assert.rejects(screenCheckout(mockIndex, "/trusted/gitleaks", signal, async () => { throw Error("possible secret"); }), /possible secret/);
  await screenPrompt("/trusted/gitleaks", "outbound prompt", signal, async (_binary, data) => assert.equal(data, "outbound prompt"));
  await assert.rejects(screenPrompt("/trusted/gitleaks", "x".repeat(512 * 1024 + 1), signal), /oversized/);

  // The scanner reads only stdin with isolated rules, never logs its raw diagnostics.
  function launch(code, diagnostic = false) {
    return (_binary, args, options) => {
      assert.equal(args[0], "stdin"); assert(args.includes("--ignore-gitleaks-allow"));
      assert(args.includes("--config")); assert(!options.env.GH_TOKEN);
      const child = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => { queueMicrotask(() => child.emit("close", null)); return true; };
      child.stdin = new Writable({ write(chunk, _encoding, done) { assert.equal(chunk.toString(), "test source"); done(); } });
      child.stdin.on("finish", () => {
        if (diagnostic) child.stderr.emit("data", Buffer.from("private diagnostic"));
        child.emit("close", code);
      });
      return child;
    };
  }
  await scanText("/trusted/gitleaks", "test source", signal, { launch: launch(0) });
  await assert.rejects(scanText("/trusted/gitleaks", "test source", signal, { launch: launch(42) }), /possible secret/);
  await assert.rejects(scanText("/trusted/gitleaks", "test source", signal, { launch: launch(0, true) }), /incomplete/);
  assert.match(reportText({ complete: false, reviewed: 0, total: 1, omitted: [{ name: "x", reason: "unavailable" }] }), /publication disabled/);

  let handler, notices = [];
  registerPonyReview({
    commands: { registerCommand(name, callback) { assert.equal(name, COMMAND); handler = callback; return { dispose() {} }; } },
    workspace: { isTrusted: false }, env: {}, window: { showWarningMessage(message) { notices.push(message); } }
  }, { subscriptions: [] });
  await handler({ url: target.url });
  assert.match(notices[0], /trusted local/);
  const manifestJSON = require("../../../extension/package.json");
  assert(manifestJSON.contributes.commands.some(x => x.command === COMMAND && x.title === "Review with Codex Pony"));
  assert(manifestJSON.contributes.menus["view/item/context"].some(x => x.command === COMMAND && x.when.includes("view == pr:github")));
  assert(manifestJSON.activationEvents.includes("onCommand:" + COMMAND));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
