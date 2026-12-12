#!/usr/bin/env python3
"""Opt-in, local aggregate generation-throughput benchmark via shared IPC."""
from concurrent.futures import ThreadPoolExecutor
import argparse
import json
from pathlib import Path
import sys
import threading
import time


def request_payload(model, index, tokens, context, timeout):
    return {
        "backend": "ollama", "endpoint": "/api/generate", "timeout": timeout,
        "priority": "normal",
        "payload": {
            "model": model, "stream": False,
            "prompt": f"Exercise {index}: list integers starting at 1, one per line, without explanation.",
            "options": {"num_predict": tokens, "num_ctx": context, "temperature": 0},
        },
    }


def generated_tokens(result):
    if not isinstance(result, dict) or result.get("done") is not True:
        raise ValueError("Incomplete generation")
    count = result.get("eval_count")
    if type(count) is not int or count < 0:
        raise ValueError("Missing or invalid output token count")
    return count


def measure(request, model, concurrency, requests, tokens, context, timeout,
            clock=time.monotonic):
    if not 1 <= concurrency <= requests:
        raise ValueError("Concurrency must be between one and request count")
    start_gate = threading.Barrier(concurrency)

    def run(index):
        if index < concurrency:
            start_gate.wait()
        try:
            return generated_tokens(request(request_payload(
                model, index, tokens, context, timeout)))
        except Exception:
            # Do not publish exception strings, prompts, or response content.
            return None

    start = clock()
    with ThreadPoolExecutor(max_workers=concurrency) as pool:
        counts = list(pool.map(run, range(requests)))
    elapsed = clock() - start
    if elapsed <= 0:
        raise ValueError("Nonpositive benchmark duration")
    completed = [count for count in counts if count is not None]
    total = sum(completed)
    return {
        "concurrency": concurrency, "requests": requests,
        "completed": len(completed), "failed": requests - len(completed),
        "output_tokens": total, "wall_seconds": elapsed,
        "aggregate_tokens_per_second": total / elapsed if completed else None,
        "completed_requests_per_second": len(completed) / elapsed,
    }


def benchmark(request, model, levels, requests, tokens, context, timeout):
    # Warm up the same model and context before each timed batch. A failed
    # warm-up is fatal rather than silently labeling a cold run as warm.
    results = []
    for concurrency in levels:
        generated_tokens(request(request_payload(model, -1, tokens, context, timeout)))
        results.append(measure(request, model, concurrency, requests, tokens, context, timeout))
    baseline = next((row for row in results if row["concurrency"] == 1 and not row["failed"]), None)
    for row in results:
        rate = baseline["aggregate_tokens_per_second"] if baseline else None
        row["speedup_vs_serial"] = (
            row["aggregate_tokens_per_second"] / rate
            if rate and not row["failed"] else None
        )
    return results


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", required=True, help="Installed local Ollama model")
    parser.add_argument("--concurrency", nargs="+", type=int, default=[1, 2, 4])
    parser.add_argument("--requests", type=int, default=8, help="Requests per batch")
    parser.add_argument("--tokens", type=int, default=128, help="Maximum output tokens per request")
    parser.add_argument("--context", type=int, default=4096)
    parser.add_argument("--timeout", type=float, default=300, help="Per-request deadline in seconds")
    args = parser.parse_args(argv)
    if (not 1 <= args.requests <= 256 or not 1 <= args.tokens <= 2048
            or not args.tokens + 512 <= args.context <= 32768
            or not 0 < args.timeout <= 900
            or len(set(args.concurrency)) != len(args.concurrency)
            or any(not 1 <= level <= min(16, args.requests) for level in args.concurrency)):
        parser.error("Invalid workload bounds or duplicate concurrency levels")
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    import importaliases
    importaliases.install()
    import inference_ipc

    def request(payload):
        return inference_ipc.request_manager(
            "inference.request", payload, timeout=args.timeout + 5)

    try:
        results = benchmark(request, args.model, args.concurrency, args.requests,
                            args.tokens, args.context, args.timeout)
    except Exception:
        print("Benchmark failed during setup or warm-up; no throughput reported.", file=sys.stderr)
        return 1
    print(json.dumps({
        "backend": "ollama", "model": args.model, "max_output_tokens": args.tokens,
        "context_tokens": args.context, "timeout_seconds": args.timeout,
        "batches": results,
    }, indent=2))
    return int(any(row["failed"] for row in results))


if __name__ == "__main__":
    raise SystemExit(main())
