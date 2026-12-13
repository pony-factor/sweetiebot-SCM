#!/usr/bin/env python3
"""Opt-in warm Ollama startup benchmark through the shared inference manager."""
import argparse
import json
from pathlib import Path
import statistics
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import importaliases
importaliases.install()
import inference_ipc
import ollama_scheduler

CONTEXT = 4096
REQUEST_TIMEOUT = 120


def resident_digest(probe, model):
    inventory = probe()
    if not isinstance(inventory, dict) or not isinstance(inventory.get("models"), list):
        raise ValueError("Running model inventory unavailable")
    matches = [
        row for row in inventory["models"]
        if isinstance(row, dict) and not row.get("remote_host") and not row.get("remote_model")
        and ollama_scheduler.local_model_name(row.get("name") or row.get("model")) == model
        and row.get("context_length") == CONTEXT
    ]
    if len(matches) != 1 or not isinstance(matches[0].get("digest"), str) or not matches[0]["digest"]:
        raise ValueError("Expected one observable resident model and context")
    return matches[0]["digest"]


def benchmark(model, samples=5, *, request=None, probe=None, clock=None):
    """Prime once, then measure repeated requests with matching residency observations."""
    if not isinstance(model, str) or ":" not in model or ollama_scheduler.local_model_name(model) != model:
        raise ValueError("Specify an exact local model tag")
    if type(samples) is not int or not 1 <= samples <= 30:
        raise ValueError("Sample count must be between 1 and 30")
    request = request or inference_ipc.request_manager
    probe = probe or ollama_scheduler.probe_running_models
    clock = clock or time.monotonic_ns

    def run():
        payload = {
            "backend": "ollama", "endpoint": "/api/generate", "priority": "background",
            "timeout": REQUEST_TIMEOUT, "include_queue_wait": True,
            "payload": {"model": model, "prompt": "Reply with the word hello.",
                        "stream": False, "options": {"num_ctx": CONTEXT,
                        "num_predict": 8, "temperature": 0, "seed": 42}},
        }
        start = clock()
        envelope = request("inference.request", payload,
                           timeout=REQUEST_TIMEOUT + ollama_scheduler.WAIT_SECONDS + 10)
        elapsed = clock() - start
        result = envelope.get("manager_result") if isinstance(envelope, dict) else None
        load = ollama_scheduler.response_load_ns(result)
        queue = envelope.get("queue_wait_ms") if isinstance(envelope, dict) else None
        if (not isinstance(result, dict) or result.get("done") is not True
                or result.get("error") or load is None or type(queue) is not int or queue < 0
                or elapsed < 0):
            raise ValueError("Incomplete inference or timing metadata")
        return {"wall_ns": elapsed, "provider_load_ns": load, "queue_wait_ms": queue}

    # This request can load the model; its timing is not a cold-start claim.
    priming = run()
    digest = resident_digest(probe, model)
    measurements = []
    for _ in range(samples):
        if resident_digest(probe, model) != digest:
            raise ValueError("Model residency changed before sample")
        sample = run()
        if resident_digest(probe, model) != digest:
            raise ValueError("Model residency changed after sample")
        measurements.append(sample)
    return {
        "context_tokens": CONTEXT, "sample_count": samples,
        "priming": priming, "warm_samples": measurements,
        "warm_median": {key: statistics.median(row[key] for row in measurements)
                        for key in measurements[0]},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model", help="Exact installed local model tag")
    parser.add_argument("--samples", type=int, default=5)
    args = parser.parse_args()
    try:
        report = benchmark(args.model, args.samples)
    except (ValueError, OSError, inference_ipc.IPCError):
        print("Warm-start benchmark unavailable: inference or residency verification failed.",
              file=sys.stderr)
        return 1
    print(json.dumps(report, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
