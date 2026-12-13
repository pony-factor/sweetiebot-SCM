#!/usr/bin/env python3
"""Measure one observed nonresident Ollama model startup through shared IPC."""
import argparse
import json
import sys
import time

from pathlib import Path
if Path(__file__).resolve().parent.name == 'diagnostics' and (Path(__file__).resolve().parents[1] / 'importaliases.py').is_file():
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import importaliases

importaliases.install()

import inference_ipc
import ollama_scheduler


def benchmark(model, *, timeout=300, clock=time.perf_counter_ns):
    name = ollama_scheduler.local_model_name(model)
    if name is None:
        raise ValueError("Choose an installed local generation model")
    if type(timeout) is not int or not 1 <= timeout <= 900:
        raise ValueError("Timeout must be between 1 and 900 seconds")

    # Do not unload, pull, or restart a model to manufacture a cold sample.
    # Require an idle daemon and scheduler, including unrelated runners.
    before = ollama_scheduler.probe_running_models()
    if not isinstance(before, dict) or before.get("models") != []:
        raise ValueError("Cold startup requires an empty running model inventory")
    if ollama_scheduler.read_inference_load() != {"active": 0, "queued": 0}:
        raise ValueError("Cold startup requires an idle shared scheduler")

    payload = {
        "backend": "ollama",
        "endpoint": "/api/generate",
        "payload": {
            "model": name,
            "prompt": "Reply with OK.",
            "stream": False,
            "options": {"num_ctx": 4096, "num_predict": 1, "temperature": 0},
        },
        "timeout": timeout,
        "priority": "background",
    }
    started = clock()
    result = inference_ipc.request_manager(
        "inference.request", payload, timeout=timeout + 5,
    )
    elapsed = clock() - started
    if not isinstance(result, dict) or result.get("done") is not True or result.get("error"):
        raise ValueError("Incomplete generation; no cold sample recorded")
    load = ollama_scheduler.response_load_ns(result)
    total = ollama_scheduler.response_load_ns(result, "total_duration")
    if load is None or total is None or not 0 < load <= total or elapsed <= 0:
        raise ValueError("Missing or invalid provider timing; no cold sample recorded")

    after = ollama_scheduler.probe_running_models()
    runners = ollama_scheduler.reconcile_running_models(after)
    if (len(after["models"]) != 1 or len(runners) != 1
            or ollama_scheduler.normalized_model(runners[0]["name"])
            != ollama_scheduler.normalized_model(name)
            or runners[0].get("context_length", 4096) != 4096):
        raise ValueError("Cold sample could not be corroborated by running inventory")

    # Report timings, not the provider response, prompts, or machine paths.
    return {
        "schema_version": 1,
        "backend": "ollama",
        "sample": "observed_nonresident_startup",
        "context_tokens_requested": 4096,
        "output_tokens_requested": 1,
        "provider_load_ns": load,
        "provider_total_ns": total,
        "client_elapsed_ns": elapsed,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", required=True, help="Installed local generation model")
    parser.add_argument("--timeout", type=int, default=300)
    args = parser.parse_args(argv)
    try:
        result = benchmark(args.model, timeout=args.timeout)
    except ValueError as error:
        # Only our own validation errors are intended for display. Provider
        # errors can carry arbitrary details, so do not echo them.
        print("Cold startup benchmark failed or preconditions were not met.", file=sys.stderr)
        return 1
    except Exception:
        print("Cold startup benchmark could not complete a local request.", file=sys.stderr)
        return 1
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
