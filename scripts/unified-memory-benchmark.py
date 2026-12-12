#!/usr/bin/env python3
"""Measure sampled system-wide unified-memory use while a local workload runs."""
from __future__ import annotations

import argparse
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
import json
import os
import platform
import re
import subprocess
import sys
import time

MAX_SAFE_INTEGER = 2**53 - 1
MIN_INTERVAL_MS = 10
MAX_INTERVAL_MS = 10_000


@dataclass(frozen=True)
class MemorySample:
    physical_memory_bytes: int
    available_estimate_bytes: int
    used_estimate_bytes: int
    free_percentage: Decimal


def parse_memory_pressure(output):
    """Parse memory_pressure -Q without treating unavailable data as zero."""
    if not isinstance(output, str):
        raise ValueError("Invalid memory-pressure output")
    totals = re.findall(
        r"(?m)^\s*The system has\s+([0-9]+)(?:\s+bytes(?:\s+of\s+(?:physical\s+)?memory)?|\s+\([0-9]+\s+pages\s+with\s+a\s+page\s+size\s+of\s+[0-9]+\))?\.?\s*$",
        output,
    )
    free = re.findall(
        r"(?m)^\s*System-wide memory free percentage:\s*([0-9]+(?:\.[0-9]+)?)%\s*$",
        output,
    )
    if len(totals) != 1 or len(free) != 1:
        raise ValueError("Memory-pressure output is missing or ambiguous")
    total = int(totals[0])
    try:
        percentage = Decimal(free[0])
    except InvalidOperation as error:
        raise ValueError("Invalid system-wide free-memory percentage") from error
    if not 0 < total <= MAX_SAFE_INTEGER:
        raise ValueError("Invalid physical-memory size")
    if not percentage.is_finite() or not 0 <= percentage <= 100:
        raise ValueError("Invalid system-wide free-memory percentage")
    available = int(Decimal(total) * percentage / Decimal(100))
    return MemorySample(total, available, total - available, percentage)


def probe_unified_memory():
    """Read Apple's system-wide unified-memory estimate on Apple Silicon only."""
    if sys.platform != "darwin" or platform.machine().lower() not in {"arm64", "aarch64"}:
        raise RuntimeError("Peak unified-memory benchmarking requires Apple Silicon macOS")
    try:
        result = subprocess.run(
            ["/usr/bin/memory_pressure", "-Q"],
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as error:
        raise RuntimeError("Unable to sample macOS unified memory") from error
    if result.returncode:
        raise RuntimeError("macOS memory_pressure returned an error")
    return parse_memory_pressure(result.stdout + "\n" + result.stderr)


def _validate_sample(sample):
    if not isinstance(sample, MemorySample):
        raise ValueError("Memory sampler returned an invalid sample")
    total = sample.physical_memory_bytes
    available = sample.available_estimate_bytes
    used = sample.used_estimate_bytes
    if (type(total) is not int or not 0 < total <= MAX_SAFE_INTEGER
            or type(available) is not int or not 0 <= available <= total
            or type(used) is not int or used != total - available
            or not isinstance(sample.free_percentage, Decimal)
            or not sample.free_percentage.is_finite()
            or not 0 <= sample.free_percentage <= 100):
        raise ValueError("Memory sampler returned an invalid sample")
    return sample


def _stop_process(process):
    try:
        if process.poll() is not None:
            return
        process.terminate()
        try:
            process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=2)
    except (OSError, subprocess.SubprocessError):
        pass


def run_benchmark(command, *, interval_ms=100, sampler=None, popen=None,
                  clock=None, sleep=None):
    """Run a command and return its peak sampled unified-memory estimate."""
    if (not isinstance(command, (list, tuple)) or not command
            or any(not isinstance(part, str) or not part for part in command)):
        raise ValueError("A non-empty command is required after --")
    if type(interval_ms) is not int or not MIN_INTERVAL_MS <= interval_ms <= MAX_INTERVAL_MS:
        raise ValueError(f"Sampling interval must be {MIN_INTERVAL_MS}–{MAX_INTERVAL_MS} ms")

    sample_memory = sampler or probe_unified_memory
    start_clock = clock or time.monotonic_ns
    pause = sleep or time.sleep
    baseline = _validate_sample(sample_memory())
    samples = [baseline]
    started = start_clock()
    environment = os.environ.copy()
    # A benchmark must not silently turn a local Ollama workload into cloud work.
    environment["OLLAMA_NO_CLOUD"] = "1"
    environment["OLLAMA_HOST"] = "127.0.0.1:11434"
    process = (popen or subprocess.Popen)(list(command), env=environment, shell=False)
    try:
        while True:
            status = process.poll()
            if status is not None:
                break
            pause(interval_ms / 1000)
            sample = _validate_sample(sample_memory())
            if sample.physical_memory_bytes != baseline.physical_memory_bytes:
                raise ValueError("Physical-memory size changed during the benchmark")
            samples.append(sample)
        final_sample = _validate_sample(sample_memory())
        if final_sample.physical_memory_bytes != baseline.physical_memory_bytes:
            raise ValueError("Physical-memory size changed during the benchmark")
        samples.append(final_sample)
        exit_code = process.returncode if process.returncode is not None else status
    except BaseException:
        _stop_process(process)
        raise

    duration_ms = max(0, (start_clock() - started) // 1_000_000)
    peak_used = max(sample.used_estimate_bytes for sample in samples)
    return {
        "measurement": "sampled-system-wide-unified-memory-estimate",
        "physical_memory_bytes": baseline.physical_memory_bytes,
        "baseline_used_estimate_bytes": baseline.used_estimate_bytes,
        "peak_used_estimate_bytes": peak_used,
        "peak_increase_estimate_bytes": max(0, peak_used - baseline.used_estimate_bytes),
        "sample_count": len(samples),
        "sampling_interval_ms": interval_ms,
        "duration_ms": duration_ms,
        "workload_exit_code": exit_code,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--interval-ms", type=int, default=100,
                        help="sample interval in milliseconds (10–10000; default: 100)")
    parser.add_argument("command", nargs=argparse.REMAINDER,
                        help="local workload to run after --")
    args = parser.parse_args(argv)
    command = args.command[1:] if args.command[:1] == ["--"] else args.command
    if not command:
        parser.error("provide a local workload after --")
    try:
        result = run_benchmark(command, interval_ms=args.interval_ms)
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
        parser.exit(2, f"unified-memory benchmark: {error}\n")
    print(json.dumps(result, sort_keys=True))
    return result["workload_exit_code"]


if __name__ == "__main__":
    raise SystemExit(main())
