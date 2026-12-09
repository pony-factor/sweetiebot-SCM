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

The listener fails closed if the socket already exists; manager lifecycle
and stale-socket recovery are separate responsibilities. The manager supplies
an explicit operation-to-handler mapping to `serve_connection`; unknown
operations and malformed frames fail without dispatch. Requests and responses
are limited to 16 MiB each, and socket I/O uses a deadline (300 seconds by
default). Handler scheduling, cancellation, authorization of operation
semantics, and model lifecycle remain the manager's responsibilities. Errors
do not echo request bodies or handler exceptions. This transport does not
change existing Ollama consumers or their scheduling policy.

Run the cross-language regression tests with
`python3 tests/search/inference-ipc.py` (Node.js must be available).
