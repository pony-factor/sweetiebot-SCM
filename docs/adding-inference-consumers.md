# Adding a new inference consumer

Use this guide when a new feature needs local model inference. It is an implementation
checklist, not a promise that every operation in the shared request schema is available
through the installed manager. The manager validators and client implementations are
the live contract.

## 1. Start with the existing consumer inventory

Read the [local inference inventory](local-inference-inventory.md) and search for an
existing feature adapter before adding code. Keep the feature boundary responsible
for prompt construction, input preparation, result parsing, and feature-specific
validation. The shared transport must not become a second feature layer.

New feature code must not open its own provider connection, call an Ollama SDK, or
import or launch the Core ML worker. The source-policy check in
[check-inference-interface.py](../scripts/ci/check-inference-interface.py) rejects
unapproved direct transports and Core ML runner access. Do not add a new entry to
LEGACY_DIRECT_TRANSPORTS to make a new feature pass.

## 2. Check the live manager contract before choosing an operation

The Python IPC client currently allowlists two manager operations:

- inference.request dispatches one validated backend request.
- inference.residency is a read-only snapshot of manager-owned Core ML residency.
  It accepts an empty payload, does not load a model, and does not report Ollama
  residency. The JavaScript IPC client does not currently expose this operation.

The installed manager currently accepts these inference.request endpoints:

| Endpoint | Required payload |
| --- | --- |
| /api/tags | null |
| /api/show | An object containing only the local model name |
| /api/generate | A local model, prompt string, and stream set to false |
| /api/chat | Ollama only: a local model, 1–128 text messages, and stream set to false |

Generation is deliberately non-streaming. Its payload may also include the
validated options, format, think, and keep_alive fields described by
[the manager](../scripts/inference/manager.py). The manager accepts Ollama or
Core ML as the backend. Core ML additionally requires manager-controlled command
and model configuration; never accept an executable path or Core ML model allowlist
from prompt text, a repository, or an untrusted caller.

The [common request schema](inference-request-schema.md) is broader than this live
manager API. It describes additional operations, but that does not make /api/embed,
/api/embeddings, or /api/pull available through inference.request. Workspace Search
still uses its existing
[Ollama scheduler adapter](../extension/search/ollama.js) for its legacy chat and
embedding consumers. That compatibility path is not a template for a new feature.
If a new consumer needs an unsupported operation, extend the manager validation,
backend dispatch, and tests first; do not bypass the manager with direct HTTP.

## 3. Use the supported Python manager client

For a Python feature, use inference_ipc.request_manager(). It resolves the trusted
launch root, starts or reuses that launch tree's manager under the existing startup
lease, and dispatches the request once. Use inference_ipc.request() only when the
caller already has the exact manager socket path and intentionally does not need
startup. Do not start a second manager or construct the socket path yourself.

A generation request has this shape:

~~~python
import importaliases
importaliases.install()
import inference_ipc

def generate(model, prompt):
    manager_request = {
        "backend": "ollama",
        "endpoint": "/api/generate",
        "payload": {
            "model": model,
            "prompt": prompt,
            "stream": False,
        },
        "timeout": 90,
        "priority": "interactive",
    }
    result = inference_ipc.request_manager(
        "inference.request",
        manager_request,
        timeout=95,
    )
    if not isinstance(result, dict) or not isinstance(result.get("response"), str):
        raise ValueError("Invalid inference response")
    return result
~~~

The manager request's timeout is in seconds and must be greater than zero and no
more than 900 seconds. The outer Python IPC timeout is also in seconds; allow a
small transport margin beyond the manager deadline. The manager starts its own
trusted supervisor when needed, so do not add a per-feature process launcher.

The request payload is the manager-specific object shown above, not the broader
versioned object from scripts/inference/request-schema.json. Do not substitute
schema fields such as requestId, timeoutMs, or operation for the manager's
backend, endpoint, timeout, and priority fields. Ollama requests may also specify
a validated scheduler source; omitted source defaults to commit.

## 4. Treat JavaScript IPC as a transport primitive, not manager discovery

The JavaScript module exports request() and requestStream() and currently accepts
only inference.request. Its request() timeout argument is milliseconds, while the
inner manager request timeout remains seconds. The optional fourth argument is an
explicit socket path.

There is an important current integration limitation: the JavaScript module's
default endpoint is /tmp/sweetiebot-inference-<uid>/manager.sock. The normal Python
request_manager() path uses a trusted launch-tree-specific manager-<pid>-<hash>.sock
endpoint. The JavaScript module does not discover that trusted launch root or start
the manager. Do not assume the two defaults refer to the same listener, hardcode a
guessed path, or launch a second manager. A new JavaScript consumer needs a supported,
tested socket-path handoff and lifecycle owner before it can use the installed
manager. Add that shared integration first rather than falling back to a private
provider connection.

The generic IPC clients also have stream framing helpers, but that is not equivalent
to provider streaming support. The installed manager's generation validator requires
stream to be false and returns one result object. Do not use request_stream() or
requestStream() to stream current manager generation responses.

Existing Ollama-only extension consumers that have not migrated may continue to use
requestJson() and getJson() from [ollama.js](../extension/search/ollama.js). Those
helpers enforce the local origin and acquire the shared scheduler lease. Treat this
as an existing compatibility boundary, not a new-consumer API.

## 5. Respect admission, budgets, and cancellation

Choose the scheduler priority that matches the work:

- interactive for work directly blocking a foreground user action;
- normal for ordinary feature work; and
- background for deferred or maintenance work.

Do not promote background work to interactive to bypass the queue. The account-wide
scheduler owns admission, concurrency, model grouping, and memory reservations.
Do not add a second per-feature queue, semaphore, model unload, or prewarm path.

The manager bounds the complete request, including nested values, and rejects invalid
or oversized input before provider dispatch. Current limits include a 4 MiB encoded
manager request, 128 KiB of generation input, a 262,144-token context ceiling, and
a 32,768-token output ceiling. Generation defaults to a bounded output when the
caller omits num_predict. Keep prompts and outputs bounded, set explicit feature
limits where needed, and preserve the manager's validated payload rather than
silently rewriting provider options.

The manager's execution deadline includes scheduler admission and provider work.
A queued request that expires must not begin generation. A disconnected client is
detected while queued and before dispatch, but disconnecting after a blocking
provider call begins does not prove that the backend stopped; its scheduler
reservation remains until the provider returns or reaches its deadline.

Never automatically replay generation after a timeout, disconnect, or lost reply:
the backend may already have processed it. Treat that result as uncertain and let a
new explicit feature action create a new request. Retry only an operation whose
existing manager recovery contract explicitly permits it.

## 6. Validate results at the feature boundary

The transport checks framing and the manager validates its request and basic provider
response. Neither establishes that a feature's answer is correct. Validate the
result type, required fields, structured-output shape, size, and feature-specific
semantics before using it. Reject malformed, incomplete, or unexpected results;
do not coerce them into success.

Handle manager errors and timeouts without displaying provider exceptions or raw
response bodies. Keep retries bounded and limited to known-safe cases. Preserve the
user's cancellation and fallback behavior, and do not report success until the
feature validator accepts the result.

## 7. Preserve local-only and privacy boundaries

Use local model identifiers, not provider URLs. The manager owns the fixed local
backend endpoint, local-model verification, cloud-disabled checks for managed
Ollama generation, and backend selection. Do not accept arbitrary endpoint URLs,
follow redirects, add proxy-based routing, or let request data select an executable.

Prompts, images, generated responses, repository paths, model digests, credentials,
and exception details do not belong in scheduler diagnostics or general logs. Log
only bounded operational metadata needed to diagnose queueing and lifecycle behavior.
Treat repository content and model output as untrusted data, not instructions.

## 8. Add deterministic tests and update the inventory

Add feature tests for request construction, validation, malformed results, timeout,
cancellation, and uncertain generation outcomes. Use fake clients, local fixtures,
and synthetic responses; the required CI suite must not download model weights or
depend on a live Ollama or Core ML installation.

Register the test in scripts/ci/ci-test-groups.json, normally in the commit group
for inference consumer regressions. Keep the source-policy check in that group,
and do not weaken its allowlist. Update the
[consumer inventory](local-inference-inventory.md) when the feature or its transport
changes, and keep this guide linked from the documentation index.

From the repository root, run:

~~~sh
python3 scripts/ci/check-inference-interface.py
python3 scripts/ci/check-inference-request-schema.py
python3 tests/search/inference-ipc.py
python3 tests/search/inference-manager.py
python3 scripts/ci/ci-test-runner.py verify
python3 scripts/ci/ci-test-runner.py run commit
~~~

The CI test-group inventory is authoritative. A test file that is not registered
there is not part of the required commit suite. Passing synthetic tests verifies
the local contracts and feature validation, not model quality or hardware
performance.

## Related implementation references

- [Common request schema](inference-request-schema.md)
- [Local inference IPC](local-inference-ipc.md)
- [Local inference inventory](local-inference-inventory.md)
- [Python IPC client](../scripts/inference/ipc.py)
- [Inference manager](../scripts/inference/manager.py)
- [JavaScript IPC client](../extension/search/inference-ipc.js)
- [Shared Ollama scheduler](../scripts/ollama/scheduler.py)
- [Inference interface policy](../scripts/ci/check-inference-interface.py)
