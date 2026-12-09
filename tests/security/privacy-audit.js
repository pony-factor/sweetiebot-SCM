"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { auditRepository, createSharedScanner } = require("../../extension/privacy-audit");

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sweetiebot-audit-"));
  const jobs = fs.mkdtempSync(path.join(os.tmpdir(), "sweetiebot-audit-jobs-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  const email = "private.person@fictional-scan-fixture.dev";
  const filename = "private-" + email + ".txt";
  const secret = "0x" + Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, "0")).join("");
  let cloudDisabled = true;
  let requests = 0;
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => {
      const payload = body ? JSON.parse(body) : {};
      let result;
      if (request.url === "/api/status") result = { cloud: { disabled: cloudDisabled } };
      else if (request.url === "/api/tags") result = { models: [{ name: "fixture:7b", digest: "a".repeat(64) }] };
      else if (request.url === "/api/show") result = { capabilities: ["completion"], model_info: { fixture: true } };
      else if (request.url === "/api/chat") {
        requests++;
        assert.equal(payload.model, "fixture:7b:local");
        const lines = JSON.parse(payload.messages[1].content).lines;
        const items = lines.filter(([, text]) => text.includes("private conversation")).map(([line]) => ({ line, kind: "private-correspondence" }));
        result = { done: true, message: { content: JSON.stringify({ items }) } };
      } else { response.writeHead(404).end(); return; }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(result));
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(11434, "127.0.0.1", resolve);
  });
  const priorEndpoint = process.env.SCM_TOOLKIT_AI_OLLAMA_URL;
  const priorJobs = process.env.SWEETIEBOT_COMMIT_JOBS;
  process.env.SCM_TOOLKIT_AI_OLLAMA_URL = "http://127.0.0.1:11434";
  process.env.SWEETIEBOT_COMMIT_JOBS = jobs;
  let scanner;
  try {
    git("init", "-b", "main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.test");
    fs.mkdirSync(path.join(root, "tests"));
    fs.writeFileSync(path.join(root, "tests", filename),
      "ETH_PRIVATE_KEY=" + secret + "\n" + email + "\nfictional [at] mailbox [dot] dev\nsynthetic test data\nprivate conversation\n");
    fs.writeFileSync(path.join(root, "unsupported.bin"), Buffer.from([0, 255, 1, 254]));
    git("add", ".");
    git("commit", "-m", "fixture");
    const first = git("rev-parse", "HEAD");
    git("branch", "private-" + email);
    git("rm", "tests/" + filename, "unsupported.bin");
    git("commit", "-m", "remove fixtures");
    const beforeRefs = git("show-ref");
    const beforeStatus = git("status", "--porcelain");

    scanner = createSharedScanner(root, { model: "fixture:7b" });
    assert.deepEqual(await scanner.models(), [{ name: "fixture:7b", vision: false }]);
    const report = await auditRepository(root, { scanner, detectTestData: true });
    assert.ok(requests > 0, "The historical audit must call the shared local classifier");
    assert.ok(report.ai.required);
    assert.ok(report.ai.objectsCompleted > 0);
    assert.equal(report.commitsScanned, 2);
    assert.equal(report.blobsScanned, 2);
    assert.equal(report.complete, false);
    assert.ok(report.gaps.includes("unsupported-binary"));
    const credential = report.findings.find(item => item.category === "raw-signing-key" && item.source === "blob");
    assert.ok(credential, "The canonical signing-key rule must inspect deleted historical blobs");
    assert.deepEqual(credential.commits, [first]);
    assert.ok(credential.refs.includes("refs/heads/main"));
    assert.ok(credential.refs.some(ref => ref.startsWith("ref-")));
    assert.ok(report.findings.some(item => item.category === "private-email"));
    assert.ok(report.findings.some(item => item.category === "obfuscated-email"));
    assert.ok(report.findings.some(item => item.category === "private-correspondence"));
    assert.ok(report.refs.some(ref => ref.nameExposure.some(item => item.category === "private-email")));
    assert.ok(report.testDataDetection.findings.some(item => item.category === "test-fixture-path"));
    assert.ok(report.testDataDetection.findings.some(item => item.category === "test-data-marker"));
    assert.ok(!report.findings.some(item => item.category.startsWith("test-")));
    for (const raw of [secret, email, filename, "private conversation", root]) assert.ok(!JSON.stringify(report).includes(raw));

    const withoutTests = await auditRepository(root, { scanner });
    assert.deepEqual(withoutTests.testDataDetection, { enabled: false, findings: [], refFindings: [] });
    assert.ok(withoutTests.findings.some(item => item.category === "raw-signing-key"));
    assert.equal(git("show-ref"), beforeRefs);
    assert.equal(git("status", "--porcelain"), beforeStatus);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(auditRepository(root, { scanner, signal: controller.signal }), /cancelled/);
    await assert.rejects(auditRepository(root), /shared scanner/);

    cloudDisabled = false;
    await assert.rejects(scanner.models(), /unavailable/);
    const beforeRequests = requests;
    const blocked = await scanner.scan("blob", Buffer.from(email), "fixture.txt");
    assert.ok(blocked.issues.includes("audit-local-ai-unavailable"));
    assert.ok(blocked.rules.includes("private-email"), "AI failure must not erase deterministic evidence");
    assert.equal(requests, beforeRequests);
  } finally {
    scanner?.close();
    await new Promise(resolve => server.close(resolve));
    if (priorEndpoint === undefined) delete process.env.SCM_TOOLKIT_AI_OLLAMA_URL;
    else process.env.SCM_TOOLKIT_AI_OLLAMA_URL = priorEndpoint;
    if (priorJobs === undefined) delete process.env.SWEETIEBOT_COMMIT_JOBS;
    else process.env.SWEETIEBOT_COMMIT_JOBS = priorJobs;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(jobs, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
