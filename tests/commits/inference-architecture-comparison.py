"""Deterministic coverage for the Apple Silicon inference architecture benchmark."""
import importlib.util
from pathlib import Path
import os
import sys
import threading
import unittest
from unittest.mock import patch

SCRIPT = (
    Path(__file__).resolve().parents[2]
    / "scripts"
    / "ci"
    / "benchmark-inference-architectures.py"
)
SPEC = importlib.util.spec_from_file_location("inference_architecture_benchmark", SCRIPT)
benchmark = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = benchmark
SPEC.loader.exec_module(benchmark)

MODEL = "qwen2.5-coder:7b"
DIGEST = "a" * 64


def sample(used, total=1000):
    return benchmark.MemorySample(total, used)


class FakeClient:
    def __init__(self, digest=DIGEST, cloud_disabled=True, remote=False):
        self.digest = digest
        self.cloud_disabled = cloud_disabled
        self.remote = remote
        self.calls = []

    def get_json(self, path):
        self.calls.append(("GET", path, None))
        if path == "/api/status":
            return {"cloud": {"disabled": self.cloud_disabled}}
        if path == "/api/tags":
            row = {"name": MODEL, "digest": self.digest}
            if self.remote:
                row["remote_host"] = "provider.invalid"
            return {"models": [row]}
        raise AssertionError(path)

    def post_json(self, path, payload):
        self.calls.append(("POST", path, payload))
        if path == "/api/show":
            result = {"model_info": {"general.architecture": "qwen"}}
            if self.remote:
                result["remote_model"] = "remote"
            return result
        if path in {"/api/chat", "/api/generate"}:
            return {"done": True, "eval_count": payload["options"]["num_predict"]}
        raise AssertionError(path)


class ArchitectureBenchmarkTests(unittest.TestCase):
    def test_memory_pressure_parser_reports_system_wide_used_estimate(self):
        result = benchmark.parse_memory_pressure(
            "The system has 51539607552 (3145728 pages with a page size of 16384).\n"
            "System-wide memory free percentage: 50.0%\n"
        )
        self.assertEqual(result.physical_memory_bytes, 51539607552)
        self.assertEqual(result.used_estimate_bytes, 25769803776)

    def test_memory_pressure_parser_rejects_missing_or_ambiguous_data(self):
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

    def test_memory_probe_is_restricted_to_apple_silicon(self):
        with patch.object(benchmark, "require_apple_silicon",
                          side_effect=RuntimeError("Apple Silicon only")):
            with self.assertRaisesRegex(RuntimeError, "Apple Silicon"):
                benchmark.probe_unified_memory()

    def test_loopback_validation_rejects_remote_hosts_and_url_features(self):
        self.assertEqual(
            benchmark.validate_loopback_url("http://127.0.0.1:11434"),
            "http://127.0.0.1:11434",
        )
        self.assertEqual(
            benchmark.validate_loopback_url("http://localhost:11435/"),
            "http://localhost:11435",
        )
        for value in (
            "https://127.0.0.1:11434",
            "http://example.com:11434",
            "http://127.0.0.1:11434/path",
            "http://user@127.0.0.1:11434",
            "http://127.0.0.1:11434/?token=secret",
            "http://127.0.0.1:99999",
        ):
            with self.subTest(value=value), self.assertRaises(ValueError):
                benchmark.validate_loopback_url(value)

    def test_cloud_preflight_requires_affirmative_disabled_state(self):
        benchmark.verify_cloud_disabled(FakeClient())
        with self.assertRaisesRegex(RuntimeError, "cloud features are enabled"):
            benchmark.verify_cloud_disabled(FakeClient(cloud_disabled=False))

    def test_local_client_allows_chat_and_generate_feature_endpoints(self):
        client = benchmark.LocalOllamaClient("http://127.0.0.1:11434", opener=object())
        with patch.object(client, "_request", return_value={"done": True}) as request:
            self.assertEqual(client.post_json("/api/chat", {"model": MODEL}), {"done": True})
        request.assert_called_once_with("/api/chat", {"model": MODEL})

    def test_model_verification_requires_exact_local_digest_and_metadata(self):
        client = FakeClient(digest="sha256:" + DIGEST)
        self.assertEqual(benchmark.verify_local_model(client, MODEL), DIGEST)
        with self.assertRaisesRegex(ValueError, "not uniquely installed"):
            benchmark.verify_local_model(FakeClient(digest="b" * 64), "other:tag")
        with self.assertRaisesRegex(ValueError, "local model digest"):
            benchmark.verify_local_model(FakeClient(remote=True), MODEL)

    def test_unified_model_verification_uses_manager_inventory_and_metadata(self):
        calls = []

        def manager(endpoint, payload, timeout, priority="normal", include_queue_wait=False):
            calls.append((endpoint, payload, timeout, priority, include_queue_wait))
            if endpoint == "/api/tags":
                return {"models": [{"name": MODEL, "digest": DIGEST}]}
            return {"model_info": {"general.architecture": "qwen"}}

        self.assertEqual(benchmark.verify_unified_model(MODEL, manager), DIGEST)
        self.assertEqual([call[0] for call in calls], ["/api/tags", "/api/show"])

    def test_dual_requester_routes_interactive_and_background_to_separate_servers(self):
        interactive = FakeClient()
        background = FakeClient()
        request = benchmark.make_dual_requester(
            {"interactive": interactive, "background": background}, MODEL, 4096,
        )
        result, queue_wait = request("interactive", 1, 32)
        self.assertEqual(result["eval_count"], 32)
        self.assertIsNone(queue_wait)
        request("background", 2, 16)
        self.assertEqual(len(interactive.calls), 1)
        self.assertEqual(len(background.calls), 1)
        chat_path, chat_payload = interactive.calls[0][1:]
        commit_path, commit_payload = background.calls[0][1:]
        self.assertEqual(chat_path, "/api/chat")
        self.assertEqual([message["role"] for message in chat_payload["messages"]],
                         ["system", "user"])
        self.assertIn("Workspace passages", chat_payload["messages"][1]["content"])
        self.assertEqual(chat_payload["options"]["num_ctx"], 4096)
        self.assertEqual(commit_path, "/api/generate")
        self.assertIn("Staged diff", commit_payload["prompt"])
        self.assertEqual(commit_payload["options"]["num_predict"], 16)
        self.assertEqual(commit_payload["format"]["required"], ["subject", "description"])

    def test_search_scheduler_request_uses_shared_lease_and_direct_chat_endpoint(self):
        class Lease:
            def __enter__(self):
                return 0.012

            def __exit__(self, _type, _value, _traceback):
                return False

        class Scheduler:
            def __init__(self):
                self.slot = None

            def reservation_mib(self, endpoint, payload):
                self.asserted_endpoint = endpoint
                self.asserted_payload = payload
                return 9000

            def model_identity(self, endpoint, payload):
                return "local-model-identity"

            def model_group_key(self, endpoint, payload):
                return "local-model-group"

            def residency_key(self, endpoint, payload):
                return ("local-model", payload["options"]["num_ctx"])

            def request_slot(self, priority, **kwargs):
                self.slot = (priority, kwargs)
                return Lease()

        client = FakeClient()
        scheduler = Scheduler()
        payload = benchmark.workload_request("interactive", MODEL, 2, 24, 4096)[1]
        result, queue_wait = benchmark.request_search_via_scheduler(
            client, payload, 30, scheduler=scheduler,
        )
        self.assertEqual(result["eval_count"], 24)
        self.assertEqual(queue_wait, 12)
        self.assertEqual(client.calls[0][1], "/api/chat")
        self.assertEqual(scheduler.asserted_endpoint, "/api/chat")
        self.assertIs(scheduler.asserted_payload, payload)
        priority, slot = scheduler.slot
        self.assertEqual(priority, "interactive")
        self.assertEqual(slot["source"], "search")
        self.assertEqual(slot["operation"], "/api/chat")
        self.assertEqual(slot["reserve_mib"], 9000)
        self.assertEqual(slot["wait_timeout"], 30)
        self.assertEqual(slot["model_key"], "local-model-identity")
        self.assertEqual(slot["group_key"], "local-model-group")
        self.assertEqual(slot["resident_key"], ("local-model", 4096))
        self.assertEqual(slot["context_tokens"], 4096)

    def test_unified_requester_uses_scheduler_for_search_and_manager_for_commit(self):
        search_client = FakeClient()
        search_calls = []
        manager_calls = []

        def search_request(client, payload, timeout):
            search_calls.append((client, payload, timeout))
            return {"done": True, "eval_count": 12}, 7

        def manager(endpoint, payload, timeout, priority="normal", include_queue_wait=False):
            manager_calls.append((endpoint, payload, timeout, priority, include_queue_wait))
            return {"manager_result": {"done": True, "eval_count": 12}, "queue_wait_ms": 7}

        request = benchmark.make_unified_requester(
            search_client, manager, MODEL, 4096, 30, search_request,
        )
        result, queue_wait = request("interactive", 2, 24)
        self.assertEqual(result["eval_count"], 12)
        self.assertEqual(queue_wait, 7)
        self.assertEqual(manager_calls, [])
        self.assertIs(search_calls[0][0], search_client)
        self.assertEqual(search_calls[0][1]["messages"][0]["role"], "system")
        self.assertIn("Workspace passages", search_calls[0][1]["messages"][1]["content"])
        result, queue_wait = request("background", 3, 16)
        self.assertEqual(result["eval_count"], 12)
        self.assertEqual(queue_wait, 7)
        self.assertEqual(manager_calls[0][0], "/api/generate")
        self.assertEqual(manager_calls[0][3:], ("background", True))
        self.assertEqual(manager_calls[0][1]["options"]["num_predict"], 16)

    def test_batch_measures_mixed_requests_latency_throughput_and_memory(self):
        rendezvous = threading.Barrier(2, timeout=3)
        seen = []

        def request(role, index, tokens):
            seen.append((role, index))
            if index < 2:
                rendezvous.wait()
            return {"done": True, "eval_count": tokens}, 4 if role == "background" else 2

        row = benchmark.measure_batch(
            request, concurrency=2, requests=4, tokens=8, timeout=3,
            interval_ms=10, warmed_baseline=sample(100),
            memory_sampler=lambda: sample(160),
        )
        self.assertEqual(row["completed"], 4)
        self.assertEqual(row["failed"], 0)
        self.assertEqual(row["output_tokens"], 32)
        self.assertEqual(row["interactive_requests"], 2)
        self.assertEqual(row["background_requests"], 2)
        self.assertGreater(row["aggregate_tokens_per_second"], 0)
        self.assertGreaterEqual(row["latency_ms"]["p95"], row["latency_ms"]["p50"])
        self.assertEqual(row["shared_scheduler_queue_wait_ms_p50"], 3)
        self.assertEqual(row["peak_used_estimate_bytes"], 160)
        self.assertEqual(row["peak_increase_over_warmed_baseline_bytes"], 60)
        self.assertEqual(len(seen), 4)

    def test_batch_excludes_failed_or_incomplete_generations(self):
        def request(role, index, tokens):
            if index == 0:
                raise RuntimeError("provider detail must not be reported")
            if index == 1:
                return {"done": False, "eval_count": tokens}, None
            return {"done": True, "eval_count": tokens}, None

        row = benchmark.measure_batch(
            request, concurrency=1, requests=3, tokens=8, timeout=3,
            interval_ms=10, warmed_baseline=sample(100),
            memory_sampler=lambda: sample(110),
        )
        self.assertEqual((row["completed"], row["failed"], row["output_tokens"]), (1, 2, 8))
        self.assertEqual(row["shared_scheduler_queue_wait_ms_p50"], None)

    def test_run_dual_architecture_verifies_both_servers_and_records_report(self):
        clients = {
            "http://127.0.0.1:11434": FakeClient(),
            "http://127.0.0.1:11435": FakeClient(),
        }
        previous_cloud_setting = os.environ.get("OLLAMA_NO_CLOUD")
        with patch.object(benchmark, "require_apple_silicon"):
            report = benchmark.run_architecture(
                "dual-server", MODEL, requests=2, tokens=8, context=1024,
                concurrency=(1,), timeout=5, interval_ms=10,
                client_factory=lambda host, timeout: clients[host],
                memory_sampler=lambda: sample(200),
            )
        self.assertEqual(os.environ.get("OLLAMA_NO_CLOUD"), previous_cloud_setting)
        self.assertEqual(report["architecture"], "dual-server")
        self.assertEqual(report["model_digest"], DIGEST)
        self.assertEqual(report["topology"]["interactive_search"], "http://127.0.0.1:11434")
        self.assertEqual(report["topology"]["background_commit"], "http://127.0.0.1:11435")
        self.assertEqual(report["batches"][0]["completed"], 2)
        self.assertEqual(len(clients["http://127.0.0.1:11434"].calls), 5)
        self.assertEqual(len(clients["http://127.0.0.1:11435"].calls), 5)

    def test_run_unified_architecture_uses_scheduler_search_and_manager_commit_paths(self):
        control = FakeClient()
        calls = []
        search_calls = []

        def search_request(client, payload, timeout):
            search_calls.append((client, payload, timeout))
            return {"done": True, "eval_count": 8}, 3

        def manager(endpoint, payload, timeout, priority="normal", include_queue_wait=False):
            calls.append((endpoint, priority, include_queue_wait))
            if endpoint == "/api/tags":
                return {"models": [{"name": MODEL, "digest": DIGEST}]}
            if endpoint == "/api/show":
                return {"model_info": {"general.architecture": "qwen"}}
            return {"manager_result": {"done": True, "eval_count": 8}, "queue_wait_ms": 0}

        with patch.object(benchmark, "require_apple_silicon"):
            report = benchmark.run_architecture(
                "unified", MODEL, requests=2, tokens=8, context=1024,
                concurrency=(1,), timeout=5, interval_ms=10,
                client_factory=lambda host, timeout: control,
                manager_call=manager,
                search_request=search_request,
                memory_sampler=lambda: sample(200),
            )
        self.assertEqual(report["architecture"], "unified")
        self.assertEqual(report["model_digest"], DIGEST)
        self.assertEqual(report["batches"][0]["completed"], 2)
        self.assertEqual([call[0] for call in calls],
                         ["/api/tags", "/api/show", "/api/generate", "/api/generate"])
        self.assertEqual([call[1:] for call in calls[2:]],
                         [("background", True), ("background", True)])
        self.assertEqual(len(search_calls), 2)
        self.assertTrue(all(call[0] is control for call in search_calls))
        self.assertTrue(all(call[1]["messages"][0]["role"] == "system"
                            for call in search_calls))

    def report(self, architecture, rate=10, p95=100, peak=700):
        return {
            "schema_version": 1,
            "architecture": architecture,
            "platform": "Darwin",
            "machine": "arm64",
            "os_version": "26.0",
            "model": MODEL,
            "model_digest": DIGEST,
            "workload": {
                "requests_per_batch": 8,
                "output_tokens": 128,
                "context_tokens": 4096,
                "concurrency_levels": [1],
                "timeout_seconds": 300,
                "warmup_output_tokens": 8,
                "request_mix": "alternating workspace search and commit generation",
            },
            "memory": {
                "physical_memory_bytes": 1000,
                "sampling_interval_ms": 250,
                "peak_used_estimate_bytes": peak,
                "warmup_increase_estimate_bytes": 100,
            },
            "batches": [{
                "concurrency": 1,
                "aggregate_tokens_per_second": rate,
                "latency_ms": {"p95": p95},
                "failed": 0,
            }],
        }

    def test_compare_reports_throughput_latency_and_memory_deltas(self):
        result = benchmark.compare_reports(
            self.report("dual-server", rate=10, p95=100, peak=700),
            self.report("unified", rate=12, p95=90, peak=600),
        )
        self.assertEqual(result["batches"][0]["unified_throughput_change_percent"], 20)
        self.assertEqual(result["batches"][0]["unified_p95_latency_change_percent"], -10)
        self.assertEqual(result["memory"]["unified_peak_memory_change_bytes"], -100)

    def test_compare_reports_reject_different_models_or_workloads(self):
        dual = self.report("dual-server")
        unified = self.report("unified")
        unified["model_digest"] = "b" * 64
        with self.assertRaisesRegex(ValueError, "same model"):
            benchmark.compare_reports(dual, unified)
        unified = self.report("unified")
        unified["workload"]["requests_per_batch"] = 4
        with self.assertRaisesRegex(ValueError, "same model"):
            benchmark.compare_reports(dual, unified)

    def test_workload_bounds_reject_invalid_concurrency_and_context(self):
        benchmark.validate_workload(MODEL, 8, 128, 4096, 30, [1, 2, 4], 250)
        with self.assertRaises(ValueError):
            benchmark.validate_workload(MODEL, 8, 128, 4096, 30, [1, 1], 250)
        with self.assertRaises(ValueError):
            benchmark.validate_workload(MODEL, 8, 2048, 2048, 30, [1], 250)


if __name__ == "__main__":
    unittest.main()
