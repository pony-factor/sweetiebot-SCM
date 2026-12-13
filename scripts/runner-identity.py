"""Compatibility keys for resolved local inference runners."""

import json
import math
import re
from typing import NamedTuple


BACKENDS = frozenset({"ollama", "coreml"})
DIGEST = re.compile(r"(?:sha256:)?([0-9a-f]{64})", re.IGNORECASE | re.ASCII)


class RunnerIdentity(NamedTuple):
    backend: str
    model_digest: str
    configuration: str


def _validate_configuration(value):
    """Accept only JSON data, without coercing keys or non-JSON values."""
    if value is None or type(value) in (str, bool, int):
        return
    if type(value) is float and math.isfinite(value):
        return
    if type(value) is list:
        for item in value:
            _validate_configuration(item)
        return
    if type(value) is dict and all(type(key) is str for key in value):
        for item in value.values():
            _validate_configuration(item)
        return
    raise ValueError("Runner configuration must contain only finite JSON values")


def runner_identity(backend, model_digest, configuration):
    """Return a hashable key for a resolved artifact and effective load settings.

    The backend must already be selected, the digest must come from the
    artifact, and configuration must contain effective runner settings (including
    backend instance and resolved defaults where relevant), not request data.
    Missing or unverified metadata must never be replaced with a model name.
    """
    if not isinstance(backend, str) or backend not in BACKENDS:
        raise ValueError("Runner backend must be resolved")
    match = DIGEST.fullmatch(model_digest) if isinstance(model_digest, str) else None
    if match is None:
        raise ValueError("Runner model digest must be a SHA-256 artifact digest")
    if type(configuration) is not dict:
        raise ValueError("Runner configuration must be an object")
    _validate_configuration(configuration)
    return RunnerIdentity(
        backend,
        "sha256:" + match.group(1).lower(),
        json.dumps(configuration, sort_keys=True, separators=(",", ":"), allow_nan=False),
    )
