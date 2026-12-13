# Shared inference scheduler audit

This guide records the current source-level audit of every Sweetiebot-managed local
inference feature. It complements the historical consumer inventory, the shared
inference architecture, and the shared inference migration and recovery guide.

## Shared admission boundary

The account-wide scheduler is implemented by scripts/ollama/scheduler.py and its
request_slot() context manager. Python callers acquire that lease directly. The
Workspace Search Node transport acquires the same lease through
extension/search/ollama-scheduler.js and its withOllamaLease() helper. These are two
client transports over one scheduler, not independent queues.

The launch-tree-scoped inference manager is a provider dispatcher, not a second
scheduler. It validates requests received over private inference IPC, then acquires
request_slot() before calling either the local Ollama transport or a Core ML runner.

## Managed feature coverage

| Feature | Entry point | Scheduler admission |
| --- | --- | --- |
| Foreground, background, and asynchronous commit generation; draft/manual spellcheck and filename suggestions | scripts/commits/ai.py | inference_ipc.request_manager() dispatches to the manager; Ollama and Core ML each acquire request_slot(). |
| Core ML generation | scripts/inference/manager.py → coreml_request() | The manager holds request_slot() for the complete runner call. scripts/inference/coreml-backend.py is an adapter, not a public inference entry point. |
| Workspace Search indexing and query embeddings | extension/search/index.js → embedTexts() | extension/search/ollama.js → requestJson() → withOllamaLease(). Caller priority distinguishes interactive queries from background indexing. |
| Ask Ollama | extension/search/view.js → ask() | Uses the same scheduled Node transport. |
| Inline PR review replies | extension/codex/ai-review-reply.js | Uses the shared requestJson() adapter and its interactive lease. |
| Manual local title suggestions and spellcheck | extension/commits/chatgpt-title.js, extension/commits/spellcheck/native-bridge.js | Both use the shared requestJson() adapter. |
| Sensitive text classification, commit scans, push protection, audit, cache verification, and media classification | scripts/sensitive/context.py plus its callers | LocalOllama.request() obtains request_slot() for each provider request; media and scan workflows reuse that client. |
| Post-commit Inkwell spellcheck | scripts/commits/post-spellcheck.py → request_inkwell() | Holds an exclusive background scheduler lease around the entire Inkwell subprocess. Because the handoff does not expose trustworthy model/context metadata, it uses the scheduler's unknown-model compatibility lane rather than inventing affinity or a memory reservation. |
| Settings model discovery, capability checks, and model pulls | scripts/configurator.py | Inventory and metadata reads use request_slot(); model pulls use background priority. |
| Standalone installed-model picker | scripts/models/picker.py | The /api/tags inventory read is wrapped by request_slot(). |
| Explicit startup prewarming and idle model unloading | scripts/ollama/scheduler.py | Scheduler-owned maintenance uses the same exclusive active lock and proceeds only when no request is active or queued. It does not bypass or compete with admitted inference. |

## Deliberate control-plane exclusions

The following direct local requests are not inference features and do not carry model
inputs:

- scripts/models/residency.py and scheduler residency probes read the running-model
  inventory from /api/ps.
- scripts/ollama/concurrency.py performs server readiness, bounded recovery, and safe
  legacy-worker retirement using version and inventory metadata.
- Deterministic scanning, native OCR, and cache hits do not invoke a model.
- Remote Codex, ChatGPT, and GitHub operations are not managed local inference. External
  applications and independently launched Ollama clients are outside this repository's
  scheduling guarantee.

A control-plane-only module must not add /api/generate, /api/chat, /api/embed,
/api/embeddings, or /api/pull. Such work must move through a scheduled transport.

## CI enforcement

scripts/ci/check-inference-interface.py now checks both sides of the boundary:

- New direct local HTTP transports, Ollama SDK calls, and Core ML runner access are
  rejected unless they belong to a documented transport owner.
- Every direct transport owner is classified, and the actual provider-opening function
  must retain its scheduler lease or manager dispatch.
- Managed feature entry points are checked for their shared client imports/calls.
- The scheduler implementation must retain request_slot() admission and the idle-only
  active lock for prewarming and unloading. Read-only control-plane exceptions are
  prevented from growing inference endpoints.

The policy regressions live in tests/search/inference-interface-policy.py and already
run in the required Commit system CI group. Existing feature-specific suites remain the
behavioral regression coverage for manager IPC, Core ML, workspace embeddings, review
replies, spellcheck, sensitive scans, media, and Inkwell. These checks require no live
Ollama service or model weights; they verify source routing, not physical runtime
parallelism or independently launched external clients.
