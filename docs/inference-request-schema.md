# Common inference request schema

The version 1 [JSON Schema](../scripts/inference-request-schema.json) defines a
single wire contract for Python and JavaScript inference clients. An example:

```json
{
  "version": 1,
  "requestId": "0123456789abcdef0123456789abcdef",
  "source": "search",
  "priority": "interactive",
  "operation": "/api/embed",
  "backend": "ollama",
  "timeoutMs": 120000,
  "payload": {
    "model": "qwen3-embedding:0.6b",
    "input": ["example query"],
    "truncate": true
  }
}
```

- `requestId` is a caller-generated, 32-character lowercase hexadecimal identifier.
- `source` uses the shared scheduler's diagnostic vocabulary, including
  `inkwell` for external post-commit Markdown reviews. `priority` is
  `interactive`, `normal`, or `background`, in descending admission priority.
  Existing explicit priorities remain valid; FIFO and aging apply in the scheduler.
- `operation` is one of the supported operations, not an arbitrary URL or HTTP path.
- `backend` is `auto`, `ollama`, or `coreml`. `auto` leaves backend selection to the manager.
- `timeoutMs` is a positive execution timeout after admission, not a queue deadline.
- `payload.format` accepts Ollama's `json` mode or a JSON Schema object. The common envelope preserves either form without rewriting the provider payload.
- `payload` preserves the existing model, options, streaming, and provider-specific fields.
  Inventory operations use an empty object. Model-bearing operations require a model;
  generate and chat also allow model-only requests for existing residency behavior.
  Model identifiers use the scheduler’s bounded ASCII tag syntax (1–256 characters),
  including namespaced and tagged models, but not URL schemes.

The installed commit inference manager validates its narrower live request shape
before scheduler admission or backend dispatch. Generation requires a string
prompt and explicit non-streaming mode; optional options, structured format,
thinking mode, and residency duration are checked without modifying their values.
The common envelope still supports other operations and provider extensions.

The envelope rejects unknown fields and versions. Provider-specific payload fields
remain extensible, so explicit options, images, structured formats, and keep-alive
values are not silently dropped. Transport authorization, backend capabilities,
queue admission, model selection, and payload size limits remain manager concerns.
The envelope is not itself an authorization decision or a diagnostic record: do not
log payloads or prompts. This contract does not change live client routing yet.

For the step-by-step integration workflow and current manager limitations, see [Adding inference consumers](adding-inference-consumers.md).

## Required interface for new local AI features

New feature code must not create a private provider transport or invoke a
backend-specific runner directly. Use the shared manager-backed clients:

- Python: `request()` and `request_stream()` from
  `scripts/inference-ipc.py`.
- JavaScript: `request()` and `requestStream()` from
  `extension/search/inference-ipc.js`.

These clients preserve the versioned request envelope and leave backend
selection, request framing, and shared admission to the manager. Keep prompt
construction, provider-result parsing, and feature-specific validation at the
feature boundary.

Existing Ollama-only extension consumers that have not moved to the manager
may reuse `requestJson()` and `getJson()` from
`extension/search/ollama.js`; they must not open their own HTTP connections.
The Core ML process adapter remains backend-specific infrastructure, not a
feature API. New feature modules must not import or launch it directly.

CI enforces this boundary with
`scripts/ci/check-inference-interface.py`, run in the required commit test
group. It checks that both shared IPC clients retain their unary and streaming
entry points, and rejects new direct local inference transports, Ollama SDK
calls, and direct Core ML runner imports. Existing migration and infrastructure
exceptions are listed with rationale in `LEGACY_DIRECT_TRANSPORTS` in that
check. Do not add an exception for a new feature; remove legacy exceptions as
their callers migrate.

## Provider results and feature-specific validation

The shared transport validates its outer frame, then returns each provider result
unchanged. For generation, fields such as `response`, `done_reason`, and usage
metadata remain available to the caller. The transport does not parse JSON embedded
inside `response`, treat a schema-constrained generation as valid by default, or
coerce provider output into a common feature result. Streaming likewise yields each
provider item unchanged.

Output validation remains at the feature boundary. Commit generation still checks
structured subjects and descriptions, completion reasons, title wording, and
emoji policy; commit spellchecking still applies its close-correction and protected-
token checks; filename spelling still validates the JSON field and filesystem-safe
filename shape; AI review replies still validate the `resolved` and `explanation`
fields; and sensitive text and media scans still reject malformed or untrusted model
findings. The Core ML adapter may express a JSON Schema in its prompt when the native
bridge cannot accept an Ollama format constraint, but it uses the same downstream
feature validators. These checks remain covered by the existing commit, filename,
review, and security CI test groups.

CI validates the schema and representative Python and JavaScript wire requests
with a standard Draft 2020-12 validator. Run locally with `jsonschema` and Node.js
installed:

```sh
python scripts/ci/check-inference-request-schema.py
```

## Model artifact aliases

The manager-side [alias resolver](../scripts/inference-model-aliases.py)
resolves a requested Ollama model against a current `/api/tags` inventory
from the selected local backend. Equal complete manifest SHA-256 digests
produce the same artifact identity, including when distinct installed tags
reference that manifest. A missing tag suffix means `:latest`; names and
digests are not guessed from the model family, size, or quantization.

Absent, malformed, remote, and conflicting metadata never establish alias
compatibility. Core ML registered names do not yet supply immutable artifact
digests. Do not treat two unresolved identities as equal.

The resolver returns an artifact identity, not a complete runner identity.
A residency registry must also compare backend instance and effective runner
configuration before reusing a runner. Refresh inventory on tag changes and
preserve the caller's original model selection and request payload. The
resolver does not change existing client routing or start or stop models.

Run its regression tests with `python tests/search/model-aliases.py`.
