"""Manager-owned observations of resident inference models, not installed tags."""
from __future__ import annotations

from dataclasses import dataclass
import json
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


REGISTRY = ModelResidencyRegistry()
