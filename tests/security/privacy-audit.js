"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { auditRepository, scanBlob } = require("../../extension/privacy-audit");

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
    const report = await auditRepository(root, { inspect: async (buffer, kinds) => kinds.includes("image-review") ? ["identification-photo-review"] : [] });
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
