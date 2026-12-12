# Inference runner identity

The [runner identity helper](../scripts/inference-runner-identity.py) defines a
compatibility fingerprint after the caller resolves a concrete backend, model
artifact digest, and effective runner configuration. Do not key residency on
the request envelope or hash the entire payload or its options.

## Artifact compatibility

A model name or tag is a selection label, not an immutable artifact identity.

- For Ollama, two tags are aliases for the same artifact only when the current
  local `/api/tags` inventory supplies the same complete manifest SHA-256
  digest. The full manifest digest identifies the artifact, not just its
  weights or model family.
- A missing tag suffix may be normalized to `:latest`; it does not justify
  guessing aliases. Missing, malformed, remote, or conflicting metadata never
  establishes compatibility. Do not infer identity from a tag name, model
  family, artifact size, parameter count, or quantization.
- Rebuild alias resolution from current local metadata after tag changes.
  Never cache artifact identity solely by a mutable model name.
- Core ML registered names do not currently expose immutable artifact digests.
  A registered name alone does not prove that two unresolved model identities
  are compatible.

See [model artifact aliases](inference-request-schema.md#model-artifact-aliases),
the [alias resolver](../scripts/inference-model-aliases.py), and its
[regression tests](../tests/search/model-aliases.py).

## Effective runner configuration

The canonical key combines the resolved backend, normalized artifact digest,
and canonicalized effective runner configuration.

- Include the backend instance and resolved defaults where they affect loading.
  The caller supplies these resolved values; do not pass an arbitrary request
  dictionary or an unresolved model alias.
- Ollama load-time options are projected through an explicit allowlist:
  context allocation, batch size, device selection, thread count, NUMA and
  memory-mapping/locking settings, and other supported load-time controls.
  Different effective context, batch, or device/memory settings require
  different runner identities, even when the artifact digest matches.
- Core ML selects its runtime configuration outside request options. Supply
  that backend configuration independently; request options do not establish
  Core ML runner compatibility.
- Equal effective configurations produce equal keys regardless of mapping
  order. The canonical helper normalizes SHA-256 digests and validates strict
  JSON configuration values.

## Request data is not runner identity

Keep prompts, messages, images, embedding input, system instructions, tools,
response formats, sampling settings (including output length), streaming, and
keep-alive outside the key. Forward these values unchanged to inference. They
belong to an individual request, not the loaded runner.

## Compatibility is not proof of reuse

A matching fingerprint says that the resolved artifact and load configuration
are compatible; it does not prove that a runner is currently resident or that a
backend will physically reuse it.

The account-wide scheduler's Ollama `model_group_key()` is a separate,
conservative scheduling-affinity hint. It groups by model tag, request family,
recognized load-time options, and the standard keep-alive setting. It is not
digest-aware, does not establish alias compatibility, and must not be presented
as proof of physical runner reuse. Unsupported options or nonstandard retention
disable this grouping optimization.

Use observed Ollama `/api/ps` inventory to describe running models, and compare
the observed digest and context rather than assuming that installed tags prove
residency. For Core ML, the resolved bridge executable identifies a
manager-owned worker; its request lock serializes use. Separate manager launch
trees may own separate workers even though their admission is coordinated by
the account-wide scheduler.

This helper defines the request/runner boundary; it does not start, stop, or
discover runners. Existing inference transports and request options remain
unchanged.

Regression tests: `python3 tests/search/runner-identity.py` and
`python3 tests/search/inference-runner-identity.py`.
