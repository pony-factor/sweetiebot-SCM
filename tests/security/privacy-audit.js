"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { auditRepository, scanBlob } = require("../../extension/privacy-audit");
const { availableModels, createClassifier, parseCategories } = require("../../extension/privacy-audit-ai");

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sweetiebot-audit-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  try {
    git("init", "-b", "main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.test");
    const seed = "S" + "A".repeat(55);
    const email = "private.person@example.test";
    const filename = "passport-" + email + ".jpg";
    fs.writeFileSync(path.join(root, "fixture.txt"), seed + "\n" + email);
    fs.writeFileSync(path.join(root, filename), Buffer.from([255, 216, 0, 255, 217]));
    fs.writeFileSync(path.join(root, "contract.pdf"), "%PDF-1.7\nstrictly confidential");
    git("add", ".");
    git("commit", "-m", "fixture");
    const first = git("rev-parse", "HEAD");
    git("branch", "private-" + email);
    git("rm", "fixture.txt", filename, "contract.pdf");
    git("commit", "-m", "remove fixtures");
    const beforeRefs = git("show-ref");
    const beforeStatus = git("status", "--porcelain");
    const calls = [];
    const request = async (endpoint, payload) => {
      if (endpoint === "/api/v1/cloud") return { disabled: true };
      if (endpoint === "/api/tags") return { models: [{ name: "fixture:7b", size: 500 }, { name: "fixture:cloud", size: 500 }, { name: "remote:7b", size: 500 }] };
      if (endpoint === "/api/show") return payload.model === "remote:7b" ? { remote_host: "example.test", capabilities: ["completion"] } : { capabilities: ["completion", "vision"] };
      assert.equal(endpoint, "/api/chat");
      calls.push(payload);
      const input = payload.messages[1];
      return { message: { content: JSON.stringify({ categories: input.images ? ["ai-identification-photo"] : input.content.includes(email) ? ["ai-personal-information"] : [] }) } };
    };
    const models = await availableModels({ request });
    assert.deepEqual(models, [{ name: "fixture:7b", vision: true }]);
    const classifier = createClassifier(models[0], { request });
    const report = await auditRepository(root, { classifier, inspect: async (buffer, kinds) => ({ categories: kinds.includes("image-review") ? ["identification-photo-review"] : [], text: "" }) });
    assert.ok(report.ai.requestsCompleted > 0);
    assert.ok(calls.some(payload => payload.messages[1].images));
    assert.ok(report.findings.some(item => item.category === "ai-identification-photo" && item.source === "blob"));
    assert.ok(report.findings.some(item => item.category === "ai-personal-information"));
    assert.throws(() => parseCategories({ message: { content: JSON.stringify({ categories: [email] }) } }));
    let sent = false;
    const blocked = createClassifier(models[0], { request: async endpoint => {
      if (endpoint === "/api/v1/cloud") return { disabled: false };
      sent = true;
    } });
    await assert.rejects(blocked.classify({ text: email }), /cloud features/);
    assert.equal(sent, false);
    const json = JSON.stringify(report);
    assert.equal(report.commitsScanned, 2);
    assert.equal(report.blobsScanned, 3);
    const credential = report.findings.find(item => item.category === "stellar-secret");
    assert.deepEqual(credential.commits, [first]);
    assert.ok(credential.refs.includes("refs/heads/main"));
    assert.ok(credential.refs.some(ref => ref.startsWith("ref-")));
    assert.ok(report.refs.some(ref => ref.nameExposure.some(item => item.category === "email-address")));
    assert.ok(report.findings.some(item => item.category === "identification-photo-review" && item.source === "blob"));
    assert.ok(report.findings.some(item => item.category === "confidential-document-review"));
    assert.equal(report.complete, false);
    for (const raw of [seed, email, filename, "fixture@example.test", "strictly confidential", root]) assert.ok(!json.includes(raw));
    assert.equal(git("show-ref"), beforeRefs);
    assert.equal(git("status", "--porcelain"), beforeStatus);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(auditRepository(root, { signal: controller.signal }), /cancelled/);
    assert.ok(scanBlob(Buffer.from("\ufeff" + email, "utf16le")).includes("email-address"));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
