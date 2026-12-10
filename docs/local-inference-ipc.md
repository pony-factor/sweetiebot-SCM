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
