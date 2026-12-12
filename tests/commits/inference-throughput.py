"""Deterministic throughput accounting; no model weights or daemon required."""
import importlib.util
from pathlib import Path
import threading
import unittest

SPEC = importlib.util.spec_from_file_location(
    "throughput", Path(__file__).resolve().parents[2] / "scripts/ci/benchmark-inference-throughput.py")
throughput = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(throughput)


class ThroughputTests(unittest.TestCase):
    def test_aggregate_uses_batch_wall_time_and_independent_requests(self):
        simultaneous = threading.Barrier(4, timeout=5)
        seen = []
        lock = threading.Lock()

        def request(payload):
            with lock:
                seen.append(payload)
            simultaneous.wait()
            return {"done": True, "eval_count": 20, "eval_duration": 1_000_000_000}

        clock = iter([10.0, 12.0])
        result = throughput.measure(request, "local", 4, 4, 128, 4096, 10,
                                    clock=lambda: next(clock))
        self.assertEqual(result["output_tokens"], 80)
        self.assertEqual(result["aggregate_tokens_per_second"], 40)
        self.assertEqual(result["completed_requests_per_second"], 2)
        self.assertEqual(result["failed"], 0)
        self.assertEqual(len({p["payload"]["prompt"] for p in seen}), 4)
        self.assertTrue(all(p["payload"]["options"]["num_ctx"] == 4096 for p in seen))

    def test_invalid_and_failed_requests_are_not_counted(self):
        def request(payload):
            prompt = payload["payload"]["prompt"]
            if "Exercise 0:" in prompt:
                return {"done": True, "eval_count": 30}
            if "Exercise 1:" in prompt:
                return {"done": True, "eval_count": True}
            if "Exercise 2:" in prompt:
                return {"done": False, "eval_count": 100}
            raise OSError("unavailable")

        clock = iter([0.0, 3.0])
        row = throughput.measure(request, "local", 2, 4, 128, 4096, 10,
                                 clock=lambda: next(clock))
        self.assertEqual((row["completed"], row["failed"], row["output_tokens"]), (1, 3, 30))
        self.assertEqual(row["aggregate_tokens_per_second"], 10)

    def test_warmups_excluded_and_serial_baseline(self):
        seen = []

        def request(payload):
            seen.append(payload["payload"]["prompt"])
            return {"done": True, "eval_count": 10}

        rows = throughput.benchmark(request, "local", [1, 2], 4, 128, 4096, 10)
        self.assertEqual([row["output_tokens"] for row in rows], [40, 40])
        self.assertEqual(sum(prompt.startswith("Exercise -1:") for prompt in seen), 2)
        self.assertEqual(len(seen), 10)
        self.assertEqual(rows[0]["speedup_vs_serial"], 1)
        self.assertGreater(rows[1]["speedup_vs_serial"], 0)

    def test_missing_token_metadata_and_failed_warmup(self):
        for result in ({}, {"done": True}, {"done": True, "eval_count": -1}):
            with self.assertRaises(ValueError):
                throughput.generated_tokens(result)
        with self.assertRaises(ValueError):
            throughput.benchmark(lambda payload: {}, "local", [1], 1, 128, 4096, 10)

    def test_all_failures_report_unavailable_rate(self):
        clock = iter([0.0, 1.0])
        row = throughput.measure(lambda payload: {}, "local", 1, 1, 128, 4096, 10,
                                 clock=lambda: next(clock))
        self.assertIsNone(row["aggregate_tokens_per_second"])
        self.assertEqual(row["failed"], 1)


if __name__ == "__main__":
    unittest.main()
