"use strict";

// Screen immutable readable source and the exact outbound prompt locally.
// Scanner diagnostics and source never enter logs or persistent state.
const { spawn } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const MAX_SOURCE_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 10000;
const MAX_PROMPT_BYTES = 512 * 1024;
const BATCH_BYTES = 1024 * 1024;

async function findScanner(configured) {
  const candidates = configured ? [configured] : [
    "/opt/homebrew/bin/gitleaks", "/usr/local/bin/gitleaks", "/usr/bin/gitleaks"
  ];
  for (const candidate of candidates) {
    if (!path.isAbsolute(candidate)) continue;
    try {
      await fs.access(candidate, require("node:fs").constants.X_OK);
      if ((await fs.stat(candidate)).isFile()) return await fs.realpath(candidate);
    } catch {}
  }
  throw Error("Install Gitleaks locally and configure its absolute executable path before reviewing.");
}

async function scanText(binary, text, signal, { launch = spawn } = {}) {
  signal?.throwIfAborted();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "sweetiebot-review-scan-"));
  try {
    const config = path.join(directory, "rules.toml");
    await fs.writeFile(config, "[extend]\nuseDefault = true\n", { mode: 0o600 });
    signal?.throwIfAborted();
    await new Promise((resolve, reject) => {
      const child = launch(binary, [
        "stdin", "--config", config, "--gitleaks-ignore-path", directory,
        "--ignore-gitleaks-allow", "--redact=100", "--no-banner", "--no-color",
        "--log-level=error", "--exit-code=42", "--max-decode-depth=2"
      ], {
        cwd: directory, env: { HOME: directory, PATH: "/usr/bin:/bin",
          ...(process.platform === "win32" ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}) },
        stdio: ["pipe", "ignore", "pipe"], windowsHide: true
      });
      let diagnostic = false, inputFailed = false, timedOut = false;
      const abort = () => child.kill("SIGKILL");
      const timer = setTimeout(() => { timedOut = true; abort(); }, 120000);
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); };
      child.stderr.on("data", chunk => { if (chunk.length) diagnostic = true; });
      child.stdin.on("error", () => { inputFailed = true; });
      child.once("error", () => { cleanup(); reject(Error("Local Gitleaks scanner unavailable.")); });
      child.once("close", code => {
        cleanup();
        if (signal?.aborted) return reject(Error("Review cancelled."));
        if (code === 42) return reject(Error("Source sharing blocked: Gitleaks reported a possible secret."));
        if (code !== 0 || diagnostic || inputFailed || timedOut)
          return reject(Error("Source sharing blocked: Gitleaks screening was incomplete."));
        resolve();
      });
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      child.stdin.end(text);
    });
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

// Scan both immutable readable revisions, including related unchanged code.
// This is NOT a full-snapshot Gitleaks attestation: the index excludes
// protected, non-regular, oversized and binary files.
async function screenCheckout(index, binary, signal, scan = scanText, onProgress = () => {}) {
  const seen = new Set();
  let files = 0, bytes = 0, batch = "", batchBytes = 0, batchFiles = 0;
  let screenedFiles = 0, screenedBytes = 0;
  const flush = async () => {
    if (batchBytes) {
      await scan(binary, batch, signal);
      signal?.throwIfAborted();
      screenedFiles += batchFiles; screenedBytes += batchBytes;
      onProgress({ files: screenedFiles, bytes: screenedBytes });
    }
    batch = ""; batchBytes = 0; batchFiles = 0;
  };
  for (const [version, manifest] of [["head", index.manifest], ["base", index.baseManifest]]) {
    if (!Array.isArray(manifest)) throw Error("Review source inventory unavailable.");
    for (const entry of manifest) {
      signal?.throwIfAborted();
      if (!entry.readable || seen.has(entry.sha)) continue;
      if (++files > MAX_FILES || !/^[a-f0-9]{40,64}$/i.test(entry.sha || ""))
        throw Error("Review source screening inventory exceeds its safety limit.");
      const file = await index.read(entry.name, version);
      if (file.text === undefined && file.omitted === "Binary file") {
        seen.add(entry.sha);
        continue;
      }
      if (typeof file.text !== "string")
        throw Error("Review source screening could not read a tracked file.");
      const input = entry.name + "\n" + file.text + "\n\n";
      const size = Buffer.byteLength(input);
      bytes += size;
      if (bytes > MAX_SOURCE_BYTES || size > BATCH_BYTES)
        throw Error("Review source screening exceeds its safety budget.");
      if (batchBytes + size > BATCH_BYTES) await flush();
      batch += input; batchBytes += size; batchFiles++;
      seen.add(entry.sha);
    }
  }
  await flush();
  await index.assertCurrent();
}

async function screenPrompt(binary, prompt, signal, scan = scanText) {
  if (typeof prompt !== "string" || !prompt.length || Buffer.byteLength(prompt) > MAX_PROMPT_BYTES)
    throw Error("Invalid or oversized review prompt.");
  await scan(binary, prompt, signal);
}

module.exports = { findScanner, scanText, screenCheckout, screenPrompt };
