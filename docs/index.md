# Sweetiebot documentation

The [root README](../README.md) provides a short overview. These guides document the current source tree, its user-visible workflows, limits, and safe recovery. Documentation filenames use **lowercase kebab-case** and related guides live in topic folders without redundant filename prefixes.

| Guide | Coverage |
| --- | --- |
| [Functionality audit](development/functionality-audit.md) | Evidence for implemented features, regressions, limitations, manual test plan |
| [Local inference inventory](inference/inventory.md) | Pre-migration consumers, endpoints, backends, and model settings |
| [Shared inference scheduler audit](inference/scheduler-audit.md) | Managed feature admission paths, control-plane exceptions, and CI enforcement |
| [Shared inference architecture](inference/architecture.md) | Current manager, scheduler, transports, backends, security, and request/model lifecycles |
| [Inference architecture comparison](inference/architecture-comparison.md) | Compare the legacy dual-server topology with unified inference on Apple Silicon |
| [Installation and repair](installation-and-repair.md) | macOS requirements, installer, update/repair, Workspace Trust |
| [Settings reference](settings-reference.md) | Magic Settings, persistence and important defaults |
| [Commits and spellchecking](scm/commits-and-spellcheck.md) | AI messages, co-authors, durable background jobs, spellcheck paths |
| [Branches and worktrees](scm/branches-and-worktrees.md) | Branch picker, linked worktrees, stacks, sync and cleanup |
| [Pull requests and merges](github/pull-requests-and-merges.md) | Kefania, Lindsey, guarded PR publication and merges |
| [Workspace Search / EFS](workspace-search.md) | Exact/semantic/hybrid indexing, limits and privacy |
| [Codex and interface](codex/interface.md) | Composer, Integrated Browser and workbench customizations |
| [Troubleshooting](troubleshooting.md) | Diagnostics and non-destructive first steps |
| [Shared inference migration and recovery](inference/migration.md) | Consumer migration, manager recovery, and inference troubleshooting |
| [Development and testing](development/testing.md) | Source map, CI inventory and documentation standards |
| [Adding inference consumers](inference/adding-consumers.md) | Developer workflow, supported clients, request limits, validation, privacy, and CI |

Additional inference references: [request schema](inference/request-schema.md), [runner identity](inference/runner-identity.md), [throughput benchmark](inference/throughput-benchmark.md), and [local IPC](inference/ipc.md). See also [experimental Codex integrations](codex/experimental-integrations.md).

Specialized guides: [AI review thread replies](github/ai-review-reply.md), [distinct GitHub App identities](github/distinct-apps.md), and [model residency and memory budgeting](inference/model-residency.md).

**Status:** Documentation describes features present in the audited revision, not unmerged proposals. Some functionality is opt-in or depends on Ollama, `gh`, separate local runners, GitHub permissions, supported VS Code/Codex patch anchors or macOS integration. A source file or test file is not proof of a passing live execution. Prefer current Magic Settings for effective configuration.

## Proposals

- [Multi-agent coding interface](multi-agent-interface.md) — planned shared sidebar for Codex, Claude, and Antigravity; not yet implemented.
