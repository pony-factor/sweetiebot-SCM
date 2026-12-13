"""Manager-owned observations of resident inference models, not installed tags."""
from __future__ import annotations

from dataclasses import dataclass
import json
import re
import threading
import time
from typing import Callable


@dataclass(frozen=True)
class ResidentModel:
    backend: str
    runner: str
    model: str
    digest: str | None = None
    size: int | None = None
    size_vram: int | None = None
    context_length: int | None = None
    expires_at: str | None = None


def _name(value):
    if not isinstance(value, str) or not value.strip():
        raise ValueError("Invalid resident model identity")
    return value


def _number(value):
    if value is not None and (type(value) is not int or value < 0):
        raise ValueError("Invalid resident model size or context")
    return value


def _ollama_models(payload):
    if not isinstance(payload, dict) or not isinstance(payload.get("models"), list):
        raise ValueError("Invalid Ollama running-model inventory")
    records = {}
    for item in payload["models"]:
        if not isinstance(item, dict):
            raise ValueError("Invalid Ollama running-model entry")
        name = _name(item.get("name") or item.get("model"))
        digest = _name(item["digest"]) if item.get("digest") is not None else None
        record = ResidentModel(
            "ollama", "shared", name, digest, _number(item.get("size")),
            _number(item.get("size_vram")), _number(item.get("context_length")),
            _name(item["expires_at"]) if item.get("expires_at") is not None else None,
        )
        key = (name, digest, record.context_length)
        if key in records and records[key] != record:
            raise ValueError("Conflicting Ollama running-model entries")
        records[key] = record
    return tuple(records.values())


def _weight_digest(value):
    if not isinstance(value, str) or not re.fullmatch(r"(?:sha256:)?[0-9a-fA-F]{64}", value):
        return None
    return value.removeprefix("sha256:").lower()


def estimate_ollama_weight_bytes(inventory, model, *, digest=None):
    """Estimate local weights from /api/tags sizes, not /api/ps allocations.

    A supplied digest takes precedence over names (including retagged names).
    Without a digest, only an exact installed tag can estimate a future load.
    Return None when metadata is missing, contradictory, remote, or invalid.
    """
    if not isinstance(model, str) or not model.strip():
        return None
    if digest is not None and _weight_digest(digest) is None:
        return None
    if not isinstance(inventory, dict) or not isinstance(inventory.get("models"), list):
        return None
    expected = _weight_digest(digest)
    matches = set()
    for item in inventory["models"]:
        if not isinstance(item, dict):
            return None
        name = item.get("name") or item.get("model")
        identity = _weight_digest(item.get("digest"))
        if (identity != expected if expected is not None else name != model):
            continue
        if item.get("remote_host") or item.get("remote_model"):
            continue
        size = item.get("size")
        if identity is None or type(size) is not int or not 0 < size <= 2**53 - 1:
            return None
        matches.add((identity, size))
    return next(iter(matches))[1] if len(matches) == 1 else None


def reconcile_ollama_memory_bytes(models, installed_inventory):
    """Reconcile local resident runner estimates with reported allocations.

    Use the larger value per runner, not the larger aggregate, so an
    underestimate for one runner cannot cancel an overestimate for another.
    Either source can provide a fallback; missing both makes the total unknown.
    The result is a conservative accounting estimate, not measured RSS.
    """
    if models is None:
        return {"ollama_weight_estimate_bytes": None, "ollama_reconciled_bytes": None}
    estimated = reconciled = 0
    for model in models:
        digest = _weight_digest(model.get("digest"))
        estimate = (estimate_ollama_weight_bytes(installed_inventory, model.get("name"),
                                                 digest=digest)
                    if digest is not None else None)
        observed = model.get("size")
        if type(observed) is not int or not 0 < observed <= 2**53 - 1:
            observed = None
        if estimated is not None:
            estimated = estimated + estimate if estimate is not None else None
        candidates = [value for value in (estimate, observed) if value is not None]
        if reconciled is not None:
            reconciled = reconciled + max(candidates) if candidates else None
    return {
        "ollama_weight_estimate_bytes": estimated if estimated is not None and estimated <= 2**53 - 1 else None,
        "ollama_reconciled_bytes": reconciled if reconciled is not None and reconciled <= 2**53 - 1 else None,
    }


class ModelResidencyRegistry:
    """One instance per inference manager; never persist or infer residency.

    Ollama observations replace the entire shared-server inventory. Core ML
    observations belong to individual live bridge processes, not model names.
    """

    def __init__(self, *, clock=time.monotonic, max_age=10):
        if max_age <= 0:
            raise ValueError("Residency observation lifetime must be positive")
        self._clock = clock
        self._max_age = max_age
        self._lock = threading.RLock()
        self._ollama = ()
        self._observed = None
        self._generation = 0
        self._coreml = {}

    def refresh_ollama(self, fetch_running: Callable[[], dict]):
        """Refresh using /api/ps, never /api/tags; failure makes state unknown.

        Overlapping polls cannot overwrite the result of a newer poll.
        """
        with self._lock:
            self._generation += 1
            generation = self._generation
            started = self._clock()
        try:
            records = _ollama_models(fetch_running())
        except Exception:
            with self._lock:
                if generation == self._generation:
                    self._ollama = ()
                    self._observed = None
            raise
        with self._lock:
            if generation == self._generation:
                self._ollama = records
                self._observed = started

    def refresh_shared_ollama(self, timeout=3):
        """Poll the existing local-only Ollama transport on port 11434."""
        from ollama_concurrency import OPENER, URL

        def fetch_running():
            with OPENER.open(URL + "/api/ps", timeout=timeout) as response:
                return json.load(response)

        self.refresh_ollama(fetch_running)

    def coreml_loaded(self, runner, model, alive: Callable[[], bool]):
        """Record a successful load/generation on a unique live worker."""
        runner, model = _name(runner), _name(model)
        with self._lock:
            self._coreml.setdefault(runner, {})[model] = alive

    def coreml_exited(self, runner):
        with self._lock:
            self._coreml.pop(runner, None)

    def snapshot(self):
        """Return immutable records and whether Ollama's inventory is known."""
        with self._lock:
            known = (self._observed is not None and
                     self._clock() - self._observed <= self._max_age)
            records = list(self._ollama if known else ())
            for runner, models in list(self._coreml.items()):
                for model, alive in list(models.items()):
                    if alive():
                        records.append(ResidentModel("coreml", runner, model))
                    else:
                        del models[model]
                if not models:
                    del self._coreml[runner]
            return known, tuple(records)


    def resident_weight_bytes(self, installed_inventory):
        """Estimate total resident weights, or None if any runner is unknown.

        Installed tags never establish residency. Count distinct observed
        runners independently; sharing physical pages is not assumed.
        """
        known, records = self.snapshot()
        if not known:
            return None
        total = 0
        for record in records:
            # Core ML has no equivalent installed-weight metadata here.
            if record.backend != "ollama" or _weight_digest(record.digest) is None:
                return None
            size = estimate_ollama_weight_bytes(installed_inventory, record.model,
                                                digest=record.digest)
            if size is None:
                return None
            total += size
        return total

    def shared_resident_weight_bytes(self, timeout=3):
        """Estimate against a fresh installed inventory using the local transport."""
        from ollama_concurrency import OPENER, URL

        try:
            with OPENER.open(URL + "/api/tags", timeout=timeout) as response:
                installed = json.load(response)
        except (OSError, ValueError, TypeError):
            return None
        return self.resident_weight_bytes(installed)


REGISTRY = ModelResidencyRegistry()
