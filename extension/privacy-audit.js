"use strict";

const { execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");
const { createHash } = require("node:crypto");
const { availableModels, createClassifier, categories: aiCategories } = require("./privacy-audit-ai");
const run = promisify(execFile);
const maxBlob = 8 * 1024 * 1024;
const oidPattern = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const fingerprint = value => createHash("sha256").update(value).digest("hex").slice(0, 24);
const rules = [
  ["private-key", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/],
  ["stellar-secret", /\bS[A-Z2-7]{55}\b/],
  ["access-token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{15,}|AIza[A-Za-z0-9_-]{35})\b/],
  ["credential-assignment", /\b(?:password|passwd|api[_ -]?key|client[_ -]?secret|access[_ -]?token|secret[_ -]?key)\s*["']?\s*[:=]\s*["']?[^\s"'<>]{8,}/i],
  ["credential-url", /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i],
  ["email-address", /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i],
  ["personal-identifier", /\b\d{3}-\d{2}-\d{4}\b|\b(?:passport|social security|national id|driver.?s licen[cs]e|date of birth|taxpayer id)\s*[:=]\s*\S+/i],
  ["phone-or-address", /\b(?:\+1[-. ]?)?\(?\d{3}\)?[-. ]\d{3}[-. ]\d{4}\b|\b\d{1,6}\s+[A-Z0-9 .'-]{2,45}\s+(?:street|avenue|road|drive|lane|boulevard|court|way)\b/i],
  ["financial-or-medical-data", /\b(?:bank account|routing number|credit card|medical record|patient id|account number)\s*[:=]\s*\S+/i],
  ["confidential-content", /\b(?:strictly confidential|attorney.client privileged|internal use only|non.disclosure agreement|confidential and proprietary|protected health information)\b/i],
  ["sensitive-metadata", /\b(?:GPSLatitude|GPSLongitude|GPSPosition|GPSCoordinates|GPSInfo|exif:GPS|locationCreated|xmp:CreatorTool|dc:creator|document author|device serial number)\b/i]
];
const remediation = {
  "ai-credential": "Verify the candidate privately, revoke and rotate exposed credentials, and review access logs.",
  "ai-personal-information": "Review the personal information privately and assess access, retention, and notification obligations.",
  "ai-identification-photo": "Review the suspected identity photograph privately, restrict access, and assess incident-response obligations.",
  "ai-confidential-document": "Confirm the classification privately, restrict access, and assess disclosure obligations.",
  "ai-sensitive-metadata": "Review the sensitive metadata privately and remove unnecessary fields from future copies.",
  "private-key": "Revoke or replace the key immediately; investigate use and remove exposure through a separately authorized process.",
  "stellar-secret": "Treat the seed as compromised. Review account signers, rotate or migrate signing authority, and investigate activity.",
  "access-token": "Revoke and rotate the token, review access logs, and replace dependent credentials.",
  "credential-assignment": "Verify the suspected credential privately; revoke and rotate it if real.",
  "credential-url": "Rotate embedded credentials and replace the URL with a secret reference.",
  "credential-file": "Review locally and rotate any credentials contained in the file.",
  "email-address": "Review personal contact information and assess access, retention, and notification obligations.",
  "personal-identifier": "Restrict access and review incident-response and notification obligations.",
  "phone-or-address": "Review personal contact or location information privately.",
  "financial-or-medical-data": "Restrict access and consult the applicable privacy and incident-response process.",
  "confidential-content": "Confirm classification, restrict access, and assess disclosure obligations.",
  "confidential-document-review": "Review the document locally; this format has not been fully decoded.",
  "identification-photo-review": "Review the image locally for identity documents, faces, or other personal information.",
  "image-review": "Review the image locally for identification photographs, screenshots, and embedded metadata.",
  "sensitive-metadata": "Review metadata locally and remove unnecessary sensitive fields from future copies.",
  "uninspected-object": "Inspect the object locally using a trusted format-specific tool; this audit did not fully scan it."
};

function scanText(text) {
  return rules.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
}

function scanPath(path) {
  const results = scanText(path);
  if (/(?:^|\/)(?:\.env(?:\.[^/]+)?|id_rsa|id_ed25519|credentials(?:\.[^/]+)?|secrets(?:\.[^/]+)?|[^/]+\.(?:pem|p12|pfx|key|kdbx))$/i.test(path)) results.push("credential-file");
  if (/(?:passport|identity|identification|driver[-_ ]?licen[cs]e|id[-_ ]?(?:card|photo)|selfie|kyc|ssn|tax[-_ ]?return|medical[-_ ]?record)/i.test(path)) results.push("personal-identifier");
  if (/(?:confidential|nda|private|payroll|personnel|bank[-_ ]?statement|investor[-_ ]?list)/i.test(path)) results.push("confidential-content");
  if (/\.(?:pdf|docx?|xlsx?|pptx?|odt|ods|rtf|zip|7z|rar|eml|msg)$/i.test(path)) results.push("confidential-document-review");
  if (/\.(?:jpe?g|png|gif|webp|heic|heif|avif|tiff?|bmp|svg|raw|dng)$/i.test(path)) {
    results.push(results.includes("personal-identifier") ? "identification-photo-review" : "image-review");
  }
  return results;
}

function scanBlob(buffer) {
  const results = new Set();
  const latin = buffer.toString("latin1");
  const png = buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  const jpeg = buffer[0] === 255 && buffer[1] === 216;
  const tiff = /^(?:II\x2a\x00|MM\x00\x2a)/.test(latin);
  const image = png || jpeg || tiff || /^(?:GIF8|RIFF....WEBP|.{4}ftyp(?:heic|heix|mif1|avif))/s.test(latin);
  if (image) results.add("image-review");
  if (image && (/Exif\x00\x00|eXIf|iTXt|tEXt|zTXt|XMP/i.test(latin))) results.add("sensitive-metadata");
  if (/^(?:%PDF-|PK\x03\x04|\xd0\xcf\x11\xe0|\x1f\x8b)/.test(latin)) results.add("confidential-document-review");
  const utf16 = buffer[0] === 255 && buffer[1] === 254;
  const utf16be = buffer[0] === 254 && buffer[1] === 255;
  const binary = buffer.includes(0) && !utf16 && !utf16be;
  if (binary) results.add("uninspected-object");
  let decoded = buffer.toString("utf8");
  if (utf16) decoded = buffer.toString("utf16le");
  if (utf16be) decoded = Buffer.from(buffer.subarray(0, buffer.length & ~1)).swap16().toString("utf16le");
  if (!binary && !utf16 && !utf16be && decoded.includes("\ufffd")) results.add("uninspected-object");
  for (const kind of scanText(decoded)) results.add(kind);
  if (binary) for (const kind of scanText(latin)) results.add(kind);
  if (decoded.startsWith("version https://git-lfs.github.com/spec/v1")) results.add("uninspected-object");
  return [...results];
}

// Optional local format readers receive historical bytes over stdin. Never
// materialize them in the checkout or send them to an external service.
function localText(command, args, buffer, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve("");
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, signal });
    const chunks = [];
    let length = 0;
    let failed = false;
    const timer = setTimeout(() => { failed = true; child.kill(); }, 20000);
    child.stdout.on("data", chunk => {
      length += chunk.length;
      if (length > 2 * 1024 * 1024) { failed = true; child.kill(); }
      else chunks.push(chunk);
    });
    child.stdin.on("error", () => {});
    child.on("error", () => { failed = true; clearTimeout(timer); resolve(""); });
    child.on("close", code => {
      clearTimeout(timer);
      resolve(!failed && code === 0 ? Buffer.concat(chunks).toString("utf8") : "");
    });
    child.stdin.end(buffer);
  });
}

async function inspectLocalFormats(buffer, kinds, signal) {
  let text = "";
  if (buffer.subarray(0, 5).toString() === "%PDF-") {
    text = await localText("pdftotext", ["-enc", "UTF-8", "-", "-"], buffer, signal);
  } else if (kinds.includes("image-review")) {
    text = await localText("tesseract", ["stdin", "stdout"], buffer, signal);
  }
  const detected = scanText(text);
  if (kinds.includes("image-review") &&
      /\b(?:passport|driver.?s licen[cs]e|identity card|identification card|national id|date of birth|document number|issuing authority)\b/i.test(text)) {
    detected.push("identification-photo-review");
  }
  return { categories: detected, text };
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

async function auditRepository(root, { signal, progress = () => {}, inspect = inspectLocalFormats, classifier } = {}) {
  const check = () => { if (signal?.aborted) throw new Error("Privacy audit cancelled."); };
  const read = args => { check(); return git(root, args, signal); };
  const report = {
    version: 1, scope: "Locally available Git history at captured ref tips and HEAD",
    complete: true, commitsScanned: 0, blobsScanned: 0, uninspectedBlobs: 0,
    refs: [], findings: [], gaps: [],
    ai: { enabled: Boolean(classifier), vision: Boolean(classifier?.vision), requestsCompleted: 0, requestsFailed: 0 },
    limitations: [
      "No network fetch; remote refs may be stale. Reflog-only, dangling, inaccessible, and submodule histories are excluded.",
      "Pattern and local AI matches are candidates, not verified secrets or personal data; absence of findings is not proof of safety.",
      "AI classification uses bounded overlapping text chunks and locally supported image formats. Truncation or failed classification is reported as a coverage gap.",
      "Optional local Tesseract OCR and pdftotext inspect supported images and PDFs when installed. No face recognition, archive expansion, or full office-document decoding. Images, documents, and unsupported objects remain review candidates.",
      "Nonstandard ref names and all file paths are fingerprinted; use their Git tip, commit, and blob IDs to locate them privately.",
      "To resolve a ref, run git for-each-ref --format='%(objectname) %(refname)' locally and match its tip. To locate a blob, use git ls-tree -r <commit> locally. Do not paste raw output into a shared report.",
      "No remediation is performed. Separately authorize any history cleanup and coordinate with repository hosts and clone owners."
    ]
  };
  const gap = name => { report.complete = false; if (!report.gaps.includes(name)) report.gaps.push(name); };
  if (!classifier) gap("AI classification unavailable");
  let aiStopped = false;
  async function classify(text, image) {
    const results = new Set();
    if (!classifier || aiStopped) return [];
    if (image && !classifier.vision) { gap("Local vision model unavailable"); return []; }
    // Bound model context and total work per object, retaining overlapping context.
    const maxChars = 64000;
    if (text.length > maxChars) gap("AI text limit exceeded; some content was not classified");
    const bounded = text.slice(0, maxChars);
    for (let offset = 0; offset < bounded.length || (offset === 0 && image); offset += 5500) {
      check();
      try {
        const output = await classifier.classify({ text: bounded.slice(offset, offset + 6000), image: offset === 0 ? image : undefined, signal });
        if (!Array.isArray(output) || output.some(kind => !aiCategories.includes(kind))) throw new Error("Invalid category");
        for (const kind of output) results.add(kind);
        report.ai.requestsCompleted++;
      } catch {
        check();
        report.ai.requestsFailed++;
        gap("Local AI classification failed; remaining content was not AI-classified");
        aiStopped = true;
        break;
      }
    }
    return [...results];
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

  // Enumerate each captured tip, rather than resolving moving ref names later.
  // This also produces exact reachability, including branches that removed a file.
  const memberships = new Map();
  for (const [ref, tip] of roots) {
    check();
    const label = ref === "HEAD" ? "HEAD" : refLabel(ref);
    report.refs.push({ ref: label, tip, kind: ref.startsWith("refs/heads/") ? "local-branch" : ref.startsWith("refs/remotes/") ? "remote-tracking" : ref.startsWith("refs/tags/") ? "tag" : "other", nameExposure: [...new Set([...scanText(ref), ...await classify(ref)])].map(category => ({ category, remediation: remediation[category] })) });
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
  const pathClassifications = new Map();
  const findings = new Map();
  function record(kind, source, commit, blob, pathId) {
    const id = [kind, source, blob || "", pathId || "", source === "commit-metadata" ? commit : ""].join(":");
    if (!findings.has(id)) findings.set(id, { category: kind, source, ...(blob ? { blob } : {}), ...(pathId ? { pathId } : {}), commits: [], refs: [], remediation: remediation[kind] });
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
      for (const kind of new Set([...scanText(headers + "\n" + body), ...await classify(headers + "\n" + body)])) record(kind, "commit-metadata", commit);
      const tree = await read(["ls-tree", "-r", "-l", "-z", commit]);
      for (const entry of tree.toString("utf8").split("\0").filter(Boolean)) {
        check();
        const match = /^(\d+) (\S+) ([a-f0-9]+)\s+(\d+|-)\t([\s\S]+)$/.exec(entry);
        if (!match || !oidPattern.test(match[3])) { gap("Unrecognized tree entry"); continue; }
        const [, , type, blob, size, path] = match;
        if (type !== "blob") { if (type === "commit") gap("Submodule history excluded"); continue; }
        const pathId = fingerprint(path);
        if (!pathClassifications.has(pathId)) pathClassifications.set(pathId, await classify(path));
        const pathKinds = [...new Set([...scanPath(path), ...pathClassifications.get(pathId)])];
        if (pathKinds.some(kind => ["image-review", "identification-photo-review", "confidential-document-review"].includes(kind))) gap("Objects require additional local inspection");
        for (const kind of pathKinds) record(kind, "path", commit, blob, pathId);
        if (!blobs.has(blob)) {
          let kinds;
          if (Number(size) > maxBlob || size === "-") kinds = ["uninspected-object"];
          else {
            try {
              const buffer = await read(["cat-file", "blob", blob]);
              kinds = scanBlob(buffer);
              const image = kinds.includes("image-review");
              const document = kinds.includes("confidential-document-review");
              let text = "";
              if (image || document) {
                const extracted = await inspect(buffer, kinds, signal);
                kinds = [...new Set([...kinds, ...extracted.categories])];
                text = extracted.text || "";
                if (!text && document) gap("Document text extraction unavailable or empty");
                check();
              } else if (buffer[0] === 255 && buffer[1] === 254) {
                text = buffer.toString("utf16le");
              } else if (buffer[0] === 254 && buffer[1] === 255) {
                text = Buffer.from(buffer.subarray(0, buffer.length & ~1)).swap16().toString("utf16le");
              } else if (!kinds.includes("uninspected-object")) {
                text = buffer.toString("utf8");
              }
              const visionImage = image && (buffer[0] === 255 && buffer[1] === 216 ||
                buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ||
                /^RIFF....WEBP/s.test(buffer.toString("latin1", 0, 12)));
              if (image && !visionImage) gap("Image format requires additional local vision inspection");
              if (image && !classifier?.vision) gap("Local vision model unavailable");
              kinds = [...new Set([...kinds, ...await classify(text, visionImage && classifier?.vision ? buffer : undefined)])];
              report.blobsScanned++;
            } catch { check(); kinds = ["uninspected-object"]; }
          }
          if (kinds.includes("uninspected-object") || kinds.includes("confidential-document-review") || kinds.includes("image-review")) {
            report.uninspectedBlobs++;
            gap("Objects require additional local inspection");
          }
          blobs.set(blob, kinds);
        }
        for (const kind of blobs.get(blob)) record(kind, "blob", commit, blob, pathId);
      }
      report.commitsScanned++;
    } catch { check(); gap("One or more commit snapshots could not be fully read"); }
    progress(report.commitsScanned, memberships.size);
  }
  report.findings = [...findings.values()];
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
      let models;
      try { models = await availableModels(); }
      catch { await vscode.window.showWarningMessage("Privacy audit requires local Ollama with cloud features disabled and a verifiable cloud status. Set OLLAMA_NO_CLOUD=1, restart Ollama, and retry."); return; }
      if (!models.length) { await vscode.window.showWarningMessage("Install a local Ollama chat model (preferably vision-capable) before auditing."); return; }
      const modelChoices = models.map(model => ({ label: model.name, description: model.vision ? "Text and images" : "Text only; visual inspection incomplete", model }));
      const choice = modelChoices.length === 1 ? modelChoices[0] : await vscode.window.showQuickPick(modelChoices, { placeHolder: "Choose an installed local AI model" });
      if (!choice) return;
      const classifier = createClassifier(choice.model);
      const report = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Repository privacy audit", cancellable: true }, async (progress, token) => {
        const controller = new AbortController();
        const subscription = token.onCancellationRequested(() => controller.abort());
        if (token.isCancellationRequested) controller.abort();
        try {
          return await auditRepository(repositories[selected.index].rootUri.fsPath, {
            classifier, signal: controller.signal, progress: (done, total) => progress.report({ message: done + " / " + total + " commits" })
          });
        } finally { subscription.dispose(); }
      });
      content = JSON.stringify(report, null, 2);
      changed.fire(uri);
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: false });
    } catch {
      await vscode.window.showWarningMessage("Privacy audit stopped or could not complete. No repository changes were made.");
    } finally { running = false; }
  }));
}

module.exports = { auditRepository, scanBlob, scanPath, registerPrivacyAudit };
