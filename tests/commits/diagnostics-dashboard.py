"""Regression tests for the local settings commit diagnostics dashboard."""

import sys as _sb_sys
from pathlib import Path as _sb_path
for _sb_parent in _sb_path(__file__).resolve().parents:
    _sb_scripts = (_sb_parent if (_sb_parent / 'importaliases.py').is_file()
                   else _sb_parent / 'scripts')
    if (_sb_scripts / 'importaliases.py').is_file():
        if str(_sb_scripts) not in _sb_sys.path:
            _sb_sys.path.insert(0, str(_sb_scripts))
        import importaliases
        importaliases.install()
        break

import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from unittest.mock import patch

import commit_diagnostics_dashboard as dashboard
import configurator
import toolkit_settings
import workspace_search


class DiagnosticsSnapshotTests(unittest.TestCase):
    def setUp(self):
        # Avoid reading real account-wide diagnostics in isolated fixtures.
        import ollama_scheduler as scheduler
        self.load = patch.object(scheduler, "read_inference_load",
                                 return_value={"active": None, "queued": None})
        self.load.start()
        self.addCleanup(self.load.stop)
        self.inference = patch.object(dashboard, "read_inference_diagnostics", return_value=[])
        self.inference.start()
        self.addCleanup(self.inference.stop)
        self.budget = patch.object(dashboard, "read_memory_budget", return_value={"pressure": "unknown"})
        self.budget.start()
        self.addCleanup(self.budget.stop)
        self.sharing = patch.object(dashboard, "read_runner_sharing", return_value={"observedAt": None, "runners": None})
        self.sharing.start()
        self.addCleanup(self.sharing.stop)
        controls = patch.object(dashboard, "read_cancellable_requests", return_value=[])
        controls.start()
        self.addCleanup(controls.stop)
        self.running = patch.object(dashboard, "probe_running_models", return_value={"models": []})
        self.running.start()
        self.addCleanup(self.running.stop)
        self.coreml = patch.object(dashboard.inference_ipc, "request", return_value={"models": []})
        self.coreml.start()
        self.addCleanup(self.coreml.stop)
        self.root = patch.object(dashboard.inference_ipc, "trusted_launch_root", return_value=(1, "test"))
        self.root.start()
        self.addCleanup(self.root.stop)

    def test_live_memory_budget_uses_current_reserve_and_live_leases(self):
        import ollama_scheduler as scheduler
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            active = root / ("active-8192-" + "a" * 32)
            stale = root / ("active-4096-" + "b" * 32)
            fd = scheduler.open_lock(active)
            self.addCleanup(os.close, fd)
            self.assertTrue(scheduler.try_lock(fd))
            stale.touch(mode=0o600)
            with patch.object(scheduler, "system_memory_reserve_mib", return_value=4096), \
                 patch.object(scheduler, "available_memory_mib") as probe:
                for available, remaining, pressure in (
                    (16384, 4096, "within-budget"),
                    (12288, 0, "within-budget"),
                    (12287, 0, "reserve-pressure"),
                    (8191, 0, "capacity-shortfall"),
                    (None, None, "unknown"),
                ):
                    with self.subTest(available=available):
                        probe.return_value = available
                        self.assertEqual(scheduler.read_memory_budget(root), {
                            "availableMiB": available, "systemReserveMiB": 4096,
                            "activeReservationsMiB": 8192, "remainingMiB": remaining,
                            "pressure": pressure,
                        })
                probe.return_value = 16384
                with scheduler.guard(root):
                    busy = scheduler.read_memory_budget(root)
                self.assertIsNone(busy["activeReservationsMiB"])
                self.assertIsNone(busy["remainingMiB"])
                self.assertEqual(busy["pressure"], "unknown")
                with patch.object(scheduler, "system_memory_reserve_mib", return_value=8192):
                    self.assertEqual(scheduler.read_memory_budget(root)["remainingMiB"], 0)
                missing = root / "not-created"
                self.assertEqual(scheduler.read_memory_budget(missing)["activeReservationsMiB"], 0)
                self.assertFalse(missing.exists())

    def test_diagnostics_exports_current_budget(self):
        budget = {"availableMiB": 16384, "systemReserveMiB": 4096,
                  "activeReservationsMiB": 8192, "remainingMiB": 4096,
                  "pressure": "within-budget"}
        with patch.object(dashboard, "_active_jobs", return_value=[]), \
             patch.object(dashboard, "_events", return_value=[]), \
             patch.object(dashboard, "read_memory_budget", return_value=budget) as collect:
            self.assertEqual(dashboard.read_diagnostics()["memoryBudget"], budget)
            collect.assert_called_once()

    def test_resident_models_distinguish_live_empty_and_unavailable(self):
        self.assertEqual(dashboard.resident_models(), {"Ollama": [], "Core ML": []})
        with patch.object(dashboard, "probe_running_models", return_value={"models": [
            {"name": "local:model", "digest": "a" * 64},
            {"name": "remote:model", "remote_host": "example.invalid"},
        ]}), patch.object(dashboard.inference_ipc, "request",
                          return_value={"models": ["live:model"]}):
            self.assertEqual(dashboard.resident_models(),
                             {"Ollama": ["local:model"], "Core ML": ["live:model"]})
        with patch.object(dashboard, "probe_running_models", side_effect=OSError), \
             patch.object(dashboard.inference_ipc, "request", side_effect=OSError):
            self.assertEqual(dashboard.resident_models(), {"Ollama": None, "Core ML": None})
        with patch.object(dashboard.inference_ipc, "request",
                          return_value={"models": ["<unsafe>"]}):
            self.assertIsNone(dashboard.resident_models()["Core ML"])

    def test_shared_inference_summary_and_event_details(self):
        import ollama_scheduler as scheduler
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            with scheduler.request_slot(directory=root, source="search", operation="/api/embed"):
                pass
            with self.assertRaises(RuntimeError):
                with scheduler.request_slot(directory=root, source="review", operation="/api/generate"):
                    raise RuntimeError("private request contents")
            self.inference.stop()
            with patch.object(scheduler, "scheduler_directory", return_value=root), patch.dict(os.environ, {
                "SWEETIEBOT_COMMIT_JOBS": str(root / "jobs"),
                "SWEETIEBOT_LOG_FILE": str(root / "commit.log"),
            }):
                result = dashboard.read_diagnostics()
            self.assertEqual(result["summary"]["inferenceCompleted"], 1)
            self.assertEqual(result["summary"]["inferenceFailed"], 1)
            self.assertEqual(result["summary"]["inferenceQueueTimeouts"], 0)
            self.assertEqual(len(result["events"]), 6)
            self.assertEqual({event["source"] for event in result["events"]}, {"search", "review"})
            self.assertEqual({event["event"] for event in result["events"]},
                             {"inference_queued", "inference_admitted", "inference_finished"})
            self.assertNotIn("private request contents", json.dumps(result))

    def test_load_and_queue_timings_use_separate_retained_populations(self):
        def event(second, **fields):
            return {"timestamp": f"2026-10-22T01:00:{second:02d}.000+00:00",
                    "event": "inference_finished", "outcome": "completed",
                    "source": "commit", "operation": "/api/generate", **fields}
        events = [
            event(1, queue_ms=0, duration_ms=20, ollama_load_ns=0),
            event(2, queue_ms=100, duration_ms=200, ollama_load_ns=100000000),
            event(3, queue_ms=200, duration_ms=400, coreml_load_ns=200000000),
            event(4, queue_ms=300, duration_ms=20, coreml_load_ns=0),
            event(5, queue_ms=10000, outcome="queue_timeout"),
        ]
        with patch.object(dashboard, "_active_jobs", return_value=[]), patch.object(
            dashboard, "_events", return_value=[]
        ), patch.object(dashboard, "read_inference_diagnostics", return_value=events):
            summary = dashboard.read_diagnostics()["summary"]
            self.assertEqual(summary["averageInferenceQueueMs"], 2120)
            self.assertEqual(summary["p95AdmittedQueueMs"], 300)
            self.assertEqual(summary["averageOllamaLoadNs"], 50000000)
            self.assertEqual(summary["averageCoremlColdStartNs"], 200000000)
            self.assertEqual(summary["ollamaLoadSamples"], 2)
            self.assertEqual(summary["coremlColdStartSamples"], 1)
            events.clear()
            summary = dashboard.read_diagnostics()["summary"]
            self.assertIsNone(summary["p95AdmittedQueueMs"])
            self.assertIsNone(summary["averageOllamaLoadNs"])
            self.assertIsNone(summary["averageCoremlColdStartNs"])

    def test_memory_sample_uses_latest_admitted_ollama_event_without_mixing_totals(self):
        def event(second, **fields):
            return {
                "timestamp": f"2026-10-22T01:00:{second:02d}.000+00:00",
                "event": "inference_finished", "outcome": "completed",
                "source": "commit", "operation": "/api/generate",
                "duration_ms": 10, **fields,
            }

        older = event(1, ollama_weight_estimate_bytes=1024, ollama_model_bytes=2048,
                      ollama_vram_bytes=1024, ollama_reconciled_bytes=2048)
        newest = event(2, ollama_weight_estimate_bytes=0, ollama_model_bytes=0,
                       ollama_reconciled_bytes=0)
        coreml = event(3, source="coreml")
        queue_only = event(4, outcome="queue_timeout")
        del queue_only["duration_ms"]
        inventory = event(5, operation="/api/tags")
        events = [queue_only, older, inventory, coreml, newest]
        with patch.object(dashboard, "_active_jobs", return_value=[]), patch.object(
            dashboard, "_events", return_value=[]
        ), patch.object(dashboard, "read_inference_diagnostics", return_value=events):
            sample = dashboard.read_diagnostics()["summary"]["inferenceMemorySample"]
            self.assertEqual(sample, {
                "timestamp": newest["timestamp"], "ollama_weight_estimate_bytes": 0,
                "ollama_model_bytes": 0, "ollama_vram_bytes": None,
                "ollama_reconciled_bytes": 0,
            })
            failed = event(6, outcome="failed")
            events.append(failed)
            sample = dashboard.read_diagnostics()["summary"]["inferenceMemorySample"]
            self.assertEqual(sample["timestamp"], failed["timestamp"])
            self.assertTrue(all(value is None for key, value in sample.items()
                                if key != "timestamp"))
            events[:] = [coreml, queue_only, inventory]
            self.assertIsNone(dashboard.read_diagnostics()["summary"]["inferenceMemorySample"])

    def test_generation_timing_summary_excludes_missing_and_failed_samples(self):
        finished = {"event": "inference_finished", "source": "commit",
                    "operation": "/api/generate", "outcome": "completed",
                    "timestamp": "2026-10-22T01:00:00.000+00:00"}
        events = [
            {**finished, "first_token_estimate_ms": 200, "generation_millitokens_per_second": 10000},
            {**finished, "first_token_estimate_ms": 400, "generation_millitokens_per_second": 20000},
            {**finished},
            {**finished, "outcome": "failed", "first_token_estimate_ms": 9000},
        ]
        with patch.object(dashboard, "_active_jobs", return_value=[]), patch.object(
            dashboard, "_events", return_value=[]
        ), patch.object(dashboard, "read_inference_diagnostics", return_value=events):
            summary = dashboard.read_diagnostics()["summary"]
            self.assertEqual(summary["averageFirstTokenEstimateMs"], 300)
            self.assertEqual(summary["averageGenerationMillitokensPerSecond"], 15000)
            events.clear()
            summary = dashboard.read_diagnostics()["summary"]
            self.assertIsNone(summary["averageFirstTokenEstimateMs"])
            self.assertIsNone(summary["averageGenerationMillitokensPerSecond"])

    def test_runner_sharing_uses_observed_identity_and_successful_feature_requests(self):
        import ollama_scheduler as scheduler
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            inventory = {"models": [
                {"name": "shared:latest", "digest": "a" * 64, "context_length": 4096},
                {"name": "shared:latest", "digest": "a" * 64, "context_length": 8192},
                {"name": "idle:latest", "digest": "b" * 64, "context_length": 4096},
            ]}

            def request(source, context):
                payload = {"model": "shared", "prompt": "PRIVATE INPUT",
                           "options": {"num_ctx": context}}
                return scheduler.request_slot(
                    directory=root, source=source, operation="/api/generate",
                    group_key=scheduler.model_group_key("/api/generate", payload),
                    resident_key=scheduler.residency_key("/api/generate", payload),
                )

            with patch.object(scheduler, "probe_running_models", return_value=inventory), \
                    patch.object(scheduler, "probe_installed_models", return_value={"models": []}):
                for source, context in (("commit", 4096), ("review", 4096),
                                        ("commit", 4096), ("privacy", 8192)):
                    with request(source, context):
                        pass
                with self.assertRaises(RuntimeError):
                    with request("inkwell", 4096):
                        raise RuntimeError("PRIVATE FAILURE")
                # Restore a successful inventory after the failed request.
                scheduler.refresh_ollama_residency(root)
                records = scheduler.read_inference_diagnostics(root)
                self.assertNotIn("PRIVATE", json.dumps(records))
                self.assertNotIn("shared:latest", json.dumps(records))
                self.inference.stop()
                self.sharing.stop()
                with patch.object(scheduler, "scheduler_directory", return_value=root), patch.dict(os.environ, {
                    "SWEETIEBOT_COMMIT_JOBS": str(root / "jobs"),
                    "SWEETIEBOT_LOG_FILE": str(root / "commit.log"),
                }):
                    report = dashboard.read_diagnostics()
                runners = report["runnerSharing"]["runners"]
                by_context = {row["contextLength"]: row for row in runners if row["name"] == "shared:latest"}
                self.assertEqual(by_context[4096]["features"], ["commit", "review"])
                self.assertEqual(by_context[8192]["features"], ["privacy"])
                self.assertNotEqual(by_context[4096]["runnerId"], by_context[8192]["runnerId"])
                self.assertEqual(next(row for row in runners if row["name"] == "idle:latest")["features"], [])
                # Same tag and context with another digest is ambiguous.
                ambiguous = {"models": [inventory["models"][0],
                    {**inventory["models"][0], "digest": "c" * 64}]}
                self.assertIsNone(scheduler.matching_runner_id(
                    ambiguous, ("shared:latest", 4096)))
                # Invalidated observations cannot be presented as empty or live.
                scheduler.refresh_ollama_residency(root, probe=lambda: None)
                self.assertIsNone(scheduler.read_runner_sharing(records, root)["runners"])

    def test_aggregates_only_active_jobs_and_sanitized_events(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            home, gitdir = root / "jobs", root / "repository" / ".git"
            gitdir.mkdir(parents=True)
            active = home / "abcdef123456"
            active.mkdir(parents=True)
            stale = home / "stale"
            stale.mkdir()
            current = {
                "id": "abcdef123456", "root": "/private/example-repo",
                "branch": "refs/heads/feature/report", "gitdir": str(gitdir),
                "phase": "generating", "message": "SECRET GENERATED TITLE",
                "sha": "a" * 40,
                "context": "SECRET CHAT", "diff": "SECRET DIFF",
            }
            (active / "job.json").write_text(json.dumps(current))
            (stale / "job.json").write_text(json.dumps({
                **current, "id": "stale", "phase": "blocked",
            }))
            (gitdir / dashboard.MARKER).write_text(json.dumps({
                "id": "abcdef123456",
                "jobs": [{"id": "abcdef123456", "directory": str(active)}],
            }))
            logfile = root / "sweetiebot.log"
            logfile.write_text("\n".join(json.dumps(event) for event in [
                {"timestamp": "2026-10-22T01:00:00+00:00", "component": "commit_title",
                 "event": "output_rejected", "reason": "filename_only",
                 "outcome": "retry", "prompt": "SECRET PROMPT"},
                {"timestamp": "2026-10-22T01:01:00+00:00", "component": "commit_title",
                 "event": "generation_completed", "duration_ms": 1200,
                 "repository": "example-repo", "job_id": "abcdef123456",
                 "commit_sha": "b" * 40,
                 "outcome": "success", "title": "🖌️ Show final titles",
                 "rule": "priority",
                 "explanation": "This wording reflects the added title history.",
                 "response": "SECRET RESPONSE", "description": "SECRET DESCRIPTION"},
                {"timestamp": "2026-10-22T01:02:00+00:00", "component": "commit_title",
                 "event": "generation_completed", "duration_ms": 2800},
                {"timestamp": "2026-10-22T01:03:00+00:00", "component": "commit_title",
                 "event": "fallback_used", "reason": "request_failed"},
            ]))
            with patch.dict(os.environ, {
                "SWEETIEBOT_COMMIT_JOBS": str(home),
                "SWEETIEBOT_LOG_FILE": str(logfile),
            }):
                result = dashboard.read_diagnostics()
            self.assertEqual(len(result["jobs"]), 1)
            self.assertEqual(result["jobs"][0]["repository"], "example-repo")
            self.assertEqual(result["jobs"][0]["branch"], "feature/report")
            self.assertEqual(result["jobs"][0]["id"], "abcdef123456")
            self.assertEqual(result["jobs"][0]["commit"], "a" * 40)
            correlated = next(e for e in result["events"] if e.get("job_id"))
            self.assertEqual(correlated["job_id"], "abcdef123456")
            self.assertEqual(correlated["repository"], "example-repo")
            self.assertEqual(correlated["commit_sha"], "b" * 40)
            self.assertEqual(result["summary"]["pending"], 1)
            self.assertEqual(result["summary"]["generating"], 1)
            self.assertEqual(result["summary"]["blocked"], 0)
            self.assertEqual(result["summary"]["retries"], 1)
            self.assertEqual(result["summary"]["fallbacks"], 1)
            self.assertEqual(result["summary"]["averageGenerationMs"], 2000)
            self.assertEqual(result["summary"]["generated"], 2)
            self.assertEqual(next(e["title"] for e in result["events"] if "title" in e),
                             "🖌️ Show final titles")
            self.assertEqual(next(e["explanation"] for e in result["events"] if "explanation" in e),
                             "This wording reflects the added title history.")
            self.assertEqual(next(e["rule"] for e in result["events"] if "rule" in e), "priority")
            snapshot = json.dumps(result)
            for secret in ("SECRET PROMPT", "SECRET DIFF", "SECRET CHAT",
                           "SECRET RESPONSE", "SECRET DESCRIPTION",
                           "SECRET GENERATED TITLE"):
                self.assertNotIn(secret, snapshot)

    def test_successful_title_logs_without_commit_body(self):
        from sweetiebot_diagnostics import log_event

        with tempfile.TemporaryDirectory() as temp:
            logfile = Path(temp) / "sweetiebot.log"
            with patch.dict(os.environ, {
                "SWEETIEBOT_LOG_FILE": str(logfile),
                "SWEETIEBOT_COMMIT_JOBS": str(Path(temp) / "jobs"),
            }):
                self.assertTrue(log_event(
                    "commit_title", "generation_completed",
                    include_generated_content=True,
                    title="🖌️ Show final titles", duration_ms=1850,
                    rule="change_type", explanation="The change improves history display.",
                    model="local", description="PRIVATE COMMIT BODY",
                    prompt="PRIVATE PROMPT", diff="PRIVATE DIFF",
                ))
                result = dashboard.read_diagnostics()
            self.assertEqual(result["events"][0]["title"], "🖌️ Show final titles")
            self.assertEqual(result["events"][0]["duration_ms"], 1850)
            self.assertEqual(result["events"][0]["rule"], "change_type")
            self.assertEqual(result["events"][0]["explanation"], "The change improves history display.")
            self.assertEqual(result["summary"]["averageGenerationMs"], 1850)
            self.assertNotIn("PRIVATE", json.dumps(result))
            self.assertNotIn("PRIVATE", logfile.read_text(encoding="utf-8"))

    def test_missing_and_malformed_files_do_not_break_settings(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            home = root / "jobs"
            home.mkdir()
            bad = home / "bad"
            bad.mkdir()
            (bad / "job.json").write_text("{bad json")
            log = root / "logs"
            log.write_text("not json\n{}")
            with patch.dict(os.environ, {
                "SWEETIEBOT_COMMIT_JOBS": str(home),
                "SWEETIEBOT_LOG_FILE": str(log),
            }):
                result = dashboard.read_diagnostics()
            self.assertEqual(result["jobs"], [])
            self.assertEqual(result["events"], [])
            self.assertIsNone(result["summary"]["averageGenerationMs"])

    def test_concurrency_limits_are_in_report_and_both_settings_panels(self):
        limits = {"global": 3, "noninteractive": 2, "ollamaParallelism": 4,
                  "ollamaDefault": 3, "coreml": 1, "models": {"fixture:latest": 2}}
        with patch.object(dashboard, "read_concurrency_limits", return_value=limits), \
             patch.object(dashboard, "_active_jobs", return_value=[]), \
             patch.object(dashboard, "_events", return_value=[]):
            self.assertEqual(dashboard.read_diagnostics()["concurrencyLimits"], limits)
        page = configurator.render_form(
            toolkit_settings.DEFAULT_SETTINGS, [], "Ollama offline", "token", "Save"
        )
        for section in ("Local Inference", "Diagnostics"):
            panel = re.search(r'<section class="settings-panel"[^>]*><h2>' + section
                              + r'</h2>(.*?)</section>', page, re.S)
            self.assertIsNotNone(panel)
            self.assertIn("data-inference-limits", panel.group(1))
        self.assertIn("renderConcurrencyLimits(diagnosticsReport.concurrencyLimits)", page)
        self.assertIn("element.textContent = display", page)
        node = shutil.which("node")
        if node:
            match = re.search(r"  function formatConcurrencyLimits\(.*?^  \}",
                              dashboard.DIAGNOSTICS_SCRIPT, re.M | re.S)
            self.assertIsNotNone(match)
            check = match.group(0) + "\n" + """
const assert = require('node:assert/strict');
assert.equal(formatConcurrencyLimits(null), 'Concurrency limits unavailable.');
const limits = """ + json.dumps(limits) + """;
assert.match(formatConcurrencyLimits(limits), /Global: 3 active requests/);
assert.match(formatConcurrencyLimits(limits), /fixture:latest: 2/);
assert.match(formatConcurrencyLimits({...limits, models: {}}), /No per-model overrides/);
"""
            result = subprocess.run([node, "-e", check], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_live_inference_load_counts_only_held_leases(self):
        import ollama_scheduler as scheduler

        self.load.stop()
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            self.assertEqual(scheduler.read_inference_load(root / "missing"),
                             {"active": 0, "queued": 0})
            self.assertEqual(scheduler.read_inference_load(root),
                             {"active": 0, "queued": 0})
            self.assertEqual(list(root.iterdir()), [])
            with scheduler.request_slot(directory=root):
                with scheduler.guard(root):
                    pending = root / ("ticket-0-1-" + "a" * 32)
                    stale = root / ("ticket-1-2-" + "b" * 32)
                    fd = scheduler.open_lock(pending)
                    os.close(scheduler.open_lock(stale))
                    self.assertTrue(scheduler.try_lock(fd))
                    self.assertEqual(scheduler.read_inference_load(root),
                                     {"active": None, "queued": None})
                try:
                    with patch.object(scheduler, "scheduler_directory", return_value=root), patch.dict(os.environ, {
                        "SWEETIEBOT_COMMIT_JOBS": str(root / "jobs"),
                        "SWEETIEBOT_LOG_FILE": str(root / "commit.log"),
                    }):
                        result = dashboard.read_diagnostics()
                    self.assertEqual(result["summary"]["inferenceActive"], 1)
                    self.assertEqual(result["summary"]["inferenceQueueDepth"], 1)
                    self.assertTrue(stale.exists())
                    self.assertTrue(pending.exists())
                finally:
                    os.close(fd)
            self.assertEqual(scheduler.read_inference_load(root),
                             {"active": 0, "queued": 0})
            self.assertTrue(stale.exists())

    def test_live_inference_load_handles_parallel_and_unsafe_metadata(self):
        import ollama_scheduler as scheduler

        self.load.stop()
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            fds = []
            try:
                with scheduler.guard(root):
                    active_fd = scheduler.open_lock(root / "active.lock")
                    fds.append(active_fd)
                    self.assertTrue(scheduler.try_lock(active_fd, shared=True))
                    for suffix in ("a", "b"):
                        fd = scheduler.open_lock(root / ("active-8192-" + suffix * 32))
                        fds.append(fd)
                        self.assertTrue(scheduler.try_lock(fd))
                    stale = root / ("active-8192-" + "c" * 32)
                    os.close(scheduler.open_lock(stale))
                self.assertEqual(scheduler.read_inference_load(root),
                                 {"active": 2, "queued": 0})
                self.assertTrue(stale.exists())
            finally:
                for fd in fds:
                    os.close(fd)
            self.assertEqual(scheduler.read_inference_load(root),
                             {"active": 0, "queued": 0})
            unsafe = root / ("ticket-0-3-" + "d" * 32)
            unsafe.symlink_to(stale)
            self.assertEqual(scheduler.read_inference_load(root),
                             {"active": None, "queued": None})
            self.assertTrue(unsafe.is_symlink())

    def test_relative_time_formatter_behaves_and_embedded_script_parses(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("Node is not installed")
        with tempfile.TemporaryDirectory() as temp:
            script = Path(temp) / "diagnostics.js"
            script.write_text(dashboard.DIAGNOSTICS_SCRIPT, encoding="utf-8")
            syntax = subprocess.run([node, "--check", str(script)],
                                    capture_output=True, text=True)
            self.assertEqual(syntax.returncode, 0, syntax.stderr)

        match = re.search(r"  function relativeTime\(.*?^  \}", dashboard.DIAGNOSTICS_SCRIPT,
                          flags=re.MULTILINE | re.DOTALL)
        self.assertIsNotNone(match)
        check = """
const assert = require('node:assert/strict');
const relativeFormatter = new Intl.RelativeTimeFormat('en', {numeric: 'auto'});
""" + match.group(0) + """
const now = Date.parse('2026-10-31T12:00:00Z');
const iso = offset => new Date(now + offset).toISOString();
assert.equal(relativeTime(iso(-120000), now), '2 minutes ago');
assert.equal(relativeTime(iso(3600000), now), 'in 1 hour');
assert.equal(relativeTime(iso(-86400000), now), 'yesterday');
assert.equal(relativeTime(iso(-10000), now), 'now');
assert.equal(relativeTime('not-a-date', now), 'not-a-date');
"""
        result = subprocess.run([node, "-e", check], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_memory_display_preserves_zero_and_unavailable_samples(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("Node is not installed")
        functions = []
        for name in ("formatInferenceMemory", "renderInferenceMemory"):
            match = re.search(r"  function " + name + r"\(.*?^  \}",
                              dashboard.DIAGNOSTICS_SCRIPT, flags=re.MULTILINE | re.DOTALL)
            self.assertIsNotNone(match)
            functions.append(match.group(0))
        check = """
const assert = require('node:assert/strict');
const nodes = new Map();
const document = {getElementById(id) {
  if (!nodes.has(id)) nodes.set(id, {});
  return nodes.get(id);
}};
""" + "\n".join(functions) + """
renderInferenceMemory({
  timestamp: '2026-10-22T01:00:00.000+00:00',
  ollama_weight_estimate_bytes: 2097152,
  ollama_model_bytes: 3145728,
  ollama_vram_bytes: 0
});
assert.equal(nodes.get('diag-memory-weights').textContent, '2.0 MiB');
assert.equal(nodes.get('diag-memory-models').textContent, '3.0 MiB');
assert.equal(nodes.get('diag-memory-vram').textContent, '0.0 MiB');
assert.equal(nodes.get('diag-memory-reconciled').textContent, 'Unavailable');
assert.match(nodes.get('diag-memory-sample-time').textContent, /^Last retained sample:/);
assert.equal(formatInferenceMemory(1), '<0.1 MiB');
assert.equal(formatInferenceMemory(-1), 'Unavailable');
assert.equal(formatInferenceMemory('123'), 'Unavailable');
renderInferenceMemory(null);
assert.equal(nodes.get('diag-memory-weights').textContent, 'Unavailable');
assert.match(nodes.get('diag-memory-sample-time').textContent, /^No retained/);
"""
        result = subprocess.run([node, "-e", check], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_settings_tab_and_installer_include_diagnostics(self):
        page = configurator.render_form(
            toolkit_settings.DEFAULT_SETTINGS, [], "Ollama offline", "token", "Save"
        )
        self.assertIn('id="diagnostics-dashboard"', page)
        self.assertIn('>Diagnostics</button>', page)
        self.assertIn("'/diagnostics' + location.search", page)
        self.assertIn("diag-duration", page)
        for name in ("available", "reserve", "active", "remaining", "pressure"):
            self.assertIn(f'id="diag-memory-{name}"', page)
        self.assertIn("renderMemoryBudget(diagnosticsReport.memoryBudget)", page)
        self.assertIn("renderMemoryBudget(null)", page)
        self.assertIn("Capacity shortfall", page)
        self.assertIn("Reserve pressure", page)
        self.assertIn('id="diag-inference-active"', page)
        self.assertIn('id="diag-inference-depth"', page)
        self.assertIn("summary.inferenceActive ?? '—'", page)
        self.assertIn("summary.inferenceQueueDepth ?? '—'", page)
        self.assertIn('id="diagnostics-runners"', page)
        self.assertIn("Model runner sharing", page)
        self.assertIn("renderRunnerRows(diagnosticsReport.runnerSharing)", page)
        self.assertIn('id="diag-first-token"', page)
        self.assertIn('id="diag-throughput"', page)
        self.assertIn("not a measured streaming latency", page)
        for field in ("diag-queue-p95", "diag-ollama-load", "diag-coreml-cold", "diag-load-samples"):
            self.assertIn('id="' + field + '"', page)
        self.assertIn("formatLoadNs(summary.averageOllamaLoadNs)", page)
        self.assertIn("formatLoadNs(summary.averageCoremlColdStartNs)", page)
        for field in ("diag-memory-weights", "diag-memory-models", "diag-memory-vram",
                      "diag-memory-reconciled", "diag-memory-sample-time"):
            self.assertIn('id="' + field + '"', page)
        self.assertIn("not a live system memory reading", page)
        self.assertIn("renderInferenceMemory(summary.inferenceMemorySample)", page)
        self.assertIn("Operational metadata is logged by default", page)
        self.assertIn("raw model responses are never logged", page)
        self.assertIn("<th>Final title</th>", page)
        self.assertIn("event.title ||", page)
        self.assertIn("Why this title?", page)
        self.assertIn("AI explanation:", page)
        self.assertIn("diagnostics-auto-refresh", page)
        self.assertIn("diagnostics-relative-times", page)
        self.assertIn("<th>Job ID</th>", page)
        self.assertIn("cell(row, job.id)", page)
        self.assertIn("cell(row, event.job_id || '—')", page)
        self.assertIn("event.commit_sha ? event.commit_sha.slice(0, 8)", page)
        self.assertIn("relativeFormatter.format(", page)
        self.assertIn("time.title = valid ? date.toLocaleString()", page)
        self.assertIn("relativeTimes.addEventListener('change', renderEventRows)", page)
        self.assertIn("diagnostics-export", page)
        self.assertIn('id="diagnostics-inference-controls"', page)
        self.assertIn("'/diagnostics/cancel-inference' + location.search", page)
        self.assertIn("Cancellation requested; waiting for the client to finish.", page)
        self.assertIn("diagnostics-resident-models", page)
        self.assertIn("renderResidentModels(diagnosticsReport.residentModels)", page)
        self.assertIn("const {residentModels, ...exportedReport}", page)
        self.assertIn("inference queued, admitted, and finished events", page)
        self.assertIn("plus model lifecycle observations", page)
        self.assertIn("Number.isSafeInteger(event.model_count)", page)
        self.assertIn(Path("commit-diagnostics-dashboard.py"), workspace_search.source_files())


class DiagnosticsServerTests(unittest.TestCase):
    @patch("configurator.fetch_ollama_models", return_value=([], "Ollama offline"))
    def test_diagnostics_api_requires_token(self, _models):
        ready = threading.Event()
        captured = {}

        def open_browser(url):
            captured["url"] = url
            ready.set()
            return True

        with patch("configurator.webbrowser.open", side_effect=open_browser), \
             patch("configurator.print"), \
             patch("configurator.read_diagnostics", return_value={
                 "jobs": [], "events": [], "summary": {"pending": 0},
             }) as collect, \
             patch("configurator.cancel_inference_request", return_value=True) as cancel:
            thread = threading.Thread(
                target=configurator.run_configurator,
                args=(toolkit_settings.DEFAULT_SETTINGS,), daemon=True,
            )
            thread.start()
            self.assertTrue(ready.wait(5))
            parts = urllib.parse.urlsplit(captured["url"])

            def url(path, authorized=True):
                return urllib.parse.urlunsplit((
                    parts.scheme, parts.netloc, path, parts.query if authorized else "", "",
                ))
            try:
                with urllib.request.urlopen(url("/diagnostics"), timeout=5) as response:
                    self.assertEqual(json.load(response)["summary"]["pending"], 0)
                    self.assertEqual(response.headers["Cache-Control"], "no-store")
                collect.assert_called_once()
                with self.assertRaises(urllib.error.HTTPError) as denied:
                    urllib.request.urlopen(url("/diagnostics", authorized=False), timeout=5)
                self.assertEqual(denied.exception.code, 404)
                denied.exception.close()
                origin = f"{parts.scheme}://{parts.netloc}"
                request_id = "a" * 32

                def post_control(authorized=True, request_origin=origin, payload=None):
                    data = json.dumps(payload if payload is not None else {"requestId": request_id}).encode()
                    request = urllib.request.Request(
                        url("/diagnostics/cancel-inference", authorized), data=data,
                        headers={"Origin": request_origin, "Content-Type": "application/json"}, method="POST")
                    return urllib.request.urlopen(request, timeout=5)

                for authorized, request_origin, payload, status in (
                    (False, origin, None, 404), (True, "http://example.invalid", None, 403),
                    (True, origin, {"other": request_id}, 400),
                ):
                    with self.assertRaises(urllib.error.HTTPError) as rejected:
                        post_control(authorized, request_origin, payload)
                    self.assertEqual(rejected.exception.code, status)
                    rejected.exception.close()
                cancel.assert_not_called()
                with post_control() as response:
                    self.assertTrue(json.load(response)["cancelRequested"])
                cancel.assert_called_once_with(request_id)
                cancel.return_value = False
                with self.assertRaises(urllib.error.HTTPError) as stale:
                    post_control()
                self.assertEqual(stale.exception.code, 409)
                stale.exception.close()
            finally:
                request = urllib.request.Request(
                    url("/save"), data=b"action=cancel", method="POST")
                urllib.request.urlopen(request, timeout=5).close()
                thread.join(5)
            self.assertFalse(thread.is_alive())


if __name__ == "__main__":
    unittest.main()
