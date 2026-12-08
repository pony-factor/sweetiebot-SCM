"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { inspectZip, validStellarSeed, validCard, textFromXml } = require("../../extension/privacy-audit-formats");
const { auditRepository, scanBlob, scanPath } = require("../../extension/privacy-audit");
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
    const street = "123 Example Ave., Apt 4";
    fs.writeFileSync(path.join(root, "fixture.txt"), seed + "\n" + email + "\n" + street + "\nsynthetic test data");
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
      if (endpoint === "/api/status") return { cloud: { disabled: true } };
      if (endpoint === "/api/tags") return { models: [{ name: "fixture:7b", size: 500 }, { name: "fixture:cloud", size: 500 }, { name: "remote:7b", size: 500 }] };
      if (endpoint === "/api/show") return payload.model === "remote:7b" ? { remote_host: "example.test", capabilities: ["completion"] } : { capabilities: ["completion", "vision"] };
      assert.equal(endpoint, "/api/chat");
      calls.push(payload);
      const input = payload.messages[1];
      return { message: { content: JSON.stringify({ categories: input.images ? ["ai-identification-photo"] : input.content.includes(email) ? ["ai-personal-information", "ai-email-address", ...(payload.format.properties.categories.items.enum.includes("ai-test-data") ? ["ai-test-data"] : [])] : [] }) } };
    };
    const models = await availableModels({ request });
    assert.deepEqual(models, [{ name: "fixture:7b", vision: true }]);
    const classifier = createClassifier(models[0], { request, detectTestData: true });
    const report = await auditRepository(root, { classifier, detectTestData: true, inspect: async (buffer, kinds) => ({ categories: kinds.includes("image-review") ? ["identification-photo-review"] : [], text: "" }) });
    assert.ok(report.ai.requestsCompleted > 0);
    assert.ok(calls.some(payload => payload.messages[1].images));
    assert.ok(report.findings.some(item => item.category === "ai-identification-photo" && item.source === "blob"));
    assert.ok(report.findings.some(item => item.category === "ai-personal-information"));
    assert.ok(report.findings.some(item => item.category === "ai-email-address"));
    assert.ok(report.findings.some(item => item.category === "physical-address"));
    assert.ok(report.testDataDetection.enabled);
    assert.ok(report.testDataDetection.findings.some(item => item.category === "test-data-marker" && item.source === "blob"));
    assert.ok(report.testDataDetection.findings.some(item => item.category === "ai-test-data"));
    assert.ok(report.testDataDetection.refFindings.some(item => item.category === "test-data-marker"));
    assert.ok(!report.findings.some(item => /^(?:test-|ai-test-data)/.test(item.category)));
    assert.ok(scanPath("tests/fixtures/customer.json").includes("test-fixture-path"));
    for (const value of ["123 Example Ave.", "10 Downing St", "12 rue Exemple", "Musterstraße 12", "PO Box 123", "address_line_1: 123 Example Building"]) {
      assert.ok(scanBlob(Buffer.from(value)).includes("physical-address"), "Missing physical address category");
    }
    assert.ok(scanBlob(Buffer.from("user [at] example [dot] test")).includes("obfuscated-email-address"));
    const withoutTests = await auditRepository(root, {
      classifier: createClassifier(models[0], { request }),
      inspect: async () => ({ categories: [], text: "" })
    });
    assert.deepEqual(withoutTests.testDataDetection, { enabled: false, findings: [], refFindings: [] });
    for (const category of ["stellar-secret", "email-address", "physical-address", "ai-email-address"]) {
      assert.ok(withoutTests.findings.some(item => item.category === category));
    }
    assert.throws(() => parseCategories({ message: { content: JSON.stringify({ categories: [email] }) } }));
    let sent = false;
    const blocked = createClassifier(models[0], { request: async endpoint => {
      if (endpoint === "/api/status") return { cloud: { disabled: false } };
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
    for (const raw of [seed, email, filename, street, "fixture@example.test", "strictly confidential", root]) assert.ok(!json.includes(raw));
    assert.equal(git("show-ref"), beforeRefs);
    assert.equal(git("status", "--porcelain"), beforeStatus);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(auditRepository(root, { signal: controller.signal }), /cancelled/);
    assert.ok(scanBlob(Buffer.from("\ufeff" + email, "utf16le")).includes("email-address"));
    assert.equal(validStellarSeed(seed), false);
    assert.equal(validCard("4111 1111 1111 1111"), true);
    assert.equal(validCard("4111 1111 1111 1112"), false);
    assert.equal(textFromXml("<x>example&#64;example.test</x>").trim(), "example@example.test");
    assert.equal(inspectZip(Buffer.from("not an archive")).incomplete, true);
    const data = Buffer.from("<document>private fixture</document>");
    const member = Buffer.from("word/document.xml");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(member.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(member.length, 28);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(1, 8);
    end.writeUInt16LE(1, 10);
    end.writeUInt32LE(central.length + member.length, 12);
    end.writeUInt32LE(local.length + member.length + data.length, 16);
    const archive = Buffer.concat([local, member, data, central, member, end]);
    const extracted = inspectZip(archive);
    assert.equal(extracted.incomplete, false);
    assert.deepEqual(extracted.entries, [{ name: member.toString(), content: data }]);
    central.writeUInt16LE(1, 8);
    assert.equal(inspectZip(Buffer.concat([local, member, data, central, member, end])).incomplete, true);
    const split = createClassifier({ name: "text:7b", vision: false }, { request, visionModel: models[0] });
    await split.classify({ text: "fixture", image: Buffer.from([255, 216, 0, 255, 217]) });
    assert.equal(calls.at(-1).model, "fixture:7b");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
