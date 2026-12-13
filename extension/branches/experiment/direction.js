'use strict';

module.exports = function scmToolkitExperimentDirection({ source, sourceBranch, destination, branch }) {
    return 'Sweetiebot opened a disposable experiment in another VS Code window.\n' +
        'Original checkout: ' + JSON.stringify(source) + '\n' +
        'Original branch: ' + JSON.stringify(sourceBranch || null) + '\n' +
        'Experimental checkout: ' + JSON.stringify(destination) + '\n' +
        'Copied branch: ' + JSON.stringify(branch) + '\n\n' +
        'Run tests, builds, trial edits and destructive commands only in the experimental checkout; verify cwd before destructive commands. ' +
        'For interactive tests, verify and use the experimental VS Code window for actual UI, webview, focus, reload, restart and lifecycle checks, not the original window or just static/shell checks. Isolate shared app files or profiles; report blocked live tests and remaining manual checks. ' +
        'Preserve the original checkout, index, files and chat. The trial includes committed, staged, unstaged and non-ignored untracked files. Never reset, clean or checkout the original during testing. ' +
        'After validation, verify the original checkout/branch and inspect current changes. Apply only this task’s changes relative to the initial experiment snapshot, including new files/deletions, back to the original branch without asking again. Preserve user edits and staging; reconcile overlaps. ' +
        'Do not stage, commit, push or rewrite history unless requested; never publish trial commits. Verify changes in the original before reporting completion. Keep the trial intact until verified; preserve work and report blockers if transfer fails. If sandbox access is blocked, the trial window can run its own Codex session.';
};
