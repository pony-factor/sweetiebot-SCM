# Model residency registry

The manager owns one in-memory `ModelResidencyRegistry` (the shared Python
instance is `REGISTRY` in [model-residency.py](../scripts/model-residency.py)).
It distinguishes installed model names from observed running models and
does not infer residency from a request, an installation, or a keep-alive
setting.

Call `refresh_shared_ollama()` to observe the existing local server's
`/api/ps` inventory. Each successful response replaces that backend's
inventory, including an empty response. Invalid responses and transport
failures invalidate the observation; observations older than ten seconds
are unknown. Concurrent refreshes cannot overwrite a newer observation.
Records preserve the reported model name, digest, context length, memory
sizes, and expiration when available. An exact tag is not treated as a
different model's alias without identity evidence.

The Core ML bridge reports successful generation for each loaded model
under a unique worker identity. Worker exit or failure removes its records;
snapshots also discard records for independently exited processes. Models
from different backends and bridge processes remain distinct. The registry
does not start, pin, unload, or evict models or change admission policy.

`snapshot()` returns an immutable tuple of records and a separate known
flag for Ollama. An unknown inventory is not an observed empty inventory.
No prompts, responses, or model registry data are persisted or logged.
The registry is designed to live in the account-wide manager when that
process is introduced; current Core ML callers still own their own
process-local bridge and registry instance. This change does not migrate
clients to IPC or claim account-wide Core ML observation before that
migration. Tests use synthetic inventories and a fake bridge; no model
downloads are necessary.
