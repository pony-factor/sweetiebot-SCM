"""Safe, read-only Sweetiebot activity snapshot for the local Settings page."""
from __future__ import annotations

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


from collections import Counter
import json
import os
from pathlib import Path
import re

from sweetiebot_diagnostics import log_path
from ollama_scheduler import (read_concurrency_limits, read_inference_diagnostics,
                              read_cancellable_requests, read_runner_sharing,
                              probe_running_models, reconcile_running_models,
                              read_memory_budget)
import inference_ipc

MARKER = "sweetiebot-background-commit.json"
MAX_FILE_BYTES = 2 * 1024 * 1024


def _json(path):
    try:
        if path.is_symlink() or not path.is_file() or path.stat().st_size > MAX_FILE_BYTES:
            return None
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeError):
        return None


def _active_jobs():
    home = Path(os.environ.get(
        "SWEETIEBOT_COMMIT_JOBS",
        "~/Library/Application Support/Sweetiebot/commit-jobs")).expanduser()
    jobs, known_queues = [], {}
    for path in sorted(home.glob("*/job.json"))[:500]:
        if path.parent.is_symlink():
            continue
        job = _json(path)
        if not isinstance(job, dict):
            continue
        gitdir, job_id = job.get("gitdir"), job.get("id")
        if not isinstance(gitdir, str) or not isinstance(job_id, str):
            continue
        if gitdir not in known_queues:
            marker = _json(Path(gitdir) / MARKER)
            entries = marker.get("jobs", [marker]) if isinstance(marker, dict) else []
            known_queues[gitdir] = {
                item["id"] for item in entries
                if isinstance(item, dict) and isinstance(item.get("id"), str)
            } if isinstance(entries, list) else set()
        if job_id not in known_queues[gitdir] or job.get("phase") in ("done", "cancelled"):
            continue
        if not isinstance(job.get("root"), str) or not isinstance(job.get("branch"), str):
            continue
        error = job.get("error")
        sha = job.get("sha", "")
        jobs.append({
            "id": job_id[:64], "repository": Path(job["root"]).name[:100],
            "commit": sha if isinstance(sha, str) and re.fullmatch(r"[a-f0-9]{40}|[a-f0-9]{64}", sha) else "",
            "branch": job["branch"].removeprefix("refs/heads/")[:120],
            "phase": str(job.get("phase", "unknown"))[:30],
            "error": error[:300] if isinstance(error, str) else "",
        })
    return sorted(jobs, key=lambda j: (j["repository"].lower(), j["branch"], j["id"]))


def _events():
    path = log_path()
    result = []
    for candidate in [path, *(Path(str(path) + f".{i}") for i in range(1, 4))]:
        try:
            if candidate.is_symlink() or not candidate.is_file() or candidate.stat().st_size > MAX_FILE_BYTES:
                continue
            lines = candidate.read_text(encoding="utf-8").splitlines()
        except (OSError, UnicodeError):
            continue
        for line in lines:
            try:
                item = json.loads(line)
            except (ValueError, TypeError):
                continue
            if not isinstance(item, dict):
                continue
            event = {
                key: (value[:240 if key in {'title', 'explanation'} else 120] if isinstance(value, str) else value)
                for key in ("timestamp", "component", "event", "model", "reason",
                            "repository", "job_id", "commit_sha", "outcome", "error_type", "http_status", "attempt",
                            "attempts", "duration_ms", "title", "rule", "explanation", "context_source",
                            "context_bytes", "context_age_ms", "context_redactions", "context_truncated",
                            "ollama_num_ctx", "input_budget_tokens", "estimated_input_tokens")
                if isinstance((value := item.get(key)), (str, int)) and not isinstance(value, bool)
            }
            repository = event.get("repository", "")
            if repository and (Path(repository).name != repository or "\\" in repository):
                event.pop("repository", None)
            job_id = event.get("job_id", "")
            if job_id and not re.fullmatch(r"[A-Za-z0-9_-]{8,64}", job_id):
                event.pop("job_id", None)
            sha = event.get("commit_sha", "")
            if sha and not re.fullmatch(r"(?:[a-f0-9]{40}|[a-f0-9]{64})", sha):
                event.pop("commit_sha", None)
            if event.get("timestamp") and event.get("event"):
                result.append(event)
    return sorted(result, key=lambda e: e["timestamp"], reverse=True)


def resident_models():
    """Observe local runners only; unavailable observations are not empty."""
    try:
        models = reconcile_running_models(probe_running_models())
        ollama = sorted({model["name"] for model in models})
    except Exception:
        ollama = None
    coreml = None
    try:
        # Do not launch a manager for a read-only dashboard.
        socket = inference_ipc.endpoint(inference_ipc.trusted_launch_root())
        result = inference_ipc.request("inference.residency", {}, timeout=0.5,
                                       socket_path=socket)
        names = result.get("models") if isinstance(result, dict) else None
        if isinstance(names, list) and all(isinstance(name, str) and
                re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,511}", name)
                for name in names):
            coreml = sorted(set(names))
    except Exception:
        pass
    return {"Ollama": ollama, "Core ML": coreml}


def read_diagnostics():
    """Never expose messages, prompts, diffs, or raw job journal contents."""
    jobs, events = _active_jobs(), _events()
    inference = read_inference_diagnostics()
    from ollama_scheduler import read_inference_load

    load = read_inference_load()
    finished = [e for e in inference if e["event"] == "inference_finished"]
    queue_times = [e["queue_ms"] for e in finished if "queue_ms" in e]
    admitted_waits = sorted(e["queue_ms"] for e in finished if "duration_ms" in e and "queue_ms" in e)
    ollama_loads = [e["ollama_load_ns"] for e in finished
                    if e["outcome"] == "completed" and "ollama_load_ns" in e]
    coreml_loads = [e["coreml_load_ns"] for e in finished
                    if e["outcome"] == "completed" and e.get("coreml_load_ns", 0) > 0]
    # Keep every value tied to the same retained observation. A failed admitted
    # request can invalidate previous residency; never substitute older totals.
    memory_event = max(
        (e for e in finished if e["source"] != "coreml"
         and e["operation"] in ("/api/generate", "/api/chat", "/api/embed", "/api/embeddings")
         and "duration_ms" in e),
        key=lambda e: e["timestamp"], default=None,
    )
    memory_sample = ({
        key: memory_event.get(key) for key in (
            "timestamp", "ollama_weight_estimate_bytes", "ollama_model_bytes",
            "ollama_vram_bytes", "ollama_reconciled_bytes",
        )
    } if memory_event is not None else None)
    successful_generations = [e for e in finished if e["outcome"] == "completed"
                              and e["operation"] in ("/api/generate", "/api/chat")]

    def average_metric(key):
        values = [e[key] for e in successful_generations if key in e]
        return round(sum(values) / len(values)) if values else None

    recent = sorted(events + inference, key=lambda e: e["timestamp"], reverse=True)
    counts = Counter(event["event"] for event in events)
    durations = [e["duration_ms"] for e in events
                 if e["event"] == "generation_completed"
                 and isinstance(e.get("duration_ms"), int)
                 and 0 <= e["duration_ms"] <= 3600000]
    return {
        "jobs": jobs,
        "events": recent[:60],
        "memoryBudget": read_memory_budget(),
        "residentModels": resident_models(),
        "runnerSharing": read_runner_sharing(inference),
        "concurrencyLimits": read_concurrency_limits(),
        "cancellableInference": read_cancellable_requests(),
        "summary": {
            "pending": len(jobs),
            "generating": sum(j["phase"] == "generating" for j in jobs),
            "blocked": sum(j["phase"] == "blocked" for j in jobs),
            "retries": sum(e.get("outcome") == "retry" for e in events),
            "fallbacks": counts["fallback_used"] + counts["async_fallback"],
            "generated": counts["generation_completed"],
            "averageGenerationMs": round(sum(durations) / len(durations)) if durations else None,
            "eventsRetained": len(recent),
            "inferenceCompleted": sum(e["outcome"] == "completed" for e in finished),
            "inferenceFailed": sum(e["outcome"] in ("failed", "queue_timeout", "queue_full", "cancelled", "abandoned") for e in finished),
            "inferenceActive": load["active"],
            "inferenceQueueDepth": load["queued"],
            "inferenceQueueTimeouts": sum(e["outcome"] == "queue_timeout" for e in finished),
            "averageInferenceQueueMs": round(sum(queue_times) / len(queue_times)) if queue_times else None,
            "p95AdmittedQueueMs": admitted_waits[(95 * len(admitted_waits) + 99) // 100 - 1] if admitted_waits else None,
            "averageOllamaLoadNs": round(sum(ollama_loads) / len(ollama_loads)) if ollama_loads else None,
            "averageCoremlColdStartNs": round(sum(coreml_loads) / len(coreml_loads)) if coreml_loads else None,
            "ollamaLoadSamples": len(ollama_loads),
            "coremlColdStartSamples": len(coreml_loads),
            "inferenceMemorySample": memory_sample,
            "averageFirstTokenEstimateMs": average_metric("first_token_estimate_ms"),
            "averageGenerationMillitokensPerSecond": average_metric("generation_millitokens_per_second"),
        },
    }


DIAGNOSTICS_STYLE = """
.diagnostics-toolbar{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin:12px 0 16px}
.diagnostics-toolbar small{margin-right:auto;max-width:390px}
.diagnostics-toolbar label{display:flex;align-items:center;gap:6px;color:var(--muted)}
.diagnostics-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(125px,1fr));gap:10px}
.diagnostics-stat{padding:12px;background:var(--bg);border:1px solid var(--line);border-radius:8px}
.diagnostics-stat strong{font-size:23px;font-variant-numeric:tabular-nums}
.diagnostics h3{font-size:14px;margin:22px 0 8px}
.diagnostics-scroll{overflow:auto;max-width:100%;border:1px solid var(--line);border-radius:8px}
.diagnostics-table{width:100%;min-width:700px;border-collapse:collapse;text-align:left}
.diagnostics-table th,.diagnostics-table td{padding:9px 10px;border-bottom:1px solid var(--line);vertical-align:top;overflow-wrap:anywhere}
.diagnostics-table th{color:var(--muted);font-size:12px}
.diagnostics-table tr:last-child td{border-bottom:0}
.diagnostics-error{display:block;color:#ffb3ad;font-size:12px;margin-top:4px}
.diagnostics-phase[data-phase="blocked"]{color:#ffb3ad}
.diagnostics-phase[data-phase="generating"]{color:#7ee787}
.diagnostics-job-id{font-family:var(--vscode-editor-font-family,monospace);white-space:nowrap;user-select:text}
.diagnostics-event-time{white-space:nowrap;cursor:help}
.diagnostics-explanation{margin-top:6px;font-size:12px;max-width:440px}\n.diagnostics-explanation summary{cursor:pointer;color:var(--accent)}\n.diagnostics-explanation p{margin:5px 0 0;color:var(--muted);line-height:1.4}\n#diagnostics-status{color:var(--muted);font-size:12px;min-height:18px}
"""

CONCURRENCY_LIMITS_PANEL = """
<div class="settings-group"><h3>Current inference concurrency limits</h3>
<p class="status">Account-wide admission ceilings for new requests. Memory, priority, and backend capacity may reduce actual parallelism.</p>
<p data-inference-limits role="status" style="white-space:pre-line;overflow-wrap:anywhere">Loading concurrency limits…</p></div>
"""

DIAGNOSTICS_PANEL = """
<div class="diagnostics" id="diagnostics-dashboard">
<p class="status">Live background commit queues and retained inference queued, admitted, and finished events across features, plus model lifecycle observations. Use the live request controls below to cancel supported inference requests.</p>
<div class="diagnostics-toolbar">
<small>Operational metadata is logged by default. Enable Explain AI commit title choices in AI settings to include validated generated titles and optional explanations in local logs and JSON exports. Prompts, staged source code/diffs, chat context, commit bodies, credentials, and raw model responses are never logged. Queue errors may include local paths.</small>
<label><input type="checkbox" id="diagnostics-auto-refresh" checked> Auto-refresh (10s)</label>
<label><input type="checkbox" id="diagnostics-relative-times" checked> Relative times</label>
<button type="button" id="diagnostics-refresh">Refresh</button>
<button type="button" id="diagnostics-export" disabled>Export report</button>
</div>
<h3>Inference memory — Ollama</h3>
<p class="status">Latest retained sample after an admitted inference request, not a live system memory reading. Model-weight estimates exclude context and KV cache. Reported VRAM can overlap model allocations; do not add the two. The reconciled estimate uses the larger of estimated weights and observed allocation for each runner. Core ML memory is not measured by these counters.</p>
<div class="diagnostics-stats" aria-live="polite">
<div class="diagnostics-stat"><strong id="diag-memory-weights">—</strong><small>Estimated model weights</small></div>
<div class="diagnostics-stat"><strong id="diag-memory-models">—</strong><small>Observed model allocation</small></div>
<div class="diagnostics-stat"><strong id="diag-memory-vram">—</strong><small>Observed VRAM allocation</small></div>
<div class="diagnostics-stat"><strong id="diag-memory-reconciled">—</strong><small>Reconciled memory estimate</small></div>
</div>
<p class="status" id="diag-memory-sample-time" aria-live="polite">No retained Ollama inference memory sample.</p>
<h3>Generation performance</h3>
<p class="status">Retained completed Ollama generations with provider timing metadata. First-token latency is an estimate of load + prompt evaluation + mean time per output token, not a measured streaming latency; it excludes queue wait and transport. Throughput measures output tokens per second of generation. Missing measurements are unavailable.</p>
<div class="diagnostics-stats" aria-live="polite">
<div class="diagnostics-stat"><strong id="diag-first-token">—</strong><small>Average estimated time to first token</small></div>
<div class="diagnostics-stat"><strong id="diag-throughput">—</strong><small>Average generation throughput</small></div>
</div>
<h3>Request activity</h3>
<div class="diagnostics-stats" aria-live="polite">
<div class="diagnostics-stat"><strong id="diag-pending">—</strong><small>Pending commits</small></div>
<div class="diagnostics-stat"><strong id="diag-generating">—</strong><small>Generating titles</small></div>
<div class="diagnostics-stat"><strong id="diag-blocked">—</strong><small>Blocked</small></div>
<div class="diagnostics-stat"><strong id="diag-retries">—</strong><small>Logged retries</small></div>
<div class="diagnostics-stat"><strong id="diag-duration">—</strong><small>Average generation</small></div>
<div class="diagnostics-stat"><strong id="diag-inference-active">—</strong><small>Active inference leases</small></div>
<div class="diagnostics-stat"><strong id="diag-inference-depth">—</strong><small>Inference queue depth</small></div>
<div class="diagnostics-stat"><strong id="diag-inference-completed">—</strong><small>Inference requests completed</small></div>
<div class="diagnostics-stat"><strong id="diag-inference-failed">—</strong><small>Inference requests failed or cancelled</small></div>
<div class="diagnostics-stat"><strong id="diag-inference-queue">—</strong><small>Average inference queue wait</small></div>
<div class="diagnostics-stat"><strong id="diag-queue-p95">—</strong><small>95th percentile admitted queue wait</small></div>
<div class="diagnostics-stat"><strong id="diag-ollama-load">—</strong><small>Average Ollama model load phase</small></div>
<div class="diagnostics-stat"><strong id="diag-coreml-cold">—</strong><small>Average Core ML cold start</small></div>
</div>
<p class="status">Queue latency measures scheduler wait, not generation. The average includes finished requests that never reached admission; the 95th percentile includes only admitted requests. Ollama reports load duration for both warm and cold requests, so it is a cold-start proxy, not proof of a reload. Core ML measures actual model-cache misses (warm hits report zero). Older backends or requests without timing are unavailable, not zero.</p>
<p class="status" id="diag-load-samples" aria-live="polite"></p>
<h3>Current inference memory budget</h3>
<p class="status">Live scheduler estimates in MiB, not measured model RSS. Remaining headroom subtracts active weighted reservations and the configured system reserve from available memory. Pressure describes this admission budget, not an OS pressure severity or a guarantee that a new request fits. A first request may still run; exclusive operations and other admission limits are independent.</p>
<div class="diagnostics-stats" aria-live="polite">
<div class="diagnostics-stat"><strong id="diag-memory-available">—</strong><small>Available memory</small></div>
<div class="diagnostics-stat"><strong id="diag-memory-reserve">—</strong><small>System reserve</small></div>
<div class="diagnostics-stat"><strong id="diag-memory-active">—</strong><small>Active reservations</small></div>
<div class="diagnostics-stat"><strong id="diag-memory-remaining">—</strong><small>Remaining headroom</small></div>
<div class="diagnostics-stat"><strong id="diag-memory-pressure">Unknown</strong><small>Admission pressure</small></div>
</div>
<p id="diagnostics-status" role="status" aria-live="polite">Loading diagnostics…</p>
<p class="status">Active inference leases and queue depth are live account-wide scheduler snapshots, including metadata requests and exclusive prewarming or unloading. They count admitted work, not confirmed backend execution; a dash means the snapshot is unavailable. Unmanaged inference is not counted.</p>
""" + CONCURRENCY_LIMITS_PANEL + """
<h3>Cancellable inference requests</h3>
<p class="status">Live requests from cancellation-aware extension clients across windows. Cancelling a queued request prevents admission; cancelling an admitted request asks its transport to stop. Its lease remains held until transport cleanup. Blocking Python and Core ML requests are not yet supported. No model or shared service is stopped.</p>
<p id="diagnostics-cancel-status" role="status" aria-live="polite"></p>
<div class="diagnostics-scroll"><table class="diagnostics-table"><thead><tr><th>Request</th><th>Feature</th><th>Operation</th><th>Priority</th><th>State</th><th>Action</th></tr></thead><tbody id="diagnostics-inference-controls"></tbody></table></div>
<h3>Currently resident models</h3>
<p class="status">Live local Ollama runners and Core ML runners observed by this launcher's inference manager. Unavailable is not the same as empty. Model names are displayed locally and omitted from report exports.</p>
<div class="diagnostics-scroll"><table class="diagnostics-table"><thead><tr><th>Backend</th><th>Resident model</th></tr></thead><tbody id="diagnostics-resident-models"></tbody></table></div>
<h3>Queued commits — all repositories</h3>
<div class="diagnostics-scroll"><table class="diagnostics-table"><thead><tr><th>Repository</th><th>Branch</th><th>Phase / issue</th><th>Job ID</th><th>Commit</th></tr></thead><tbody id="diagnostics-jobs"></tbody></table></div>
<h3>Model runner sharing</h3>
<p class="status">Last observed local Ollama runners and features with matching completed requests in the past 30 minutes. This is recent usage evidence, not proof of simultaneous use or current residency. Unmatched requests, unknown runner configurations, and process-local Core ML runners cannot be attributed here.</p>
<p id="diagnostics-runner-observation" class="status"></p>
<div class="diagnostics-scroll"><table class="diagnostics-table"><thead><tr><th>Model</th><th>Context length</th><th>Observed runner ID</th><th>Recent features</th></tr></thead><tbody id="diagnostics-runners"></tbody></table></div>
<h3>Recent diagnostic events</h3>
<p class="status">Historical inference counts and averages use only retained logs (up to four commit log files and two inference log files). Model load and eviction events for Ollama are changes between known running inventories, not proof of their cause. A reuse candidate is a fresh scheduler hint, not a confirmed cache hit; Core ML reports cache hits directly. Inference diagnostics report request lifecycle, not model answer quality; a queued or admitted request without a finish can indicate an interrupted process or a dropped/rotated record. New successful AI generations show their final title only when Explain AI commit title choices is enabled; earlier events cannot be reconstructed.</p>
<div class="diagnostics-scroll"><table class="diagnostics-table"><thead><tr><th>Time</th><th>Repository</th><th>Job ID</th><th>Commit</th><th>Event</th><th>Final title</th><th>Duration</th><th>Details</th></tr></thead><tbody id="diagnostics-events"></tbody></table></div>
</div>
"""

DIAGNOSTICS_SCRIPT = """
const diagnosticsRoot = document.getElementById('diagnostics-dashboard');
if (diagnosticsRoot) {
  let diagnosticsReport = null;
  let loadingDiagnostics = false;
  const diagStatus = document.getElementById('diagnostics-status');
  const jobRows = document.getElementById('diagnostics-jobs');
  const eventRows = document.getElementById('diagnostics-events');
  const exportButton = document.getElementById('diagnostics-export');
  const relativeTimes = document.getElementById('diagnostics-relative-times');
  const relativeFormatter = new Intl.RelativeTimeFormat(undefined, {numeric: 'auto'});
  function relativeTime(timestamp, now = Date.now()) {
    const diff = (new Date(timestamp).getTime() - now) / 1000;
    if (!Number.isFinite(diff)) return timestamp;
    const abs = Math.abs(diff);
    if (abs < 45) return 'now';
    const [unit, seconds] = abs < 2700 ? ['minute', 60]
      : abs < 79200 ? ['hour', 3600]
      : abs < 2160000 ? ['day', 86400]
      : abs < 27648000 ? ['month', 2592000]
      : ['year', 31536000];
    return relativeFormatter.format(Math.round(diff / seconds), unit);
  }
  function formatLoadNs(value) {
    if (!Number.isSafeInteger(value) || value < 0) return '—';
    if (value > 0 && value < 1000000) return '<1 ms';
    return value < 1000000000 ? Math.round(value / 1000000) + ' ms'
      : (value / 1000000000).toFixed(2) + 's';
  }
  function formatInferenceMemory(value) {
    if (!Number.isSafeInteger(value) || value < 0) return 'Unavailable';
    if (value > 0 && value < 104857.6) return '<0.1 MiB';
    return (value / 1048576).toFixed(1) + ' MiB';
  }
  function renderInferenceMemory(sample) {
    for (const [id, key] of [
      ['diag-memory-weights', 'ollama_weight_estimate_bytes'],
      ['diag-memory-models', 'ollama_model_bytes'],
      ['diag-memory-vram', 'ollama_vram_bytes'],
      ['diag-memory-reconciled', 'ollama_reconciled_bytes']
    ]) document.getElementById(id).textContent = formatInferenceMemory(sample?.[key]);
    document.getElementById('diag-memory-sample-time').textContent = sample?.timestamp
      ? 'Last retained sample: ' + new Date(sample.timestamp).toLocaleString()
      : 'No retained Ollama inference memory sample.';
  }
  const cell = (row, value) => {
    const td = document.createElement('td');
    td.textContent = String(value);
    row.appendChild(td);
    return td;
  };
  const placeholder = (parent, columns, message) => {
    const row = document.createElement('tr');
    cell(row, message).colSpan = columns;
    parent.appendChild(row);
  };
  function renderResidentModels(inventory) {
    const rows = document.getElementById('diagnostics-resident-models');
    rows.replaceChildren();
    for (const backend of ['Ollama', 'Core ML']) {
      const models = inventory?.[backend];
      const names = Array.isArray(models)
        ? (models.length ? models : ['No resident models']) : ['Unavailable'];
      for (const name of names) {
        const row = document.createElement('tr');
        cell(row, backend);
        cell(row, name);
        rows.appendChild(row);
      }
    }
  }
  const pendingCancellations = new Set();
  function renderCancellationRows(requests) {
    const rows = document.getElementById('diagnostics-inference-controls');
    if (!rows) return;
    rows.replaceChildren();
    if (!requests.length) placeholder(rows, 6, 'No cancellable inference requests.');
    for (const request of requests) {
      const row = document.createElement('tr');
      const id = cell(row, request.requestId.slice(0, 8));
      id.title = request.requestId;
      cell(row, request.source);
      cell(row, request.operation);
      cell(row, request.priority);
      cell(row, request.cancelRequested ? 'Cancellation requested' : request.state);
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Cancel request';
      button.setAttribute('aria-label', 'Cancel inference request ' + request.requestId.slice(0, 8));
      button.disabled = request.cancelRequested || pendingCancellations.has(request.requestId);
      button.addEventListener('click', async () => {
        if (pendingCancellations.has(request.requestId)) return;
        pendingCancellations.add(request.requestId);
        button.disabled = true;
        const status = document.getElementById('diagnostics-cancel-status');
        try {
          const response = await fetch('/diagnostics/cancel-inference' + location.search, {
            method: 'POST', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({requestId: request.requestId})
          });
          if (response.status === 409) {
            status.textContent = 'Request is no longer cancellable. Refreshing live activity.';
          } else if (!response.ok) {
            throw new Error('Cancellation request failed (' + response.status + ').');
          } else {
            request.cancelRequested = true;
            status.textContent = 'Cancellation requested; waiting for the client to finish.';
          }
        } catch (error) {
          status.textContent = error.message;
        } finally {
          pendingCancellations.delete(request.requestId);
          button.disabled = request.cancelRequested;
          void refreshDiagnostics();
        }
      });
      cell(row, '').appendChild(button);
      rows.appendChild(row);
    }
  }
  function renderRunnerRows(sharing) {
    const rows = document.getElementById('diagnostics-runners');
    const observation = document.getElementById('diagnostics-runner-observation');
    rows.replaceChildren();
    observation.textContent = sharing?.observedAt
      ? 'Last observed: ' + new Date(sharing.observedAt).toLocaleString()
      : 'Runner inventory unavailable.';
    if (!sharing?.runners) {
      placeholder(rows, 4, 'Runner sharing unknown.');
      return;
    }
    if (!sharing.runners.length) placeholder(rows, 4, 'No runners in the last observation.');
    const labels = {commit: 'Commit titles', inkwell: 'Inkwell', privacy: 'Privacy',
      search: 'Workspace search', review: 'Review', settings: 'Settings', picker: 'Model picker'};
    for (const runner of sharing.runners) {
      const row = document.createElement('tr');
      cell(row, runner.name);
      cell(row, runner.contextLength ?? 'Unknown');
      const id = cell(row, runner.runnerId.slice(0, 12));
      id.title = runner.runnerId;
      cell(row, runner.features.length ? runner.features.map(feature => labels[feature] || feature).join(', ')
        : 'No matching recent requests');
      rows.appendChild(row);
    }
  }
  function renderEventRows() {
    eventRows.replaceChildren();
    if (!diagnosticsReport || !diagnosticsReport.events.length) {
      placeholder(eventRows, 8, 'No recorded diagnostic events.');
      return;
    }
    for (const event of diagnosticsReport.events) {
      const row = document.createElement('tr');
      const date = new Date(event.timestamp);
      const valid = !Number.isNaN(date.getTime());
      const time = cell(row, relativeTimes.checked ? relativeTime(event.timestamp)
        : (valid ? date.toLocaleString() : event.timestamp));
      time.className = 'diagnostics-event-time';
      time.title = valid ? date.toLocaleString() : event.timestamp;
      cell(row, event.repository || '—');
      const id = cell(row, event.job_id || '—');
      id.className = 'diagnostics-job-id';
      const commit = cell(row, event.commit_sha ? event.commit_sha.slice(0, 8) : '—');
      commit.className = 'diagnostics-job-id';
      commit.title = event.commit_sha || '';
      cell(row, (event.component || 'Sweetiebot') + ' · ' + event.event);
      const titleCell = cell(row, event.title || '—');
        if (event.title && (event.explanation || event.rule)) {
          const details = document.createElement('details');
          details.className = 'diagnostics-explanation';
          const summary = document.createElement('summary');
          summary.textContent = 'Why this title?';
          details.appendChild(summary);
          if (event.explanation) {
            const note = document.createElement('p');
            note.textContent = 'AI explanation: ' + event.explanation;
            details.appendChild(note);
          }
          const facts = [];
          if (event.rule === 'priority') facts.push('Emoji: configured priority rule');
          if (event.rule === 'change_type') facts.push('Emoji: change-type selection');
          if (Number.isInteger(event.attempts)) facts.push(event.attempts + ' generation attempt(s)');
          if (facts.length) {
            const ruleNote = document.createElement('p');
            ruleNote.textContent = facts.join(' · ');
            details.appendChild(ruleNote);
          }
          titleCell.appendChild(details);
        }
        if (event.context_source === 'staged-only' || event.context_source === 'reviewed-codex-excerpt') {
          const contextDetails = document.createElement('details');
          const summary = document.createElement('summary');
          summary.textContent = event.context_source === 'staged-only' ? 'Staged changes only' : 'Reviewed Codex excerpt';
          contextDetails.appendChild(summary);
          const metrics = document.createElement('p');
          metrics.textContent = [
            'Codex context capacity: not measured in commit generation',
            'Ollama effective num_ctx: ' + (event.ollama_num_ctx ?? 'Unavailable'),
            'Input budget: ' + (event.input_budget_tokens ?? 'Unavailable') + ' tokens',
            'Estimated prompt usage: ' + (event.estimated_input_tokens ?? 'Unavailable') + ' tokens',
            'Transcript included: ' + (event.context_bytes ? 'yes (' + event.context_bytes + ' bytes)' : 'no'),
            ...(Number.isSafeInteger(event.context_age_ms) ? [
              'Excerpt age: ' + event.context_age_ms + ' ms',
              'Redactions: ' + (event.context_redactions ?? 'Unavailable'),
              'Excerpt truncated: ' + (event.context_truncated === 1 ? 'yes' : 'no')] : [])
          ].join(' · ');
          contextDetails.appendChild(metrics);
          titleCell.appendChild(contextDetails);
        }
        cell(row, Number.isFinite(event.duration_ms) ? (event.duration_ms / 1000).toFixed(1) + 's' : '—');
        cell(row, [
          event.outcome, event.reason, event.error_type, event.model,
          event.attempt && ('attempt ' + event.attempt + (event.attempts ? '/' + event.attempts : '')),
          event.http_status && ('HTTP ' + event.http_status),
          event.source, event.operation, event.priority,
          event.request_id && ('request ' + event.request_id.slice(0, 8)),
          Number.isFinite(event.queue_ms) && ('queue ' + event.queue_ms + 'ms'),
          Number.isSafeInteger(event.first_token_estimate_ms) && ('estimated first token ' + event.first_token_estimate_ms + 'ms'),
          Number.isSafeInteger(event.generation_millitokens_per_second) && ('generation ' + (event.generation_millitokens_per_second / 1000).toFixed(1) + ' tok/s'),

          Number.isSafeInteger(event.ollama_load_ns) && ('Ollama load ' + formatLoadNs(event.ollama_load_ns)),
          Number.isSafeInteger(event.coreml_load_ns) && (event.coreml_load_ns === 0
            ? 'Core ML warm cache hit' : 'Core ML cold start ' + formatLoadNs(event.coreml_load_ns)),
          Number.isFinite(event.reserve_mib) && ('reserved ' + event.reserve_mib + ' MiB'),
          Number.isFinite(event.available_mib) && ('available ' + event.available_mib + ' MiB'),
          Number.isFinite(event.active_count) && ('active at admission ' + event.active_count),
          Number.isSafeInteger(event.model_count) && ('models / runners ' + event.model_count),
          Number.isSafeInteger(event.ollama_weight_estimate_bytes) && ('estimated weights ' + formatInferenceMemory(event.ollama_weight_estimate_bytes)),
          Number.isSafeInteger(event.ollama_model_bytes) && ('observed model allocation ' + formatInferenceMemory(event.ollama_model_bytes)),
          Number.isSafeInteger(event.ollama_vram_bytes) && ('observed VRAM ' + formatInferenceMemory(event.ollama_vram_bytes)),
          Number.isSafeInteger(event.ollama_reconciled_bytes) && ('reconciled estimate ' + formatInferenceMemory(event.ollama_reconciled_bytes))
        ].filter(Boolean).join(' · ') || '—');
        eventRows.appendChild(row);
    }
  }
  relativeTimes.addEventListener('change', renderEventRows);
  function formatConcurrencyLimits(limits) {
    if (!limits) return 'Concurrency limits unavailable.';
    const lines = [
      'Global: ' + limits.global + ' active requests',
      'Noninteractive: ' + limits.noninteractive + ' active requests',
      'Ollama per-model default: ' + limits.ollamaDefault,
      'Managed Ollama parallelism: ' + (limits.ollamaParallelism ?? 'unknown'),
      'Core ML (shared worker): ' + limits.coreml
    ];
    const models = Object.entries(limits.models);
    if (!models.length) lines.push('No per-model overrides.');
    for (const [name, limit] of models) lines.push(name + ': ' + limit);
    return lines.join('\\n');
  }
  function renderConcurrencyLimits(limits) {
    const display = formatConcurrencyLimits(limits);
    for (const element of document.querySelectorAll('[data-inference-limits]')) {
      element.textContent = display;
    }
  }
  function renderMemoryBudget(budget) {
    const mib = value => Number.isFinite(value) ? value.toLocaleString() + ' MiB' : 'Unknown';
    const pressure = {
      'within-budget': 'Within budget',
      'reserve-pressure': 'Reserve pressure',
      'capacity-shortfall': 'Capacity shortfall'
    }[budget?.pressure] || 'Unknown';
    for (const [id, value] of [
      ['diag-memory-available', mib(budget?.availableMiB)],
      ['diag-memory-reserve', mib(budget?.systemReserveMiB)],
      ['diag-memory-active', mib(budget?.activeReservationsMiB)],
      ['diag-memory-remaining', mib(budget?.remainingMiB)],
      ['diag-memory-pressure', pressure]
    ]) document.getElementById(id).textContent = value;
  }
  async function refreshDiagnostics() {
    if (loadingDiagnostics) return;
    loadingDiagnostics = true;
    try {
      const response = await fetch('/diagnostics' + location.search, {cache: 'no-store'});
      if (!response.ok) throw new Error('Local diagnostics request failed (' + response.status + ').');
      diagnosticsReport = await response.json();
      const summary = diagnosticsReport.summary;
      renderMemoryBudget(diagnosticsReport.memoryBudget);
      renderConcurrencyLimits(diagnosticsReport.concurrencyLimits);
      renderCancellationRows(diagnosticsReport.cancellableInference || []);
      for (const [id, value] of [
        ['diag-pending', summary.pending],
        ['diag-generating', summary.generating],
        ['diag-blocked', summary.blocked],
        ['diag-retries', summary.retries],
        ['diag-duration', summary.averageGenerationMs === null ? '—' : (summary.averageGenerationMs / 1000).toFixed(1) + 's'],
        ['diag-first-token', Number.isFinite(summary.averageFirstTokenEstimateMs) ? (summary.averageFirstTokenEstimateMs / 1000).toFixed(2) + 's' : '—'],
        ['diag-throughput', Number.isFinite(summary.averageGenerationMillitokensPerSecond) ? (summary.averageGenerationMillitokensPerSecond / 1000).toFixed(1) + ' tok/s' : '—'],
        ['diag-inference-completed', summary.inferenceCompleted ?? '—'],
        ['diag-inference-active', summary.inferenceActive ?? '—'],
        ['diag-inference-depth', summary.inferenceQueueDepth ?? '—'],
        ['diag-inference-failed', summary.inferenceFailed ?? '—'],
        ['diag-inference-queue', Number.isFinite(summary.averageInferenceQueueMs) ? (summary.averageInferenceQueueMs / 1000).toFixed(2) + 's' : '—'],
        ['diag-queue-p95', Number.isFinite(summary.p95AdmittedQueueMs) ? (summary.p95AdmittedQueueMs / 1000).toFixed(2) + 's' : '—'],
        ['diag-ollama-load', formatLoadNs(summary.averageOllamaLoadNs)],
        ['diag-coreml-cold', formatLoadNs(summary.averageCoremlColdStartNs)]
      ]) document.getElementById(id).textContent = String(value);
      document.getElementById('diag-load-samples').textContent =
        (summary.ollamaLoadSamples ?? 0) + ' Ollama load samples · ' +
        (summary.coremlColdStartSamples ?? 0) + ' Core ML cold-start samples';
      renderInferenceMemory(summary.inferenceMemorySample);
      jobRows.replaceChildren();
      if (!diagnosticsReport.jobs.length) placeholder(jobRows, 5, 'No pending background commits.');
      for (const job of diagnosticsReport.jobs) {
        const row = document.createElement('tr');
        cell(row, job.repository);
        cell(row, job.branch);
        const phase = cell(row, job.phase);
        phase.className = 'diagnostics-phase';
        phase.dataset.phase = job.phase;
        if (job.error) {
          const error = document.createElement('span');
          error.className = 'diagnostics-error';
          error.textContent = job.error;
          phase.appendChild(error);
        }
        const id = cell(row, job.id);
        id.className = 'diagnostics-job-id';
        const commit = cell(row, job.commit ? job.commit.slice(0, 8) : '—');
        commit.title = job.commit || '';
        commit.className = 'diagnostics-job-id';
        jobRows.appendChild(row);
      }
      renderResidentModels(diagnosticsReport.residentModels);
      renderRunnerRows(diagnosticsReport.runnerSharing);
      renderEventRows();
      exportButton.disabled = false;
      diagStatus.textContent = 'Updated ' + new Date().toLocaleTimeString()
        + ' · ' + summary.eventsRetained + ' retained events · '
        + summary.generated + ' timed titles · ' + summary.fallbacks + ' fallbacks';
    } catch (error) {
      document.getElementById('diag-inference-active').textContent = '—';
      document.getElementById('diag-inference-depth').textContent = '—';
      renderInferenceMemory(null);
      renderMemoryBudget(null);
      renderResidentModels(null);
      renderRunnerRows(null);
      renderConcurrencyLimits(null);
      renderCancellationRows([]);
      diagStatus.textContent = 'Diagnostics unavailable: ' + error.message;
    } finally {
      loadingDiagnostics = false;
    }
  }
  document.getElementById('diagnostics-refresh').addEventListener('click', refreshDiagnostics);
  exportButton.addEventListener('click', () => {
    if (!diagnosticsReport) return;
    const {residentModels, ...exportedReport} = diagnosticsReport;
    const url = URL.createObjectURL(new Blob([JSON.stringify(exportedReport, null, 2)], {type: 'application/json'}));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'sweetiebot-diagnostics.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  const panel = diagnosticsRoot.closest('.settings-panel');
  document.querySelector('[aria-controls="' + panel.id + '"]')?.addEventListener('click', refreshDiagnostics);
  const limitsPanel = Array.from(document.querySelectorAll('[data-inference-limits]'))
    .map(element => element.closest('.settings-panel')).find(element => element && element !== panel);
  if (limitsPanel) {
    document.querySelector('[aria-controls="' + limitsPanel.id + '"]')?.addEventListener('click', refreshDiagnostics);
  }
  setInterval(() => {
    if ((!panel.hidden || (limitsPanel && !limitsPanel.hidden)) &&
        document.getElementById('diagnostics-auto-refresh').checked) void refreshDiagnostics();
  }, 10000);
  void refreshDiagnostics();
}
"""
