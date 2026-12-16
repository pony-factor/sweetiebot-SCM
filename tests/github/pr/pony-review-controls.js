"use strict";
const assert = require("node:assert/strict");
const { createReviewPanel, panelHtml } = require("../../../extension/github/pony-review-panel");
const { reviewSettings, settingsDescription, createEvidenceReader } = require("../../../extension/github/pony-review-settings");

function fixture() {
  let receive, close, visibility;
  const posted = [];
  const disposable = () => ({ dispose() {} });
  const view = {
    visible: true,
    webview: {
      postMessage(state) { posted.push(state); return Promise.resolve(true); },
      onDidReceiveMessage(callback) { receive = callback; return disposable(); }
    },
    onDidDispose(callback) { close = callback; return disposable(); },
    onDidChangeViewState(callback) { visibility = callback; return disposable(); },
    dispose() { close(); }
  };
  const controller = new AbortController();
  const panel = createReviewPanel({
    ViewColumn: { Beside: 2 },
    window: { createWebviewPanel(_type, _name, _column, options) {
      assert.deepEqual(options.localResourceRoots, []);
      assert.equal(options.retainContextWhenHidden, false);
      return view;
    } }
  }, { repository: "owner/repo", number: 42 }, controller, "Preview settings");
  return { panel, controller, view, posted, last: () => posted.at(-1),
    send(action, revision = posted.at(-1)?.revision) { receive({ action, revision }); },
    reveal() { visibility(); } };
}

async function main() {
  const settings = values => reviewSettings({ get: (key, fallback) => values[key] ?? fallback });
  const defaults = settings({});
  assert.deepEqual(defaults, { verify: false, council: false, remoteChecks: false, linkedContext: false,
    feedback: false, publication: "confirm", maxTurns: 300, deadlineMinutes: 120 });
  const all = settings({ ponyReviewVerify: true, ponyReviewCouncil: true, ponyReviewRemoteChecks: true,
    ponyReviewLinkedContext: true, ponyReviewFeedback: true, ponyReviewMaxTurns: 42,
    ponyReviewDeadlineMinutes: 15, ponyReviewPublication: "preview" });
  assert(Object.isFrozen(all));
  assert.match(settingsDescription(all), /Independent verification.*Second GPT reviewer.*Preview only/);
  for (const value of [0, -1, 5001, "42", 2.5])
    assert.throws(() => settings({ ponyReviewMaxTurns: value }), /budget/);
  assert.throws(() => settings({ ponyReviewDeadlineMinutes: 721 }), /budget/);
  assert.throws(() => settings({ ponyReviewPublication: "auto" }), /publication mode/);

  const head = "a".repeat(40), target = { repository: "owner/repo", number: 42 };
  const controller = new AbortController();
  const seen = [], request = async (endpoint, options) => { seen.push([endpoint, options.method]); };
  const reader = createEvidenceReader(request, target, head, all, controller.signal);
  const root = "repos/owner/repo/";
  const allowed = ["commits/" + head + "/check-runs?filter=latest&per_page=50&page=1",
    "commits/" + head + "/status?per_page=50&page=2", "pulls/42", "issues/8",
    "pulls/comments?sort=updated&direction=desc&per_page=50&page=3",
    "pulls/comments/5/reactions?per_page=50&page=2", "collaborators/human-user/permission"];
  for (const route of allowed) await reader(root + route);
  assert.equal(seen.length, allowed.length);
  for (const route of ["pulls/43", "issues/../secrets", "pulls/42/reviews",
    "commits/" + "b".repeat(40) + "/status?per_page=50&page=1",
    "pulls/comments/5/reactions?per_page=50&page=3"])
    assert.throws(() => reader(root + route), /blocked/);
  assert.throws(() => reader("repos/other/repo/issues/8"), /blocked/);
  assert.throws(() => reader(root + "pulls/42", { method: "POST" }), /blocked/);
  assert.throws(() => createEvidenceReader(request, target, head, defaults, controller.signal)(root + "pulls/42"), /blocked/);
  controller.abort();
  assert.throws(() => reader(root + "pulls/42"), /abort/i);
  assert.equal(seen.length, allowed.length);

  const page = panelHtml("testnonce");
  assert.match(page, /default-src 'none'/);
  assert.match(page, /script-src 'nonce-testnonce'/);
  assert.match(page, /textContent = state\.report/);
  assert.doesNotMatch(page, /innerHTML|setState\(/);
  let f = fixture();
  f.send("ready");
  assert.equal(f.last().phase, "preparing");
  assert.equal(f.last().canCancel, true);
  assert.equal(f.last().canPublish, false);
  const old = f.last().revision;
  f.panel.update({ phase: "reviewing", completed: 2, total: 5, turns: 3 });
  assert.equal(f.last().completed, 2);
  assert.equal(f.last().turns, 3);
  f.send("cancel", old); // A progress message must not swallow cancellation.
  assert(f.controller.signal.aborted);
  assert.equal(f.last().phase, "cancelled");
  f.panel.update({ phase: "reviewing" });
  assert.equal(f.last().phase, "cancelled");
  assert.equal(await f.panel.waitForPublish("not publishable"), false);
  f.view.dispose();

  f = fixture();
  f.send("ready");
  const first = f.panel.waitForPublish("<img src=x onerror=alert(1)>");
  assert.equal(f.last().report, "<img src=x onerror=alert(1)>");
  assert.equal(f.last().canPublish, true);
  assert(!f.view.webview.html.includes("onerror=alert"));
  const ready = f.last().revision;
  f.send("publish", ready - 1);
  assert.equal(f.last().phase, "ready");
  f.send("publish", ready);
  assert.equal(await first, true);
  assert.equal(f.last().phase, "confirming");
  assert.equal(f.last().canPublish, false);
  // A declined native confirmation restores a new preview decision.
  const second = f.panel.waitForPublish("same report");
  f.send("publish", ready);
  assert.equal(f.last().phase, "ready");
  f.send("publish");
  assert.equal(await second, true);
  f.panel.update({ phase: "publishing" });
  f.panel.update({ phase: "sending" });
  f.send("cancel");
  assert(!f.controller.signal.aborted, "Already-submitted request cannot be recalled");
  f.view.dispose();
  assert(!f.controller.signal.aborted);

  f = fixture();
  const pending = f.panel.waitForPublish("report");
  f.view.dispose();
  assert.equal(await pending, false);
  assert(f.controller.signal.aborted);
  f = fixture();
  f.panel.update({ phase: "preview", report: "Local only" });
  f.send("ready");
  assert.equal(f.last().canPublish, false);
  f.send("publish");
  assert.equal(f.last().phase, "preview");
  f.view.dispose();
  assert(!f.controller.signal.aborted);
  f = fixture();
  f.panel.update({ phase: "incomplete" });
  f.send("ready");
  assert.equal(f.last().canPublish, false);
  f.view.dispose();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
