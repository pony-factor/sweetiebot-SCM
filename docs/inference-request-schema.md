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
- `source` uses the shared scheduler's diagnostic vocabulary. `priority` is
  `interactive`, `normal`, or `background`, in descending admission priority.
  Existing explicit priorities remain valid; FIFO and aging apply in the scheduler.
- `operation` is one of the supported operations, not an arbitrary URL or HTTP path.
- `backend` is `auto`, `ollama`, or `coreml`. `auto` leaves backend selection to the manager.
- `timeoutMs` is a positive execution timeout after admission, not a queue deadline.
- `payload` preserves the existing model, options, streaming, and provider-specific fields.
  Inventory operations use an empty object. Model-bearing operations require a model;
  generate and chat also allow model-only requests for existing residency behavior.

The envelope rejects unknown fields and versions. Provider-specific payload fields
remain extensible, so explicit options, images, structured formats, and keep-alive
values are not silently dropped. Transport authorization, backend capabilities,
queue admission, model selection, and payload size limits remain manager concerns.
The envelope is not itself an authorization decision or a diagnostic record: do not
log payloads or prompts. This contract does not change live client routing yet.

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
