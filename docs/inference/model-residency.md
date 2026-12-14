# Model residency registry

The manager owns one in-memory `ModelResidencyRegistry` (the shared Python
instance is `REGISTRY` in [model-residency.py](../../scripts/models/residency.py)).
It distinguishes installed model names from observed running models and
does not infer residency from a request, an installation, or a keep-alive
setting.

Call `refresh_shared_ollama()` to observe the existing local server's
`/api/ps` inventory. Each successful response replaces that backend's
inventory, including an empty response. Invalid responses and transport
failures invalidate the observation; observations older than ten seconds
are unknown. Concurrent refreshes cannot overwrite a newer observation.
Records preserve the reported model name, digest, context length, memory
sizes, and expiration when available. An exact tag is not treated as a
different model's alias without identity evidence.

The Core ML bridge reports successful generation for each loaded model
under a unique worker identity. Worker exit or failure removes its records;
snapshots also discard records for independently exited processes. Models
from different backends and bridge processes remain distinct. The registry
does not start, pin, unload, or evict models or change admission policy.

`snapshot()` returns an immutable tuple of records and a separate known
flag for Ollama. An unknown inventory is not an observed empty inventory.
No prompts, responses, or model registry data are persisted or logged.
The current inference manager owns the registry and the Core ML bridge worker
for its trusted launch tree. Separate launch roots may have separate manager
instances, worker processes, and Core ML residency observations. The account-wide
scheduler coordinates their admission and serializes Core ML inference, but it
does not merge those process-local workers into one account-wide runner. The
registry does not start, pin, unload, or evict models or change admission policy.
Tests use synthetic inventories and a fake bridge; no model downloads are
necessary.

## Keep-alive policy

The Python and extension Ollama schedulers read the same packaged
[`model-keep-alive.json`](../../scripts/models/keep-alive.json) policy. Its
30-minute default applies to generation, chat, and both embedding endpoints.
Explicit lifetimes (including immediate unload, indefinite retention, and
shorter durations) are preserved; metadata requests are not modified. Model
affinity grouping uses the same default, so a custom lifetime remains outside
normal grouping. This is an idle lifetime, not a guarantee of residency:
Ollama may still evict idle models under memory pressure. Core ML worker
lifetimes remain independent.

### Account-wide residency preferences

Create a private (mode 0600) `model-residency-preferences.json` in
`~/Library/Application Support/Sweetiebot/ollama-scheduler/` to override
idle retention across Python and extension clients:

```json
{"default": 300, "models": {"qwen3:latest": -1, "nomic-embed-text": 0}}
```

Both fields are optional. Values are whole seconds from 0 to 86400, or
-1 to request indefinite retention. Zero requests unloading after use.
Exact model tags take precedence over the default; names are case-insensitive
and an omitted tag means `:latest`. Explicit request lifetimes take precedence
over both. Unlisted models inherit the configured default or packaged 30 minutes.
Write changes atomically; subsequent requests read them without restarting.
Missing, malformed, oversized, nonprivate, or symlinked files restore the
packaged default. Nonstandard lifetimes opt out of the existing warm-affinity
optimization. A zero-lifetime model is skipped during optional startup
prewarming. Preferences do not pin models, force eviction, change memory
admission, or unload already resident models immediately.

## Admission memory budget

The account-wide scheduler uses a conservative per-request reservation to decide
whether more inference can run concurrently. This is a scheduling weight, not
measured process RSS, model-weight allocation, KV-cache size, or a guarantee that
the backend can satisfy a load.

For `/api/generate`, `/api/chat`, `/api/embed`, and `/api/embeddings`,
`reservation_mib()` uses:

```text
reservation_mib = BASE_RESERVATION_MIB + max(num_ctx, input_bytes)
```

`BASE_RESERVATION_MIB` is 8,192 MiB. `num_ctx` is the request's context-token
count, defaulting to 4,096 when absent. `input_bytes` is the aggregate UTF-8 byte
count from `prompt`, `messages`, `input`, and `system`; image values are
excluded. The larger numeric value is added to the base as the reservation's MiB
allowance. This deliberately coarse, model-size-independent formula is not a
physical conversion of input bytes to memory, and it does not predict weights,
KV cache, runtime overhead, RSS, or VRAM. A missing model, unsupported endpoint,
or invalid context produces a zero reservation and uses the exclusive
compatibility lane.

The scheduler estimates available memory on macOS with
`/usr/bin/memory_pressure -Q`, multiplying reported physical memory by the
system-wide free percentage. A failed, unsupported, or unparseable probe is
unknown, not zero. The default system headroom is `HEADROOM_MIB = 4,096 MiB`.
It can be overridden account-wide with:

```sh
git config --global sweetiebot.ai-system-memory-reserve-mib 6144
```

Only a positive integer is accepted; a missing or invalid value restores the
4,096 MiB default. Repository-local Git configuration does not override this
account-wide reserve. The default global concurrency ceiling is
`MAX_ACTIVE = 4` requests, with `INTERACTIVE_RESERVED_SLOTS = 1` slot kept
out of the noninteractive allowance. The configured global ceiling and
per-model/backend limits are separate from the memory calculation.

While other adaptive leases are active, a new request needs a known memory
observation and must satisfy:

```text
active reservations + requested reservation + system headroom <= available memory
```

The scheduler also enforces its global and per-model concurrency limits. It
does not preempt active work to make room. If the memory probe is unknown while
another reservation is active, a queued request cannot pass the memory check
and waits for a usable observation or until it is cancelled or times out. When
the adaptive reservation set is empty and the exclusive compatibility lane is
free, one request may proceed even if the probe is low or unknown. This
accommodates Ollama's ability to evict idle models to fit a single request; it
is not a guarantee that a model will fit or a universal eviction guarantee for
other backends.

The Diagnostics dashboard exposes `availableMiB`, `systemReserveMiB`,
`activeReservationsMiB`, `remainingMiB`, and `pressure`. Remaining memory
is `max(0, available - active reservations - system headroom)` when both
observations are known. Pressure is `capacity-shortfall` when available memory
is below active reservations, `reserve-pressure` when it is below active
reservations plus headroom, and `within-budget` otherwise. If either
observation is unavailable, or the scheduler cannot safely read its live
leases, pressure is `unknown`. Active reservations are scheduler request
weights, not measured resident-model allocations.

## Model-weight estimates

`estimate_ollama_weight_bytes()` uses the local `/api/tags` artifact size as
an approximate weight footprint in bytes. Quantized models therefore use
quantized artifact sizes rather than a fixed reservation or parameter count.
This is an estimate, not measured RSS or a guaranteed bound: runtime layout,
metadata, mapping, and hardware-specific conversions can change actual memory.
It does not include KV caches, context allocation, or request overhead; the
running model's `size` and `size_vram` must not be added to the estimate.

For a new load, pass an exact installed tag. For resident runners,
`resident_weight_bytes()` matches the observed digest against installed
metadata, so retagging cannot silently substitute another model. Each observed
runner is counted separately, conservatively assuming no shared pages.
`shared_resident_weight_bytes()` obtains installed metadata through the existing
local transport; refresh residency separately before using it. Missing,
conflicting, remote, or invalid metadata, stale observations, and resident
Core ML models without weight metadata produce an unknown result (`None`), not
zero. An observed empty inventory yields zero. This estimate is intentionally
independent of admission, eviction, and context-memory policy.

## Account-wide memory observations

The existing Ollama scheduler's private `residency.json` snapshot (also
returned by `ollama-scheduler.py --residency`) now includes a `memory`
object. Its `ollama_model_bytes` and `ollama_vram_bytes` are separate sums
of the reconciled local runners' reported `size` and `size_vram`.
VRAM is not added to model size (especially on unified-memory Macs).
These are Ollama-reported model allocations, not measured process RSS or
a guarantee of available system memory. An empty inventory gives zero;
an unavailable inventory or missing size field gives null for the
affected total.

`swap_in_bytes` and `swap_out_bytes` are host-wide cumulative swap I/O
counters, using the actual page size from macOS `vm_stat` or Linux
`/proc/vmstat`. They are not the current swap occupancy, and ordinary
pageouts are not a substitute for swapouts. Compare successive samples
to measure activity; a decrease indicates a counter reset, not negative
traffic. Missing or unsupported readings are null rather than zero.
The counters do not attribute system-wide swapping to any individual model.

Admitted Ollama inference records include a swap sample before work;
finished records include the fresh snapshot's known numeric metrics.
The existing bounded diagnostic log retains these observations. Probes run outside the admission guard;
missing observations do not change admission, unload models, or fail work.

### Reconciled resident memory

The scheduler also reads bounded local installed metadata when there are observed
local runners. It matches each runner by digest, never by a potentially retagged
name. The snapshot and finished inference diagnostics expose
`ollama_weight_estimate_bytes` (artifact weights alone) and
`ollama_reconciled_bytes` (the sum of the larger of the weight estimate and the
reported allocation for each runner). A missing estimate or allocation falls back
to the other source; if both are missing for any runner, the reconciled total is
unknown. Empty inventory is zero. Separate context runners count independently,
and VRAM is never added again. A low observed allocation cannot erase a larger
weight estimate. The reconciliation is an accounting estimate rather than RSS,
does not change admission reservations, and is refreshed with each residency
snapshot; metadata failures do not invalidate the running inventory.

## Peak unified-memory benchmark

On Apple Silicon, sample peak system-wide unified-memory use while a blocking
local workload runs:

```sh
python3 scripts/diagnostics/unified-memory.py --interval-ms 100 -- \
  ollama run <installed-local-model> "short benchmark prompt"
```

The benchmark samples `memory_pressure -Q` before launch, approximately at the
requested interval while the workload runs, and once after it exits. Its JSON
result reports physical memory, the baseline used-memory estimate, the peak
sampled used-memory estimate, the increase over baseline, sample count, duration,
and the workload's exit code. Sampling defaults to 100 ms and accepts 10–10000 ms.
The workload inherits the environment with `OLLAMA_NO_CLOUD=1` and
`OLLAMA_HOST=127.0.0.1:11434`; it is launched as an argument vector, not through a shell.

Used memory is estimated from physical memory minus macOS's system-wide free-memory
percentage. This is a system-wide pressure estimate, not process RSS, an exact
allocator count, or attribution to Ollama; unrelated applications and OS activity
are included. Percentage rounding limits precision, and brief peaks between
samples can be missed. Compare runs on the same machine and OS with matching
model, context, warm/cold state, and background workload. A sampling failure
terminates the workload and returns an error rather than reporting a false zero.

The measurement already covers the shared CPU/GPU physical memory pool. Do not
add Ollama's reported VRAM to its model allocation or to this system-wide value:
that would double-count unified memory. Existing Ollama allocation and weight
estimates remain separate diagnostic values.


These artifact-weight, running-allocation, and reconciled-residency observations
are diagnostic accounting only. They do not feed the admission reservation
formula above or establish free memory. Keep scheduler reservations, Ollama
reported model allocations, artifact weights, and system-wide swap counters as
separate measurements.

## Workspace search on VS Code startup

Startup and periodic workspace index scans extract text without requesting
embeddings until a semantic or hybrid query successfully uses the configured
embedding model in that index. Existing cached vectors remain usable; newly
indexed text can be searched in exact mode without loading a model. The first
semantic query requests its query embedding interactively, then repairs missing
vectors through background admission. Subsequent automatic scans can maintain
vectors for that model. Reloading the window or changing the configured model
requires fresh semantic demand; no explicit prewarming is performed here.


## Optional startup prewarming

In the running app, open Magic Settings → AI & Spellcheck → Local Inference →
Startup prewarming. Enter up to three exact installed local generation model
tags, one per line, in priority order; clear the list to disable prewarming.
Saving through Magic Settings updates the application-level VS Code user setting
`sweetiebot.prewarmModels` (an ordered array of exact tags), such as
`["qwen2.5-coder:7b"]`. The default empty array performs no startup work.
A trusted window launches the existing scheduler helper without waiting for
it. The same helper can be invoked explicitly with
`python3 scripts/ollama/scheduler.py --prewarm qwen2.5-coder:7b`.

At most three distinct tags are considered per startup. The helper uses the
account-wide active lease and a separate prewarm lock; it skips queued or
active inference, already observed runners, missing or remote tags, and
unknown or insufficient memory. It checks the installed artifact size plus
the normal context reservation and configured system headroom before an
empty generation load with the shared keep-alive and 4096 context. This
is a conservative estimate, not a guarantee against backend-managed
eviction. It does not start Ollama, download models, pin runners, or retry
failed loads. A successful load must be observed with the expected digest.
The feature is limited to the existing local Ollama generation transport;
Core ML and embedding-specific prewarming are not enabled by this setting.

## Manual idle-model unloading

In a trusted VS Code window, use the command palette's **Sweetiebot: Unload Idle Local Model** command. Enter an exact local Ollama model tag and confirm the shared-service operation. Alternatively run `python3 scripts/ollama/scheduler.py --unload-idle model:latest`; the helper returns a JSON status. No automatic unloading preference changes are made.

The helper refuses queued or active Sweetiebot inference, unknown inventory, remote models, ambiguous aliases, and retagged runners. It holds the exclusive shared scheduler lease through the unload request and fresh residency observation. Only confirmed absence is reported as unloaded. It does not stop the service, delete weights, or unload Core ML workers. Other Ollama clients do not necessarily share Sweetiebot's lease; Ollama remains responsible for coordinating its external workloads. The control does not guarantee that a subsequent request will not reload the model.

## Settings diagnostics

The local Diagnostics dashboard refreshes resident model names by backend using
Ollama's bounded local running-model probe and the current trusted launcher's
existing inference manager registry for Core ML. It does not start a manager,
load models, or contact external services. Empty and unavailable inventories
are distinct. Other launchers' Core ML workers are not inferred from installed
models or historical requests. Model names in this view are not included in
new diagnostic logs or report exports.

## Privacy-safe model lifecycle diagnostics

The existing account-wide, private and rotating inference JSONL log records
scheduler queue, admission and completion events plus model lifecycle
observations. Ollama's `model_loaded` and `model_evicted` events count additions
and removals between consecutive known local running inventories. They do
not identify the cause (including external loads, expiry, restarts or pressure).
The initial observation and any transition across an unavailable inventory
establish a baseline without claiming loads or evictions. Unchanged inventory
alone is not evidence of model reuse. A fresh resident hint at admission
records `model_reuse_candidate`, not a confirmed backend cache hit. Successful
verified startup prewarming records `model_prewarmed` separately. A confirmed
manual idle-model unload records `model_unloaded` separately, even without a
prior persisted observation.

Core ML's successful generation timing explicitly distinguishes a positive
model-load duration from a zero-duration cache hit; these record
`model_loaded` or `model_reused` with the scheduler request ID. Ollama load
duration is still only a timing proxy. Model counts can overlap across
observations and prewarming and are not unique-model totals.

Records contain allowlisted events, outcomes, sources, operations, priorities,
timestamps, ephemeral request or observation IDs, and bounded numeric metrics.
No model names, digests, runner IDs, prompts, outputs, paths, or exception
details are added. There are no new backend probes, network destinations, or
changes to admission or eviction policy. The Diagnostics view displays the
retained events using the existing local log; contention or rotation may
drop observations and recording is best effort.

## Cross-feature runner reuse regression

The Commit system CI group runs `tests/search/inference-manager.py`. Its
cross-feature regression sends a commit-generation request and a privacy-scan
chat request concurrently through their production HTTP clients and the real
shared scheduler. A private temporary directory and a loopback HTTP fixture
supply deterministic parallel capacity and track runner allocation, identity,
request-local options, load timing, and observed inventory. The test requires
two simultaneous leases and one fixture runner allocation, and checks that a
different context allocation receives a distinct runner. Run the focused test
with `python3 tests/search/inference-manager.py InferenceManagerTests.test_simultaneous_commit_and_privacy_requests_reuse_one_runner`.

The fixture does not download or execute model weights. It verifies the client,
scheduler, and observation contract, not physical runner reuse or real token
throughput on a particular Ollama build or machine. Live backend verification
requires compatible installed local models, observed parallel capacity, and
sufficient memory; matching affinity keys alone are not proof of runner reuse.

## Model runner sharing in Settings

The Diagnostics page lists each runner in the last valid account-wide local
Ollama observation, with its model tag, context length, opaque observation ID,
and distinct features with matching successful requests in the preceding 30
minutes of retained inference events. Failed and queued requests do not count.
Only a unique matching name and context in the post-request inventory can
be associated; unknown or ambiguous configurations remain unattributed.
The log retains only the fingerprint of the observed name, digest, and context,
not model tags, inputs, or outputs. Separate observed contexts and digests remain
separate even when they use the same tag. No additional inference or inventory
requests are triggered by viewing the page.

The timestamp identifies the last observation, not a live guarantee: Ollama may
unload or reload an identically named/configured runner between observations.
The association describes recent matching feature requests, not concurrent
ownership or proof of physical weight sharing. Process-local Core ML runners
and requests without sufficient selection metadata are not attributable by this
account-wide view. An unavailable observation is distinct from an observed empty
inventory. The existing JSON diagnostic export includes the same report.

## Warm model startup benchmark

Run the opt-in benchmark on a machine with a locally installed generation
model and Ollama cloud functionality disabled:

```sh
python3 scripts/ci/benchmark-warm-start.py qwen2.5-coder:7b --samples 5
```

It primes the model once using the existing shared inference manager, then
issues bounded synthetic requests with the same 4096-token context and
sampling options. Each measured request requires the same unique observed
model digest and context before and after execution; missing or changed
residency aborts the benchmark. It respects existing retention and admission
settings, never downloads or explicitly unloads models, and does not print
prompts, outputs, model names, or digests. Run on an otherwise idle machine
for comparable results; concurrent work and prompt caching can affect timing.

The JSON report separates priming from warm samples, reports raw per-sample
wall-clock nanoseconds (including IPC and queueing), provider-reported load
nanoseconds, scheduler queue milliseconds, and medians. Priming is not a
verified cold start. Matching observations are not proof of physical runner
continuity, and load duration is a backend timing proxy, not first-token
latency. CI tests use synthetic clocks and inventory rather than real model
weights or hardware-dependent timing thresholds.
