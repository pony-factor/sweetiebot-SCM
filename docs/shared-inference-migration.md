# Shared inference migration, recovery, and troubleshooting

This playbook covers moving a feature's local inference work into Sweetiebot's
shared inference boundary, and safely diagnosing the resulting manager,
scheduler, and backend lifecycle. It is about migrating consumers, not
retiring the former dedicated Ollama LaunchAgent. That separate macOS service
migration and its rollback procedure remain in
[Installation, compatibility, and repair](installation-and-repair.md#retiring-the-dedicated-ollama-worker).

## Current migration boundary

The [local inference inventory](local-inference-inventory.md) is explicitly a
pre-migration source inventory. Use it to find historical consumers and
settings, then reconcile every entry with the current source before changing
a caller. It is not proof that every listed consumer still uses its original
transport, or that every consumer has moved to manager IPC.

The current boundaries are:

- The Python IPC client uses request_manager() to connect to the manager for
  its trusted VS Code launch tree. The helper serializes on-demand startup;
  the supervisor owns the manager process and restarts it with bounded
  backoff while that launch root remains alive.
- The manager is not a general-purpose Ollama proxy. Its inference.request
  operation accepts the supported local Ollama/Core ML request shape and
  the /api/tags, /api/show, and /api/generate endpoints. A separate,
  read-only inference.residency operation reports manager-owned Core ML
  residency; it does not load or unload a model.
- The account-wide scheduler is a different boundary from manager IPC.
  Separate launch trees may have separate managers while cooperating
  processes still share scheduler admission, reservations, and diagnostics.
- Workspace Search retains its Node.js Ollama adapter for operations such as
  /api/embed and /api/chat. That adapter acquires the same account-wide
  scheduler lease through withOllamaLease and enforces local-model and
  cloud-disabled checks. It is a documented infrastructure transport, not
  evidence that those endpoints are available through manager IPC.

Do not describe a consumer as migrated merely because it uses port 11434 or
the account-wide scheduler. Record whether it uses manager IPC, a documented
scheduler-backed adapter, or an explicitly external handoff.

## Migrate a consumer

Use this sequence for one feature at a time.

1. **Inventory the existing contract.** Record the source entry point,
   endpoint and method, backend, model setting and fallback, timeout,
   scheduler priority and reservation, cancellation behavior, retry rules,
   output validation, and any external handoff. Identify whether requests
   can contain private source, prompts, images, or user context. Reconcile
   the inventory against current code rather than copying historical rows.

2. **Check transport support before changing the caller.** Use
   inference.request only for the endpoints and backends the manager
   validates today. If a feature needs /api/chat, /api/embed, /api/pull,
   provider streaming, or another unsupported operation, do not add a
   feature-level HTTP client or silently route it through a different
   endpoint. Extend the shared schema, manager validation, backend adapter,
   and focused regression tests as a separate implementation step first.
   Preserve an existing documented infrastructure adapter, such as
   Workspace Search, until its supported replacement is complete.

3. **Choose the shared path and acquire admission once.** Python manager
   callers use request_manager("inference.request", request); the manager
   validates the request and acquires the account-wide scheduler lease.
   A scheduler-backed Node adapter uses withOllamaLease around its provider
   request. Do not wrap a manager request in a second lease, and do not
   bypass admission with a direct provider call. Keep queue priority,
   memory reservation, cancellation, and the original request deadline
   explicit at the feature boundary.

4. **Keep runner identity separate from request identity.** Resolve the
   backend, artifact digest, and effective load-time configuration before
   acquiring a runner. Prompts, messages, images, output length, sampling
   options, response format, and other per-request values are not runner
   identity. Use the canonical identity helper and the documented
   [runner identity contract](inference-runner-identity.md); do not hash
   the full request payload or a mutable model alias.

5. **Preserve feature behavior and privacy.** Keep prompt construction and
   feature-specific response validation with the feature. Preserve its
   existing model selection, user settings, output schema, and timeout
   semantics. A client disconnect does not prove that a blocking provider
   call stopped. Never automatically replay generation after an uncertain
   result, and do not add prompts, responses, model names, repository paths,
   or credentials to scheduler diagnostics.

6. **Add regression coverage and update the inventory.** Exercise the
   transport, scheduler admission, timeout, cancellation, cloud-disabled
   checks, backend failure, and output validation with synthetic providers
   and temporary state. Include a source-policy regression so a new feature
   cannot introduce an unapproved direct Ollama or Core ML transport.
   Assign each test to its existing exclusive CI group. Update the inventory
   only after the source migration is real, and state any remaining
   infrastructure exception explicitly.

7. **Roll out and verify.** Use the supported installer/update path, then
   run the installation check and fully reload existing VS Code windows so
   their extension hosts use the new code. Exercise one representative
   request for the migrated feature and inspect the read-only Local
   Inference Diagnostics view. Confirm queued, admitted, and terminal
   events, and verify that the request used the intended backend and
   settings. A passing source test does not establish live model quality
   or hardware behavior.

## Recovery procedures

### Manager startup, socket, or supervisor failure

The Python request_manager() helper starts the manager through a private
startup lease when its trusted launch-tree endpoint is absent. A separate
supervisor lease prevents duplicate managers and the supervisor restarts an
exited manager with bounded backoff. The socket and lease files are
account-private coordination state; do not remove them manually, clear
scheduler lock files, or kill a process by a guessed PID or port.

If the manager is responsive but needs a controlled restart, open Magic
Settings → AI & Spellcheck → Local Inference and choose Restart manager.
The manager stops accepting new work, drains accepted handlers, and exits;
the existing supervisor starts its replacement. The acknowledgement means
the restart was accepted, not that the replacement is ready. Requests may
temporarily fail during replacement and are not replayed. This action does
not restart Ollama, start a missing manager by itself, or change settings.
Open Settings from the affected VS Code launch tree before retrying.

A stale inference socket is replaceable only after a connection is explicitly
refused and the filesystem entry passes validation. Permission failures,
active listeners, resets, and other connection errors are not proof of a
stale socket. Investigate ownership and the affected launch tree rather than
unlinking the socket or lease.

### Ollama service or generation failure

The manager can recover the shared Ollama service after an explicit
connection refusal, using the account-wide startup lease and the remaining
request deadline (up to 15 seconds for startup). This is not a general retry
policy: only the read-only /api/tags inventory request is retried within its
remaining budget. A refused metadata or generation request still fails;
a later independent request can use the recovered service. Timeouts,
connection resets, HTTP errors, and interrupted responses do not trigger
startup recovery or automatic replay.

Managed generation requires affirmative evidence that Ollama cloud features
are disabled. Enabled, unknown, or unreachable cloud status fails closed
before generation input is sent. Check the configured local endpoint and
follow [Mandatory local Ollama configuration](installation-and-repair.md#mandatory-local-ollama-configuration)
using the service's normal owner. Do not start a second ollama serve process
or change an externally managed service without its owner's approval.

### Core ML worker or residency failure

The manager owns the Core ML worker and its cold-start coordination. Failed
worker startup is subject to bounded retry and cooldown; repeated requests
during cooldown do not force another launch. Allow the failure to settle,
inspect Diagnostics, and verify the selected backend, executable, and model
configuration. If the manager itself is wedged, drain work and use Restart
manager. Do not kill the worker by PID or infer that a model is resident
from an installed model name.

An empty successful Ollama running-model inventory means no Ollama models
were observed running. An unavailable, invalid, or stale inventory is
unknown, not empty. Use the [model residency guide](model-residency.md) to
interpret those states; do not unload or prewarm models just to make an
unknown observation appear healthy.

### Interrupted dedicated-worker retirement

If installation reports that retirement of the former port-11435 LaunchAgent
was deferred, follow the dedicated-worker migration and recovery procedure
in [Installation, compatibility, and repair](installation-and-repair.md#retiring-the-dedicated-ollama-worker).
That procedure verifies ownership, shared model visibility, and idle legacy
state before retrying. Preserve the LaunchAgent, settings, and shared model
directory until those checks pass. Do not confuse this service retirement
with migrating a feature consumer to manager IPC.

## Troubleshooting

| Symptom | Inspect | Safe response |
| --- | --- | --- |
| Manager request cannot connect | Affected VS Code launch tree, manager startup, socket ownership, and redacted extension diagnostics | Open Settings in the same launch tree; use Restart manager only if it is already responsive. Do not delete sockets or leases. |
| Request remains queued or queue is full | Local Inference Diagnostics, queue wait, active reservations, and terminal event | Let admitted work finish, then retry explicitly. Do not clear locks, bypass the scheduler, or raise limits to conceal pressure. |
| Ollama generation is rejected | Local endpoint, model metadata, and affirmative cloud-disabled status | Verify the local model and follow the cloud-disabled configuration procedure. Unknown cloud status is a stop condition. |
| Model is missing or residency is unknown | Installed tags versus running inventory, exact model setting, and backend | Correct the configured local model or restore the inventory probe. Do not treat unknown as empty or trigger an unload. |
| Core ML cold start fails | Selected backend, configured worker executable, model registration, and cooldown | Correct the configuration, allow the bounded cooldown, then retry as a new request. |
| Response is interrupted or its outcome is uncertain | Request ID and queued/admitted/finished diagnostics | Assume generation may have reached the provider. Do not automatically replay it; inspect feature state before a deliberate new request. |
| Legacy port-11435 worker remains | Installation output, exact endpoint override, shared model inventory, and LaunchAgent ownership | Follow the dedicated-worker retirement procedure; do not manually boot out or delete a customized agent. |

## Validation and escalation

The focused source regressions use synthetic requests and do not require model
weights or a live provider:

~~~sh
python3 tests/search/inference-ipc.py
python3 tests/search/inference-manager.py
python3 tests/search/model-residency.py
python3 tests/search/inference-runner-identity.py
python3 scripts/ci/check-inference-interface.py
python3 scripts/ci/ci-test-runner.py verify
python3 scripts/ci/ci-test-runner.py run commit
python3 scripts/install.py --check
~~~

For an actionable report, include the Sweetiebot and VS Code versions, the
affected feature and operation, selected backend, approximate time, and
redacted diagnostic event/outcome. Never attach prompts, generated responses,
staged diffs, tokens, private keys, or an entire local log. Diagnostics are
best-effort operational evidence, not an audit log or proof of answer quality.

## Related guides

- [Local inference inventory](local-inference-inventory.md)
- [Local inference IPC](local-inference-ipc.md)
- [Inference runner identity](inference-runner-identity.md)
- [Model residency](model-residency.md)
- [Installation and repair](installation-and-repair.md)
- [Troubleshooting](troubleshooting.md)
- [Inference interface policy check](../scripts/ci/check-inference-interface.py)
- [CI test inventory](../scripts/ci/ci-test-groups.json)
