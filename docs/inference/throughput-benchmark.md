# Aggregate local inference throughput

Run an opt-in benchmark from the repository root on a machine with an installed
local Ollama model and cloud inference disabled:

```sh
python3 scripts/ci/benchmark-inference-throughput.py --model qwen2.5:7b \
  --concurrency 1 2 4 --requests 8 --tokens 128 --context 4096
```

Use an actually installed local model. The benchmark uses the existing shared
inference IPC client and manager (including local-model verification and
scheduler admission); it does not install models, change server settings, or
bypass memory limits. It generates only synthetic prompts. Run from the same
trusted application launch tree as other workloads when measuring shared
contention, and avoid unrelated activity when measuring an isolated baseline.

Each concurrency level receives the same number of independent requests and
one untimed warm-up using the same model and context. The first wave starts
together; requested concurrency is not a guarantee of simultaneous backend
execution. Scheduler limits and memory pressure can serialize work. The wall
duration includes queueing, transport, model verification, and generation.
Aggregate output tokens per second is the sum of successful provider-reported
output token counts divided by this single batch wall duration, not the sum or
mean of individual provider token rates. The JSON report also includes
completed requests per second, output counts, failures, and speedup relative
to a successful serial baseline if present. Partial batches are not eligible
for speedup comparisons and return a nonzero exit status; a failed warm-up
aborts the benchmark.

Record the machine, model digest, backend version, and effective concurrency
settings separately when comparing runs. Repeat runs and vary workload order
to account for warm residency and thermal effects. No performance threshold
is enforced in CI: deterministic fixture tests validate overlapping submission,
wall-time accounting, warm-up exclusion, and error handling without requiring
a model or GPU. The fixture is not a measurement of physical inference speed.

```sh
python3 tests/commits/inference-throughput.py
```
