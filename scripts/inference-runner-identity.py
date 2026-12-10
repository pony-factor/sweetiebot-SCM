"""Build a runner key without retaining inference-request contents."""

import json
from collections.abc import Mapping


# Ollama's load-time options, not its sampling or output controls. Effective
# backend configuration (including defaults) must be supplied by the caller.
OLLAMA_RUNNER_OPTIONS = frozenset({
    "num_ctx", "num_batch", "num_gpu", "main_gpu", "num_thread", "numa",
    "low_vram", "use_mmap", "use_mlock", "vocab_only",
})


def request_runner_options(backend, payload):
    """Project only request options that can affect runner compatibility."""
    if backend not in ("ollama", "coreml"):
        raise ValueError("runner identity requires a resolved backend")
    if not isinstance(payload, Mapping):
        raise TypeError("expected an inference payload mapping")
    options = payload.get("options", {})
    if not isinstance(options, Mapping):
        raise TypeError("expected an inference options mapping")
    if backend == "coreml":
        # The current bridge configures its runtime independently of requests.
        return {}
    return {key: options[key] for key in OLLAMA_RUNNER_OPTIONS if key in options}


def runner_identity(backend, model_digest, runner_configuration, payload):
    """Return a hashable key from a resolved artifact and load configuration.

    runner_configuration is trusted backend configuration, not an arbitrary
    request dictionary. It contains the effective defaults and other backend
    settings that affect loading. Request-level load options override defaults.
    """
    if not isinstance(model_digest, str) or not model_digest.strip():
        raise ValueError("runner identity requires a resolved model digest")
    if not isinstance(runner_configuration, Mapping):
        raise TypeError("expected a runner configuration mapping")
    configuration = dict(runner_configuration)
    configuration.update(request_runner_options(backend, payload))
    return (backend, model_digest, json.dumps(configuration, sort_keys=True,
                                              separators=(",", ":"), allow_nan=False))
