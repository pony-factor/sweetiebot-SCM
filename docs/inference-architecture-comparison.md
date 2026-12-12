# Compare legacy and unified inference on Apple Silicon

This guide compares the former two-server Ollama topology with the current shared
inference manager on the same Apple Silicon Mac. The benchmark is opt-in, uses
already-installed local models, and never starts, stops, or reconfigures Ollama.

## Architectures

The pre-migration inventory documents the old split:

- Interactive search and review traffic used the Ollama server on port 11434.
- Commit generation used the separate legacy worker on port 11435.
- Both services shared the local model store, but ran as separate server processes
  with independent admission and residency state.

The unified topology uses one Ollama server on port 11434. Feature requests enter
through the private local inference IPC manager, which applies shared admission,
priority, and model-residency policy. See the [pre-migration inventory](local-inference-inventory.md)
and [local inference IPC guide](local-inference-ipc.md).

## What the benchmark measures

Both modes run the same alternating, production-shaped feature mix against the
same exact model tag and digest:

- Interactive workspace Ask Ollama requests use the real `/api/chat` message
  structure, including a system instruction, a developer question, and cited
  workspace passages.
- Background commit-generation requests use `/api/generate`, a staged-diff
  summary, and the JSON subject/description schema used by the Commit system.

The prompt fixtures contain anonymized, fixed workspace and diff examples rather
than private repository contents. Both feature lanes use the same bounded context,
output-token limit, seed, request count, and concurrency levels. The profile name
is recorded in each report, and reports with different workload profiles cannot
be compared.

Each mode warms both workload lanes before measuring. The report includes:

- Successful output tokens per second and completed requests per second.
- Request p50 and p95 latency, failed requests, and output-token counts.
- Shared-scheduler queue-wait p50 from the direct search lease and manager-backed
  commit-generation path.
- System-wide memory before warm-up, after warm-up, and at the highest sampled
  point during the workload.

The dual-server mode routes interactive chat requests to the search server and
background commit-generation requests to the commit server. The unified mode
sends search/chat directly to its single Ollama server while holding the shared
scheduler lease with the search source and interactive priority. Commit
generation goes through manager IPC with the commit source and background
priority. Both paths use the same account-wide scheduler and model-residency
policy. The same installed model digest must be present in both legacy servers
and the unified manager's server.

The repository's required Commit system CI group also runs
`tests/search/inference-manager.py`. Its cross-feature regression invokes the
production commit-generation and privacy-scan HTTP clients concurrently through
the real shared scheduler, using an isolated loopback provider fixture to verify
admission, leases, and runner identity deterministically. That test does not
execute model weights; this opt-in benchmark exercises the installed model with
real feature-shaped `/api/chat` and `/api/generate` traffic.

This is a controlled daemon-and-transport topology comparison, not a replay of
private user prompts, caches, or every historical VS Code process lock. The
legacy mode intentionally sends requests directly to its two local Ollama
endpoints.

## Run the comparison

Run these commands on the Apple Silicon Mac being measured. Use the same exact
model tag and benchmark arguments in both runs.

With the legacy search and commit servers active, and cloud features disabled:

~~~sh
python3 scripts/ci/benchmark-inference-architectures.py --architecture dual-server --model qwen2.5-coder:7b --output dual-server.json
~~~

Stop the legacy second server before measuring the unified topology. Keep the
single Ollama server on port 11434 available to the shared manager:

~~~sh
python3 scripts/ci/benchmark-inference-architectures.py --architecture unified --model qwen2.5-coder:7b --output unified.json
~~~

Compare the saved reports:

~~~sh
python3 scripts/ci/benchmark-inference-architectures.py --compare dual-server.json unified.json
~~~

The default workload is eight requests per batch, up to 128 output tokens per
request, a 4096-token context, concurrency levels 1, 2, and 4, and a 250 ms
memory-sampling interval. Keep all workload options and the model tag identical
between runs. Use distinct output paths: the benchmark refuses to overwrite an
existing report.

Useful options include --requests, --tokens, --context, --concurrency,
--timeout, and --interval-ms. The concurrency list must contain unique
values no greater than 16 or the request count. Context must leave at least 512
tokens beyond the output limit.

## Safety and interpretation

The benchmark:

- Runs only on macOS arm64/aarch64.
- Accepts only plain-HTTP loopback endpoints for the legacy servers, disables
  proxy use, and rejects redirects.
- Requires affirmative cloud-disabled status from each server before sending
  prompts. The unified search client and manager independently require cloud-disabled status.
- Verifies the exact installed model tag, local metadata, and SHA-256 digest.
- Does not download models, expose prompts or responses in reports, or alter
  server configuration.
- Samples macOS system-wide unified-memory pressure with memory_pressure. This
  is an estimate, not process RSS or exact model allocation; unrelated apps are
  included, percentage rounding reduces precision, and short peaks between
  samples can be missed.

Run the two modes sequentially on the same machine, with the unused legacy
server stopped for the unified run. Keep background applications and power
conditions stable, and repeat runs when small differences matter. The comparison
command rejects reports with different model digests, OS/hardware identity,
physical memory, workload settings, or sampling intervals.

A positive throughput change means the unified mode delivered more tokens per
second. A positive p95 latency change means its tail latency was higher. A
negative peak-memory change means the unified run used less sampled system-wide
memory. These are observed measurements, not CI performance thresholds.
