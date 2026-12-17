// All VS Code extension hosts share the system clipboard. A window-local
// busy flag cannot protect another window's saved contents or copy marker.
async function scmToolkitLockClipboard() {
    if (typeof process === 'undefined') return async () => {};
    const fs = require('node:fs/promises');
    const path = require('node:path');
    const directory = path.join(require('node:os').tmpdir(), 'sweetiebot-codex-clipboard-' + (process.getuid?.() ?? 'user'));
    const ownerFile = path.join(directory, 'owner.json');
    const owner = { pid: process.pid, token: require('node:crypto').randomUUID() };
    const deadline = Date.now() + 185000;
    while (true) {
        try {
            await fs.mkdir(directory, { mode: 0o700 });
            try { await fs.writeFile(ownerFile, JSON.stringify(owner), { mode: 0o600, flag: 'wx' }); }
            catch (error) { await fs.rmdir(directory).catch(() => {}); throw error; }
            return async () => {
                const current = JSON.parse(await fs.readFile(ownerFile, 'utf8'));
                if (current.token === owner.token) await fs.rm(directory, { recursive: true });
            };
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
        }
        try {
            const current = JSON.parse(await fs.readFile(ownerFile, 'utf8'));
            try { process.kill(current.pid, 0); }
            catch (error) {
                if (error.code === 'ESRCH') {
                    // Only one waiter may reclaim a dead host's lock. Re-read
                    // ownership after taking that guard so another waiter's
                    // newly acquired lock cannot be removed.
                    const recovery = directory + '.recovery';
                    let recovering = false;
                    try {
                        await fs.mkdir(recovery, { mode: 0o700 });
                        recovering = true;
                        const latest = JSON.parse(await fs.readFile(ownerFile, 'utf8'));
                        if (latest.token === current.token) await fs.rm(directory, { recursive: true, force: true });
                    } catch (recoveryError) {
                        if (!['EEXIST', 'ENOENT'].includes(recoveryError.code)) throw recoveryError;
                    } finally {
                        if (recovering) await fs.rmdir(recovery);
                    }
                    continue;
                }
                throw error;
            }
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            // Allow the winning host to finish publishing its owner record.
            const stat = await fs.stat(directory).catch(() => null);
            if (stat && Date.now() - stat.mtimeMs > 10000) await fs.rmdir(directory).catch(() => {});
        }
        if (Date.now() >= deadline) throw new Error('Another window is copying Codex context. Retry after it finishes.');
        await new Promise(resolve => setTimeout(resolve, 100));
    }
}

// Keep every macOS pasteboard representation in memory, including images,
// file URLs and rich text. VS Code's clipboard API can preserve only text.
async function scmToolkitSaveClipboard(vscode) {
    if (typeof process === 'undefined' || process.platform !== 'darwin') {
        const text = await vscode.env.clipboard.readText();
        return { restore: () => vscode.env.clipboard.writeText(text) };
    }
    const source = `import AppKit
let board = NSPasteboard.general
var saved: [[(NSPasteboard.PasteboardType, Data)]] = []
for item in board.pasteboardItems ?? [] {
    var representations: [(NSPasteboard.PasteboardType, Data)] = []
    for type in item.types {
        guard let data = item.data(forType: type) else { exit(1) }
        representations.append((type, data))
    }
    saved.append(representations)
}
print("ready")
fflush(stdout)
_ = readLine()
let items = saved.map { representations -> NSPasteboardItem in
    let item = NSPasteboardItem()
    for (type, data) in representations { item.setData(data, forType: type) }
    return item
}
board.clearContents()
if !items.isEmpty && !board.writeObjects(items) { exit(2) }
`;
    const child = require('node:child_process').spawn('/usr/bin/swift', ['-e', source], {
        stdio: ['pipe', 'pipe', 'ignore']
    });
    child.stdin.on('error', () => {});
    let ready = false, restored;
    const completion = new Promise((resolve, reject) => {
        child.once('error', () => reject(new Error('Cannot preserve the macOS clipboard; Codex capture was skipped.')));
        child.once('exit', code => code === 0 ? resolve() : reject(new Error('The macOS clipboard could not be restored.')));
    });
    // A startup failure must be observed even before restore() is called.
    completion.catch(() => {});
    await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            child.stdin.end();
            reject(new Error('Clipboard preservation timed out; Codex capture was skipped.'));
        }, 15000);
        child.stdout.once('data', data => {
            clearTimeout(timeout);
            if (String(data).trim() !== 'ready') { child.stdin.end(); reject(new Error('Clipboard preservation failed.')); return; }
            ready = true;
            resolve();
        });
        child.once('error', () => { clearTimeout(timeout); reject(new Error('Cannot preserve the macOS clipboard; Codex capture was skipped.')); });
        child.once('exit', () => {
            if (!ready) { clearTimeout(timeout); reject(new Error('Cannot preserve the macOS clipboard; Codex capture was skipped.')); }
        });
    });
    return { restore: () => restored ??= (async () => {
        child.stdin.end();
        await completion;
    })() };
}

// Registered inside each Codex extension host, so requests stay in this window.
function scmToolkitRegisterCodexSnapshotProvider(provider, vscode) {
    const pending = new Map();
    const listeners = new Set();
    const originalInitialize = provider.initializeWebview;
    const originalHandleMessage = provider.handleMessage;
    const crypto = require('crypto');
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    // The external URI belongs to Codex, not Sweetiebot. The receiving user
    // only needs the official Codex extension with its onUri handler.
    const CODEX_URI_EXTENSION = 'openai.chatgpt';
    const resumeEnabled = () => vscode.workspace?.getConfiguration('sweetiebot')
        ?.get('codexContinueAtReset', false) === true;
    const sendResumeSetting = webview => webview?.postMessage?.({
        type: 'scm-toolkit-resume-setting', enabled: resumeEnabled()
    });
    const resumeSubscription = vscode.workspace?.onDidChangeConfiguration?.(event => {
        if (!event.affectsConfiguration('sweetiebot.codexContinueAtReset')) return;
        const views = new Set([...provider.sidebarViews].map(view => view.webview));
        if (provider.sidebarView?.webview) views.add(provider.sidebarView.webview);
        for (const panel of provider.editorPanels.keys()) {
            const view = provider.getWebviewForPanel(panel);
            if (view) views.add(view);
        }
        for (const view of views) void sendResumeSetting(view);
    });

    // Workspace roots can change without navigating the Codex chat.
    const checkoutSubscription = vscode.workspace?.onDidChangeWorkspaceFolders?.(() => {
        const views = new Set([...provider.sidebarViews].map(view => view.webview));
        if (provider.sidebarView?.webview) views.add(provider.sidebarView.webview);
        for (const panel of provider.editorPanels.keys()) {
            const view = provider.getWebviewForPanel(panel);
            if (view) views.add(view);
        }
        for (const view of views) void view?.postMessage?.({ type: 'scm-toolkit-checkout-visibility-refresh' });
    });

    const sourceFor = conversationId => {
        const value = String(conversationId ?? '').trim();
        if (!uuid.test(value)) return undefined;
        const deepLink = `vscode://${CODEX_URI_EXTENSION}/local/${value}`;
        return {
            kind: 'codex',
            uuid: value,
            url: `https://vscode.dev/redirect?url=${encodeURIComponent(deepLink)}`,
        };
    };

    // Shared sanitization for a Markdown-only export and the legacy combined export.
    const cleanExport = value => String(value || '')
        .replace(/^<details><summary>\d+ previous messages?<\/summary>[\s\S]*?^<\/details>/gm,
            '[Tool activity omitted from drafting context.]')
        .replace(/data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+/gi,
            'attachment:image-data-omitted')
        .trim();

    provider.handleMessage = function(webview, message) {
        if (message?.type === 'scm-toolkit-read-clipboard') {
            if (!Number.isSafeInteger(message.requestId)) return;
            const reply = text => webview.postMessage({
                type: 'scm-toolkit-clipboard-result', requestId: message.requestId, text
            });
            void Promise.resolve().then(() => vscode.env.clipboard.readText())
                .then(text => reply(text), () => reply()).catch(() => {});
            return;
        }
        if (message?.type === 'scm-toolkit-read-resume-setting') {
            void sendResumeSetting(webview);
            return;
        }
        if (message?.type === 'scm-toolkit-read-limit-reset') {
            void vscode.commands.executeCommand('sweetiebot.codex.readRateLimitReset', message)
                .then(result => webview.postMessage({ type: 'scm-toolkit-limit-reset-result',
                    threadId: message.threadId, requestId: message.requestId, ...result }))
                .catch(() => webview.postMessage({ type: 'scm-toolkit-limit-reset-result',
                    threadId: message.threadId, requestId: message.requestId, known: false }));
            return;
        }
        if (message?.type === 'scm-toolkit-continue-at-reset') {
            if (!resumeEnabled()) return;
            void vscode.commands.executeCommand('sweetiebot.codex.continueAfterRateLimit', message)
                .catch(error => vscode.window.showWarningMessage('Automatic continuation paused: ' + error.message));
            return;
        }
        if (message?.type === 'scm-toolkit-checkout-visibility-request') {
            if (!uuid.test(message.threadId ?? '') || !Number.isSafeInteger(message.requestId)) return;
            const reply = show => webview.postMessage({ type: 'scm-toolkit-checkout-visibility-result',
                threadId: message.threadId, requestId: message.requestId, show });
            void vscode.commands.executeCommand('sweetiebot.codex.chatCheckoutVisibility', message.threadId)
                .then(result => reply(result?.threadId === message.threadId && result?.needsNewWindow === true))
                .catch(() => reply(false));
            return;
        }
        if (message?.type === 'scm-toolkit-open-chat-checkout') {
            // Resolve identity in this host; never accept a filesystem path from the DOM.
            void vscode.commands.executeCommand('sweetiebot.codex.openChatCheckout', message.threadId)
                .catch(error => vscode.window.showErrorMessage('Cannot open this chat’s checkout: ' + error.message));
            return;
        }
        if (message?.type === 'scm-toolkit-restore-conversation') {
            // Only navigate to a validated local chat UUID; never trust a webview path or URL.
            if (uuid.test(message.conversationId ?? '')) {
                this.postMessageToWebview(webview, {
                    type: 'navigate-to-route', path: `/local/${message.conversationId}`
                });
            }
            return;
        }
        if (message?.type === 'scm-toolkit-context-response') return;
        return originalHandleMessage.call(this, webview, message);
    };
    provider.initializeWebview = function(...args) {
        // Newer Codex builds pass a view or panel instead of a separate webview and disposal event.
        const target = args[0];
        const webview = target.webview ?? target;
        const onDispose = target.webview ? target.onDidDispose : args[2];
        const listener = webview.onDidReceiveMessage(message => {
            const request = pending.get(message?.id);
            if (message?.type !== 'scm-toolkit-context-response' || request?.webview !== webview) return;
            if (message.nativeCopy && !request.shareOnly && !request.identityOnly && !request.modelOnly && !request.reloadState) {
                if (request.copying) return;
                request.copying = true;
                void (async () => {
                    if (!uuid.test(message.conversationId || '') ||
                        (request.threadId && request.threadId !== message.conversationId) ||
                        (request.expectedThreadId && request.expectedThreadId !== message.conversationId))
                        throw new Error('The active Codex chat changed during capture.');
                    const expected = request.copyMode === 'deeplink'
                        ? 'deeplink' : request.text === undefined ? 'markdown' : 'deeplink';
                    if (message.nativeCopy !== expected) throw new Error('Unexpected Codex copy response.');
                    const until = Date.now() + 15000;
                    let value;
                    do {
                        value = await vscode.env.clipboard.readText();
                        if (pending.get(message.id) !== request) return;
                        if (value && value !== request.marker) break;
                        await new Promise(resolve => setTimeout(resolve, 50));
                    } while (Date.now() < until);
                    if (!value || value === request.marker) throw new Error('Codex did not copy the requested chat content.');
                    if (expected === 'markdown') {
                        request.text = value;
                        request.threadId = message.conversationId;
                        if (request.copyMode === 'markdown') {
                            pending.delete(message.id);
                            clearTimeout(request.timeout);
                            await vscode.env.clipboard.writeText(request.clipboard);
                            request.resolve({ text: cleanExport(request.text),
                                source: sourceFor(request.threadId), model: message.model });
                            return;
                        }
                        request.marker = crypto.randomUUID();
                        await vscode.env.clipboard.writeText(request.marker);
                        if (pending.get(message.id) !== request) return;
                        request.copying = false;
                        await webview.postMessage({ type: 'scm-toolkit-context-request', id: message.id,
                            copyDeepLink: true, expectedThreadId: request.threadId });
                        return;
                    }
                    const link = new URL(value.trim());
                    if (link.protocol !== 'codex:' || link.hostname !== 'threads' ||
                        link.pathname !== '/' + (request.threadId || message.conversationId) ||
                        link.username || link.password || link.port || link.hash)
                        throw new Error('Codex did not copy a deeplink for the originating chat.');
                    pending.delete(message.id);
                    clearTimeout(request.timeout);
                    await vscode.env.clipboard.writeText(request.clipboard);
                    // Native Markdown includes tool activity and inline image data.
                    // Remove those before transport bounding so actual user turns
                    // and assistant replies are not displaced by binary payloads.
                    const text = cleanExport(request.text);
                    const source = { ...sourceFor(request.threadId || message.conversationId),
                        desktopUrl: value.trim() };
                    request.resolve(request.copyMode === 'deeplink' ? { source, model: message.model }
                        : request.includeSource ? { text, source, model: message.model } : text);
                })().catch(async error => {
                    if (pending.get(message.id) !== request) return;
                    pending.delete(message.id);
                    clearTimeout(request.timeout);
                    await vscode.env.clipboard.writeText(request.clipboard);
                    request.reject(error);
                });
                return;
            }
            pending.delete(message.id);
            clearTimeout(request.timeout);
            if (message.error) {
                if (request.clipboard !== undefined) void vscode.env.clipboard.writeText(request.clipboard);
                request.reject(new Error(message.error));
                return;
            }
            if (request.composerPrompt) {
                request.resolve(message.inserted === true);
                return;
            }
            if (request.reloadState) {
                // Restore only an identified chat. No conversation text is captured.
                request.resolve(uuid.test(message.conversationId ?? ''));
                return;
            }
            if (request.shareOnly) {
                if (message.error || message.conversationId !== request.shareOnly) {
                    request.reject(new Error(message.error || 'The active chat changed while sharing.'));
                    return;
                }
                void vscode.env.clipboard.readText().then(async value => {
                    const until = Date.now() + 5000;
                    while (!/^https:\/\/chatgpt\.com\/s\/cx_[A-Za-z0-9_-]{16,128}$/.test(value) && Date.now() < until) {
                        await new Promise(resolve => setTimeout(resolve, 100));
                        value = await vscode.env.clipboard.readText();
                    }
                    if (!/^https:\/\/chatgpt\.com\/s\/cx_[A-Za-z0-9_-]{16,128}$/.test(value)) {
                        throw new Error('Codex did not copy a verified public chat link.');
                    }
                    if (request.clipboard !== undefined) await vscode.env.clipboard.writeText(request.clipboard);
                    request.resolve({ ...sourceFor(message.conversationId), sharedUrl: value });
                }).catch(request.reject);
                return;
            }
            if (request.composerFocus) {
                // null means the editor has not hydrated yet; false cancels retries.
                request.resolve(message.focusRetry === true ? null : message.focused === true);
                return;
            }
            if (request.identityOnly) {
                if (message.hasConversation && !uuid.test(message.conversationId ?? '')) {
                    request.reject(new Error('Cannot identify the visible Codex chat; its worker was not moved.'));
                    return;
                }
                request.resolve({ threadId: uuid.test(message.conversationId ?? '') ? message.conversationId : null,
                    ...(message.composerFocus && typeof message.composerFocus === 'object' ? { composerFocus: message.composerFocus } : {}) });
                return;
            }
            if (request.modelOnly) {
                const label = value => typeof value === 'string' && value.length <= 100
                    ? value.replace(/\s+/g, ' ').trim() : '';
                if (request.expectedThreadId && message.conversationId !== request.expectedThreadId) {
                    request.reject(new Error('The active Codex model changed checkout or session during capture.'));
                    return;
                }
                request.resolve({ name: label(message.model?.name), effort: label(message.model?.effort) });
                return;
            }
            // Keep a substantial transcript for PR intent, not merely its last
            // few turns. URL transport will independently enforce its 70 KB cap.
            const clipped = typeof message.text === 'string' ? message.text.trim().slice(-95000) : '';
            // Never start the URL-bound context with a split UTF-16 surrogate.
            const text = /^[\uDC00-\uDFFF]/.test(clipped) ? clipped.slice(1) : clipped;
            if (!text) {
                request.reject(new Error('Open a Codex conversation with text in this window first.'));
                return;
            }
            if (request.includeSource) {
                const label = value => typeof value === 'string' && value.length <= 100
                    ? value.replace(/\s+/g, ' ').trim() : '';
                const name = label(message.model?.name);
                const effort = label(message.model?.effort);
                request.resolve({ text, source: sourceFor(message.conversationId),
                    ...((name || effort) ? { model: { name, effort } } : {}) });
            } else {
                request.resolve(text);
            }
        });
        listeners.add(listener);
        onDispose(() => {
            listener.dispose();
            listeners.delete(listener);
            for (const [id, request] of pending) {
                if (request.webview !== webview) continue;
                clearTimeout(request.timeout);
                pending.delete(id);
                request.reject(new Error('The Codex view closed before its text could be captured.'));
            }
        });
        return originalInitialize.apply(this, args);
    };

    const captureRaw = (includeSource, identityOnly = false, modelOnly = false, shareOnly = false, clipboard, reloadState = false, clipboardMarker, composerFocus, copyMode = 'combined', expectedThreadId, targetWebview, composerPrompt) => {
        const panels = [...provider.editorPanels.keys()].filter(panel => provider.getWebviewForPanel(panel));
        const activePanel = panels.find(panel => {
            try { return panel.active; } catch { return false; }
        });
        const sidebars = [...provider.sidebarViews];
        const focusedPanel = provider.focusedView?.kind === 'panel' ? provider.focusedView.panel : undefined;
        const focusedWebview = focusedPanel ? provider.getWebviewForPanel(focusedPanel)
            : provider.focusedView?.kind === 'sidebar' ? provider.sidebarView?.webview : undefined;
        const sidebar = sidebars.find(view => view.visible) ?? provider.sidebarView ?? sidebars[0];
        // Background windows and hidden views must not reopen a previous chat.
        if (reloadState && !activePanel && !sidebar?.visible) return Promise.resolve(false);
        const visibleWebviews = new Set([...panels.filter(panel => panel.visible).map(panel => provider.getWebviewForPanel(panel)),
            ...sidebars.filter(view => view.visible).map(view => view.webview)]);
        const webview = composerPrompt
            ? (visibleWebviews.has(focusedWebview) ? focusedWebview
                : activePanel ? provider.getWebviewForPanel(activePanel)
                : visibleWebviews.size === 1 ? visibleWebviews.values().next().value : undefined)
            : targetWebview ?? focusedWebview ?? (activePanel ? provider.getWebviewForPanel(activePanel) : sidebar?.webview)
            ?? (panels.length === 1 ? provider.getWebviewForPanel(panels[0]) : undefined);
        if (!webview) {
            if (reloadState) return Promise.resolve(false);
            if (identityOnly) return { threadId: null };
            throw new Error('Open a Codex conversation in this window first.');
        }
        const id = crypto.randomUUID();
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                pending.delete(id);
                reject(new Error(shareOnly
                    ? 'Codex Share is still preparing. PR creation can continue without its public link.'
                    : identityOnly ? 'Codex chat identification timed out. Reload this window and retry the branch switch.'
                    : composerPrompt ? 'Codex did not confirm prompt insertion.'
                    : composerFocus ? 'Codex composer focus restoration timed out.'
                    : 'Codex text capture timed out. Reopen this window after installing the toolkit.'));
                if (clipboard !== undefined) void vscode.env.clipboard.writeText(clipboard);
            }, shareOnly ? 155000 : (identityOnly || modelOnly || reloadState || composerFocus || composerPrompt) ? 5000 : 45000);
            pending.set(id, { webview, resolve, reject, timeout, includeSource, identityOnly, modelOnly, shareOnly, clipboard, reloadState, marker: clipboardMarker, composerFocus, copyMode, expectedThreadId, composerPrompt });
            const allowHidden = !activePanel && !sidebars.some(view => view.webview === webview && view.visible);
            const type = composerPrompt ? 'scm-toolkit-composer-prompt-request'
                : identityOnly ? 'scm-toolkit-chat-identity-request'
                : composerFocus ? 'scm-toolkit-composer-focus-request' : 'scm-toolkit-context-request';
            webview.postMessage({ type, id, identityOnly, modelOnly, allowHidden, shareOnly, reloadState,
                composerFocus, copyDeepLink: copyMode === 'deeplink', expectedThreadId, composerPrompt }).then(sent => {
                if (!sent && pending.has(id)) {
                    clearTimeout(timeout);
                    pending.delete(id);
                    reject(new Error('The Codex view is unavailable.'));
                }
            }, error => {
                clearTimeout(timeout);
                pending.delete(id);
                reject(error);
            });
        });
    };

    let copyQueue = Promise.resolve();
    let captureGeneration = 0;
    const capture = (includeSource, identityOnly = false, modelOnly = false, shareOnly = false, clipboard, reloadState = false, composerFocus, copyMode = 'combined', expectedThreadId) => {
        if (identityOnly || modelOnly || reloadState || composerFocus) return captureRaw(includeSource, identityOnly, modelOnly, shareOnly, clipboard, reloadState, undefined, composerFocus, copyMode, expectedThreadId);
        const generation = captureGeneration;
        const result = copyQueue.then(async () => {
            if (generation !== captureGeneration) throw new Error('Codex capture stopped because the checkout is changing.');
            let snapshot, release;
            try {
                release = await scmToolkitLockClipboard();
                if (generation !== captureGeneration) throw new Error('Codex capture stopped because the checkout is changing.');
                snapshot = await scmToolkitSaveClipboard(vscode);
                const saved = clipboard ?? await vscode.env.clipboard.readText();
                const marker = crypto.randomUUID();
                if (generation !== captureGeneration) throw new Error('Codex capture stopped because the checkout is changing.');
                await vscode.env.clipboard.writeText(marker);
                return await captureRaw(includeSource, false, false, shareOnly, saved, false, marker,
                    undefined, copyMode, expectedThreadId);
            } finally {
                try { await snapshot?.restore(); }
                finally {
                    await release?.();
                }
            }
        });
        // A failed copy must not prevent the next queued request from running.
        // Wait through clipboard restoration before starting another export.
        copyQueue = result.catch(() => {});
        return result;
    };

    const textCommand = vscode.commands.registerCommand(
        'sweetiebot.readCodexContext',
        () => capture(false)
    );
    const sourceCommand = vscode.commands.registerCommand(
        'sweetiebot.readCodexConversation',
        () => capture(true)
    );
    // New PR provenance captures must not depend on one another succeeding.
    const markdownCommand = vscode.commands.registerCommand(
        'sweetiebot.readCodexMarkdown',
        threadId => capture(true, false, false, false, undefined, false, undefined, 'markdown', threadId)
    );
    const deeplinkCommand = vscode.commands.registerCommand(
        'sweetiebot.readCodexDeeplink',
        threadId => capture(true, false, false, false, undefined, false, undefined, 'deeplink', threadId)
    );
    const reloadCommand = vscode.commands.registerCommand(
        'sweetiebot.preserveCodexConversation',
        () => capture(false, false, false, false, undefined, true)
    );
    const cancelShareCommand = vscode.commands.registerCommand('sweetiebot.cancelCodexShare', () => {
        for (const [id, request] of pending) {
            if (!request.shareOnly) continue;
            clearTimeout(request.timeout);
            pending.delete(id);
            void request.webview.postMessage({ type: 'scm-toolkit-cancel-share' });
            request.reject(new Error('Codex sharing stopped because the checkout is changing.'));
        }
    });
    const cancelCaptureCommand = vscode.commands.registerCommand('sweetiebot.cancelCodexCapture', async () => {
        ++captureGeneration;
        for (const [id, request] of pending) {
            if (!request.shareOnly && request.clipboard === undefined) continue;
            clearTimeout(request.timeout);
            pending.delete(id);
            request.reject(new Error('Codex capture stopped because the checkout is changing.'));
            // Stop renderer menu automation before restoring the clipboard.
            try { await request.webview.postMessage({ type: 'scm-toolkit-cancel-capture' }); }
            finally {
                if (request.clipboard !== undefined) await vscode.env.clipboard.writeText(request.clipboard);
            }
        }
    });
    const shareCommand = vscode.commands.registerCommand('sweetiebot.shareCodexConversation', async (threadId, options) => {
        if (options?.explicitNewPullRequest !== true) {
            throw new Error('Codex sharing requires an explicit New PR action.');
        }
        if (!uuid.test(threadId || '')) throw new Error('A verified active Codex chat is required.');
        return capture(false, false, false, threadId);
    });
    const identityCommand = vscode.commands.registerCommand('sweetiebot.readCodexIdentity', () => capture(false, true));
    provider.scmToolkitReadDraftThread = webview =>
        captureRaw(false, true, false, false, undefined, false, undefined, undefined, 'combined', undefined, webview)
            .then(identity => identity.threadId);
    const focusCommand = vscode.commands.registerCommand('sweetiebot.codex.restoreComposerFocus', value =>
        capture(false, false, false, false, undefined, false, value));
    const promptCommand = vscode.commands.registerCommand('sweetiebot.codex.appendComposerPrompt', prompt => {
        if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 12000) return false;
        return captureRaw(false, false, false, false, undefined, false, undefined, undefined, 'combined',
            undefined, undefined, prompt);
    });
    const modelCommand = vscode.commands.registerCommand('sweetiebot.readCodexModel', expectedThreadId => capture(false, false, true, false, undefined, false, undefined, 'combined', expectedThreadId));
    const legacyTextCommand = vscode.commands.registerCommand(
        'scmToolkit.readCodexContext', () => capture(false)
    );
    const legacySourceCommand = vscode.commands.registerCommand(
        'scmToolkit.readCodexConversation', () => capture(true)
    );

    return { dispose() {
        ++captureGeneration;
        textCommand.dispose();
        sourceCommand.dispose();
        markdownCommand.dispose();
        deeplinkCommand.dispose();
        reloadCommand.dispose();
        identityCommand.dispose();
        focusCommand.dispose();
        promptCommand.dispose();
        shareCommand.dispose();
        cancelShareCommand.dispose();
        cancelCaptureCommand.dispose();
        modelCommand.dispose();
        legacyTextCommand.dispose();
        legacySourceCommand.dispose();
        resumeSubscription?.dispose();
        checkoutSubscription?.dispose();
        delete provider.scmToolkitReadDraftThread;
        provider.initializeWebview = originalInitialize;
        provider.handleMessage = originalHandleMessage;
        for (const listener of listeners) listener.dispose();
        for (const request of pending.values()) {
            clearTimeout(request.timeout);
            request.reject(new Error('Codex text capture was disposed.'));
        }
        pending.clear();
    } };
}
