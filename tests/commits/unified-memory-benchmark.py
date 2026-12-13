import importlib.util
from decimal import Decimal
from pathlib import Path
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "diagnostics" / "unified-memory.py"
SPEC = importlib.util.spec_from_file_location("unified_memory_benchmark", SCRIPT)
benchmark = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = benchmark
SPEC.loader.exec_module(benchmark)


class Process:
    def __init__(self, statuses):
        self.statuses = iter(statuses)
        self.returncode = None
        self.terminated = False
        self.killed = False
        self.waited = False

    def poll(self):
        status = next(self.statuses, None)
        if status is not None:
            self.returncode = status
        return status

    def terminate(self):
        self.terminated = True

    def kill(self):
        self.killed = True

    def wait(self, timeout=None):
        self.waited = True
        return self.returncode


def sample(used, total=1000):
    available = total - used
    return benchmark.MemorySample(
        total, available, used, Decimal(available * 100) / Decimal(total)
    )


class UnifiedMemoryBenchmarkTests(unittest.TestCase):
    def test_parser_reports_physical_available_and_used_estimates(self):
        result = benchmark.parse_memory_pressure(
            "The system has 51539607552 (3145728 pages with a page size of 16384).\n"
            "System-wide memory free percentage: 50.0%\n"
        )
        self.assertEqual(result.physical_memory_bytes, 51539607552)
        self.assertEqual(result.available_estimate_bytes, 25769803776)
        self.assertEqual(result.used_estimate_bytes, 25769803776)
        self.assertEqual(result.free_percentage, Decimal("50.0"))

    def test_parser_rejects_missing_ambiguous_and_out_of_range_observations(self):
        invalid = (
            "",
            "The system has 1000 bytes.\n",
            "The system has 1000 bytes.\nSystem-wide memory free percentage: 50%\n"
            "System-wide memory free percentage: 60%\n",
            "The system has 0 bytes.\nSystem-wide memory free percentage: 50%\n",
            "The system has 1000 bytes.\nSystem-wide memory free percentage: 101%\n",
            "The system has 1000 bytes.\nSystem-wide memory free percentage: NaN%\n",
        )
        for output in invalid:
            with self.subTest(output=output), self.assertRaises(ValueError):
                benchmark.parse_memory_pressure(output)

    def test_probe_uses_memory_pressure_only_on_apple_silicon(self):
        result = SimpleNamespace(
            returncode=0,
            stdout="The system has 1000 bytes.\nSystem-wide memory free percentage: 40%\n",
            stderr="",
        )
        with patch.object(benchmark.sys, "platform", "darwin"), \
                patch.object(benchmark.platform, "machine", return_value="arm64"), \
                patch.object(benchmark.subprocess, "run", return_value=result) as run:
            self.assertEqual(benchmark.probe_unified_memory(), sample(600))
        self.assertEqual(run.call_args.args[0], ["/usr/bin/memory_pressure", "-Q"])
        self.assertEqual(run.call_args.kwargs["timeout"], 2)
        for operating_system, machine in (("linux", "aarch64"), ("darwin", "x86_64")):
            with patch.object(benchmark.sys, "platform", operating_system), \
                    patch.object(benchmark.platform, "machine", return_value=machine), \
                    patch.object(benchmark.subprocess, "run") as run:
                with self.assertRaisesRegex(RuntimeError, "Apple Silicon macOS"):
                    benchmark.probe_unified_memory()
                run.assert_not_called()

    def test_probe_failure_is_not_reported_as_zero(self):
        with patch.object(benchmark.sys, "platform", "darwin"), \
                patch.object(benchmark.platform, "machine", return_value="arm64"), \
                patch.object(benchmark.subprocess, "run", side_effect=OSError("unavailable")):
            with self.assertRaisesRegex(RuntimeError, "Unable to sample"):
                benchmark.probe_unified_memory()

    def test_benchmark_records_peak_and_increase_without_adding_gpu_memory(self):
        process = Process([None, None, 0])
        samples = Mock(side_effect=[sample(100), sample(150), sample(220), sample(180)])
        launch = Mock(return_value=process)
        clock = Mock(side_effect=[1_000_000_000, 2_500_000_000])
        pause = Mock()
        with patch.dict("os.environ", {"OLLAMA_NO_CLOUD": "0", "OLLAMA_HOST": "remote.example:11434"}, clear=False):
            result = benchmark.run_benchmark(
                ["ollama", "run", "local-model", "test prompt"],
                interval_ms=50,
                sampler=samples,
                popen=launch,
                clock=clock,
                sleep=pause,
            )
        self.assertEqual(result, {
            "measurement": "sampled-system-wide-unified-memory-estimate",
            "physical_memory_bytes": 1000,
            "baseline_used_estimate_bytes": 100,
            "peak_used_estimate_bytes": 220,
            "peak_increase_estimate_bytes": 120,
            "sample_count": 4,
            "sampling_interval_ms": 50,
            "duration_ms": 1500,
            "workload_exit_code": 0,
        })
        self.assertEqual(launch.call_args.args[0], ["ollama", "run", "local-model", "test prompt"])
        self.assertEqual(launch.call_args.kwargs["env"]["OLLAMA_NO_CLOUD"], "1")
        self.assertEqual(launch.call_args.kwargs["env"]["OLLAMA_HOST"], "127.0.0.1:11434")
        self.assertFalse(launch.call_args.kwargs["shell"])
        self.assertEqual(pause.call_count, 2)

    def test_nonzero_workload_exit_is_preserved(self):
        process = Process([7])
        result = benchmark.run_benchmark(
            ["false"], sampler=Mock(side_effect=[sample(100), sample(110)]),
            popen=Mock(return_value=process), clock=Mock(side_effect=[0, 1_000_000]),
        )
        self.assertEqual(result["workload_exit_code"], 7)

    def test_sampling_failure_terminates_workload(self):
        process = Process([None, None])
        with self.assertRaisesRegex(RuntimeError, "sample failed"):
            benchmark.run_benchmark(
                ["sleep", "10"],
                sampler=Mock(side_effect=[sample(100), RuntimeError("sample failed")]),
                popen=Mock(return_value=process),
                clock=Mock(side_effect=[0]),
                sleep=Mock(),
            )
        self.assertTrue(process.terminated)
        self.assertTrue(process.waited)

    def test_changed_physical_memory_stops_workload(self):
        process = Process([None, None])
        with self.assertRaisesRegex(ValueError, "Physical-memory size changed"):
            benchmark.run_benchmark(
                ["sleep", "10"],
                sampler=Mock(side_effect=[sample(100), sample(100, total=1100)]),
                popen=Mock(return_value=process),
                clock=Mock(side_effect=[0]),
                sleep=Mock(),
            )
        self.assertTrue(process.terminated)
        self.assertTrue(process.waited)

    def test_invalid_command_and_sampling_interval_are_rejected_before_launch(self):
        launch = Mock()
        for command, interval in (([], 100), (["echo", "ok"], 9), (["echo", "ok"], 10001),
                                  (["echo", "ok"], True)):
            with self.subTest(command=command, interval=interval), self.assertRaises(ValueError):
                benchmark.run_benchmark(command, interval_ms=interval, popen=launch)
        launch.assert_not_called()


if __name__ == "__main__":
    unittest.main()
