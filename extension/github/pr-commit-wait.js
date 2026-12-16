'use strict';

const { readStatus } = require('../commits/background');

const STATUS_RETRIES = 3;
const STATUS_RETRY_DELAY_MS = 250;

async function readAvailableStatus(status, retryPause) {
  for (let attempt = 0; attempt < STATUS_RETRIES; attempt++) {
    try {
      const current = await status();
      if (current) return current;
    } catch { /* A transient status-process failure must not stop the PR wait. */ }
    if (attempt + 1 < STATUS_RETRIES) await retryPause();
  }
  return null;
}

// Return a waiter only when the durable queue owns unfinished work. This also
// works in the independent PR extension host, where in-memory promises do not.
async function pendingPRCommits(vscode, context, root, branch, dependencies = {}) {
  const script = vscode.Uri.joinPath(context.extensionUri, 'background-commit.py').fsPath;
  const status = dependencies.status || (() => readStatus(script, root.fsPath, branch));
  const pause = dependencies.pause || (() => new Promise(resolve => setTimeout(resolve, 1000)));
  const retryPause = dependencies.statusRetryPause
    || (() => new Promise(resolve => setTimeout(resolve, STATUS_RETRY_DELAY_MS)));
  let current = await readAvailableStatus(status, retryPause);
  if (!current) throw new Error('Could not check commit naming before creating the PR.');
  if (!current.id) return undefined;
  return () => vscode.window.withProgress({
    // A long-lived notification pauses the integrated browser, even while
    // the background commit continues. Keep the wait visible in the status bar.
    location: vscode.ProgressLocation.Window,
    title: 'Waiting for commit naming and push before preparing the PR', cancellable: false,
  }, async () => {
    while (current.id) {
      if (current.phase === 'blocked' && !current.recoverable && current.sensitivePushReviewJob !== current.id) {
        throw new Error('Commit naming or push is paused: ' + (current.error || 'Retry the background commit before creating the PR.'));
      }
      await pause();
      current = await readAvailableStatus(status, retryPause);
      if (!current) throw new Error('Could not check commit naming before creating the PR.');
    }
  });
}

module.exports = { pendingPRCommits };
