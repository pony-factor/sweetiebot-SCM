# Local inference IPC

The shared manager can use the transport in [inference-ipc.py](../../scripts/inference/ipc.py).
The Python request function and [JavaScript client](../../extension/search/inference-ipc.js)
implement the same version 1 protocol. Each connection carries one newline-delimited
UTF-8 JSON request with version, operation, and object payload. A normal request
receives a single response containing version, ok, and (on success) result; the same
interface also supports opt-in streaming responses.

The operation field is restricted to the single manager operation
`inference.request`. The manager validates the nested backend, endpoint,
timeout, priority, and provider payload before dispatching to a backend. Both
clients reject every other operation before connecting, and the server applies
the same allowlist before handler lookup. Command-like operations such as
`exec`, `run`, `spawn`, `shell`, and `supervise_manager` are rejected even
if a matching handler is registered. This is not a general-purpose RPC or
process-control interface; manager launch commands remain trusted local
configuration, never request data.

## Request budgets

Before backend dispatch or scheduler admission, the installed manager limits
the compact, ASCII-escaped JSON request object to 4 MiB, independently of the
16 MiB transport frame cap. Each container may contain at most 1,024 items,
parameter names at most 256 characters, nesting depth at most 24, and the
request at most 16,384 value nodes. Numbers must be finite; integers must fit
in a signed 64-bit value.

Generation input is limited to 128 KiB of UTF-8 text, explicit context to
262,144 tokens, and explicit output to 32,768 tokens. The manager also
bounds batch size (4,096), thread count (256), GPU layer count (-1 through
256), and GPU index (0 through 255). Context, output, batch, and thread
counts must be positive integers. Ollama requests without an explicit output
count default to 1,024 tokens; the Core ML adapter retains its existing
lower output bound. Invalid or oversized requests are rejected before model
work begins rather than silently truncated. These are admission ceilings,
not promises that a particular model or machine can accommodate the request.

## Streaming responses

Use Python request_stream(operation, payload) or JavaScript
requestStream(operation, payload) to receive an asynchronous sequence of result
items. The client adds stream: true to the request. A registered handler must then
return an iterable; each yielded item is sent as its own newline-delimited response
frame with stream: true and result. The manager finishes with an explicit
done: true frame, including for an empty stream. A handler failure sends a generic
stream error frame, so consumers can receive earlier items and then observe an error
without exposing backend exception details.

Streaming and non-streaming requests each use one connection and the existing
300-second default deadline and 16 MiB per-frame limit. Ordinary request calls
retain their original one-frame response contract. Closing the Python generator or
breaking from the JavaScript async iterator closes the client connection; handlers
should use generator cleanup to release request resources. Requests are never
replayed after partial output. Once a complete request frame has arrived, the
connection also acts as a cancellation token: scheduler admission checks for
disconnects, and the manager checks again before provider dispatch. Work that
has already entered a blocking provider call retains its admission reservation
until that call returns or reaches its provider timeout. An uncertain generation
result is not automatically replayed by commit generation, including across
preferred backends; a new explicit user action is separate from a retry.
Completed responses that fail feature output validation may still be retried.

## Backpressure and consumer disconnects

The server advances a stream handler only after the previous result frame has been
written. It does not prefetch results or place them in an application-level output
queue, so a slow consumer stalls the producer instead of accumulating queued frames.
The request's single absolute deadline bounds a stalled write, and each encoded frame
remains limited to 16 MiB.

If a client closes or resets its connection while a frame is being written, the write
fails and the stream handler iterator is closed in a finally block. Generator cleanup
should release request-local resources. Closing Python's request_stream generator,
or breaking from JavaScript's for-await loop, closes the client socket and propagates
the disconnect. Do not add an unbounded producer queue or detached stream task; any
future asynchronous adapter must use bounded buffering and stop producing when its
consumer disconnects.

The default Unix socket is `/tmp/sweetiebot-inference-<uid>/manager-<root-pid>-<root-start-hash>.sock`.
Both clients require an account-owned 0700 directory and 0600 socket below
the system-owned sticky temporary directory. The server obtains kernel-
authenticated peer credentials for each accepted connection (`SO_PEERCRED`
on Linux; `LOCAL_PEERPID` and `getpeereid` on macOS) and rejects a peer with
a different UID before reading its request. The peer PID is never taken from
request data.

Both `serve_connection` and `serve_forever` require an explicit
`authorize(peer, operation)` callback; there is no permissive default. The
callback receives the kernel-reported PID, UID, and GID, and must approve
both the client process and requested operation before dispatch. Never trust
a PID or client name supplied in a request, and do not authorize every
same-UID PID when same-account isolation is required. A peer PID is a connection-time snapshot, not a durable identity. The manager
uses a live launch-root PID and process-start identity, authorizing only peers
whose current process ancestry reaches that exact root. The root is inherited
from `SWEETIEBOT_INFERENCE_ROOT_PID`, then `VSCODE_PID`, with the launching
process's parent as the fallback. The root identity is part of the socket path,
and the supervisor stops the manager when that root exits. Windows launched
by the same VS Code process therefore share a manager, while unrelated launch
trees receive separate endpoints.
Unsupported platforms fail closed. This adds process and operation
authorization to the filesystem's OS-account boundary, but it does not
sandbox code running inside an authorized client. No TCP listener, shared
token, or repository-controlled discovery is required. Explicit socket paths
are intended for trusted embedding and isolated tests only.

The listener holds a process-lifetime, account-private file lease. After a
manager exits, a replacement may remove a validated stale socket only when a
connection is explicitly refused. Active listeners, unsafe filesystem entries,
and other connection failures are not treated as stale. The manager supplies
an explicit operation-to-handler mapping and authorization callback. Use
`serve_forever(server, handlers, stop, authorize=authorize_client,
max_workers=16)` for the bounded accept loop; each connection, including
its full response stream, occupies one worker. A slow stream therefore does
not hold the accept loop or prevent unrelated requests from using available
workers. When all workers are busy, new connections remain in the listener's
bounded backlog instead of entering an unbounded executor queue. The default
is 16 workers (configurable from 1 to 64); use at least two when unrelated
requests must progress alongside a stream. Shutdown stops accepting and waits
for active handlers to finish. Managers with their own concurrency layer can
submit each accepted connection to `serve_connection` directly. Unknown
operations and malformed frames fail without dispatch. Requests and responses
are limited to 16 MiB each, and socket I/O uses a deadline (300 seconds by
default). Cancellation and model lifecycle remain the manager's responsibilities; the
required authorization callback enforces the client and operation policy.
Errors do not echo request
bodies or handler exceptions. Existing direct inference consumers outside draft
commit spellchecking retain their current transports until they migrate.

## Installed shared manager

Sweetiebot installs `scripts/inference/manager.py` alongside the Python IPC
client. Draft commit spellchecking calls `request_manager(operation, payload)`,
which verifies the private socket, serializes on-demand startup with a separate
account-private startup lease, launches one detached supervisor when needed,
and waits for its listener. The supervisor owns a separate process-lifetime
lease and uses `supervise_manager(command, stop)` to restart a terminated
manager with bounded exponential backoff. The manager owns the listener and
registers the `inference.request` operation.

The registered operation accepts only local `/api/tags`, `/api/show`, and
`/api/generate` requests. Ollama requests use the shared payload preparation
and scheduler. Before sending generation inputs, the manager verifies local
model metadata and requires the running daemon to affirm cloud-disabled status
through `/api/status` or the legacy `/api/v1/cloud` endpoint. Enabled, unknown,
and unreachable cloud status fail closed. These checks consume the existing
request deadline; model discovery and Core ML do not require an Ollama cloud
status probe. Core ML generation uses the same scheduler and a persistent
worker in the manager process. The manager resolves the executable path as the
worker identity and uses `ColdStartCoordinator` to share concurrent startup
attempts; each request still executes independently, and the worker serializes
its single-request bridge protocol. Failed startup attempts enter the
coordinator's bounded cooldown rather than repeatedly launching a failing
process. The manager is shared across extension windows
and Git wrapper invocations descended from the same trusted launch root.
Windows launched by the same VS Code process share that root; unrelated launch
trees use separate sockets and manager instances. A failed in-flight
request is never replayed, and a stale or unsafe socket is never replaced
unless the listener can prove that the previous endpoint explicitly refuses
connections.

If Ollama terminates while the manager remains live, an explicitly refused
connection triggers shared Ollama startup recovery under the existing
account-wide lease. Recovery is limited to the remaining request timeout
and at most 15 seconds. Only the read-only model inventory request is retried
within its remaining budget. A refused generation or metadata request
still fails, but a subsequent independent request can use the recovered
server. Timeouts, connection resets, HTTP errors, and interrupted responses
do not trigger startup or replay. Running externally managed servers and
their configuration remain untouched.

Feature requests retain their requested timeout, including scheduler admission
and Core ML cold-start acquisition. Expired requests do not begin generation;
late or malformed provider responses are rejected. Commit generation alone opts
into separate, bounded queue-wait accounting to preserve its existing retry
budget. Ollama startup and wake recovery also consume the remaining request budget.
The manager forwards feature-specific structured output and token options;
commit titles, subject spellcheck, and filename spellcheck still use their own
output validators. Filename spellcheck uses the same deadline policy as subject
spellcheck rather than the commit-generation queue-wait exception.

Run the cross-language regression tests with
`python3 tests/search/inference-ipc.py` and the manager routing regressions with
`python3 tests/search/inference-manager.py` (Node.js is required for the
cross-language tests).

### Restart the manager safely

Magic Settings → AI & Spellcheck → Local Inference includes **Restart manager**.
After confirmation, the authenticated local settings server requests a graceful
restart of the manager for its current trusted launch tree. A separate private
Unix control socket accepts only the fixed restart request from kernel-verified
peers in that tree; the inference operation allowlist is unchanged. The manager
stops accepting new work, drains already accepted requests, exits, and its
existing supervisor starts a replacement. The acknowledgement means the restart
was accepted, not that the replacement is already ready. New requests may
temporarily fail and are never replayed. The action does not start a missing
manager, kill processes by PID, restart Ollama, or change saved settings. If
the control is unavailable, check the manager and open Settings from its VS Code
launch tree before retrying.

## Cold-start coordination

A manager creates one `ColdStartCoordinator` for all its concurrent model-backed
handlers. Register each operation with `model_handler(resolve_identity, load_runner,
execute)`. The resolver supplies the same hashable runner identity for compatible
requests, irrespective of feature, prompt, or response format. The loader checks
residency and starts the runner only if needed, publishing the resident runner
before returning. Concurrent requests for that identity await the same acquisition
result or failure; unrelated identities proceed independently. Each caller then
executes its own inference operation. Completed acquisitions are removed so the
registry remains authoritative. Only an explicit `RetryableModelLoadError` from
the loader is retried: at most three total attempts, with delays of 250 and 500
milliseconds. The loader must recheck residency before each attempt and classify
only transient failures that are safe to retry; permanent failures and memory
admission failures should propagate immediately. All waiters share the same
attempt sequence. After an ordinary acquisition failure, the resolved identity
enters a 30-second monotonic cooldown; later callers receive a generic
`ModelLoadCooldownError` without invoking the loader. Unrelated identities
continue independently, and an expired cooldown permits a fresh acquisition.
Cooldowns are process-local and retain only expiration times, not exceptions.
Execution failures and process interruptions never trigger loading retries.
The manager remains responsible for runner lifetime, execution admission,
and cancellation.

This is the manager-side coordination boundary. Core ML generation routed through
the installed manager uses this coordinator; direct Ollama clients remain
unchanged until they are routed through the shared manager. Run the
concurrency regression tests with `python3 tests/search/inference-cold-start.py`.

## Insufficient-memory retry cooldown

Backend adapters should raise `InsufficientMemoryError` for confirmed
insufficient-memory responses, rather than treating unrelated provider errors
as memory failures. A Python `MemoryError` is handled the same way. When
acquisition or execution reports either error, the coordinator blocks new
acquisitions of that resolved identity for 30 seconds using a monotonic clock.
The original failure is propagated; no request is replayed. Requests during
the cooldown fail before the loader (including any pressure-driven eviction)
can run again. Rejected retries do not extend the cooldown, unrelated runner
identities can progress, and intentional idle cleanup remains available.
After expiration a new request may attempt acquisition; another real memory
failure starts a new cooldown. Expired records are pruned on acquisition.
This is manager-side protection and does not control external Ollama eviction
or direct clients that have not migrated to the shared manager.

## Active-runner eviction protection

The same coordinator holds a reference-counted runner-use claim from before
acquisition through the entire synchronous `execute` callback, including
concurrent callers, errors, and cancellation. A direct caller that uses the
result of `acquire` outside a model handler must hold `runner_use(identity)`
for acquisition and its entire use of the result.

The manager must route every intentional unload through
`try_evict(identity, unload_runner)` using the same resolved runner identity.
It skips active or already-evicting identities without invoking the callback.
Once an idle identity is claimed for eviction, new users of that identity wait
until the synchronous callback returns or raises. Other identities can progress.
The callback must revalidate the candidate in the residency registry, complete
its unload before returning, and never acquire the identity it is evicting.
For an unload affecting multiple identities, a manager must protect every
affected identity; this single-identity gate is not sufficient for a whole
backend restart. This guard does not control eviction by an external backend,
and does not change the existing direct clients before their manager migration.

## Pressure-driven idle eviction

The manager registers independently unloadable, exclusively owned runners with
`record_resident(identity, reclaimable_mib=..., reload_seconds=...)` after a
successful load under the same runner-use claim. It supplies measured reload
time and reclaimable host memory, not merely an installed model size. Active
uses automatically update recency and exponentially decayed frequency (five
minute half-life). Unowned, pinned, or externally managed runners are not
registered. Remove independently disappeared runners with `forget_resident`.

Before admitting memory-demanding work, the manager can invoke
`evict_under_pressure(memory_probe, unload_runner, required_mib=..., headroom_mib=...)`.
The budget uses the account-wide system reserve selected by the manager. The
policy selects older, infrequently used, cheaper-to-reload runners with more
reclaimable memory first, excluding active runners and those idle for less than
five seconds. It rechecks the live memory reading after each synchronous unload,
never assumes a reported size was reclaimed, and stops on sufficient or unknown
headroom. Failed unloads are skipped for the current pass. The unload callback
must revalidate the target and ownership and complete the unload or raise.
Residency hysteresis distinguishes a request capacity shortfall from pressure
on the additional system reserve. When the available memory can hold the
request but not its reserve, keep runners warm for at least 30 seconds of
idle time (or the configured minimum idle time, if longer). A request that
cannot fit may reclaim idle runners after the shorter five-second safety
window. Each completed use restarts the idle window; each fresh memory sample
recomputes eligibility, so recovering capacity never carries the more
aggressive eviction policy into the reserve-only band. The manager may defer
admission when protected runners leave insufficient reserve; the policy does
not authorize bypassing the memory budget. An explicit intentional unload
still uses the existing active-runner gate.

The same active-runner gate prevents concurrent acquisitions or unloads, and
an intervening use invalidates the selection. This is a manager-side policy;
legacy direct Ollama clients still rely on Ollama's eviction, and no external
runner is unloaded by inventory alone. A returned list of evictions does not
guarantee sufficient capacity for admission.

## Request-local inference contexts

Concurrent stateful backend adapters should register operations with
`context_model_handler(resolve_identity, load_runner, create_context, execute,
release_context)`. The resolved runner identity identifies shared weights and
compatible runner configuration, not a conversation or a mutable generation
session. Each admitted call obtains its own context from `create_context(runner)`
after runner acquisition, then passes that context and its own payload to
`execute`. The adapter must allocate separate mutable state, including
attention/KV cache, token positions, and sampler state, or lease an isolated
backend sequence slot. A new wrapper around shared mutable state is not sufficient.

The coordinator rejects a runner returned as its own context and simultaneous
reuse of the same context object. It releases each successfully claimed context
in a finally block before dropping the active-runner claim, including on execution
failure. A release callback must discard/reset request state and finish before
returning; if allocation fails, the allocator must clean up partial allocations.
Do not return lazy streams that continue using a released context. Backend slot
isolation and cleanup remain the adapter's responsibility.

The existing direct Ollama HTTP clients delegate per-request sequence allocation
to Ollama. The optional Core ML bridge serializes generation within a worker;
it is not made concurrently reentrant by this manager-side interface. The
regression suite uses independent simulated KV buffers, not a live model.

## Request-scoped cancellation

Direct JavaScript Ollama callers may pass an optional AbortSignal to the lease
wrapper and HTTP helpers. Cancellation aborts only that request's transport;
queued work never starts, and admitted work retains its lease until its transport
settles. The lease helper records an explicit cancellation separately from failure
or abandonment. Cancellation never stops the Ollama service or unloads a runner.
This is cooperative cancellation: callers must pass the supplied lease signal to
their transport and settle the task after abort. The IPC manager's handler-level
cancellation remains a separate integration boundary.

## Concurrent sampling settings

Use the runner identity helper as the model handler's resolver. Requests with
the same resolved artifact and effective load configuration may share one
runner even when temperature, seed, top-p, top-k, repetition penalties, stop
sequences, or output limits differ. Each execution receives its original
request payload; never store sampling options or random-number generator state
on the shared runner as mutable request defaults. A backend adapter must use
request-local sampling state (or serialize execution if it cannot isolate that
state). A different context allocation remains a load-configuration distinction.

The cold-start regression suite overlaps generation and chat executions with
distinct sampling options on a single synthetic runner and checks that neither
request receives the other's settings. This checks the manager boundary, not
live backend token generation or concurrent Core ML execution.


## Background commit generation

Background commit title generation routes model discovery, thinking metadata, and
generation through the same `inference.request` operation as other migrated
features. The request carries the selected backend, configured Core ML bridge
when applicable, request priority, and execution timeout; the manager owns
scheduler admission and backend transport. Commit requests opt into queue-wait
metadata so admission time is added back to the generation deadline without
holding a second scheduler lease in the background worker. The manager returns
provider errors as bounded categories and HTTP status codes, preserving the
existing retry and fallback decisions without exposing prompts or exception text.

## Interactive latency benchmark

The Commit system CI suite records five individual interactive requests with
an idle scheduler and five with all three background slots occupied and a
fourth background request queued. Run just this benchmark from the repository
root:

```sh
python3 tests/commits/inference/ollama-concurrency.py SharedSchedulerTests.test_benchmark_individual_interactive_latency_under_background_load
```

Each `interactive-latency-benchmark` JSON line includes its condition, request
number, queue/admission latency in milliseconds, and total completion latency
(including an identical 10 ms synthetic execution and lease cleanup). The
scheduler uses isolated temporary storage and a fixed available-memory probe.
The benchmark asserts that interactive requests complete while background
leases remain held and queued work does not take the reserved slot; it does
not impose a machine-specific performance threshold. Compare samples within
the same run. This measures scheduler overhead, not live model token latency
or GPU contention.

### Measure cold model startup

On a supported local installation with Ollama running in cloud-disabled mode,
run from the repository root:

```sh
python3 scripts/diagnostics/cold-start.py --model qwen2.5-coder:7b --timeout 300
```

Choose an already installed generation model. Close other inference workloads
and wait for all models to expire naturally before running. The benchmark
refuses a nonempty or unavailable running inventory and a busy or unknown
shared scheduler. It never pulls, restarts, or explicitly unloads a model.
It submits one synthetic, one-token request through the shared manager, with
a fixed 4096-token context and background admission, and corroborates the
sample against the subsequent running inventory. Normal residency preferences
remain in effect; immediate-unload policies can prevent corroboration.

The JSON result reports provider load duration and total duration in
nanoseconds, plus client elapsed time (including admission, IPC, metadata
checks, and any manager startup). Provider load time is not first-token
latency. Repeat manually after natural expiry for independent samples; do
not compare different model/context/hardware configurations as like-for-like.
An empty runner inventory establishes observed nonresidency, not a cold
filesystem cache or exclusive access to Ollama: another client may race the
observations. Run on a quiet dedicated machine for reliable comparisons.
No model output or local paths are retained by the benchmark.

The Commit system CI group exercises the measurement contract with synthetic
timings and inventory, including rejection of busy and ambiguous samples.
It does not download weights or impose a hardware-dependent timing threshold;
actual measurements require a running local model.
