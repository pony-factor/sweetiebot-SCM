// Use the same coordinator and queue storage as Codex. A handoff holds its
// own lease and exempts only the completion of the turn it actually stopped.
const scmToolkitCheckoutInterrupts = new WeakMap();
const scmToolkitUserQueuePauses = new WeakMap();
const scmToolkitLoadingCheckoutHandoff = new WeakSet();
function scmToolkitIsCheckoutInterrupt(coordinator, threadId, turnId) {
    const handoff = scmToolkitCheckoutInterrupts.get(coordinator)?.get(threadId);
    return Boolean(handoff?.turnId === turnId && turnId && !handoff.userStopped);
}

function scmToolkitUserQueuePause(coordinator, threadId, paused) {
    let pauses = scmToolkitUserQueuePauses.get(coordinator);
    if (paused === true) {
        if (!pauses) scmToolkitUserQueuePauses.set(coordinator, pauses = new Map());
        if (!pauses.has(threadId)) pauses.set(threadId, coordinator.deferAutomaticTurns(threadId));
    } else if (paused === false) {
        pauses?.get(threadId)?.[Symbol.dispose]();
        pauses?.delete(threadId);
    }
    return pauses?.has(threadId) ?? false;
}

// Explicit, window-local thread handoff. Never inspect rollout or auth files.
function scmToolkitRegisterCodexWorkspaceHandoff(provider, vscode, queueSupported = false) {
    const { randomUUID } = require('node:crypto');
    const fs = require('node:fs/promises');
    const { existsSync, realpathSync } = require('node:fs');
    const path = require('node:path');
    const connection = provider.codexMcpConnection;
    const pending = new Map();
    const bindings = new Map();
    // Per-host observations; never read rollout files or expose chat contents.
    const telemetry = new Map();
    const telemetryFreshMs = 120000;
    const strictId = value => typeof value === 'string' && /^[a-f0-9-]{36}$/i.test(value);
    const reportedText = value => typeof value === 'string' && /^[\w./:-]{1,100}$/.test(value) ? value : null;
    const tokenCount = (value, minimum) => Number.isSafeInteger(value) && value >= minimum ? value : null;
    const unavailableTelemetry = reason => ({ status: 'unavailable', reason });
    let lastVisibleThread, activeCapture = 0;
    const clearTelemetry = () => { telemetry.clear(); lastVisibleThread = undefined; ++activeCapture; };
    const observeContext = ({ method, params }) => {
        const id = params?.threadId;
        if (!strictId(id)) return;
        const prev = telemetry.get(id) || {};
        let state;
        const observedAt = Date.now();
        if (method === 'turn/started' && strictId(params.turn?.id)) {
            state = { ...prev, turnId: params.turn.id, usage: undefined, compaction: undefined };
        } else if (method === 'thread/settings/updated') {
            const settings = params.threadSettings;
            const model = reportedText(settings?.model), effort = reportedText(settings?.effort);
            const cwd = typeof settings?.cwd === 'string' ? settings.cwd : null;
            if (model !== prev.settings?.model || effort !== prev.settings?.effort || cwd !== prev.settings?.cwd) {
                state = { turnId: prev.turnId, settings: { model, effort, cwd, observedAt,
                    source: 'thread/settings/updated' } };
            }
        } else if (method === 'thread/tokenUsage/updated') {
            if (!strictId(params.turnId) || (prev.turnId && params.turnId !== prev.turnId)) return;
            state = { ...prev, turnId: params.turnId, usage: { observedAt,
                source: 'thread/tokenUsage/updated',
                modelContextWindow: tokenCount(params.tokenUsage?.modelContextWindow, 1),
                lastInputTokens: tokenCount(params.tokenUsage?.last?.inputTokens, 0) } };
        } else if (method === 'thread/compacted' || (['item/started','item/completed'].includes(method)
                && params.item?.type === 'contextCompaction')) {
            if (!strictId(params.turnId) || (prev.turnId && params.turnId !== prev.turnId)) return;
            state = { ...prev, turnId: params.turnId, usage: undefined,
                compaction: { observedAt, source: method,
                    status: method === 'item/started' ? 'in-progress' : 'completed' } };
        } else if (method === 'model/rerouted' || ['thread/closed','thread/deleted','thread/archived',
                'thread/reverted','thread/environment/disconnected'].includes(method)) {
            telemetry.delete(id);
            return;
        }
        if (!state) return;
        telemetry.delete(id);
        telemetry.set(id, state);
        if (telemetry.size > 32) telemetry.delete(telemetry.keys().next().value);
    };
    const providerName = 'sweetiebot-workspace-handoff';
    const subscriptions = [];
    const manager = provider.hostedManager?.manager;
    const coordinator = queueSupported ? manager?.getTurnCoordinator?.() : undefined;
    const handoffs = new Map();
    const submittedContinuations = new Set();
    let disposed = false;
    let queueReady;
    if (coordinator) {
        scmToolkitCheckoutInterrupts.set(coordinator, handoffs);
        // The native view can reconnect before Sweetiebot consumes the journal.
        // Acquire the destination lease before allowing automatic dispatch.
        scmToolkitLoadingCheckoutHandoff.add(coordinator);
        queueReady = vscode.commands.executeCommand('sweetiebot.codexHandoff.pendingQueue').then(plan => {
            if (!plan || disposed || handoffs.has(plan.threadId)) return;
            handoffs.set(plan.threadId, { ...plan, lease: coordinator.deferAutomaticTurns(plan.threadId) });
            if (plan.queuePaused) scmToolkitUserQueuePause(coordinator, plan.threadId, true);
        }, () => {}).finally(() => {
            if (disposed) return;
            scmToolkitLoadingCheckoutHandoff.delete(coordinator);
            coordinator.executionChanged?.();
        });
        const stopListening = manager.addTurnInterruptStartedListener?.(threadId => {
            const handoff = handoffs.get(threadId);
            if (handoff) handoff.userStopped = true;
        });
        if (stopListening) subscriptions.push({ dispose: stopListening });
    }
    const originalSend = connection?.sendProviderRequest;
    const failPending = () => {
        for (const request of pending.values()) {
            clearTimeout(request.timeout);
            request.reject(new Error('Codex disconnected during the checkout handoff.'));
        }
        pending.clear();
        clearTelemetry();
    };
    if (connection?.registerInternalNotificationHandler) {
        subscriptions.push(connection.registerInternalNotificationHandler(observeContext));
    }
    if (vscode.workspace.onDidChangeWorkspaceFolders) {
        subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(clearTelemetry));
    }
    if (vscode.window?.onDidChangeWindowState) {
        subscriptions.push(vscode.window.onDidChangeWindowState(state => { if (!state.focused) clearTelemetry(); }));
    }
    if (connection) {
        subscriptions.push(connection.registerProvider(providerName, {
            onResult(message) {
                const request = pending.get(String(message.id));
                if (!request) return;
                pending.delete(String(message.id));
                clearTimeout(request.timeout);
                if (message.error) request.reject(new Error('Codex refused the checkout handoff (' + request.method + ').'));
                else request.resolve(message.result);
            },
            onFatalError: failPending
        }));
    }
    const send = (method, params) => new Promise((resolve, reject) => {
        if (!connection) { reject(new Error('Reload this window to enable Codex checkout handoff.')); return; }
        const id = randomUUID();
        const timeout = setTimeout(() => {
            pending.delete(id);
            reject(new Error('Codex checkout handoff timed out (' + method + ').'));
        }, 15000);
        pending.set(id, { resolve, reject, timeout, method });
        try { connection.sendRequest(providerName, id, method, params); }
        catch (error) { clearTimeout(timeout); pending.delete(id); reject(error); }
    });
    const canonical = value => typeof value === 'string' && path.isAbsolute(value)
        ? fs.realpath(value) : Promise.reject(new Error('Codex did not report an absolute checkout path.'));
    const existingPath = value => {
        if (typeof value !== 'string' || !path.isAbsolute(value)) return undefined;
        try { return realpathSync.native(value); } catch { return undefined; }
    };
    const inside = (root, location) => location && (location === root || location.startsWith(root + path.sep));
    const checkoutContaining = location => {
        while (location && location !== path.dirname(location)) {
            if (existsSync(path.join(location, '.git'))) return location;
            location = path.dirname(location);
        }
        return undefined;
    };
    const selectedCheckout = () => {
        if (!vscode.workspace.getConfiguration?.('sweetiebot').get('singleRepositoryPerWindow', true)) return undefined;
        const folders = (vscode.workspace.workspaceFolders || []).filter(folder => folder.uri.scheme === 'file');
        const git = vscode.extensions?.getExtension('vscode.git');
        const repo = git?.exports?.getAPI(1).repositories[0]?.rootUri?.fsPath;
        const selected = existingPath(repo);
        for (const folder of folders) {
            const location = existingPath(folder.uri.fsPath);
            if (!location) continue;
            if (selected && (inside(selected, location) || inside(location, selected))) return selected;
            // The first request can precede Git extension activation.
            const root = checkoutContaining(location);
            if (root) return root;
        }
        return undefined;
    };
    const read = async threadId => {
        const result = await send('thread/read', { threadId, includeTurns: false });
        if (result?.thread?.id !== threadId) throw new Error('Codex returned a different chat during checkout handoff.');
        return result.thread;
    };
    const chatCheckoutPath = async threadId => {
        const thread = await read(threadId);
        // An explicit branch handoff may have rebound the chat before Codex's
        // stored thread metadata reflects its new checkout.
        return canonical(bindings.get(threadId) ?? thread.cwd);
    };
    const checkoutAlreadyOpen = async cwd => {
        const roots = (vscode.workspace.workspaceFolders || [])
            .filter(folder => folder.uri.scheme === 'file');
        const paths = await Promise.all(roots.map(folder => canonical(folder.uri.fsPath).catch(() => null)));
        return paths.includes(cwd);
    };
    subscriptions.push(vscode.commands.registerCommand('sweetiebot.codex.chatCheckoutVisibility', async threadId => {
        const cwd = await chatCheckoutPath(threadId);
        return { threadId, needsNewWindow: !(await checkoutAlreadyOpen(cwd)) };
    }));
    // Native and queued turns use the window checkout even when the frontend
    // cached an old cwd. Explicit handoffs still verify their destination.
    const guardedSend = typeof originalSend === 'function' ? function (name, id, method, params, ...rest) {
        const handoff = handoffs.get(params?.threadId);
        if (handoff && name !== providerName && method === 'turn/interrupt'
            && (!handoff.turnId || handoff.turnId === params.turnId)) handoff.userStopped = true;
        if (strictId(params?.threadId) && ['thread/resume','thread/settings/update'].includes(method)) {
            // Rebinding or changing per-thread preferences invalidates values
            // sampled before the request, even on an older notification host.
            telemetry.delete(params.threadId);
        }
        const bound = bindings.get(params?.threadId);
        const threadRequest = ['thread/resume', 'turn/start', 'turn/addUserMessage'].includes(method);
        if (threadRequest || method === 'thread/start' ||
            (method === 'thread/settings/update' && params?.cwd != null)) {
            const root = name === providerName ? undefined : selectedCheckout();
            const requested = threadRequest ? bound ?? params?.cwd : params?.cwd;
            const cwd = root ? (inside(root, existingPath(requested)) ? requested : root)
                : threadRequest ? bound : undefined;
            if (cwd && cwd !== params?.cwd) params = { ...params, cwd };
        }
        return originalSend.call(this, name, id, method, params, ...rest);
    } : undefined;
    if (guardedSend) connection.sendProviderRequest = guardedSend;

    subscriptions.push(vscode.commands.registerCommand('sweetiebot.codex.verifyCommitContext', async ({ root, threadId }) => {
        try {
            const checkout = selectedCheckout();
            if (!checkout || await canonical(root) !== checkout || vscode.window?.state?.focused === false) return false;
            const cwd = await chatCheckoutPath(threadId);
            if (!inside(checkout, cwd)) return false;
            for (let location = cwd; location !== checkout; location = path.dirname(location)) {
                if (existsSync(path.join(location, '.git'))) return false;
            }
            const identity = await vscode.commands.executeCommand('sweetiebot.readCodexIdentity');
            return identity?.threadId === threadId && selectedCheckout() === checkout && vscode.window?.state?.focused !== false;
        } catch { return false; }
    }));

    subscriptions.push(vscode.commands.registerCommand('sweetiebot.codex.readContextTelemetry', async () => {
        if (!connection?.registerInternalNotificationHandler)
            return unavailableTelemetry('This Codex version does not expose runtime notifications.');
        const generation = ++activeCapture;
        try {
            const identity = await vscode.commands.executeCommand('sweetiebot.readCodexIdentity');
            const id = identity?.threadId;
            const root = selectedCheckout();
            if (!strictId(id) || !root || vscode.window?.state?.focused === false) {
                if (lastVisibleThread) telemetry.delete(lastVisibleThread);
                lastVisibleThread = undefined;
                return unavailableTelemetry('No active Codex chat in a verified worktree.');
            }
            if (lastVisibleThread && lastVisibleThread !== id) {
                telemetry.delete(lastVisibleThread);
                telemetry.delete(id);
            }
            lastVisibleThread = id;
            const thread = await send('thread/read', { threadId: id, includeTurns: false });
            const cwd = existingPath(thread?.thread?.cwd);
            const confirmed = await vscode.commands.executeCommand('sweetiebot.readCodexIdentity');
            if (generation !== activeCapture || confirmed?.threadId !== id || root !== selectedCheckout()
                || vscode.window?.state?.focused === false || thread?.thread?.id !== id || checkoutContaining(cwd) !== root) {
                if (generation === activeCapture) telemetry.delete(id);
                return unavailableTelemetry('The active chat or checkout changed before verification.');
            }
            const state = telemetry.get(id) || {};
            const observed = item => {
                const age = item && Date.now() - item.observedAt;
                return item && age >= 0 && age <= telemetryFreshMs ? item : null;
            };
            const settings = state.settings?.cwd && existingPath(state.settings.cwd) === cwd ? observed(state.settings) : null;
            const usage = state.settings && !settings ? null : observed(state.usage);
            const compaction = observed(state.compaction);
            return { status: usage || compaction || settings ? 'observed' : 'unavailable',
                reason: usage ? undefined : 'No fresh usage observation for this session and checkout.',
                threadId: id, checkout: root, turnId: state.turnId ?? null,
                model: settings?.model ?? null, effort: settings?.effort ?? null, modelSource: settings?.source ?? null,
                modelObservedAt: settings?.observedAt ?? null,
                modelContextWindow: usage?.modelContextWindow ?? null,
                lastInputTokens: usage?.lastInputTokens ?? null, remainingTokens: null,
                usageSource: usage?.source ?? null, usageObservedAt: usage?.observedAt ?? null,
                compaction: compaction?.status ?? null, compactionSource: compaction?.source ?? null,
                compactionObservedAt: compaction?.observedAt ?? null };
        } catch {
            if (generation === activeCapture) clearTelemetry();
            return unavailableTelemetry('Could not verify the active Codex session.');
        }
    }));

    subscriptions.push(vscode.commands.registerCommand('sweetiebot.codex.openChatCheckout', async expectedThreadId => {
        const identity = await vscode.commands.executeCommand('sweetiebot.readCodexIdentity');
        if (!identity?.threadId || identity.threadId !== expectedThreadId) {
            throw new Error('The visible chat changed. Try the button again.');
        }
        const cwd = await chatCheckoutPath(identity.threadId);
        if (!(await fs.stat(cwd)).isDirectory()) throw new Error('The recorded checkout is not a folder.');
        if (await checkoutAlreadyOpen(cwd)) return { threadId: identity.threadId, cwd, alreadyOpen: true };
        // Opening the existing folder does not checkout a branch, interrupt a turn,
        // or rebind the worker. Keep this window and its drafts intact.
        await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(cwd), { forceNewWindow: true });
        return { threadId: identity.threadId, cwd };
    }));

    subscriptions.push(vscode.commands.registerCommand('sweetiebot.codex.startBlockerTask', async ({ cwd, prompt }) => {
        const root = await canonical(cwd);
        const folders = vscode.workspace.workspaceFolders || [];
        const roots = await Promise.all(folders.filter(folder => folder.uri.scheme === 'file').map(folder => canonical(folder.uri.fsPath)));
        if (!roots.includes(root) || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 24000) {
            throw new Error('The implementation task does not match this Codex workspace.');
        }
        // A new thread leaves every existing chat, draft and worker untouched.
        // Omit approval/model overrides so the configured defaults still apply.
        const started = await send('thread/start', { cwd: root });
        const threadId = started?.thread?.id;
        if (!threadId || await canonical(started.thread.cwd || started.cwd) !== root) {
            throw new Error('Codex did not confirm the implementation workspace.');
        }
        bindings.set(threadId, root);
        provider.navigateToRoute('/local/' + threadId);
        await vscode.commands.executeCommand('chatgpt.openSidebar');
        await send('turn/start', { threadId, cwd: root, clientUserMessageId: randomUUID(),
            input: [{ type: 'text', text: prompt, text_elements: [] }] });
        return { threadId, cwd: root };
    }));

    // Inform the visible chat about the isolated test clone. Unlike branch
    // switching, this deliberately does not migrate its cwd or interrupt work.
    subscriptions.push(vscode.commands.registerCommand('sweetiebot.codex.sendExperimentDirection', async ({ source, sourceBranch, destination, branch, expectedThreadId }) => {
        const identity = await vscode.commands.executeCommand('sweetiebot.readCodexIdentity');
        if (expectedThreadId && identity?.threadId !== expectedThreadId) {
            throw new Error('The original Codex chat changed; the trial notice was not sent to another chat.');
        }
        if (!identity?.threadId) return false;
        const thread = await read(identity.threadId);
        const original = await canonical(source);
        const sandbox = await canonical(destination);
        const cwd = await canonical(thread.cwd);
        const relative = path.relative(original, cwd);
        if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
            throw new Error('The visible Codex chat belongs to another checkout.');
        }
        if (sandbox === original || sandbox.startsWith(original + path.sep)) {
            throw new Error('The experiment must be outside the original checkout.');
        }
        const direction = scmToolkitExperimentDirection({ source: original, sourceBranch, destination: sandbox, branch });
        const input = [{ type: 'text', text: direction, text_elements: [] }];
        if (thread.status?.type === 'active') {
            const turns = await send('thread/turns/list', {
                threadId: identity.threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded'
            });
            const activeTurn = turns?.data?.[0];
            if (!activeTurn?.id || activeTurn.status !== 'inProgress') {
                throw new Error('Cannot identify the active Codex turn; the experiment remains available.');
            }
            await send('turn/steer', { threadId: identity.threadId, expectedTurnId: activeTurn.id, input });
        } else {
            await send('turn/start', { threadId: identity.threadId, cwd,
                clientUserMessageId: randomUUID(), input });
        }
        return true;
    }));

    const continuedResets = new Set();
    let limitLookup;
    subscriptions.push(vscode.commands.registerCommand('sweetiebot.codex.readRateLimitReset', async ({ threadId }) => {
        const identity = await vscode.commands.executeCommand('sweetiebot.readCodexIdentity');
        if (!threadId || identity?.threadId !== threadId) return { known: false };
        if (limitLookup && Date.now() - limitLookup.at < 30000) return limitLookup.result;
        const result = send('account/rateLimits/read', {}).then(value => {
            const windows = [value?.rateLimits?.primary, value?.rateLimits?.secondary].filter(Boolean);
            if (!windows.length) return { known: false };
            const exhausted = windows.filter(window => Number(window.usedPercent) >= 100);
            const resets = exhausted.map(window => Number(window.resetsAt) * 1000)
                .filter(reset => Number.isFinite(reset) && reset > Date.now() && reset < Date.now() + 31 * 86400000);
            return { known: true, limited: exhausted.length > 0, resetAt: resets.length ? Math.max(...resets) : null };
        }).catch(() => ({ known: false }));
        limitLookup = { at: Date.now(), result };
        return result;
    }));

    subscriptions.push(vscode.commands.registerCommand('sweetiebot.codex.continueAfterRateLimit', async ({ threadId, resetAt }) => {
        const identity = await vscode.commands.executeCommand('sweetiebot.readCodexIdentity');
        const key = threadId + ':' + resetAt;
        if (!threadId || identity?.threadId !== threadId || !Number.isFinite(resetAt)
            || Date.now() < resetAt || Date.now() - resetAt > 300000 || continuedResets.has(key)) return false;
        const thread = await read(threadId);
        if (thread.status?.type === 'active') return false;
        const turns = await send('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
        if (turns?.data?.[0]?.status !== 'failed') return false;
        continuedResets.add(key); // A lost response must not submit twice.
        await send('turn/start', { threadId, cwd: await canonical(thread.cwd), clientUserMessageId: randomUUID(),
            input: [{ type: 'text', text: 'Continue answering the unanswered requests in this conversation.', text_elements: [] }] });
        return true;
    }));

    subscriptions.push(vscode.commands.registerCommand('sweetiebot.codex.prepareWorkspaceHandoff', async ({ from }) => {
        await queueReady;
        const identity = await vscode.commands.executeCommand('sweetiebot.readCodexIdentity');
        if (!identity?.threadId) return identity?.composerFocus ? { draftOnly: true, composerFocus: identity.composerFocus } : null;
        const threadId = identity.threadId;
        if (handoffs.has(threadId)) throw new Error('This Codex chat is already changing checkouts.');
        const handoff = { id: randomUUID(), lease: coordinator?.deferAutomaticTurns(threadId) };
        handoffs.set(threadId, handoff);
        try {
            const thread = await read(threadId);
            const oldCwd = await canonical(bindings.get(threadId) ?? thread.cwd);
            const root = await canonical(from);
            let relative = path.relative(root, oldCwd);
            if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) relative = '';
            let wasActive = false;
            if (thread.status?.type === 'active') {
                if (!coordinator) throw new Error('This Codex version cannot safely move a running task. Wait for the turn to finish before switching checkouts.');
                const latestTurn = async () => (await send('thread/turns/list', {
                    threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded'
                }))?.data?.[0];
                const turn = await latestTurn();
                if (turn?.id && turn.status === 'inProgress') {
                    if (!handoff.userStopped) {
                        handoff.turnId = turn.id;
                        try { await send('turn/interrupt', { threadId, turnId: turn.id }); }
                        catch (error) {
                            // The turn may have finished while the interrupt was in flight.
                            if ((await latestTurn())?.status !== 'completed') throw error;
                        }
                    }
                    const deadline = Date.now() + 10000;
                    while ((await read(threadId)).status?.type === 'active') {
                        if (Date.now() >= deadline) throw new Error('Codex has not stopped writing in the previous checkout; the checkout was not switched.');
                        await new Promise(done => setTimeout(done, 100));
                    }
                    const stopped = await latestTurn();
                    if (stopped?.id !== turn.id) throw new Error('The active Codex turn changed during checkout preparation.');
                    wasActive = stopped.status === 'interrupted' && !handoff.userStopped;
                } else if ((await read(threadId)).status?.type === 'active') {
                    throw new Error('Cannot identify the active Codex turn; the checkout was not switched.');
                }
            }
            return { threadId, oldCwd, relative, wasActive, id: handoff.id,
                ...(wasActive ? { turnId: handoff.turnId } : {}),
                queuePaused: coordinator ? scmToolkitUserQueuePause(coordinator, threadId) : false,
                ...(identity.composerFocus ? { composerFocus: identity.composerFocus } : {}) };
        } catch (error) {
            handoffs.delete(threadId);
            handoff.lease?.[Symbol.dispose]();
            throw error;
        }
    }));
    subscriptions.push(vscode.commands.registerCommand('sweetiebot.codex.resumeWorkspaceHandoff', async plan => {
        await queueReady;
        const source = handoffs.get(plan.threadId);
        const handoff = source?.id === plan.id ? source : undefined;
        const lease = handoff?.lease ?? coordinator?.deferAutomaticTurns(plan.threadId);
        let checkoutVerified = false;
        try {
            const root = await canonical(plan.destination);
            const cwd = await canonical(path.join(root, plan.relative || ''));
            if (cwd !== root && !cwd.startsWith(root + path.sep)) throw new Error('Invalid Codex checkout handoff destination.');
            const previous = bindings.get(plan.threadId);
            bindings.set(plan.threadId, cwd);
            try {
                const params = { threadId: plan.threadId, cwd, excludeTurns: true };
                let resumed = await send('thread/resume', params);
                if (resumed?.thread?.id === plan.threadId && await canonical(resumed.cwd) !== cwd
                    && resumed.thread.status?.type === 'idle') {
                    // A loaded thread can ignore the cwd supplied to thread/resume.
                    await send('thread/settings/update', { threadId: plan.threadId, cwd });
                    resumed = await send('thread/resume', params);
                }
                if (resumed?.thread?.id !== plan.threadId || await canonical(resumed.cwd) !== cwd) {
                    throw new Error('Codex did not resume the same chat in the selected checkout.');
                }
                checkoutVerified = true;
                if (plan.queuePaused && !handoff) {
                    if (!coordinator) throw new Error('Codex could not restore the intentional queue pause.');
                    scmToolkitUserQueuePause(coordinator, plan.threadId, true);
                }
                if (plan.wasActive && !handoff?.userStopped && !submittedContinuations.has(plan.id)) {
                    if (resumed.thread.status?.type === 'active') throw new Error('Codex is already active; a duplicate continuation was not submitted.');
                    submittedContinuations.add(plan.id);
                    const admitted = !plan.journalWorkspace || await vscode.commands.executeCommand(
                        'sweetiebot.codexHandoff.consumeContinuation', { workspace: plan.journalWorkspace, id: plan.id });
                    if (admitted && !handoff?.userStopped) {
                        await send('turn/start', {
                            threadId: plan.threadId, cwd, clientUserMessageId: plan.id,
                            input: [{ type: 'text', text: plan.continuationText || 'Continue this task in the selected Git checkout: ' + cwd + '. Use it for file operations; preserve existing commit and staging instructions.', text_elements: [] }]
                        });
                    }
                }
            } finally {
                if (!checkoutVerified) {
                    if (previous) bindings.set(plan.threadId, previous);
                    else bindings.delete(plan.threadId);
                }
            }
            provider.navigateToRoute('/local/' + plan.threadId);
            await vscode.commands.executeCommand('chatgpt.openSidebar');
            // A late composer must never make a successfully resumed chat look paused.
            if (plan.composerFocus) void vscode.commands.executeCommand('sweetiebot.codexHandoff.restoreFocusWhenReady',
                { threadId: plan.threadId, state: plan.composerFocus }).catch(() => {});
            return { threadId: plan.threadId, cwd };
        } finally {
            if (checkoutVerified || !handoff) {
                if (handoff) handoffs.delete(plan.threadId);
                lease?.[Symbol.dispose]();
            }
        }
    }));
    return { dispose() {
        disposed = true;
        if (coordinator) scmToolkitLoadingCheckoutHandoff.add(coordinator);
        for (const item of subscriptions) item.dispose();
        if (guardedSend && connection.sendProviderRequest === guardedSend) connection.sendProviderRequest = originalSend;
        failPending();
        bindings.clear();
        for (const handoff of handoffs.values()) handoff.lease?.[Symbol.dispose]();
        handoffs.clear();
    } };
}
