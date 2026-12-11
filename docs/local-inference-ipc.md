# Local inference IPC

The shared manager can use the transport in [inference-ipc.py](../scripts/inference-ipc.py).
The Python `request` function and [JavaScript client](../extension/search/inference-ipc.js)
implement the same version 1 protocol. Each connection carries one newline-delimited
UTF-8 JSON request with `version`, `operation`, and object `payload`, followed by a
response containing `version`, `ok`, and (on success) `result`.

The default Unix socket is `/tmp/sweetiebot-inference-<uid>/manager.sock`.
Both clients require an account-owned 0700 directory and 0600 socket below
the system-owned sticky temporary directory. This is an OS-account boundary:
processes running as the same user are trusted, and it does not isolate
processes running under that account from one another. No TCP listener,
shared token, or repository-controlled discovery is required. Explicit socket
paths are intended for trusted embedding and isolated tests only.

The listener holds a process-lifetime, account-private file lease. After a
manager exits, a replacement may remove a validated stale socket only when a
connection is explicitly refused. Active listeners, unsafe filesystem entries,
and other connection failures are not treated as stale. The manager supplies
an explicit operation-to-handler mapping to `serve_connection`; unknown
operations and malformed frames fail without dispatch. Requests and responses
are limited to 16 MiB each, and socket I/O uses a deadline (300 seconds by
default). Handler scheduling, cancellation, authorization of operation
semantics, and model lifecycle remain the manager's responsibilities. Errors
do not echo request bodies or handler exceptions. This transport does not
change existing Ollama consumers or their scheduling policy.

The manager launcher can run `supervise_manager(command, stop)` in a long-lived
owner process, where `command` is the trusted local manager executable and
`stop` is a threading event. The supervisor restarts a terminated manager
with bounded exponential backoff, resets the delay after a stable run, and
terminates and reaps its child on shutdown. The manager must use the listener
above to recover its endpoint. A failed in-flight request is never replayed:
callers receive the transport failure and subsequent requests can use the
replacement. The supervisor is a lifecycle primitive for the manager launcher,
not an installed daemon or a change to the existing Ollama consumers.

Run the cross-language regression tests with
`python3 tests/search/inference-ipc.py` (Node.js must be available).

## Cold-start coordination

A manager creates one `ColdStartCoordinator` for all its concurrent model-backed
handlers. Register each operation with `model_handler(resolve_identity, load_runner,
execute)`. The resolver supplies the same hashable runner identity for compatible
requests, irrespective of feature, prompt, or response format. The loader checks
residency and starts the runner only if needed, publishing the resident runner
before returning. Concurrent requests for that identity await the same acquisition
result or failure; unrelated identities proceed independently. Each caller then
executes its own inference operation. Completed acquisitions are removed so the
registry remains authoritative and failed loads can be retried. The manager remains
responsible for runner lifetime, execution admission, and cancellation.

This is the manager-side coordination boundary; existing direct Ollama and Core ML
clients are unchanged until they are routed through the shared manager. Run the
concurrency regression tests with `python3 tests/search/inference-cold-start.py`.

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
