"use strict";

const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { createHash } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { resolveMergeTarget } = require("./pr-actions");
const { githubSession } = require("./session");
const { githubUserAPI } = require("./user-api");
const { createHandoff } = require("../merge/handoff");
const { openWorkflow } = require("./pr-workflows");
const { chatgptMergeUrl, resolveChatgptReviewProjectUrl } = require("../codex/chatgpt-project");
const { resolveKefaniaFile } = require("../codex/kefania/paths");
const { findScanner, screenCheckout, screenPrompt } = require("./pony-review-screen");
const { createReviewPanel } = require("./pony-review-panel");
const { reviewSettings, settingsDescription, createEvidenceReader } = require("./pony-review-settings");

const run = promisify(execFile);
const COMMAND = "sweetiebot.reviewWithCodexPony";
const SHA = /^[a-f0-9]{40}$/i;
const REVIEWER_ORIGIN = /^https:\/\/github\.com\/pony-factor\/harshwhinny-review(?:\.git)?\/?$|^(?:git@github\.com:|ssh:\/\/git@github\.com\/)pony-factor\/harshwhinny-review(?:\.git)?\/?$/i;
const loaded = new Map();

function problem(message) {
  return Object.assign(Error(message), { publicReviewMessage: message });
}

async function git(directory, ...args) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  try {
    return (await run("git", ["--no-optional-locks", "-C", directory, ...args], {
      windowsHide: true,
      timeout: 30000, maxBuffer: 2 * 1024 * 1024,
      env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" }
    })).stdout.trim();
  } catch {
    throw problem("Git could not verify the local checkout. Fetch the PR revisions and retry.");
  }
}

function parseTarget(url) {
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)\/?$/i.exec(String(url || ""));
  if (!match || !Number.isSafeInteger(Number(match[3])))
    throw problem("Choose a pull request or enter its exact GitHub URL.");
  const repository = match[1] + "/" + match[2], number = Number(match[3]);
  return { repository, number, url: "https://github.com/" + repository + "/pull/" + number };
}

function verifyPR(target, pr, expected) {
  if (pr?.state !== "open" || pr.number !== target.number ||
      String(pr.html_url).toLowerCase() !== target.url.toLowerCase() ||
      String(pr.base?.repo?.full_name).toLowerCase() !== target.repository.toLowerCase() ||
      !SHA.test(pr.head?.sha || "") || !SHA.test(pr.base?.sha || "") ||
      !/^[\w.-]+\/[\w.-]+$/.test(pr.head?.repo?.full_name || "") || !pr.head?.ref)
    throw problem("GitHub could not confirm this open PR and its exact head and base.");
  if (expected && (pr.head.sha !== expected.head.sha || pr.base.sha !== expected.base.sha ||
      pr.head.ref !== expected.head.ref || pr.head.repo.full_name !== expected.head.repo.full_name))
    throw problem("The PR revisions changed. Start a new review.");
  return pr;
}

// Bind the actual engine evidence to the independently screened revisions.
function verifyTurnRevision(turn, index) {
  if (!["understand", "review", "summary", "verify"].includes(turn?.kind) || typeof turn.prompt !== "string")
    throw problem("Unexpected reviewer turn type.");
  let evidence;
  try { evidence = JSON.parse(turn.prompt.slice(turn.prompt.lastIndexOf("\n") + 1)); }
  catch { throw problem("Could not bind the reviewer prompt to the selected PR."); }
  if (evidence?.head !== index.head ||
      (evidence.base !== undefined && evidence.base !== index.base) ||
      (evidence.ancestor !== undefined && evidence.ancestor !== index.ancestor) ||
      (turn.kind === "understand" && evidence.ancestor !== index.ancestor) ||
      (["summary", "verify"].includes(turn.kind) && evidence.base !== index.base) ||
      (turn.kind === "verify" && evidence.ancestor !== index.ancestor))
    throw problem("The reviewer is using different Git revisions. Nothing further was shared.");
}

function remoteRepository(url) {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url || "");
  return match ? (match[1] + "/" + match[2]).toLowerCase() : "";
}

async function checkoutMatches(directory, pr, read = git) {
  try {
    if (await fs.realpath(await read(directory, "rev-parse", "--show-toplevel")) !== await fs.realpath(directory)) return false;
    if (await read(directory, "rev-parse", "HEAD") !== pr.head.sha ||
        await read(directory, "symbolic-ref", "--quiet", "--short", "HEAD") !== pr.head.ref ||
        await read(directory, "status", "--porcelain=v1", "--untracked-files=all") ||
        await read(directory, "for-each-ref", "--format=%(refname)", "refs/replace")) return false;
    const names = (await read(directory, "remote")).split(/\s+/).filter(Boolean);
    for (const name of names) {
      if (remoteRepository(await read(directory, "remote", "get-url", name)) === pr.head.repo.full_name.toLowerCase()) {
        return await read(directory, "rev-parse", "--verify", pr.base.sha + "^{commit}") === pr.base.sha;
      }
    }
  } catch {}
  return false;
}

async function selectCheckout(vscode, pr) {
  const extension = vscode.extensions.getExtension("vscode.git");
  if (!extension) throw problem("VS Code Git is unavailable.");
  const api = (await extension.activate()).getAPI(1);
  const matches = [];
  for (const repository of api.repositories || []) {
    if (repository.rootUri.scheme !== "file") continue;
    const directory = repository.rootUri.fsPath;
    if (await checkoutMatches(directory, pr)) matches.push(directory);
  }
  if (!matches.length)
    throw problem("Open a clean local checkout of the exact published PR head, with its base commit fetched, and retry.");
  if (matches.length === 1) return matches[0];
  return (await vscode.window.showQuickPick(matches.map(directory => ({
    label: path.basename(directory), description: directory, directory
  })), { title: "Choose the verified PR checkout" }))?.directory;
}

function overlaps(left, right) {
  const inside = (parent, child) => {
    const relative = path.relative(parent, child);
    return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep));
  };
  return inside(left, right) || inside(right, left);
}

async function selectReviewer(vscode, context, directory) {
  const previous = context.globalState.get("sweetiebot.ponyReviewInstallation");
  const options = { canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
    openLabel: "Select trusted Harshwhinny installation" };
  if (typeof previous === "string" && path.isAbsolute(previous)) options.defaultUri = vscode.Uri.file(previous);
  const selected = (await vscode.window.showOpenDialog(options))?.[0];
  if (!selected) return;
  if (selected.scheme !== "file") throw problem("Choose a local Harshwhinny installation.");
  const root = await fs.realpath(selected.fsPath);
  if (overlaps(await fs.realpath(directory), root))
    throw problem("Use a separate trusted Harshwhinny checkout, outside the repository being reviewed.");
  if (await fs.realpath(await git(root, "rev-parse", "--show-toplevel")) !== root ||
      !REVIEWER_ORIGIN.test(await git(root, "remote", "get-url", "origin")) ||
      await git(root, "status", "--porcelain=v1", "--untracked-files=all"))
    throw problem("Select a clean checkout of pony-factor/harshwhinny-review with its dependencies installed.");
  const head = await git(root, "rev-parse", "HEAD");
  if (!SHA.test(head) || (loaded.has(root) && loaded.get(root) !== head))
    throw problem("Reload VS Code after updating the trusted Harshwhinny installation.");
  const consent = await vscode.window.showWarningMessage(
    "Load the selected local Harshwhinny reviewer?",
    { modal: true, detail: root + "\nRevision: " + head + "\nThis executes the selected checkout's installed JavaScript and dependencies in the extension host. Only select code you trust." },
    "Load reviewer"
  );
  if (consent !== "Load reviewer") return;
  if (await git(root, "rev-parse", "HEAD") !== head ||
      await git(root, "status", "--porcelain=v1", "--untracked-files=all"))
    throw problem("The reviewer installation changed. Retry after checking it.");
  const modulePath = file => path.join(root, "src", file);
  try {
    const engine = require(modulePath("index.js"));
    const { createSessionAdapter } = require(modulePath("sweetiebot.js"));
    const { publishReview } = require(modulePath("publish.js"));
    if (![engine.openCheckout, engine.reviewCheckout, createSessionAdapter, publishReview].every(fn => typeof fn === "function"))
      throw Error("Incompatible reviewer");
    loaded.set(root, head);
    await context.globalState.update("sweetiebot.ponyReviewInstallation", root);
    return { ...engine, createSessionAdapter, publishReview };
  } catch {
    throw problem("Harshwhinny could not load. Install its dependencies explicitly in the trusted checkout and reload VS Code.");
  }
}

async function verifiedApp(directory) {
  try {
    const filename = await resolveKefaniaFile(directory, path.join("src", "github.js"));
    const { createGithubRequest } = await import(pathToFileURL(filename).href);
    const request = createGithubRequest({ env: { ...process.env, KEFANIA_GITHUB_AUTH: "app" } });
    const status = await request.status();
    if (status.githubLogin !== "codex-pony[bot]" || status.githubAuth !== "app") throw Error("Wrong App");
    return request;
  } catch {
    throw problem("Codex Pony's GitHub App could not be verified. No review was published.");
  }
}

// The lock spans windows sharing this extension's global storage. Never
// auto-steal a lock: the other window might be confirming a publication.
async function withReviewLock(storage, target, work) {
  const key = createHash("sha256").update(target.repository.toLowerCase() + "#" + target.number).digest("hex");
  const parent = path.join(storage, "pony-review-locks");
  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  const lock = path.join(parent, key);
  try { await fs.mkdir(lock, { mode: 0o700 }); }
  catch (error) {
    if (error.code === "EEXIST") throw problem("A Codex Pony review is already running for this PR. Close or cancel it before retrying.");
    throw error;
  }
  try { return await work(); }
  finally { await fs.rmdir(lock); }
}

function reportText(review) {
  const lines = [review.summary || "No overall summary.", "", "Reviewed " + review.reviewed + " of " + review.total + " changed files.",
    review.complete ? "Complete review." : "Incomplete: publication disabled.", ""];
  if (review.reviewUsage) lines.push("Logical GPT turns: " + review.reviewUsage.attempted + " attempted, " + review.reviewUsage.returned + " returned", "");
  if (review.remoteCI) lines.push("GitHub CI evidence: " + review.remoteCI.status);
  if (review.pullRequestContext) lines.push("Linked PR context: " + review.pullRequestContext.status);
  if (review.githubFeedback) lines.push("GitHub feedback: " + review.githubFeedback.status);
  if (review.verification) lines.push("Independent verification: " + review.verification.verified.length + " retained, " + review.verification.rejected.length + " rejected");
  if (review.council?.counts) lines.push("Second reviewer: " + review.council.counts.completed + " files completed; " + review.council.counts.omitted + " omitted");
  lines.push("");
  for (const finding of review.findings || []) {
    lines.push((finding.severity || "Finding") + " — " + finding.path + ":" + finding.line + " (" + finding.side + ")",
      finding.body, ...(finding.suggestion ? ["Suggested replacement:", finding.suggestion] : []), "");
  }
  for (const item of review.omitted || []) lines.push("Omitted: " + item.name + " — " + item.reason);
  for (const item of review.findingQuality?.deferred || [])
    lines.push("Deferred local finding: " + item.path + ":" + item.line, item.body, "");
  return lines.join("\n");
}

// Only the exact PR's read routes and a single nonblocking COMMENT can
// reach the verified App. Recheck the live PR after the last scan.
function createReviewRequest(request, target, pr, signal, scan, onSubmit = () => {}) {
  const route = "repos/" + target.repository + "/pulls/" + target.number;
  const reviews = route + "/reviews";
  let posted = false;
  return async (endpoint, options = {}) => {
    signal.throwIfAborted();
    const method = options.method || "GET";
    if (method === "GET" && (endpoint === route ||
        (endpoint.startsWith(reviews + "?") && /^\?per_page=100&page=[1-9]\d*$/.test(endpoint.slice(reviews.length)))))
      return request(endpoint, options);
    if (!posted && method === "POST" && endpoint === reviews &&
        options.body?.event === "COMMENT" && options.body?.commit_id === pr.head.sha) {
      // Reserve before awaiting screening so concurrent writes cannot race.
      posted = true;
      const body = JSON.parse(JSON.stringify(options.body));
      await scan(JSON.stringify(body));
      signal.throwIfAborted();
      verifyPR(target, await request(route), pr);
      signal.throwIfAborted();
      onSubmit();
      return request(endpoint, { method: "POST", body });
    }
    throw problem("Unexpected Codex Pony publication operation blocked.");
  };
}

async function runReview(vscode, context, target, pr, directory, reviewer, readPR, panel, controller, settings, project) {
  const signal = controller.signal;
  signal.throwIfAborted();
  let scannerPath;
  try { scannerPath = await git(context.extensionPath, "config", "--global", "--get", "sweetiebot.sensitive-scan-gitleaks"); } catch {}
  signal.throwIfAborted();
  const binary = await findScanner(scannerPath);
  const index = await reviewer.openCheckout(directory, pr.base.sha);
  if (index.head !== pr.head.sha || index.base !== pr.base.sha) throw problem("The selected PR checkout changed.");
  panel.update({ phase: "screening", message: "Screening readable tracked source in both revisions…" });
  await screenCheckout(index, binary, signal, undefined, ({ files, bytes }) => {
    panel.update({ message: "Screened " + files + " unique text blobs (" + (bytes / 1048576).toFixed(1) + " MiB)…" });
  });
  verifyPR(target, await readPR(), pr);
  signal.throwIfAborted();

  let evidenceRequest;
  if (settings.remoteChecks || settings.linkedContext || settings.feedback) {
    panel.update({ phase: "preparing", message: "Connecting optional GitHub evidence…" });
    try { evidenceRequest = createEvidenceReader(await verifiedApp(directory), target, pr.head.sha, settings, signal); }
    catch { /* Harshwhinny explicitly reports optional unavailable evidence. */ }
    signal.throwIfAborted();
  }

  const blocked = new AbortController();
  const reviewSignal = AbortSignal.any([signal, blocked.signal]);
  let turns = 0;
  function makeAdapter(label) {
    const adapter = reviewer.createSessionAdapter({
      vscode, repository: target.repository, project, createHandoff, openWorkflow, chatgptMergeUrl,
      async approvePrompt({ prompt, signal: turnSignal }) {
        try {
          reviewSignal.throwIfAborted();
          turnSignal?.throwIfAborted();
          await index.assertCurrent();
          await screenPrompt(binary, prompt, turnSignal || reviewSignal);
          reviewSignal.throwIfAborted();
          turnSignal?.throwIfAborted();
          return true;
        } catch (error) {
          // A source gate failure must abort the entire review, not one file.
          blocked.abort(error);
          throw error;
        }
      }
    });
    return { dispose: () => adapter.dispose(), async run(turn) {
      try { verifyTurnRevision(turn, index); }
      catch (error) { blocked.abort(error); throw error; }
      reviewSignal.throwIfAborted();
      turns++;
      panel.update({ turns, phase: turn.kind === "verify" ? "verifying" : turn.kind === "summary" ? "synthesizing" : "reviewing",
        message: label + " · " + ({ understand: "Understanding source", review: "Reviewing changes",
          verify: "Verifying findings", summary: "Synthesizing review" }[turn.kind] || "Reviewing") });
      return adapter.runSession(turn);
    } };
  }
  const adapters = [];
  const addAdapter = label => { const adapter = makeAdapter(label); adapters.push(adapter); return adapter; };
  let review;
  try {
    const primary = addAdapter("Primary reviewer");
    const council = settings.council ? addAdapter("Independent council") : undefined;
    const verifier = settings.verify ? addAdapter("Independent verifier") : undefined;
    panel.update({ phase: "preparing", message: "Preparing review context…" });
    review = await reviewer.reviewCheckout({
      directory, baseRef: pr.base.sha, signal: reviewSignal, runSession: primary.run,
      ...(council ? { runCouncil: council.run } : {}),
      ...(verifier ? { runVerifier: verifier.run } : {}),
      reviewBudget: { maxTurns: settings.maxTurns, deadlineMs: settings.deadlineMinutes * 60000 },
      ...(settings.remoteChecks ? { githubChecks: { repository: target.repository, request: evidenceRequest } } : {}),
      ...(settings.linkedContext ? { githubPullRequest: { repository: target.repository, number: target.number, request: evidenceRequest } } : {}),
      ...(settings.feedback ? { githubHistory: { repository: target.repository, request: evidenceRequest } } : {}),
      generateCodeReviewGraph: false,
      onProgress: ({ completed, total }) => {
        if (!reviewSignal.aborted) panel.update({ completed, total });
      }
    });
  } catch (error) {
    if (blocked.signal.aborted) throw blocked.signal.reason;
    throw error;
  } finally { for (const adapter of adapters) adapter.dispose(); }
  reviewSignal.throwIfAborted();
  if (review.head !== pr.head.sha || review.base !== pr.base.sha || review.ancestor !== index.ancestor)
    throw problem("The review does not match the selected PR revisions.");
  await index.assertCurrent();
  signal.throwIfAborted();
  const report = reportText(review);
  panel.update({ report, completed: review.reviewed, total: review.total });
  if (!review.complete || review.omitted?.length || review.reviewed !== review.total) {
    panel.update({ phase: "incomplete", message: "Incomplete review. Publication disabled." });
    return;
  }
  if (settings.publication === "preview") {
    panel.update({ phase: "preview", message: "Review complete. Preview-only mode; nothing was published." });
    return;
  }

  // Keep the revision lock until the user explicitly publishes, cancels or
  // closes this panel. Declining the confirmation returns to the preview.
  while (await panel.waitForPublish(report)) {
    signal.throwIfAborted();
    const choice = await vscode.window.showWarningMessage("Publish this review as codex-pony[bot]?",
      { modal: true, detail: review.findings.length + " inline finding(s). This posts a nonblocking GitHub review comment, not an approval or merge." },
      "Publish review");
    if (signal.aborted || panel.disposed) return;
    if (choice !== "Publish review") continue;
    panel.update({ phase: "publishing", message: "Rechecking revisions and screening the review…" });
    await screenPrompt(binary, JSON.stringify({ summary: review.summary, findings: review.findings }), signal);
    signal.throwIfAborted();
    await index.assertCurrent();
    verifyPR(target, await readPR(), pr);
    const request = await verifiedApp(directory);
    signal.throwIfAborted();
    let submitted = false;
    const guardedRequest = createReviewRequest(request, target, pr, signal,
      body => screenPrompt(binary, body, signal), () => {
        submitted = true;
        panel.update({ phase: "sending", message: "Submitting GitHub review. This request cannot be recalled." });
      });
    let result;
    try {
      result = await reviewer.publishReview({ request: guardedRequest, repository: target.repository, number: target.number, review });
    } catch (error) {
      if (submitted) {
        panel.update({ phase: "uncertain", message: "GitHub publication outcome is unconfirmed. Check the PR before retrying." });
        void vscode.window.showWarningMessage("Codex Pony publication outcome is unconfirmed. Check the PR before retrying.");
        return;
      }
      throw error;
    }
    if (result?.existing !== true && (!submitted || !Number.isSafeInteger(result?.id) || result.id < 1 ||
        result.state !== "COMMENTED" || result.commit_id !== pr.head.sha || result.user?.login !== "codex-pony[bot]")) {
      panel.update({ phase: "uncertain", message: "GitHub did not confirm the exact bot review. Check the PR before retrying." });
      void vscode.window.showWarningMessage("Codex Pony could not verify the published review. Check the PR before retrying.");
      return;
    }
    const message = result?.existing ? "Codex Pony already reviewed these PR revisions." : "Codex Pony review published.";
    panel.update({ phase: result?.existing ? "existing" : "published", message });
    void vscode.window.showInformationMessage(message);
    return;
  }
}

function safeReviewError(error) {
  if (error?.name === "ReviewBudgetError") return "Review budget exhausted. No review was published; adjust Magic Settings and retry.";
  return error?.publicReviewMessage || (/^(?:Source sharing blocked:|Review source screening|Install Gitleaks locally)/.test(error?.message || "") ? error.message :
    "Review could not finish. Verify the local reviewer, exact checkout, Gitleaks, and App setup.");
}

function registerPonyReview(vscode, context) {
  const controllers = new Set();
  context.subscriptions.push({ dispose() {
    for (const controller of controllers) controller.abort();
  } });
  context.subscriptions.push(vscode.commands.registerCommand(COMMAND, async node => {
    if (!vscode.workspace.isTrusted || vscode.env.remoteName) {
      void vscode.window.showWarningMessage("Codex Pony review requires a trusted local VS Code workspace.");
      return;
    }
    try {
      const url = node ? (await resolveMergeTarget(vscode, node)).url :
        await vscode.window.showInputBox({ title: "Review with Codex Pony", prompt: "Exact GitHub pull request URL" });
      if (url === undefined && !node) return;
      const target = parseTarget(url);
      const session = await githubSession(vscode);
      if (!session?.accessToken) return;
      const api = githubUserAPI(session.accessToken);
      const readPR = () => api("repos/" + target.repository + "/pulls/" + target.number);
      const pr = verifyPR(target, await readPR());
      const directory = await selectCheckout(vscode, pr);
      if (!directory) return;
      const configuration = vscode.workspace.getConfiguration("sweetiebot");
      const settings = reviewSettings(configuration);
      const project = resolveChatgptReviewProjectUrl(configuration);
      await withReviewLock(context.globalStorageUri.fsPath, target, async () => {
        const reviewer = await selectReviewer(vscode, context, directory);
        if (!reviewer) return;
        const approved = await vscode.window.showWarningMessage("Review " + target.repository + " #" + target.number + " with GPT?",
          { modal: true, detail: "Destination: " + (project || "Regular ChatGPT chats") + "\n" + settingsDescription(settings) +
            "\n\nSend screened tracked source from the PR head and common ancestor, related code, prior review responses, and selected optional GitHub evidence to ChatGPT. Sweetiebot cannot verify project privacy, and chats may remain in account history. No tests or repository code will run, and GitHub publication requires a separate confirmation." },
          "Start review");
        if (approved !== "Start review") return;
        const controller = new AbortController();
        controllers.add(controller);
        let panel;
        try {
          panel = createReviewPanel(vscode, target, controller, settingsDescription(settings));
          await runReview(vscode, context, target, pr, directory, reviewer, readPR, panel, controller, settings, project);
        } catch (error) {
          if (controller.signal.aborted) return;
          const message = safeReviewError(error);
          panel?.update({ phase: "failed", message });
          void vscode.window.showErrorMessage("Codex Pony: " + message);
        } finally { controllers.delete(controller); }
      });
    } catch (error) {
      void vscode.window.showErrorMessage("Codex Pony: " + safeReviewError(error));
    }
  }));
}

module.exports = { COMMAND, parseTarget, verifyPR, verifyTurnRevision, checkoutMatches, overlaps, withReviewLock, reportText, createReviewRequest, registerPonyReview };
