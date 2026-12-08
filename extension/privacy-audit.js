"use strict";

const { execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");
const { createHash } = require("node:crypto");
const { availableModels, createClassifier, categories: aiCategories } = require("./privacy-audit-ai");
const { inspectZip, textFromXml, validCard, validStellarSeed } = require("./privacy-audit-formats");
const run = promisify(execFile);
const maxBlob = 8 * 1024 * 1024;
const oidPattern = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const fingerprint = value => createHash("sha256").update(value).digest("hex").slice(0, 24);
const rules = [
  ["private-key", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/],
  ["stellar-secret", /\bS[A-Z2-7]{55}\b/],
  ["access-token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{15,}|AIza[A-Za-z0-9_-]{35})\b/],
  ["additional-service-token", /\b(?:glpat-[A-Za-z0-9_-]{15,}|npm_[A-Za-z0-9]{30,}|pypi-[A-Za-z0-9_-]{30,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|rk_live_[A-Za-z0-9]{16,}|SG\.[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{25,}|hf_[A-Za-z0-9]{20,}|dop_v1_[a-f0-9]{32,}|xapp-[A-Za-z0-9-]{20,}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{12,})\b/],
  ["credential-assignment", /\b(?:password|passwd|api[_ -]?key|client[_ -]?secret|access[_ -]?token|secret[_ -]?key)\s*["']?\s*[:=]\s*["']?[^\s"'<>]{8,}/i],
  ["credential-url", /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i],
  ["session-credential", /\b(?:authorization\s*:\s*(?:bearer|basic)\s+[A-Za-z0-9+/=_-]{12,}|(?:session[_-]?id|refresh[_-]?token|cookie[_-]?secret|webhook[_-]?secret)\s*["']?\s*[:=]\s*["']?[A-Za-z0-9+/=_-]{12,})/i],
  ["email-address", /[\p{L}\p{N}.!#$%&'*+/=?^_\x60{|}~-]+@(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+(?:[\p{L}]{2,63}|xn--[a-z0-9-]{2,59})\b/iu],
  ["obfuscated-email-address", /\b[A-Z0-9._%+-]+\s*(?:\[\s*at\s*\]|\(\s*at\s*\)|\s+at\s+)\s*[A-Z0-9-]+(?:\s*(?:\[\s*dot\s*\]|\(\s*dot\s*\)|\s+dot\s+|\.)\s*[A-Z0-9-]+)+\b/i],
  ["personal-identifier", /\b\d{3}-\d{2}-\d{4}\b|\b(?:passport|social security|national id|driver.?s licen[cs]e|date of birth|taxpayer id)\s*[:=]\s*\S+/i],
  ["phone-number", /(?:\b(?:\+?1[-. ]?)?\(?\d{3}\)?[-. ]\d{3}[-. ]\d{4}\b|\+\d{1,3}(?:[ .()-]+\d{1,5}){2,5}\b)/],
  ["physical-address", /(?:\b\d{1,6}[A-Z]?(?:[-/]\d{1,6})?[ \t]+(?:[\p{L}\p{N}.'’#-]+[ \t]+){1,7}(?:street|st|avenue|ave|road|rd|drive|dr|lane|ln|boulevard|blvd|court|ct|way|place|pl|terrace|ter|circle|cir|parkway|pkwy|highway|hwy|trail|trl|square|sq|close|crescent|cres|rue|strasse|straße)\b|\b(?:p\.?[ \t]*o\.?[ \t]*box|post office box|apartado postal|case postale)[ \t]+\d+\b|\b(?:rue|avenue|boulevard|chemin|calle|avenida|via|viale|rua|estrada|strada|straat|straße|strasse)[ \t]+(?:[\p{L}.'’-]+[ \t]+){1,6}\d{1,6}[A-Z]?\b|\b[\p{L}.'’-]+(?:straße|strasse|weg|gasse|platz|straat|laan|plein)[ \t]+\d{1,6}[A-Z]?\b)/iu],
  ["physical-address", /(?:\b(?:street[_ -]?address|address[_ -]?line[_ -]?[12]|residential[_ -]?address|home[_ -]?address|mailing[_ -]?address|physical[_ -]?address|postal[_ -]?address|billing[_ -]?address|shipping[_ -]?address)\b["']?\s*[:=]\s*["']?\s*\d{1,6}[A-Z]?[ \t]+[\p{L}\p{N}.'’# -]{3,80}|\b\d{1,6}[ \t]+(?:rue|avenue|boulevard|chemin|calle|avenida|via|rua)[ \t]+[\p{L}.'’ -]{3,80})/iu],
  ["financial-or-medical-data", /\b(?:bank account|routing number|credit card|medical record|patient id|account number)\s*[:=]\s*\S+/i],
  ["confidential-content", /\b(?:strictly confidential|attorney.client privileged|internal use only|non.disclosure agreement|confidential and proprietary|protected health information)\b/i],
  ["sensitive-metadata", /\b(?:GPSLatitude|GPSLongitude|GPSPosition|GPSCoordinates|GPSInfo|exif:GPS|locationCreated|xmp:CreatorTool|dc:creator|document author|device serial number)\b/i]
];
const remediation = {
  "ai-credential": "Verify the candidate privately, revoke and rotate exposed credentials, and review access logs.",
  "ai-email-address": "Review the email address privately and assess access, retention, and notification obligations.",
  "ai-physical-address": "Review the suspected residential, mailing, or other physical address privately and assess disclosure risk.",
  "ai-test-data": "Verify that the data is truly synthetic and was not derived from real people, credentials, or confidential records.",
  "test-data-marker": "Verify the apparent sample or synthetic data privately; all independent exposure findings still require review.",
  "test-fixture-path": "Review the test or fixture file for real data copied into tests; the path alone does not establish that the contents are synthetic.",
  "ai-personal-information": "Review the personal information privately and assess access, retention, and notification obligations.",
  "ai-identification-photo": "Review the suspected identity photograph privately, restrict access, and assess incident-response obligations.",
  "ai-confidential-document": "Confirm the classification privately, restrict access, and assess disclosure obligations.",
  "ai-sensitive-metadata": "Review the sensitive metadata privately and remove unnecessary fields from future copies.",
  "stellar-secret-validated": "A seed-shaped value has a valid Stellar version and checksum. Treat it as compromised and review signing authority immediately.",
  "payment-card-candidate": "Review the checksum-valid card-number candidate privately; restrict access and assess payment-data obligations.",
  "additional-service-token": "Verify privately, revoke and rotate any real token, and review service access.",
  "session-credential": "Invalidate affected sessions or rotate the signing secret and investigate access.",
  "private-key": "Revoke or replace the key immediately; investigate use and remove exposure through a separately authorized process.",
  "stellar-secret": "Treat the seed as compromised. Review account signers, rotate or migrate signing authority, and investigate activity.",
  "access-token": "Revoke and rotate the token, review access logs, and replace dependent credentials.",
  "credential-assignment": "Verify the suspected credential privately; revoke and rotate it if real.",
  "credential-url": "Rotate embedded credentials and replace the URL with a secret reference.",
  "credential-file": "Review locally and rotate any credentials contained in the file.",
  "email-address": "Review personal contact information and assess access, retention, and notification obligations.",
  "personal-identifier": "Restrict access and review incident-response and notification obligations.",
  "phone-number": "Review the telephone number privately and assess disclosure risk.",
  "physical-address": "Review the physical or mailing address privately and assess disclosure risk.",
  "obfuscated-email-address": "Review the potentially obfuscated email address privately and assess disclosure risk.",
  "financial-or-medical-data": "Restrict access and consult the applicable privacy and incident-response process.",
  "confidential-content": "Confirm classification, restrict access, and assess disclosure obligations.",
  "confidential-document-review": "Review the document locally; this format has not been fully decoded.",
  "identification-photo-review": "Review the image locally for identity documents, faces, or other personal information.",
  "image-review": "Review the image locally for identification photographs, screenshots, and embedded metadata.",
  "sensitive-metadata": "Review metadata locally and remove unnecessary sensitive fields from future copies.",
  "uninspected-object": "Inspect the object locally using a trusted format-specific tool; this audit did not fully scan it."
};

const testCategories = new Set(["test-data-marker", "test-fixture-path", "ai-test-data"]);

function scanText(text) {
  const normalized = text.normalize("NFKC");
  const results = [...new Set(rules.filter(([, pattern]) => pattern.test(normalized)).map(([name]) => name))];
  if (/\b(?:synthetic[ _-]+(?:data|record|identity|fixture)|(?:dummy|mock|fake|sample|test)[ _-]+(?:data|record|fixture|identity|credentials)|generated[ _-]+test[ _-]+data)\b/i.test(normalized) ||
      /@(?:[a-z0-9-]+\.)*(?:example\.(?:com|net|org)|[a-z0-9-]+\.(?:test|invalid|example))\b/i.test(normalized)) {
    results.push("test-data-marker");
  }
  if (validStellarSeed(text)) results.push("stellar-secret-validated");
  if (validCard(text)) results.push("payment-card-candidate");
  return results;
}

function scanPath(path) {
  const results = scanText(path);
  if (/(?:^|\/)(?:tests?|__tests__|fixtures?|__fixtures__|testdata|test[-_ ]data|mocks?|__mocks__|specs?|snapshots?|__snapshots__)(?:\/|$)|(?:^|[._-])(?:test|spec|fixture|mock)\.[^/]+$/i.test(path)) results.push("test-fixture-path");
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
function localText(command, args, buffer, signal, binaryOutput = false) {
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
      resolve(!failed && code === 0 ? (binaryOutput ? Buffer.concat(chunks) : Buffer.concat(chunks).toString("utf8")) : "");
    });
    child.stdin.end(buffer);
  });
}

async function inspectLocalFormats(buffer, kinds, signal) {
  let text = "";
  let incomplete = false;
  const images = [];
  const detected = new Set();
  const isPdf = buffer.subarray(0, 5).toString() === "%PDF-";
  if (isPdf) {
    const pdfText = await localText("pdftotext", ["-enc", "UTF-8", "-", "-"], buffer, signal);
    const metadata = await localText("pdfinfo", ["-meta", "-"], buffer, signal);
    const info = await localText("pdfinfo", ["-"], buffer, signal);
    text = [pdfText, metadata, info].filter(Boolean).join("\n");
    if (!pdfText) incomplete = true;
    const pages = Number(/^Pages:\s*(\d+)/m.exec(info)?.[1]);
    if (!pages || pages > 12) incomplete = true;
    // Render up to twelve pages over stdin/stdout for scanned IDs, pictures,
    // and confidential content invisible to PDF text extraction.
    for (let page = 1; page <= Math.min(pages || 1, 12); page++) {
      if (signal?.aborted) break;
      const image = await localText("pdftoppm", ["-png", "-scale-to", "1500", "-f", String(page), "-l", String(page), "-singlefile", "-"], buffer, signal, true);
      if (!Buffer.isBuffer(image) || !image.length) { incomplete = true; continue; }
      images.push(image);
      const ocr = await localText("tesseract", ["stdin", "stdout"], image, signal);
      if (ocr) text += "\n" + ocr;
    }
  } else if (buffer.readUInt32LE?. && buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50) {
    const archive = inspectZip(buffer);
    incomplete = archive.incomplete;
    for (const member of archive.entries) {
      for (const kind of scanPath(member.name)) detected.add(kind);
      for (const kind of scanBlob(member.content)) detected.add(kind);
      const memberKinds = scanBlob(member.content);
      if (memberKinds.includes("image-review")) {
        if (images.length < 12 && isVisionImage(member.content)) {
          images.push(member.content);
          const ocr = await localText("tesseract", ["stdin", "stdout"], member.content, signal);
          if (ocr) text += "\n" + ocr;
          const meta = await localText("exiftool", ["-json", "-"], member.content, signal);
          if (meta) text += "\n" + meta;
        } else incomplete = true;
      } else if (!memberKinds.includes("uninspected-object") && !memberKinds.includes("confidential-document-review")) {
        const decoded = member.content.toString("utf8");
        text += "\n" + member.name + "\n" + (/\.(?:xml|rels|html?)$/i.test(member.name) ? textFromXml(decoded) : decoded);
      } else incomplete = true;
      if (text.length > 2 * 1024 * 1024) { incomplete = true; break; }
    }
  } else if (kinds.includes("image-review")) {
    text = await localText("tesseract", ["stdin", "stdout"], buffer, signal);
    const metadata = await localText("exiftool", ["-json", "-"], buffer, signal);
    if (metadata) text += "\n" + metadata;
  } else incomplete = true;
  for (const kind of scanText(text)) detected.add(kind);
  if ((kinds.includes("image-review") || images.length) &&
      /\b(?:passport|driver.?s licen[cs]e|identity card|identification card|national id|date of birth|document number|issuing authority)\b/i.test(text)) {
    detected.add("identification-photo-review");
  }
  return { categories: [...detected], text, images, incomplete };
}

function isVisionImage(buffer) {
  return buffer[0] === 255 && buffer[1] === 216 ||
    buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ||
    /^RIFF....WEBP/s.test(buffer.toString("latin1", 0, 12));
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

async function auditRepository(root, { signal, progress = () => {}, inspect = inspectLocalFormats, classifier, detectTestData = false } = {}) {
  const check = () => { if (signal?.aborted) throw new Error("Privacy audit cancelled."); };
  const read = args => { check(); return git(root, args, signal); };
  const report = {
    version: 1, scope: "Locally available Git history at captured ref tips and HEAD",
    complete: true, commitsScanned: 0, blobsScanned: 0, uninspectedBlobs: 0,
    refs: [], findings: [], gaps: [],
    testDataDetection: { enabled: detectTestData, findings: [], refFindings: [] },
    ai: { enabled: Boolean(classifier), vision: Boolean(classifier?.vision), requestsCompleted: 0, requestsFailed: 0 },
    limitations: [
      "No network fetch; remote refs may be stale. Reflog-only, dangling, inaccessible, and submodule histories are excluded.",
      "Pattern and local AI matches are candidates, not verified secrets or personal data; absence of findings is not proof of safety.",
      "Test data detection is an optional independent review category. Test paths, reserved domains, or AI test-data labels never suppress potential privacy exposures.",
      "AI classification uses bounded overlapping text chunks and locally supported image formats. Truncation or failed classification is reported as a coverage gap.",
      "Bounded in-memory ZIP/Office extraction, optional local OCR, PDF rendering/text, and metadata tools inspect supported documents and images. Nested, encrypted, oversized, or unsupported members remain review candidates. No identification of individuals.",
      "Nonstandard ref names and all file paths are fingerprinted; use their Git tip, commit, and blob IDs to locate them privately.",
      "To resolve a ref, run git for-each-ref --format='%(objectname) %(refname)' locally and match its tip. To locate a blob, use git ls-tree -r <commit> locally. Do not paste raw output into a shared report.",
      "No remediation is performed. Separately authorize any history cleanup and coordinate with repository hosts and clone owners."
    ]
  };
  const gap = name => { report.complete = false; if (!report.gaps.includes(name)) report.gaps.push(name); };
  if (!classifier) gap("AI classification unavailable");
  const includeCategory = kind => detectTestData || !testCategories.has(kind);
  let consecutiveAiFailures = 0;
  let aiStopped = false;
  async function classify(text, image) {
    const results = new Set();
    if (!classifier || aiStopped) return [];
    if (image && !classifier.vision) { gap("Local vision model unavailable"); return []; }
    // Bound model context and total work per object, retaining overlapping context.
    const maxChars = 256000;
    if (text.length > maxChars) gap("AI text limit exceeded; some content was not classified");
    const bounded = text.slice(0, maxChars);
    for (let offset = 0; offset < bounded.length || (offset === 0 && image); offset += 5500) {
      check();
      try {
        const output = await classifier.classify({ text: bounded.slice(offset, offset + 6000), image: offset === 0 ? image : undefined, signal });
        if (!Array.isArray(output) || output.some(kind => !aiCategories.includes(kind))) throw new Error("Invalid category");
        for (const kind of output) if (includeCategory(kind)) results.add(kind);
        report.ai.requestsCompleted++;
        consecutiveAiFailures = 0;
      } catch {
        check();
        report.ai.requestsFailed++;
        gap("One or more local AI classifications failed");
        if (++consecutiveAiFailures >= 3) {
          gap("Repeated local AI failures; remaining content was not AI-classified");
          aiStopped = true;
          break;
        }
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
    const refCategories = [...new Set([...scanText(ref), ...await classify(ref)])].filter(includeCategory);
    const nameExposure = refCategories.filter(kind => !testCategories.has(kind)).map(category => ({ category, remediation: remediation[category] }));
    if (detectTestData) for (const category of refCategories.filter(kind => testCategories.has(kind))) {
      report.testDataDetection.refFindings.push({ ref: label, tip, category, remediation: remediation[category] });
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
  const pathClassifications = new Map();
  const findings = new Map();
  function record(kind, source, commit, blob, pathId) {
    if (!includeCategory(kind)) return;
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
              let extractedImages = [];
              if (image || document) {
                const extracted = await inspect(buffer, kinds, signal);
                kinds = [...new Set([...kinds, ...extracted.categories])];
                text = extracted.text || "";
                extractedImages = extracted.images || [];
                if (extracted.incomplete) gap("Archive or document extraction incomplete");
                if (!text && document) gap("Document text extraction unavailable or empty");
                check();
              } else if (buffer[0] === 255 && buffer[1] === 254) {
                text = buffer.toString("utf16le");
              } else if (buffer[0] === 254 && buffer[1] === 255) {
                text = Buffer.from(buffer.subarray(0, buffer.length & ~1)).swap16().toString("utf16le");
              } else if (!kinds.includes("uninspected-object")) {
                text = buffer.toString("utf8");
              }
              const visionImage = image && isVisionImage(buffer);
              if (image && !visionImage) gap("Image format requires additional local vision inspection");
              if (image && !classifier?.vision) gap("Local vision model unavailable");
              kinds = [...new Set([...kinds, ...await classify(text, visionImage && classifier?.vision ? buffer : undefined)])];
              if (extractedImages.length && !classifier?.vision) gap("Embedded images require local vision inspection");
              if (classifier?.vision) for (const page of extractedImages) {
                kinds = [...new Set([...kinds, ...await classify("", page)])];
              }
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
      let models;
      try { models = await availableModels(); }
      catch { await vscode.window.showWarningMessage("Privacy audit requires local Ollama with cloud features disabled and a verifiable cloud status. Set OLLAMA_NO_CLOUD=1, restart Ollama, and retry."); return; }
      if (!models.length) { await vscode.window.showWarningMessage("Install a local Ollama chat model (preferably vision-capable) before auditing."); return; }
      const modelChoices = models.map(model => ({ label: model.name, description: model.vision ? "Text and images" : "Text only; visual inspection incomplete", model }));
      const choice = modelChoices.length === 1 ? modelChoices[0] : await vscode.window.showQuickPick(modelChoices, { placeHolder: "Choose an installed local AI model" });
      if (!choice) return;
      const visionChoices = modelChoices.filter(item => item.model.vision);
      const visionChoice = !choice.model.vision && visionChoices.length ? await vscode.window.showQuickPick(visionChoices, { placeHolder: "Choose a local vision model for photographs and document pages" }) : choice;
      if (!visionChoice && visionChoices.length) return;
      const classifier = createClassifier(choice.model, { visionModel: visionChoice?.model.vision ? visionChoice.model : undefined, detectTestData });
      const report = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Repository privacy audit", cancellable: true }, async (progress, token) => {
        const controller = new AbortController();
        const subscription = token.onCancellationRequested(() => controller.abort());
        if (token.isCancellationRequested) controller.abort();
        try {
          return await auditRepository(repositories[selected.index].rootUri.fsPath, {
            classifier, detectTestData, signal: controller.signal, progress: (done, total) => progress.report({ message: done + " / " + total + " commits" })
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
