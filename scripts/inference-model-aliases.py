"""Resolve local model aliases using authoritative backend artifact metadata."""
from __future__ import annotations

import re

_DIGEST = re.compile(r"(?:sha256:)?([0-9a-fA-F]{64})", re.ASCII)
_OLLAMA_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._/-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)?", re.ASCII)


def ollama_name(value):
    """Normalize only Ollama's implicit latest tag; never guess alias names."""
    if not isinstance(value, str) or not _OLLAMA_NAME.fullmatch(value):
        return None
    if ":" not in value:
        return value + ":latest"
    tag = value.rsplit(":", 1)[1].lower()
    if tag in ("cloud", "local") or tag.endswith("-cloud"):
        return None
    return value


def ollama_alias_index(inventory):
    """Index one fresh /api/tags response; conflicting rows fail closed.

    A full manifest digest identifies the model artifact, not merely its
    weights or family. Do not infer identity from size, name, or quantization.
    """
    if not isinstance(inventory, dict) or not isinstance(inventory.get("models"), list):
        return {}
    index = {}
    for row in inventory["models"]:
        if not isinstance(row, dict):
            continue
        names = {name for key in ("name", "model") if (name := ollama_name(row.get(key))) is not None}
        digest = row.get("digest")
        match = _DIGEST.fullmatch(digest) if isinstance(digest, str) else None
        identity = None
        if (len(names) == 1 and match and not row.get("remote_host")
                and not row.get("remote_model")
                and all(row.get(key) is None or ollama_name(row[key]) is not None for key in ("name", "model"))):
            identity = "sha256:" + match.group(1).lower()
        for name in names:
            if name in index and index[name] != identity:
                index[name] = None
            else:
                index[name] = identity
    return {name: digest for name, digest in index.items() if digest is not None}


def resolve_model_artifact(backend, model, inventory):
    """Return (backend, digest) or None when artifact identity is unverified.

    The caller must scope inventory to its backend instance and compare runner
    configuration separately. Rebuild from current metadata after tag changes;
    never cache identities solely by mutable model names. Core ML currently
    exposes registered names without immutable artifact digests.
    """
    if backend != "ollama":
        return None
    digest = ollama_alias_index(inventory).get(ollama_name(model))
    return (backend, digest) if digest is not None else None
