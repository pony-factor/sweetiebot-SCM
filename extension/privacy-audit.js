"use strict";

const { execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");
const { createHash } = require("node:crypto");
const { existsSync } = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { resolvePythonExecutable } = require("./ui/python-runtime");

const run = promisify(execFile);
const maxBlob = 12 * 1024 * 1024;
const oidPattern = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const rulePattern = /^[a-z][a-z0-9.-]{0,100}$/;
const fingerprint = value => createHash("sha256").update(value).digest("hex").slice(0, 24);
const testCategories = new Set(["test-data-marker", "test-fixture-path"]);

function createSharedScanner(root, { signal, model = "", visionModel = "" } = {}) {
  const script = [path.join(__dirname, "sensitive-audit.py"), path.join(__dirname, "../scripts/sensitive-audit.py")].find(existsSync);
  if (!script) throw new Error("Shared privacy scanner unavailable.");
  const child = spawn(resolvePythonExecutable(), [script], { cwd: root, stdio: ["pipe", "pipe", "ignore"], signal, windowsHide: true });
  const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  let pending, failed = false;
  function fail() {
    failed = true;
    if (pending) {
      const { reject } = pending;
      pending = undefined;
      reject(new Error(signal?.aborted ? "Privacy audit cancelled." : "Shared privacy scanner unavailable."));
    }
  }
  child.on("error", fail);
  child.on("exit", fail);
  child.stdin.on("error", fail);
  lines.on("line", line => {
    if (!pending) { fail(); return; }
    const { resolve, reject } = pending;
    pending = undefined;
    try {
      const result = JSON.parse(line);
      if (!result || result.error) throw new Error();
      resolve(result);
    } catch { reject(new Error("Shared privacy scanner unavailable.")); }
  });
  function request(value) {
    if (failed || pending || signal?.aborted) return Promise.reject(new Error(signal?.aborted ? "Privacy audit cancelled." : "Shared privacy scanner unavailable."));
    return new Promise((resolve, reject) => {
      pending = { resolve, reject };
      child.stdin.write(JSON.stringify(value) + "\n", error => { if (error) fail(); });
    });
  }
  return {
    vision: Boolean(visionModel),
    async models() {
      const result = await request({ action: "models" });
      if (!Array.isArray(result.models)) throw new Error("Shared privacy scanner unavailable.");
      return result.models;
    },
    async scan(kind, data, filename = "", oid = "") {
      const result = await request({ action: "scan", kind, data: Buffer.from(data).toString("base64"), path: filename, oid, model, visionModel });
      if (!Array.isArray(result.rules) || !Array.isArray(result.issues) ||
          ![...result.rules, ...result.issues].every(value => typeof value === "string" && rulePattern.test(value))) {
        throw new Error("Shared privacy scanner returned invalid evidence.");
      }
      return result;
    },
    close() { fail(); lines.close(); child.stdin.end(); child.kill(); }
  };
}

// Test classification is independent of all exposure rules. It must never
// exempt fixture paths or synthetic-looking material from the shared scanner.
function testDataKinds(data, filename) {
  const text = Buffer.from(data).toString("utf8").normalize("NFKC");
  const kinds = [];
  if (/\b(?:synthetic[ _-]+(?:data|record|identity|fixture)|(?:dummy|mock|fake|sample|test)[ _-]+(?:data|record|fixture|identity|credentials)|generated[ _-]+test[ _-]+data)\b/i.test(text) ||
      /@(?:[a-z0-9-]+\.)*(?:example\.(?:com|net|org)|[a-z0-9-]+\.(?:test|invalid|example))\b/i.test(text)) kinds.push("test-data-marker");
  if (filename && /(?:^|\/)(?:tests?|__tests__|fixtures?|__fixtures__|testdata|test[-_ ]data|mocks?|__mocks__|specs?|snapshots?|__snapshots__)(?:\/|$)|(?:^|[._-])(?:test|spec|fixture|mock)\.[^/]+$/i.test(filename)) kinds.push("test-fixture-path");
  return kinds;
}

function remediation(kind) {
  if (testCategories.has(kind)) return "Verify the data is synthetic; independent exposure findings still require review.";
  if (/key|seed|token|credential|password|recovery-phrase|auth/.test(kind)) return "Review privately, revoke or rotate exposed credentials, and investigate access.";
  return "Review the candidate privately and assess disclosure, retention, and notification obligations.";
}

function refLabel(ref) {
  // Arbitrary branch names can themselves contain PII. Only fixed conventional
  // names are emitted; other refs are located by their tip and fingerprint.
  return /^(?:refs\/heads\/(?:main|master|develop|development)|refs\/remotes\/origin\/(?:main|master|develop))$/.test(ref)
    ? ref : "ref-" + fingerprint(ref);
}

async function git(root, args, signal) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, { GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" });
  try {
    const { stdout } = await run("git", ["-c", "core.fsmonitor=false", "-c", "protocol.allow=never", ...args], {
      cwd: root, env, signal, encoding: "buffer", maxBuffer: 64 * 1024 * 1024, timeout: 120000, windowsHide: true
    });
    return stdout;
  } catch {
    // Child process errors can contain raw historical object data and paths.
    throw new Error(signal?.aborted ? "Privacy audit cancelled." : "Unable to read a Git object or history segment.");
  }
}

async function auditRepository(root, { signal, progress = () => {}, scanner, detectTestData = false } = {}) {
  const check = () => { if (signal?.aborted) throw new Error("Privacy audit cancelled."); };
  check();
  if (!scanner || typeof scanner.scan !== "function") throw new Error("A shared scanner with local AI is required.");
  const read = args => { check(); return git(root, args, signal); };
  const report = {
    version: 2, scope: "Locally available Git history at captured ref tips and HEAD",
    complete: true, commitsScanned: 0, blobsScanned: 0, uninspectedBlobs: 0,
    refs: [], findings: [], gaps: [],
    testDataDetection: { enabled: detectTestData, findings: [], refFindings: [] },
    ai: { required: true, vision: Boolean(scanner.vision), objectsCompleted: 0, objectsIncomplete: 0 },
    limitations: [
      "No network fetch; remote refs may be stale. Reflog-only, dangling, inaccessible, and submodule histories are excluded.",
      "The shared sensitive-content engine uses deterministic rules, local text and vision inference, and native media extraction. Unsupported or incomplete inspection is recorded as a gap.",
      "Test data detection is optional and independent. Fixture paths and synthetic-looking material never suppress exposure checks.",
      "Nonstandard ref names and file paths are fingerprinted; use their Git tip, commit, and blob IDs to locate them privately.",
      "To resolve a ref, run git for-each-ref --format='%(objectname) %(refname)' locally and match its tip. To locate a blob, use git ls-tree -r <commit> locally.",
      "No remediation is performed. Separately authorize any history cleanup and coordinate with repository hosts and clone owners."
    ]
  };
  const gap = name => { report.complete = false; if (!report.gaps.includes(name)) report.gaps.push(name); };
  async function inspect(kind, data, filename = "", oid = "") {
    check();
    const result = await scanner.scan(kind, data, filename, oid);
    check();
    if (result.issues.length) {
      report.ai.objectsIncomplete++;
      for (const issue of result.issues) gap(issue);
    } else report.ai.objectsCompleted++;
    return { kinds: [...new Set([...result.rules, ...(detectTestData ? testDataKinds(data, filename) : [])])], incomplete: Boolean(result.issues.length) };
  }
  if ((await read(["rev-parse", "--is-shallow-repository"])).toString().trim() === "true") gap("Shallow history");
  const refs = (await read(["for-each-ref", "--format=%(objectname)%09%(refname)"])).toString().trimEnd().split("\n").filter(Boolean);
  const roots = new Map();
  for (const row of refs) {
    const [tip, ref] = row.split("\t");
    if (!oidPattern.test(tip) || !ref) { gap("Unrecognized ref"); continue; }
    roots.set(ref, tip);
  }
  try {
    const head = (await read(["rev-parse", "--verify", "HEAD"])).toString().trim();
    if (oidPattern.test(head)) roots.set("HEAD", head);
  } catch { check(); gap("HEAD unavailable (possibly unborn)"); }

  const memberships = new Map();
  for (const [ref, tip] of roots) {
    check();
    const label = ref === "HEAD" ? "HEAD" : refLabel(ref);
    const { kinds } = await inspect("ref", ref);
    const nameExposure = kinds.filter(kind => !testCategories.has(kind)).map(category => ({ category, remediation: remediation(category) }));
    if (detectTestData) for (const category of kinds.filter(kind => testCategories.has(kind))) {
      report.testDataDetection.refFindings.push({ ref: label, tip, category, remediation: remediation(category) });
    }
    report.refs.push({ ref: label, tip, kind: ref.startsWith("refs/heads/") ? "local-branch" : ref.startsWith("refs/remotes/") ? "remote-tracking" : ref.startsWith("refs/tags/") ? "tag" : "other", nameExposure });
    try {
      const commits = (await read(["rev-list", tip])).toString().trim().split("\n");
      for (const commit of commits) {
        if (!oidPattern.test(commit)) continue;
        if (!memberships.has(commit)) memberships.set(commit, []);
        memberships.get(commit).push(label);
      }
    } catch { check(); gap("One or more refs could not be traversed"); }
  }
  const blobs = new Map();
  const paths = new Map();
  const findings = new Map();
  function record(kind, source, commit, blob, pathId) {
    const id = [kind, source, blob || "", pathId || "", source === "commit-metadata" ? commit : ""].join(":");
    if (!findings.has(id)) findings.set(id, { category: kind, source, ...(blob ? { blob } : {}), ...(pathId ? { pathId } : {}), commits: [], refs: [], remediation: remediation(kind) });
    const entry = findings.get(id);
    if (entry.commits.at(-1) !== commit) entry.commits.push(commit);
    for (const ref of memberships.get(commit)) if (!entry.refs.includes(ref)) entry.refs.push(ref);
  }
  for (const commit of memberships.keys()) {
    check();
    try {
      const metadata = (await read(["cat-file", "commit", commit])).toString("utf8");
      const bodyAt = metadata.indexOf("\n\n");
      const headers = metadata.slice(0, bodyAt < 0 ? metadata.length : bodyAt).split("\n").filter(line => /^(author|committer|encoding) /.test(line)).join("\n");
      const body = bodyAt < 0 ? "" : metadata.slice(bodyAt + 2);
      for (const kind of (await inspect("commit-metadata", headers + "\n" + body)).kinds) record(kind, "commit-metadata", commit);
      const tree = await read(["ls-tree", "-r", "-l", "-z", commit]);
      for (const entry of tree.toString("utf8").split("\0").filter(Boolean)) {
        check();
        const match = /^(\d+) (\S+) ([a-f0-9]+)\s+(\d+|-)\t([\s\S]+)$/.exec(entry);
        if (!match || !oidPattern.test(match[3])) { gap("Unrecognized tree entry"); continue; }
        const [, , type, blob, size, filename] = match;
        if (type !== "blob") { if (type === "commit") gap("Submodule history excluded"); continue; }
        if (filename.includes("\ufffd")) gap("A path could not be decoded losslessly");
        const pathId = fingerprint(filename);
        if (!paths.has(pathId)) paths.set(pathId, await inspect("path", filename, filename));
        for (const kind of paths.get(pathId).kinds) record(kind, "path", commit, blob, pathId);
        // File type can depend on the historical extension. Reuse identical
        // bytes only within the same format, not across incompatible names.
        const key = blob + ":" + path.extname(filename).toLowerCase();
        if (!blobs.has(key)) {
          let result;
          if (size === "-" || Number(size) > maxBlob) {
            result = { kinds: ["uninspected-object"], incomplete: true };
            gap("Historical object exceeds the shared media size budget");
          } else {
            try {
              const buffer = await read(["cat-file", "blob", blob]);
              result = await inspect("blob", buffer, filename, blob);
              report.blobsScanned++;
            } catch { check(); result = { kinds: ["uninspected-object"], incomplete: true }; gap("Shared scanner or Git object unavailable"); }
          }
          if (result.incomplete) report.uninspectedBlobs++;
          // Test fixture classification belongs to the historical path, not
          // the shared blob. Do not carry a fixture path label to other paths.
          blobs.set(key, result.kinds.filter(kind => kind !== "test-fixture-path"));
        }
        for (const kind of blobs.get(key)) record(kind, "blob", commit, blob, pathId);
      }
      report.commitsScanned++;
    } catch { check(); gap("One or more commit snapshots could not be fully read"); }
    progress(report.commitsScanned, memberships.size);
  }
  report.findings = [...findings.values()].filter(item => !testCategories.has(item.category));
  report.testDataDetection.findings = [...findings.values()].filter(item => testCategories.has(item.category));
  check();
  return report;
}

function registerPrivacyAudit(vscode, context) {
  const uri = vscode.Uri.parse("sweetiebot-privacy-audit:/Exposure-report.json");
  let content = "";
  let running = false;
  const changed = new vscode.EventEmitter();
  context.subscriptions.push(changed, vscode.workspace.registerTextDocumentContentProvider("sweetiebot-privacy-audit", {
    onDidChange: changed.event, provideTextDocumentContent: () => content
  }));
  context.subscriptions.push(vscode.commands.registerCommand("sweetiebot.auditRepositoryPrivacy", async () => {
    if (!vscode.workspace.isTrusted || running) return;
    running = true;
    try {
      const extension = vscode.extensions.getExtension("vscode.git");
      const api = extension && (await extension.activate()).getAPI(1);
      const repositories = api?.repositories || [];
      if (!repositories.length) {
        await vscode.window.showInformationMessage("No Git repository is open.");
        return;
      }
      const choices = repositories.map((repository, index) => ({ label: repository.rootUri.fsPath, index }));
      const selected = choices.length === 1 ? choices[0] : await vscode.window.showQuickPick(choices, { placeHolder: "Choose a repository to audit locally" });
      if (!selected) return;
      const consent = await vscode.window.showWarningMessage("Scan locally available Git history with local AI and deterministic checks? Historical data will be sent only to the local Ollama server with cloud features disabled. No files or refs will be modified.", { modal: true }, "Audit");
      if (consent !== "Audit") return;
      const testDataOption = await vscode.window.showQuickPick([
        { label: "Detect test data", description: "Identify synthetic data and test fixtures in a separate report section", enabled: true },
        { label: "Do not detect test data", description: "Run all privacy exposure checks without separate fixture classification", enabled: false }
      ], { title: "Test Data Detection", placeHolder: "Test and fixture files are always scanned for real exposures" });
      if (!testDataOption) return;
      const detectTestData = testDataOption.enabled;
      const root = repositories[selected.index].rootUri.fsPath;
      let models;
      let inventory;
      try {
        inventory = createSharedScanner(root);
        models = await inventory.models();
      }
      catch { await vscode.window.showWarningMessage("Privacy audit requires the shared scanner and local Ollama with cloud features disabled. Repair Sweetiebot or set OLLAMA_NO_CLOUD=1 and restart Ollama."); return; }
      finally { inventory?.close(); }
      if (!models.length) { await vscode.window.showWarningMessage("Install a local Ollama chat model (preferably vision-capable) before auditing."); return; }
      const modelChoices = models.map(model => ({ label: model.name, description: model.vision ? "Text and images" : "Text only; visual inspection incomplete", model }));
      const choice = modelChoices.length === 1 ? modelChoices[0] : await vscode.window.showQuickPick(modelChoices, { placeHolder: "Choose an installed local AI model" });
      if (!choice) return;
      const visionChoices = modelChoices.filter(item => item.model.vision);
      const visionChoice = !choice.model.vision && visionChoices.length ? await vscode.window.showQuickPick(visionChoices, { placeHolder: "Choose a local vision model for photographs and document pages" }) : choice;
      if (!visionChoice && visionChoices.length) return;
      const report = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Repository privacy audit", cancellable: true }, async (progress, token) => {
        const controller = new AbortController();
        const subscription = token.onCancellationRequested(() => controller.abort());
        if (token.isCancellationRequested) controller.abort();
        let scanner;
        try {
          scanner = createSharedScanner(root, { signal: controller.signal, model: choice.model.name, visionModel: visionChoice?.model.vision ? visionChoice.model.name : "" });
          return await auditRepository(root, {
            scanner, detectTestData, signal: controller.signal, progress: (done, total) => progress.report({ message: done + " / " + total + " commits" })
          });
        } finally { scanner?.close(); subscription.dispose(); }
      });
      content = JSON.stringify(report, null, 2);
      changed.fire(uri);
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: false });
    } catch {
      await vscode.window.showWarningMessage("Privacy audit stopped or could not complete. No repository changes were made.");
    } finally { running = false; }
  }));
}

module.exports = { auditRepository, createSharedScanner, registerPrivacyAudit };
