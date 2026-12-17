# Independent components

- [SCM](scm/README.md): independent Source Control sidebar and history graph.
- [Codex](../docs/codex-and-interface.md#independent-celestai-pane): independent local App Server frontend (CelestAI).

This directory owns the independent interface implementations, not native VS Code/Codex patches. The latter remain in `assets/`; shared companion commands and native integrations remain in `extension/`. Component filenames do not repeat their containing directory. Both components retain their existing settings, commands, and view identities.

The companion resolves the same sources directly in a checkout or from its installed `components/` directory. Signed installer and repair bundles retain the canonical repository-relative layout. Component regression tests live in `tests/components/`.

An updater installed before root component support may omit this directory from its release archive. Installer preflight rejects incomplete component sources rather than replacing a working installation. Refresh from the full installer or checkout once to adopt the new archive layout.
