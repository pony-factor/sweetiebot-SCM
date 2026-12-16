make sensitive-content findings directly actionable without requiring users to open individual snapshots

- Move line and column numbers into the small metadata text alongside detection method and confidence.
- Replace the hardcoded `[Source text redacted]` placeholder with the actual source text from the flagged immutable Git snapshot.
- Reserve the entire code block exclusively for source text.
- Display the complete affected source line and highlight the specific flagged value within its surrounding context.
- Support text selection, copying, and horizontal scrolling without truncating the source.
- Show source text by default in the local review interface, with a toolbar toggle to redact or reveal all findings.
- Where available, display the actual affected filename instead of an anonymous label such as `File 4`.
- Retrieve source text and filenames locally from the exact scanned Git objects, not from potentially modified working files.
- Retrieve and render findings efficiently, including when a single file contains dozens of findings.
- Preserve existing snapshot and working-file navigation, rescan functionality, and push authorization safeguards.
- Keep raw sensitive values out of persistent caches, logs, telemetry, external inference requests introduced by this change, and serialized scan reports. Do not weaken existing scanner protections.
- Safely escape all source text rendered within the webview and prevent script injection.
- Provide meaningful fallback messages when source text cannot be retrieved, including for binary, visual, and metadata findings.

Inspect `extension/commits/sensitive-review.js`, its review-access implementation in `extension/commits/push-protection.js`, and the underlying sensitive-content scanner.

Update `tests/commits/sensitive-review.js` and relevant security tests to replace the existing assertions enforcing unconditional UI redaction. Verify source retrieval, metadata positioning, highlighting, snapshot accuracy, escaping, privacy boundaries, and graceful handling of unavailable source text.
