// Snapshots are read-only. Explicit composer requests can restore focus or append a draft.
function scmToolkitRegisterCodexSnapshot(api) {
    const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
    const composerFocus = typeof scmToolkitComposerFocus === 'function' ? scmToolkitComposerFocus() : null;
    const reloadKey = 'sweetiebotReloadConversation';
    let restored = false;
    let checkoutVisibility = null;
    let pendingCheckout = null;
    let checkoutRequestId = 0;
    let shareGeneration = 0;
    let captureGeneration = 0;
    let clipboardRequestId = 0;
    let pendingClipboard;

    globalThis.scmToolkitReadCodexClipboard = () => new Promise((resolve, reject) => {
        if (pendingClipboard) {
            reject(new Error('A clipboard read is already pending.'));
            return;
        }
        const requestId = ++clipboardRequestId;
        const finish = (text, error) => {
            clearTimeout(timeout);
            pendingClipboard = undefined;
            if (error) reject(error);
            else resolve(text);
        };
        const timeout = setTimeout(() => finish(undefined, new Error('Clipboard read timed out.')), 1500);
        pendingClipboard = { requestId, finish };
        try {
            api.postMessage({ type: 'scm-toolkit-read-clipboard', requestId });
        } catch (error) {
            finish(undefined, error);
        }
    });

    const conversationId = (allowHidden = false) => {
        const locations = [
            window.location?.hash,
            window.location?.pathname,
            window.location?.search,
        ].filter(Boolean);
        for (const value of locations) {
            const local = String(value).match(new RegExp('(?:/local/|conversation(?:Id)?[=/:])(' + uuid.source + ')', 'i'));
            if (local) return local[1];
        }

        const fiberIdentities = new Set();
        for (const transcript of document.querySelectorAll('[data-thread-user-message-navigation-content]')) {
            if (!allowHidden && !transcript.getClientRects().length) continue;
            const fiberKey = Object.keys(transcript).find(key => key.startsWith('__reactFiber$'));
            let fiber = fiberKey ? transcript[fiberKey] : undefined;
            for (let depth = 0; fiber && depth < 80; depth++, fiber = fiber.return) {
                const props = fiber.memoizedProps;
                const value = [props?.threadId, props?.conversationId, props?.thread?.id, props?.conversation?.id]
                    .find(value => typeof value === 'string' && new RegExp('^' + uuid.source + '$', 'i').test(value));
                if (value) { fiberIdentities.add(value); break; }
            }
        }
        if (fiberIdentities.size === 1) return [...fiberIdentities][0];
        if (fiberIdentities.size > 1) return undefined;
        const selectors = [
            '[data-conversation-id]',
            '[data-thread-id]',
            '[data-session-id]',
        ];
        const identities = new Set();
        for (const element of document.querySelectorAll(selectors.join(','))) {
            if (!allowHidden && !element.getClientRects?.().length) continue;
            const values = [
                element.getAttribute?.('data-conversation-id'),
                element.getAttribute?.('data-thread-id'),
                element.getAttribute?.('data-session-id'),
                element.getAttribute?.('href'),
            ].filter(Boolean);
            for (const value of values) {
                const match = String(value).match(uuid);
                if (match) identities.add(match[0]);
            }
        }
        return identities.size === 1 ? [...identities][0] : undefined;
    };

    window.addEventListener('message', async event => {
        const request = event.data;
        if (request?.type === 'scm-toolkit-clipboard-result') {
            if (pendingClipboard && pendingClipboard.requestId === request.requestId) {
                const error = typeof request.text === 'string' ? undefined : new Error('Clipboard read failed.');
                pendingClipboard.finish(request.text, error);
            }
            return;
        }
        if (request?.type === 'scm-toolkit-cancel-capture') {
            ++captureGeneration;
            ++shareGeneration;
            return;
        }
        if (request?.type === 'scm-toolkit-cancel-share') {
            ++shareGeneration;
            return;
        }
        if (request?.type === 'scm-toolkit-checkout-visibility-result') {
            if (pendingCheckout?.threadId === request.threadId
                && pendingCheckout.requestId === request.requestId
                && conversationId() === request.threadId) {
                checkoutVisibility = { threadId: request.threadId, show: request.show === true };
                pendingCheckout = null;
                if (typeof MutationObserver !== 'undefined') scheduleCheckoutButton();
            }
            return;
        }
        if (request?.type === 'scm-toolkit-checkout-visibility-refresh') {
            checkoutVisibility = null;
            pendingCheckout = null;
            if (typeof MutationObserver !== 'undefined') scheduleCheckoutButton();
            return;
        }
        // Restore only after Codex announces its persisted state is ready.
        if (request?.type === 'persisted-atom-sync' && (!restored || request.scmToolkitDraftThread)) {
            restored = true;
            const state = api.getState?.();
            const saved = request.scmToolkitDraftThread ?? state?.[reloadKey];
            if (saved !== undefined) {
                const next = { ...state };
                delete next[reloadKey];
                api.setState?.(next); // Consume once, preserving unrelated VS Code state.
                if (typeof saved === 'string' && new RegExp('^' + uuid.source + '$', 'i').test(saved)) {
                    api.postMessage({ type: 'scm-toolkit-restore-conversation', conversationId: saved });
                }
            }
        }
        // Checkout requests cannot fall through into transcript export.
        if (typeof request?.id !== 'string') return;
        if (request.type === 'scm-toolkit-composer-prompt-request') {
            let inserted = false;
            try {
                const editors = [...document.querySelectorAll('[data-composer-body] .ProseMirror[contenteditable="true"], .ProseMirror[contenteditable="true"]')]
                    .filter(editor => editor.getClientRects().length && !editor.closest('.scm-toolkit-queue-editor'));
                const editor = editors.length === 1 ? editors[0] : undefined;
                const view = editor?.__scmToolkitComposer?.view ?? editor?.pmViewDesc?.view;
                const prompt = request.composerPrompt;
                if (view?.editable && !view.isDestroyed && typeof prompt === 'string' && prompt.trim() && prompt.length <= 12000) {
                    const { doc, schema, tr } = view.state;
                    const paragraph = schema.nodes.paragraph;
                    const lines = prompt.split(/\r\n|\r|\n/).map(line => paragraph.create(null, line ? schema.text(line) : null));
                    const empty = doc.childCount === 1 && doc.firstChild.type === paragraph && !doc.firstChild.childCount;
                    view.dispatch(empty ? tr.replaceWith(0, doc.content.size, lines) : tr.insert(doc.content.size, lines));
                    inserted = view.state.doc.lastChild?.eq(lines.at(-1)) === true;
                    if (inserted) editor.focus({ preventScroll: true });
                }
            } catch {
                // A changed or unavailable composer must leave the review linked for a retry.
            } finally {
                api.postMessage({ type: 'scm-toolkit-context-response', id: request.id, inserted });
            }
            return;
        }
        if (request.type === 'scm-toolkit-composer-focus-request' || request.type === 'scm-toolkit-context-request' && request.composerFocus) {
            const focused = await composerFocus?.restore(request.composerFocus?.state, conversationId, request.composerFocus?.threadId ?? undefined);
            api.postMessage({ type: 'scm-toolkit-context-response', id: request.id,
                focused: focused === true, focusRetry: focused === null });
            return;
        }
        if (request.type === 'scm-toolkit-chat-identity-request' || request.type === 'scm-toolkit-context-request' && request.identityOnly) {
            const hasConversation = [...document.querySelectorAll('[data-thread-user-message-navigation-content]')]
                .some(element => request.allowHidden || element.getClientRects().length);
            api.postMessage({ type: 'scm-toolkit-context-response', id: request.id, conversationId: conversationId(request.allowHidden), hasConversation, composerFocus: composerFocus?.capture() });
            return;
        }
        if (request.type !== 'scm-toolkit-context-request') return;
        if (request.reloadState === true) {
            const current = conversationId();
            const next = { ...(api.getState?.() ?? {}) };
            delete next[reloadKey];
            if (current) next[reloadKey] = current;
            api.setState?.(next);
            api.postMessage({
                type: 'scm-toolkit-context-response', id: request.id, conversationId: current
            });
            return;
        }
        if (request.shareOnly) {
            const generation = ++shareGeneration;
            const checkShare = () => {
                if (generation !== shareGeneration) throw new Error('Codex sharing was cancelled.');
                if (conversationId() !== request.shareOnly) throw new Error('The active chat changed; sharing stopped.');
            };
            const visible = element => element.getClientRects().length;
            const label = element => (element.getAttribute('aria-label') || element.textContent || '').trim();
            const waitFor = async (find, timeout = 15000) => {
                const until = Date.now() + timeout;
                while (Date.now() < until) {
                    checkShare();
                    const found = find();
                    if (found) return found;
                    await new Promise(resolve => setTimeout(resolve, 100));
                }
                throw new Error('Codex Share did not finish. Check the Share dialog and retry New PR.');
            };
            try {
                if (conversationId() !== request.shareOnly) throw new Error('Open the originating chat in this workspace before sharing.');
                const findCopy = () => [...document.querySelectorAll('[role="dialog"] button')]
                    .find(element => visible(element) && /^Copy(?: shared)? link$/i.test(label(element)));
                // A previous attempt can leave Share open while its snapshot is
                // still preparing. Reuse it rather than waiting for a hidden menu.
                if (!findCopy()) {
                    const menu = await waitFor(() => [...document.querySelectorAll('button')].find(element =>
                        visible(element) && label(element) === 'Chat actions'));
                    // The current dropdown opens on pointerdown, as it does
                    // for a physical mouse press; click() alone never opens it.
                    for (const type of ['pointerdown', 'pointerup']) {
                        menu.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true,
                            button: 0, pointerType: 'mouse', isPrimary: true }));
                    }
                    menu.click();
                    const share = await waitFor(() => [...document.querySelectorAll('[role="menuitem"]')]
                        .find(element => visible(element) && /^Share(?: chat)?(?:…|\.\.\.)?$/.test(label(element))));
                    share.click();
                }
                // Long chats with images prepare asynchronously before Copy is
                // enabled; publication remains owned by Codex's native dialog.
                const copy = await waitFor(() => {
                    const button = findCopy();
                    return button && !button.disabled ? button : null;
                }, 120000);
                // The native dialog owns publication, permissions and clipboard copying.
                // Require its public-audience notice; never widen a workspace audience.
                const dialog = copy.closest('[role="dialog"]');
                if (!/Anyone with the link/.test(dialog?.textContent || '')) {
                    throw new Error('Choose Anyone with the link in Codex Share before retrying New PR.');
                }
                checkShare();
                copy.click();
                // Copy link can leave the native dialog open. The host waits
                // for the verified clipboard URL instead of requiring closure.
                api.postMessage({ type: 'scm-toolkit-context-response', id: request.id, conversationId: request.shareOnly });
            } catch (error) {
                api.postMessage({ type: 'scm-toolkit-context-response', id: request.id, error: error.message });
            }
            return;
        }
        // Capture only visible composer labels at handoff time. Codex does not
        // provide a stable public API for a thread's historical model choices.
        const visible = item => item.getClientRects().length;
        // Fall back only within composer metadata controls. Never read the
        // editor, transcript, settings defaults, or open model-menu options.
        const controls = [...document.querySelectorAll(
            '[data-composer-body] button, [data-composer-body] [role="button"], ' +
            '[class*="ComposerLayoutFooter_"] button, [class*="ComposerLayoutFooter_"] [role="button"]'
        )].filter(visible);
        const effortPattern = '(?:Extra[- ]High|X-?High|Uber|Medium|Med|High|Low|Light)';
        const modelPattern = new RegExp('^(?:(?:Select|Change) +)?(?:Model *: *|Model +)?' +
            '((?:GPT[- ]?)?\\d+(?:\\.\\d+){0,2}(?:[- ]Codex)?)(?: +(' + effortPattern + '))?$', 'i');
        const effortLabel = new RegExp('^(?:(?:(?:Select|Change) +)?(?:Reasoning|Thinking)(?: +effort)? *:? *)?(' + effortPattern + ')$', 'i');
        const labels = item => [item.getAttribute('title'), item.getAttribute('aria-label'),
            item.innerText || item.textContent].filter(value => typeof value === 'string')
            .map(value => value.replace(/\s+/g, ' ').trim());
        const composerLabel = kind => {
            const preferred = [...document.querySelectorAll(
                '[data-composer-navigation-target="' + kind + '"]'
            )].filter(visible);
            for (const item of [...preferred, ...controls]) {
                for (const label of labels(item)) {
                    const match = (kind === 'model' ? modelPattern : effortLabel).exec(label);
                    if (match) return kind === 'model' ? match : match[1];
                }
            }
            return '';
        };
        const selected = composerLabel('model');
        const effort = composerLabel('reasoning') || selected?.[2] || '';
        const model = {
            name: selected ? (/^\d/.test(selected[1]) ? 'GPT-' : '') + selected[1] : '',
            effort: /^Uber$|^X-?High$/i.test(effort) ? 'Extra High'
                : /^Med$/i.test(effort) ? 'Medium' : /^Light$/i.test(effort) ? 'Low' : effort
        };
        if (request.modelOnly) {
            api.postMessage({ type: 'scm-toolkit-context-response', id: request.id, model });
            return;
        }
        // Use Codex's export, which loads history and preserves Markdown.
        // Never infer an export from the virtualized, rendered transcript.
        const current = conversationId(request.allowHidden);
        const generation = captureGeneration;
        try {
            if (!current || (request.expectedThreadId && current !== request.expectedThreadId))
                throw new Error('The active Codex chat changed during capture.');
            const visible = element => element.getClientRects().length;
            const label = element => (element.getAttribute('aria-label') || element.textContent || '').trim();
            const waitFor = async find => {
                const until = Date.now() + 5000;
                do {
                    if (generation !== captureGeneration) throw new Error('Codex capture was cancelled.');
                    if (conversationId(request.allowHidden) !== current)
                        throw new Error('The active Codex chat changed during capture.');
                    const found = find();
                    if (found) return found;
                    await new Promise(resolve => setTimeout(resolve, 50));
                } while (Date.now() < until);
                throw new Error('Codex Copy menu is unavailable. Open the originating chat and retry.');
            };
            const menu = await waitFor(() => [...document.querySelectorAll('button')]
                .find(element => visible(element) && label(element) === 'Chat actions'));
            for (const type of ['pointerdown', 'pointerup'])
                menu.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true,
                    button: 0, pointerType: 'mouse', isPrimary: true }));
            menu.click();
            const items = () => [...document.querySelectorAll('[role="menuitem"]')].filter(visible);
            const copy = await waitFor(() => items().find(element => /^Copy$/i.test(label(element))));
            for (const type of ['pointermove', 'pointerdown', 'pointerup'])
                copy.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true,
                    button: 0, pointerType: 'mouse', isPrimary: true }));
            copy.click();
            const item = await waitFor(() => items().find(element => request.copyDeepLink
                ? /^(?:Copy )?deeplink$/i.test(label(element))
                : /^(?:Copy as )?Markdown$/i.test(label(element))));
            item.click();
            api.postMessage({ type: 'scm-toolkit-context-response', id: request.id,
                conversationId: current, nativeCopy: request.copyDeepLink ? 'deeplink' : 'markdown', model });
        } catch (error) {
            api.postMessage({ type: 'scm-toolkit-context-response', id: request.id, error: error.message });
        }
    });

    // Place the action beside the existing chat actions, outside the transcript.
    if (typeof MutationObserver === 'undefined') return;
    const buttonId = 'scm-toolkit-open-chat-checkout';
    let scheduled = false;
    function mountCheckoutButton() {
        scheduled = false;
        const threadId = conversationId();
        const anchor = [...document.querySelectorAll('button')].find(button =>
            /^(Chat actions|Recent chats)(\b|\.)/i.test(button.getAttribute('aria-label') || '')
            && button.getClientRects().length
            && !button.closest('[data-thread-user-message-navigation-content]'));
        let button = document.getElementById(buttonId);
        if (!threadId) {
            checkoutVisibility = null;
            pendingCheckout = null;
            button?.remove();
            return;
        }
        if (checkoutVisibility?.threadId !== threadId && pendingCheckout?.threadId !== threadId) {
            checkoutVisibility = null;
            pendingCheckout = { threadId, requestId: ++checkoutRequestId };
            // Ask the native host; the DOM must never guess the chat's working directory.
            api.postMessage({ type: 'scm-toolkit-checkout-visibility-request',
                threadId, requestId: pendingCheckout.requestId });
        }
        if (!anchor || checkoutVisibility?.threadId !== threadId || !checkoutVisibility.show) {
            button?.remove();
            return;
        }
        if (!button) {
            button = document.createElement('button');
            button.id = buttonId;
            button.type = 'button';
            button.title = 'Open chat checkout in a new window';
            button.setAttribute('aria-label', 'Open chat checkout in a new window');
            button.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;flex:0 0 auto;border:0;border-radius:6px;background:transparent;color:inherit;cursor:pointer';
            button.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7h7l2 2h9v11H3zM14 3h7v7M21 3l-8 8"/></svg>';
            button.addEventListener('click', () => {
                const current = conversationId();
                if (current && checkoutVisibility?.threadId === current && checkoutVisibility.show)
                    api.postMessage({ type: 'scm-toolkit-open-chat-checkout', threadId: current });
            });
        }
        if (button.parentElement !== anchor.parentElement || button.nextElementSibling !== anchor) anchor.before(button);
    }
    function scheduleCheckoutButton() {
        if (scheduled) return;
        scheduled = true;
        requestAnimationFrame(mountCheckoutButton);
    }
    new MutationObserver(scheduleCheckoutButton).observe(document.documentElement, {
        childList: true, subtree: true, attributes: true, attributeFilter: ['aria-label'],
    });
    window.addEventListener('hashchange', scheduleCheckoutButton);
    scheduleCheckoutButton();
    if (typeof scmToolkitInstallRateLimitContinuation === 'function') scmToolkitInstallRateLimitContinuation(api, conversationId);
}
