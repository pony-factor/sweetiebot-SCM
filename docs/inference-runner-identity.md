# Inference runner identity

The manager can use [the runner identity helper](../scripts/inference-runner-identity.py)
after resolving a concrete backend, model artifact digest, and effective runner
configuration. Do not key residency on the request envelope or hash the entire
payload or its options.

- Keep prompts, messages, images, embedding input, system instructions, tools,
  response formats, sampling settings (including output length), streaming, and
  keep-alive outside the key. Forward these values unchanged to inference.
- Ollama request options are projected through an explicit load-time allowlist.
  Context allocation, batch size, and device/memory configuration can change
  runner compatibility. A different effective context tier may therefore require
  another runner even when prompt text itself is never part of the key.
- Core ML's current bridge chooses its runtime configuration outside request
  options. Its backend configuration must be supplied independently.
- The caller supplies resolved defaults and artifact identity, rather than a
  model alias or arbitrary request dictionary. Equal effective configurations
  have equal keys regardless of mapping order. The helper delegates to the
  [canonical runner identity](../scripts/runner-identity.py), retaining its
  SHA-256 digest normalization and strict JSON configuration validation.

This helper defines the request/runner boundary for the residency manager; it
does not start, stop, or discover runners. Existing inference transports and
request options remain unchanged.

Regression tests: `python3 tests/search/inference-runner-identity.py`.
