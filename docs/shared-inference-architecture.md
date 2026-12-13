# Shared inference architecture and lifecycle

This guide describes the current shared local inference design in Sweetiebot. It is
the operational architecture overview; the linked IPC, request-schema, runner-identity,
and residency guides provide lower-level contracts.

“Shared” has two distinct meanings here. The account-wide scheduler coordinates
admission across cooperating processes, while the inference manager provides a
separate, launch-tree-scoped IPC service for the operations it currently supports.
Not every existing local inference consumer uses the manager IPC transport:
Workspace Search retains its Node.js Ollama adapter, but acquires the same account-wide
scheduler lease before making its local HTTP request. Do not mistake a shared scheduler
for a universal transport, or the historical consumer inventory for the current design.

## Components and boundaries

~~~text
Python feature clients
  -> Python inference IPC client
  -> launch-tree inference manager
  -> account-wide scheduler lease
  -> local Ollama adapter or manager-owned Core ML worker

Workspace Search
  -> Node.js Ollama adapter
  -> Python scheduler lease helper
  -> the same account-wide scheduler state
  -> local Ollama HTTP endpoint
~~~

| Component | Responsibility |
| --- | --- |
| Feature adapters | Build prompts and provider payloads, select the feature's model and priority, and validate feature-specific output. |
| IPC clients | Carry versioned requests over a private Unix-domain socket. The Python client can ensure the manager is running; the JavaScript client implements the same request framing. |
| Inference manager | Authenticate IPC peers, validate manager requests, select the backend adapter, and keep each accepted request within its deadline. |
| Account-wide scheduler | Coordinate queue order, concurrency, memory reservations, cancellation, and diagnostics across cooperating processes. |
| Backend adapters | Talk to the fixed local Ollama service or to the manager-owned Core ML process. |
| Residency registry and diagnostics | Distinguish observed running models from installed tags and record privacy-limited lifecycle metadata. |

The main implementation entry points are the [Python IPC client](../scripts/inference/ipc.py),
[JavaScript IPC client](../extension/search/inference-ipc.js),
[inference manager](../scripts/inference/manager.py),
[Python scheduler](../scripts/ollama/scheduler.py),
[Workspace Search scheduler adapter](../extension/search/ollama-scheduler.js),
[Workspace Search Ollama adapter](../extension/search/ollama.js),
[Core ML adapter](../scripts/inference/coreml-backend.py), and
[model residency registry](../scripts/models/residency.py).

### Manager IPC is not the scheduler

The version 1 IPC protocol sends one newline-delimited JSON request per Unix socket
connection. The manager registers the **inference.request** operation and a separate read-only
**inference.residency** operation. The request validator currently accepts Ollama or Core ML
backends and the manager's supported inventory, metadata, and generation endpoints:
**/api/tags**, **/api/show**, and **/api/generate**. The live generation contract is
non-streaming. Although the generic IPC framing code has a bounded streaming mode,
that does not make provider streaming part of the current manager generation API.

The common [request schema](inference-request-schema.md) documents the shared envelope
and the feature boundary. The manager validates its narrower live request shape before
dispatch. It does not parse JSON embedded in provider text, decide whether a feature's
answer is correct, or replace feature-specific validation.

### The scheduler is account-wide

The scheduler state lives below the current OS account's
**Library/Application Support/Sweetiebot/ollama-scheduler** directory, not in a
repository, job, or individual VS Code window. Python manager requests and the
Workspace Search Node adapter both acquire leases through
[ollama-scheduler.py](../scripts/ollama/scheduler.py). The Node adapter's
[withOllamaLease implementation](../extension/search/ollama-scheduler.js)
starts the helper and holds its lease for the corresponding local HTTP request.
This is why the transports can remain distinct while still participating in shared
admission.

The scheduler uses private account-owned files and kernel file locks to coordinate
tickets and active work across processes. Its effective priority classes are
interactive, normal, and background, with aging and bounded context-class fairness.
It applies global and per-model concurrency limits, conservative memory reservations,
and optional runner-affinity grouping when backend parallelism makes grouping safe.
Current defaults include four global active slots, one reserved interactive slot,
a maximum of 64 pending tickets, and an eight-ticket interactive pending reserve;
configured limits can change the effective values. The manager's 16 IPC workers are
a transport capacity limit, not the scheduler's model concurrency limit.

## Request lifecycle

1. **Prepare at the feature boundary.** The caller chooses a supported operation,
   model, priority, and deadline, then constructs the provider payload. Prompt
   construction and output validation remain with the feature.
2. **Connect through the supported transport.** Manager-backed Python callers use
   request_manager(), which checks the endpoint and serializes on-demand startup.
   The Workspace Search adapter uses its Node HTTP transport and obtains a scheduler
   lease through the Python helper. These are different transports into the same
   account-wide scheduler.
3. **Authenticate and validate.** The manager checks the Unix socket peer credentials,
   the OS account, the peer's relationship to the trusted launch root, the operation
   allowlist, the request envelope, endpoint, timeout, priority, and payload limits.
   Invalid requests are rejected before backend work.
4. **Queue and admit.** The scheduler creates a ticket, records **inference_queued**,
   and waits for its priority and fairness rules, available concurrency, and memory
   budget. Admission creates the active lease and reservation and records
   **inference_admitted**. A queue timeout, full queue, or cancellation ends the request
   before provider dispatch.
5. **Run the backend under the lease.** The manager dispatches to the selected local
   backend. For managed Ollama generation it verifies local model metadata and
   requires affirmative cloud-disabled status before sending generation input.
   Core ML requests use the manager-owned worker. The lease remains held while the
   provider call is in progress.
6. **Return and validate.** The transport returns provider output without rewriting
   it. The feature parses and validates its own result. Provider success is not
   proof that the generated content passed feature validation.
7. **Release and record the terminal outcome.** Scheduler cleanup releases tickets,
   cancellation controls, active locks, and reservations in a finally path, then
   records **inference_finished** with a completed, failed, timed-out, cancelled, or
   abandoned outcome as applicable.

A disconnected client is detected while queued and before dispatch. Once a blocking
provider call has started, its active reservation is retained until the provider
returns or its deadline expires; client disconnection is not proof that backend work
has stopped. Generation is not automatically replayed after an uncertain result.
Only the explicitly documented read-only inventory recovery path may retry after
an explicit connection refusal. A new user action is a new request, not an implicit
retry.

## Manager process lifecycle

The Python request_manager() helper resolves the trusted application launch root and
uses its process ID plus process-start identity to select the manager endpoint. This
keeps unrelated launch trees from sharing one manager instance while allowing
descendants of the same VS Code launch to reuse it. The scheduler remains account-wide
even when separate launch roots have separate manager processes.

On first use, a private startup lease prevents simultaneous clients from starting
duplicate supervisors. The supervisor holds a separate process-lifetime lease and
starts the manager with trusted launch-root identity. The manager owns the inference
socket and a separate restart-control socket. The supervisor restarts an exited manager
with bounded exponential backoff, resetting the delay after a stable run. It stops
when the trusted launch root exits.

The socket is a local Unix-domain endpoint below
**/tmp/sweetiebot-inference-<uid>/**; its containing directory is account-owned mode
0700 and the socket is mode 0600. The manager obtains peer PID and account credentials
from the operating system, then authorizes only a live descendant of the recorded
launch root. Unsupported platforms and unverifiable peers fail closed. The inference
socket accepts only registered operations; restart uses a separate fixed control
message and does not add process-control operations to inference IPC.

A confirmed **Restart manager** action asks the current manager to stop accepting new
work and drain already accepted handlers. Its acknowledgement means the restart was
accepted, not that the replacement is ready. The existing supervisor starts the
replacement. This action does not restart Ollama, kill arbitrary PIDs, or replay
requests. See [Local inference IPC](local-inference-ipc.md) for the detailed protocol,
authorization, recovery, and restart contracts.

## Backend and model lifecycle

### Ollama

Managed Ollama traffic is restricted to the fixed local loopback service. The manager
does not follow redirects or use proxy settings for provider requests. Before managed
generation it checks that the requested model has verified local metadata and that
the daemon affirmatively reports cloud features disabled through its supported status
endpoint. Sweetiebot-managed daemon startup sets **OLLAMA_NO_CLOUD=1**; an enabled,
unknown, or unreachable cloud status fails closed. The Workspace Search adapter
performs the corresponding local-model and cloud-disabled checks before its own
generation, chat, or embedding request.

The manager's live Ollama request endpoints are narrower than the common schema.
Workspace Search still owns its documented Node transport for chat and embeddings;
it does not bypass scheduling, because it holds the account-wide scheduler lease.
New feature modules must not copy that legacy transport or add direct provider
connections. The source-policy check in
[check-inference-interface.py](../scripts/ci/check-inference-interface.py) keeps
new direct local inference transports, Ollama SDK calls, and direct Core ML runner
imports out of feature code while retaining documented infrastructure exceptions.

### Core ML

Core ML is an optional macOS backend behind the inference manager. The manager
resolves the configured executable as the worker identity and uses a
ColdStartCoordinator to coalesce concurrent cold-start attempts for that identity.
The manager owns the long-lived worker process; the bridge uses a newline-delimited
JSON stdin/stdout protocol and serializes requests through one worker lock. Each
feature request remains independent even when it reuses the same worker. Worker
failure closes the process and clears its live residency records. Core ML is not an
Ollama HTTP server, and the adapter does not provide parallel requests to one worker.

### Residency is observed, not assumed

Installed tags are not evidence that a model is loaded. Ollama residency is based on
the running **/api/ps** inventory, not **/api/tags**; an empty successful inventory is
different from an unavailable or stale observation. The residency registry treats
Ollama observations older than ten seconds as unknown and tracks Core ML models by
their live worker process. A worker exit removes its records.

### Model compatibility and runner sharing

A model name is not sufficient evidence that two requests can share a runner.
For Ollama, alias compatibility requires the same complete manifest SHA-256
digest from current local `/api/tags` metadata. Missing, malformed, remote, or
conflicting metadata remains unresolved; do not infer equivalence from model
names, families, sizes, or quantization. Core ML registered names do not yet
provide immutable artifact digests. The [runner identity guide](inference-runner-identity.md)
documents the strict artifact and configuration comparison.

The compatibility fingerprint combines the resolved backend, artifact digest,
and effective load-time configuration, including backend instance and resolved
defaults where relevant. Different context, batch, device, or memory settings
require distinct runner identities. Prompts, messages, images, embedding input,
system instructions, tools, response formats, sampling, output length, streaming,
and keep-alive remain request-specific and must not be changed to force a match.
A matching fingerprint is not proof that a runner is resident or that the backend
will physically reuse it.

The live Ollama scheduler uses a separate `model_group_key()` as a scheduling
affinity hint. It groups the selected model tag, request family, recognized
load-time options, and the standard keep-alive setting; it is not digest-aware
and does not establish alias compatibility. Unsupported options or custom
retention disable this optimization. Verify actual Ollama residency from
`/api/ps` observations, comparing digest and context; installed `/api/tags`
entries alone do not prove a model is loaded. Ollama may still evict or reload
runners under memory pressure.

Core ML workers are keyed by the resolved bridge executable within each
manager process and serialize requests through one worker lock. Separate
trusted launch roots can own separate Core ML worker processes; the
account-wide scheduler coordinates admission but does not turn those
process-local workers into one shared runner. See [Model residency](model-residency.md)
for observed residency, memory estimates, prewarming, and idle unloading.
Prewarming and manual unloading are explicit controls, not automatic
consequences of a normal request.

## Diagnostics and privacy

The scheduler records queued, admitted, and finished request events, plus bounded
model lifecycle observations where available. Diagnostics distinguish queue time,
execution duration, failure, cancellation, abandonment, and selected model lifecycle
outcomes. They are best-effort operational observations, not an audit log or proof of
model answer quality; log contention, rotation, process termination, or unavailable
inventory can leave incomplete histories.

The private rotating inference logs contain allowlisted operational metadata such as
event, outcome, source, operation, priority, timestamp, ephemeral request ID, and
bounded numeric metrics. They do not add prompts, responses, model names, digests,
runner IDs, repository paths, credentials, or exception details. Diagnostics must
not become a second request-content store.

Native local inference remains distinct from explicit ChatGPT/Codex workflows and
online GitHub publication. The local-only guarantee depends on trusted installed
Ollama, Core ML, and supported adapters; it is not an operating-system network
sandbox. See the [README privacy and local inference section](../README.md).

## Verification

The focused regression suites use synthetic requests and fixtures; they do not need
model weights or a live provider:

~~~sh
python3 tests/search/inference-ipc.py
python3 tests/search/inference-manager.py
python3 tests/search/model-residency.py
python3 scripts/ci/check-inference-interface.py
python3 scripts/ci/ci-test-runner.py verify
python3 scripts/ci/ci-test-runner.py run commit
~~~

The required Checks workflow runs the shared manager, IPC, scheduler, residency,
and source-policy regressions in their existing CI groups. This guide also has a
documentation regression that checks its index entry, required architecture topics,
and relative links. Passing these tests verifies source contracts and documentation
structure, not live model quality, hardware throughput, or every third-party runtime.

## Related guides

- [Common inference request schema](inference-request-schema.md)
- [Local inference IPC](local-inference-ipc.md)
- [Inference runner identity](inference-runner-identity.md)
- [Model residency registry](model-residency.md)
- [Historical local inference inventory](local-inference-inventory.md)
- [Development and testing](development-and-testing.md)
