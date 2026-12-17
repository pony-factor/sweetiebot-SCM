# Local inference inventory

This is the pre-migration source inventory for checklist-0001, based on main at
`cba504c08240fb570dd9914ab94871bbc9c3470c`. It records configured defaults and call paths, not the
models, services, or private settings actually present on a particular machine.
Do not treat this as the desired unified architecture: the separate clients,
admission policies, and legacy worker below are migration inputs.

## Consumers and transports

| Consumer / entry points | Backend and requests | Model selection / settings |
| --- | --- | --- |
| Automatic foreground, background, async, and Codex-context commit messages; title/description generation, priority/custom emoji selection, title validation and retries; [AI wrapper](../../scripts/commits/ai.py), [background worker](../../scripts/commits/background.py), [async wrapper](../../scripts/commits/async.py), [local Codex wrapper](../../scripts/commits/local-codex.py) | Ollama `GET /api/tags`, `POST /api/generate` or optional Core ML adapter; shared commit request budget and title slots; fallback can be non-AI | Commit primary and low-memory models, backend order, memory threshold, context and retry settings below |
| Manual commit-subject spelling and automatic draft preview; [AI wrapper](../../scripts/commits/ai.py), [extension preview](../../extension/commits/spellcheck/preview.js) | Commit wrapper transport; `/api/show` capability probe and `/api/generate`; preserve body and attribution; deterministic emoji path is not an extra inference call | `sweetiebot.spellcheck-model`, `sweetiebot.spellcheck-thinking-effort`, `sweetiebot.spellcheck-preview` |
| Filename spelling; [filename action](../../extension/commits/spellcheck/filename.js) | Shared [`ai-commit.py`](../../scripts/commits/ai.py) inference manager and account-wide scheduler; strict JSON output and filename-shape validation; only the basename is sent | Global `sweetiebot.spellcheck-model`, fallback `qwen2.5:3b` |
| Workspace semantic/hybrid indexing and query embeddings; [index](../../extension/search/index.js), [transport](../../extension/search/ollama.js) | Loopback HTTP(S), `POST /api/embed`, batched input, 30-minute keep-alive | Search embedding model and independent search URL |
| Workspace Ask Ollama; [view](../../extension/search/view.js), [transport](../../extension/search/ollama.js) | `POST /api/chat`, non-streaming, 30-minute keep-alive; helper can discover loaded models with `GET /api/ps` | Ask toggle and explicit chat model required by view; helper fallback to running non-embedding model then global commit model/default |
| Inline PR review assessment and replies; [review reply](../../extension/codex/ai-review-reply.js) | Direct extension fetch, loopback search URL, `POST /api/generate`, independent deadline | `sweetiebot.aiReviewModel`, independent of search and commit models |
| Sensitive content text classification for background commit scans and push protection; [commit scan](../../scripts/sensitive/commit-scan.py), [push guard](../../scripts/sensitive/push-protection.py), [classifier](../../scripts/sensitive/context.py) | Local-only Ollama client, commit endpoint, `/api/tags`, `/api/show`, `/api/chat`; explicit local model verification, bounded calls, evidence reuse; background scan takes title slot | Effective policy `textModel` or inherited `sweetiebot.sensitive-scan-model`; empty disables contextual inference |
| Sensitive image/document visual classification on those same scan paths; [media scanner](../../scripts/sensitive/media.py) | Same local-only Ollama client and metadata verification, `/api/chat` with images, schema, non-streaming and two-minute keep-alive; separate vision deadline | Effective policy `visionModel` or inherited `sweetiebot.sensitive-scan-vision-model`; empty disables model classification, not OCR |
| Native OCR, barcode and media inspection; [Swift helper](../../scripts/sensitive/media.swift), [Python caller](../../scripts/sensitive/media.py) | Native macOS Vision and media frameworks through a subprocess, not Ollama; OCR uses VNRecognizeTextRequest | No Ollama model setting for native OCR; policy determines scan scope |
| Post-commit changed-Markdown spellchecking; [handoff](../../scripts/commits/post-spellcheck.py) | External Inkwell Node subprocess; checks returned model and corrections; no direct Ollama endpoint in this handoff | `sweetiebot.inkwell-checkout`; model reported by Inkwell; external internals not audited here |
| Settings model inventory, embedding capability validation, and model installation; [configurator](../../scripts/settings/ui.py) | Fixed port 11434 `GET /api/tags`, `POST /api/show`, streaming `POST /api/pull`; sensitive-model picker uses local-only client at commit endpoint | Reads configured models; sensitive text/vision selectors require appropriate local capability |
| Standalone model picker; [model picker](../../scripts/models/picker.py) | Fixed port 11434 `GET /api/tags`; missing models produce pull instructions | Writes global primary and low-memory commit model settings |
| Commit service provisioning/recovery; [worker](../../scripts/ollama/concurrency.py) | macOS LaunchAgent and Ollama executable; legacy port 11435; can recover configured loopback service | Legacy commit URL, Ollama environment and shared weights below |
| Core ML bridge; [Python adapter](../../scripts/inference/coreml-backend.py), [Swift runtime](../../native/coreml-llm-bridge/Sources/SweetiebotANE/main.swift), [setup](../../native/coreml-llm-bridge/README.md) | Long-lived local subprocess using newline-delimited JSON on stdin/stdout; CoreML-LLM, no HTTP port; Ollama-shaped generation adapter and model preparation | Core ML bridge command, normal and low-memory registered models; explicit preparation |

Manual commit-title suggestions and manual Spellcheck Only now use the shared local
Ollama transport. Their former ChatGPT command identifiers are retained for
keybinding compatibility, not as cloud fallback routes. Explicit Codex and
ChatGPT-backed PR drafting remain external chat workflows. GitHub publication
and synchronization remain online. The supported Inkwell CLI handoff uses a
loopback-only fetch transport with cloud-disabled and local-model checks;
its other internals and Kefania remain separate trusted components. This is
not an OS-level network sandbox.

## Endpoints and model lifecycle

- Commit wrapper: default `http://127.0.0.1:11434`; precedence
  `SCM_TOOLKIT_AI_OLLAMA_URL`, `sweetiebot.ai-ollama-url`, then default.
  The dedicated worker installer can set the Git key to
  `http://127.0.0.1:11435`. Sensitive classification inherits that endpoint;
  the local-only scanner rejects nonlocal models and redirects.
- Search and inline review: `sweetiebot.workspaceSearch.ollamaUrl`
  (Git key `sweetiebot.workspace-search-ollama-url`), default port 11434.
  Filename spelling and ordinary model discovery do not inherit this setting.
- Core ML: private process pipes rather than an Ollama server. Its adapter
  implements the subset of Ollama-shaped requests needed by commit generation.
  Model download/preparation is explicit, separate from inference.
- Legacy worker: LaunchAgent `dev.ponyfactor.sweetiebot-ollama`,
  `OLLAMA_HOST=127.0.0.1:11435`, shared `~/.ollama/models`,
  `OLLAMA_MAX_LOADED_MODELS=1`, `OLLAMA_NUM_PARALLEL=6`,
  `OLLAMA_CONTEXT_LENGTH=4096`, `OLLAMA_FLASH_ATTENTION=1`,
  `OLLAMA_KV_CACHE_TYPE=q8_0`, and `OLLAMA_NO_CLOUD=1`.
  Ordinary service recovery also exists. Do not delete shared weights during
  retirement or assume port 11434 is already managed by Sweetiebot.
- Existing admission is not universal: the commit title slot locks cover
  cooperating commit processes and background scans, but not extension search,
  review reply, settings pulls, or native/external subprocesses. Cache hits may
  skip inference; model metadata requests and model installation are distinct
  from generation. Do not infer actual model residency from installed model tags.

## Configured model settings

Defaults below come from [settings defaults and mappings](../../scripts/settings/store.py),
[configuration UI](../../scripts/settings/ui.py), and
[extension configuration](../../extension/package.json). Git keys use the
`sweetiebot.` prefix; VS Code setting names are shown where applicable.

| Setting (Git key unless stated otherwise) | Default / behavior |
| --- | --- |
| `ai-commit-model` | `qwen2.5-coder:7b`; `SCM_TOOLKIT_AI_MODEL` overrides |
| `ai-commit-low-memory-model` | `qwen2.5-coder:3b`; `SCM_TOOLKIT_AI_LOW_MEMORY_MODEL` overrides |
| `ai-low-memory-gib` | 4 GiB; `SCM_TOOLKIT_AI_LOW_MEMORY_GIB` overrides |
| `ai-backend` | `ollama`; choices `coreml`, `coreml,ollama`, `ollama,coreml` |
| `ai-coreml-model` | `qwen3.5-2b` |
| `ai-coreml-low-memory-model` | `qwen3.5-0.8b` |
| `ai-coreml-command` | `~/Library/Application Support/Sweetiebot/ANE/sweetiebot-ane` |
| `ai-ollama-url` | port 11434 default, legacy worker may persist 11435; environment override above |
| `spellcheck-model` | `qwen2.5:3b` |
| `spellcheck-thinking-effort` | `default`; optional low, medium, or high, capability-dependent |
| `workspace-search-embedding-model` / VS Code `sweetiebot.workspaceSearch.embeddingModel` | `qwen3-embedding:0.6b` |
| `workspace-search-chat-model` / VS Code `sweetiebot.workspaceSearch.chatModel` | Empty; required for Ask Ollama |
| `workspace-search-ask-ollama` / VS Code `sweetiebot.workspaceSearch.askOllama` | False |
| `workspace-search-ollama-url` / VS Code `sweetiebot.workspaceSearch.ollamaUrl` | `http://127.0.0.1:11434` |
| `ai-review-model` / VS Code `sweetiebot.aiReviewModel` | `qwen2.5-coder:7b` |
| `sensitive-scan-model` / policy `textModel` | Empty; inherited fallback, local text model |
| `sensitive-scan-vision-model` / policy `visionModel` | Empty; inherited fallback, local vision model |
| `sensitive-scan` / policy background option | False; contextual/vision settings are independent |
| `inkwell-checkout` | `~/GitHub/pony-factor/inkwell-SO`; external model selection |
| `ai-commit`, `ai-commit-fallback`, `ai-title-explanations` | True, true, false respectively |
| `ai-commit-request-timeout-seconds`, `ai-commit-attempts` | 45 seconds and 3; overall generation budget spans model steps and retries |
| `ai-model-picker` | Enables standalone model-selection helper |

Commit context limits also use `SCM_TOOLKIT_AI_NUM_CTX` (4096),
`SCM_TOOLKIT_AI_MAX_DIFF_CHARS` (14000),
`SCM_TOOLKIT_AI_MAX_FILE_CONTEXT_CHARS` (5000), and
`SCM_TOOLKIT_AI_MAX_DIFF_SECTIONS` (20). Model-specific payload options,
timeouts, keep-alive, streaming behavior, and memory fallback must survive
migration rather than being replaced by a single global model selection.

## Verification and migration follow-up

Existing coverage includes [commit generation](../../tests/commits/title-generation.py),
[Core ML](../../tests/commits/coreml-backend.py),
[worker lifecycle](../../tests/commits/ollama-concurrency.py),
[manual spelling](../../tests/commits/manual-spellcheck.py),
[filename spelling](../../tests/spellcheck/filename-spellcheck.js),
[search](../../tests/search/workspace_search/core.js),
[review reply](../../tests/pr/ai-review-reply.js),
[sensitive text](../../tests/commits/sensitive-context.py),
[sensitive media](../../tests/commits/sensitive-media.py), and
[settings model setup](../../tests/installation/model-setup.py).
See the [CI test inventory](../../scripts/ci/test-groups.json).

For subsequent migration changes, reconcile each row with the scheduler's
entry points and test that all managed clients enter the shared admission
boundary. Check both installed and running model inventory, explicit endpoint
overrides, external handoffs, fallback behavior, and sensitive local-only
constraints. Native OCR and deterministic scanning should remain distinct
from model-server requests. This documentation-only audit does not claim that
runtime migration, live concurrency, or external model residency has been
verified; those require a running supported installation and later tasks.

### Required migration regressions

The existing required Checks workflow runs the migration regression files in
its ordinary test groups, without a second overlapping suite. The inventory
validator in `scripts/ci/test-runner.py` requires every file in the explicit
`INFERENCE_REGRESSIONS` feature map to remain assigned to an ordinary group.
The installation CI routing regression also checks that each owner is in the
workflow matrix and that removing any mapped file is detected.

| Feature | Required CI group(s) |
| --- | --- |
| Commit generation (foreground, background, async, and Codex context) | Commit system |
| Core ML backend | Commit system |
| Draft and manual commit-subject spelling | Commit system |
| Manual local text spelling and title suggestions | Commit system |
| Filename spelling | EFS and workspace search |
| Workspace embeddings and Ask Ollama | EFS and workspace search |
| Inline PR review replies | GitHub pull requests |
| Sensitive text classification and push protection | Commit system |
| Sensitive media classification and native OCR | Commit system |
| Post-commit Inkwell handoff | Commit system |
| Settings and standalone model selection | Installation and configuration; Browser and UI |
| Shared manager, IPC, scheduling, lifecycle, and local transport | Commit system; Security and workspace trust; Installation and configuration |

Run `python3 scripts/ci/test-runner.py verify` to check the inventory, then
run each owning group with `python3 scripts/ci/test-runner.py run GROUP`
using the Python, Node, and browser dependencies configured by Checks. The
feature map is an assignment guarantee, not a claim that tests passed; inspect
the required CI result for the exact PR head. The fixtures cover Sweetiebot's
managed request paths and the Inkwell handoff, not live model quality or the
external Inkwell implementation.

### Current concurrency limits

Local Inference settings and Diagnostics display the current account-wide global
and noninteractive admission ceilings, the default Ollama per-model ceiling,
effective named overrides, verified managed-server parallelism (or unknown), and
the shared serial Core ML worker. The read-only snapshot uses the scheduler's
validated configuration and caps model ceilings by the global limit. It is
refreshed with Diagnostics and included in its JSON report; it does not change
preferences, start Ollama, or guarantee that memory and priority permit that
many simultaneous requests. See [Shared inference concurrency](../settings-reference.md#shared-inference-concurrency)
for global and per-model configuration and fallback behavior.

### Scheduling priorities and queue capacity

Managed inference requests use three classes, ordered interactive, normal, then
background. The caller determines the default class, not the model or endpoint;
account-wide per-feature preferences can override it for new tickets (see
[Inference priority preferences](../settings-reference.md#inference-priority-preferences)).
Existing queued and active requests keep the priority captured when their ticket
was created.

Within the queue, effective priority is considered before arrival order. Tickets
waiting at least 30 seconds age into the highest effective queue rank and then
retain FIFO order among aged work. Aging prevents starvation, but it does not
change the ticket's original class or make a normal/background request eligible
for the interactive-reserved slot. Bounded model affinity and context-size
fairness are secondary selection rules described below; neither can bypass
higher effective priority or unknown/legacy FIFO tickets.

Pending queue capacity is separate from active leases: the account-wide queue
holds at most 64 pending tickets, with eight slots reserved for interactive
requests (so normal and background work share at most 56 pending slots). A full
queue rejects admission with a retryable queue-full result before model work
starts. Cancellation, timeout, and abandoned-ticket cleanup release pending
capacity. See the [queue backpressure guidance](../../README.md#troubleshooting).

### External inference authorization

Managed Ollama generation and the shared extension inference transport verify
local model metadata before transmitting prompts, chat messages, or embedding
inputs. A configured model, a loopback URL, or an interactive scheduler priority
does not grant permission to use an external provider. Unknown or remote model
metadata fails closed; verification shares the inference deadline. Manual
ChatGPT actions retain their separate interactive authorization flow. The
metadata check relies on a trusted local Ollama daemon and is not a sandbox for
an independently modified daemon.

### Bounded model-affinity grouping

The shared Ollama queue can prefer a queued request matching the most recently
admitted compatible model group, without modifying the request, combining its
payload with another request, or making a new residency claim. Python and
JavaScript compute the same SHA-256 affinity key from the exact model tag,
operation family, and known runner settings. Sampling differences do not
split groups. Unknown options, unload requests, Core ML, and legacy/exclusive
leases do not receive affinity. Only the opaque key and bounded admission
metadata are stored in the private scheduler directory; prompts and model
outputs never enter the queue.

Affinity is subordinate to priority and aging, cannot bypass an unknown
FIFO head, and permits at most three consecutive admissions before reverting
to FIFO. It expires after 60 seconds without admission. Memory limits and
cancellation continue to apply to each individual request. Aliases are not
assumed compatible merely because their names resemble each other.

### Native Ollama parallel inference

Sweetiebot-started recovery servers default to `OLLAMA_NUM_PARALLEL=4`,
matching the default shared admission ceiling. The scheduler records this
numeric setting as soon as its child inherits the startup lease, and trusts
the record only while that server still holds the lease. It never reads
arbitrary process environments. An already-running external server has
unobservable parallelism, so the scheduler conservatively admits one request
per model and disables model-affinity batching until the server is launched
under Sweetiebot. Explicit per-model limits remain available as overrides.

Ollama can process compatible concurrent requests on a shared model runner
when its configured per-model parallelism exceeds one. Requests retain
independent payloads, responses, cancellation, and memory reservations;
Sweetiebot does not concatenate prompts or force incompatible models to share
runners. Actual parallelism also depends on the model, runner configuration,
and available memory; parallel contexts can increase KV-cache memory. The
scheduler still applies its independent memory and priority limits.

The `ollama-concurrency.py --capabilities` probe reports the validated server
version, known managed parallelism, compatible-request batching, and whether
the `/api/embed` endpoint supports multi-input batches (Ollama 0.3.4 or newer).
The generation API still accepts one prompt per request. Core ML is reported as
serial because its long-lived worker protects its single request stream with a
lock; it does not expose embedding or multi-input batching. Explicit
`OLLAMA_NUM_PARALLEL` values are preserved, and existing servers are never
restarted or reconfigured.

### Interactive admission reserve

The account-wide scheduler defaults to 4 simultaneous adaptive leases.
Its global ceiling can be configured from 1 through 64, and all cooperating
processes read the same account-wide limit for new admissions. When the ceiling
exceeds one, one slot is reserved for interactive requests, and normal and
background work share at most `max(1, ceiling - 1)` active leases. At the
default ceiling of four, that leaves three lower-priority slots. At a ceiling
of one, the lower-priority quota remains one so background work can still
make progress; there is no additional reserved slot. A live limit change
affects new admissions without preempting existing leases.

Aging still promotes older tickets in queue order after 30 seconds but does
not change their original admission class or grant noninteractive tickets
access to the interactive-reserved slot. When the lower-priority quota is
full, the scheduler considers only interactive tickets for the reserved
capacity. Once capacity frees, ordinary priority, aging, and bounded model
affinity apply again.

The reservation is a concurrency limit, not a physical memory guarantee:
memory pressure, unknown memory availability, per-model limits, and exclusive
legacy leases can still delay interactive work. Active work is never preempted.
Active lease filenames remain compatible with earlier helpers; their private
metadata contains only a priority code. Missing or unknown codes count
against the lower-priority quota. A running older helper does not enforce
the new quota until it is updated.

### Context-size admission fairness

The shared queue classifies requests with a context of at most 8,192 tokens as
short-context and larger contexts as long-context. Context length and the
numeric memory reservation are stored in each private ticket; prompts, model
inputs, and outputs are never persisted.

When a long-context ticket cannot fit alongside active reservations, the
oldest smaller short-context ticket may pass it if that request fits the
current memory budget. The waiting long-context ticket can be bypassed by at
most two successful admissions before it receives the next turn and waits for
active leases to release if necessary. The same two-admission limit applies
in the other direction, so a continuous stream of long-context requests
cannot starve short-context work. This policy is subordinate to priority,
aging, model limits, and unknown or legacy FIFO tickets. It never preempts
active inference or relaxes the memory budget.


### Commit context diagnostics

Run **Sweetiebot: Show Commit Context Diagnostics** in the VS Code command
palette. The read-only view verifies the visible Codex thread against the
current Git worktree and reads native runtime observations for that thread.
It retains no transcript, prompts, history, or token estimates.

- Capacity is `modelContextWindow` and last-request input is
  `last.inputTokens` from [the app-server token usage event](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/schema/typescript/v2/ThreadTokenUsageUpdatedNotification.ts).
  These describe the observed request, not continuously measured current usage.
  The protocol does not report a remaining-token balance.
- A model is attached only when the native thread settings event reports it.
  Compaction is reported only when the native compaction lifecycle is observed.
  The timestamp and source accompany each supported observation. Context used
  before compaction, after a model/worktree switch, or from another window is
  never substituted for fresh runtime data.
- Missing, unsupported, or two-minute-old observations are **Unavailable**.
  A fresh request in the active Codex chat can supply a new observation.
- Ollama's configured `num_ctx` is a separate generation setting. The request
  may choose a different effective limit depending on input; this read-only
  view does not launch Ollama just to obtain that value.
