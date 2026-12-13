function (windowTitle, failure, recovery, platform) {
    const explanations = new Map([
        ['killed', 'The process displaying this window was stopped externally. Electron did not report what stopped it.'],
        ['oom', 'The process displaying this window ran out of memory.'],
        ['memory-eviction', 'Electron closed the process displaying this window to avoid running out of memory.'],
        ['crashed', 'The process displaying this window crashed.'],
        ['launch-failed', 'The process displaying this window could not start.'],
        ['integrity-failure', 'Windows blocked the process because it did not pass a code integrity check.'],
        ['clean-exit', 'The process displaying this window exited normally, but the window was still open.'],
        ['abnormal-exit', 'The process displaying this window exited with an error.']
    ]);
    const reason = failure?.reason;
    const explanation = explanations.get(reason);
    if (!explanation) return {};

    const title = windowTitle?.trim();
    const code = failure.exitCode;
    const signal = reason === 'killed' && platform !== 'win32' && code === 9 ? ' (SIGKILL)' : '';
    const technical = Number.isInteger(code) ? `Electron reported ${reason}, code ${code}${signal}.` : `Electron reported ${reason}.`;
    return {
        message: title && title !== 'Visual Studio Code' ? `${title} stopped responding and closed` : 'A VS Code window closed unexpectedly',
        detail: [explanation, technical, recovery].filter(Boolean).join('\n\n')
    };
}
