// Native queue transactions keep attachments, neighboring IDs, and dispatch ownership.
(() => {
    'use strict';
    const PREFIX = 'sweetiebot.codex.queued-edit.';
    class QueueEdit {
        constructor(adapter, id, storage, notify = () => {}) {
            this.adapter = adapter;
            this.id = id;
            this.storage = storage;
            this.notify = notify;
            this.key = PREFIX + JSON.stringify([adapter.hostId, adapter.threadId, id]);
            this.phase = 'idle';
            this.text = '';
        }
        persist() {
            this.storage.setItem(this.key, JSON.stringify({
                hostId: this.adapter.hostId, threadId: this.adapter.threadId,
                messageId: this.id, text: this.text, receipt: this.receipt ?? null,
                original: this.original, owner: this.owner,
            }));
        }
        emit() { this.notify(this); }
        async hold() {
            if (typeof this.adapter.coordinator !== 'function') throw Error('Queue editing is unavailable in this Codex version.');
            const coordinator = await this.adapter.coordinator();
            if (typeof coordinator?.deferAutomaticTurns !== 'function') throw Error('Queue editing is unavailable in this Codex version.');
            this.lease = await coordinator.deferAutomaticTurns(this.adapter.threadId);
            if (typeof this.lease?.[Symbol.dispose] !== 'function' && typeof this.lease?.dispose !== 'function') {
                throw Error('The queue pause could not be confirmed.');
            }
        }
        release() {
            const lease = this.lease;
            this.lease = null;
            try { (lease?.[Symbol.dispose] ?? lease?.dispose)?.call(lease); } catch {}
        }
        async begin(recovery = null) {
            if (this.phase !== 'idle') return;
            this.phase = 'opening';
            this.emit();
            try {
                const current = this.adapter.actions.get(this.id);
                if (recovery?.receipt && !current) {
                    this.receipt = recovery.receipt;
                    this.original = recovery.original ?? recovery.receipt.message;
                    this.text = recovery.text;
                    this.persist();
                    await this.hold();
                } else {
                    if (!current || typeof current.text !== 'string'
                        || (current.submission && current.submission.status !== 'queued')) {
                        throw Error('This message is no longer available for editing.');
                    }
                    this.original = current;
                    this.text = recovery?.text ?? current.text;
                    // Refuse to remove the native item unless recovery can be saved.
                    this.persist();
                    await this.hold();
                    this.receipt = await this.adapter.actions.beginEdit(this.id);
                    if (!this.receipt) throw Error('This message has already left the queue.');
                    if (!recovery) { this.original = this.receipt.message; this.text = this.receipt.message.text; }
                    this.persist();
                }
                if (this.receipt.canRestore === false) { this.release(); throw Error('Codex cannot safely restore this message. Your saved text is retained.'); }
                this.phase = 'editing';
            } catch (error) {
                this.error = error.message;
                this.phase = 'error';
                if (!this.receipt) {
                    this.release();
                    if (!recovery) { try { this.storage.removeItem(this.key); } catch {} }
                }
            }
            this.emit();
        }
        checkOwnership() {
            const saved = this.storage.getItem(this.key);
            const record = saved ? JSON.parse(saved) : null;
            if (this.owner && record?.owner && record.owner !== this.owner) {
                this.moved = true;
                this.phase = 'error';
                this.error = 'This edit was resumed in another window. Your local text remains available.';
                this.release();
                this.emit();
                return false;
            }
            return true;
        }
        update(text) {
            this.text = text;
            try { if (!this.checkOwnership()) return; this.persist(); this.error = ''; }
            catch { this.error = 'Recovery could not be updated. Save this edit before closing the window.'; }
            this.emit();
        }
        finish(cancel = false) {
            if (this.inFlight) return this.inFlight;
            if (!this.checkOwnership() || this.moved) {
                if (cancel) { this.phase = 'closed'; this.emit(); }
                return Promise.resolve(false);
            }
            if (!this.receipt) {
                if (cancel) { this.phase = 'closed'; this.emit(); return Promise.resolve(true); }
                return Promise.resolve(false);
            }
            if (this.receipt.canRestore === false) return Promise.resolve(false);
            this.phase = 'saving';
            this.error = '';
            this.emit();
            this.inFlight = Promise.resolve().then(async () => {
                try {
                    // Never rebuild context or move the item to the end of the queue.
                    const receipt = {...this.receipt, message: {...this.receipt.message,
                        text: cancel ? this.original.text : this.text}};
                    if (cancel || this.text === this.original.text) {
                        await this.adapter.actions.restoreEdit(receipt);
                    } else {
                        // Restore is native Undo: server queues deliberately reuse
                        // its old serialized input. Edited text must use native Send
                        // with edit-position metadata, just like Codex's own editor.
                        const context = {...receipt.message.context, prompt:this.text};
                        receipt.message.context = context;
                        const editPosition = {
                            messageId:this.receipt.message.id,
                            previousMessageId:this.receipt.previousMessageId,
                            nextMessageId:this.receipt.nextMessageId,
                            serverSubmission:this.receipt.serverSubmission,
                            preserveSerializedContext:this.receipt.preserveSerializedContext,
                            multiUserMessageSender:this.receipt.message.multiUserMessageSender ?? null,
                            isImageEditFollowUp:context.isImageEditFollowUp,
                            turnTrigger:context.turnTrigger,
                            restoredPromptContext:context.restoredPromptContext,
                        };
                        const result = await this.adapter.actions.send(receipt.message, {
                            // Local acceptance waits for automatic processing, which
                            // this editor deliberately holds until saving completes.
                            acceptLocally:false, queueModeOverride:'queue-only', editPosition,
                        });
                        if (!['queued','sent'].includes(result?.status)) throw Error('Queue edit was not accepted.');
                    }
                    try { this.storage.removeItem(this.key); } catch {}
                    this.phase = 'closed';
                    this.release();
                    this.emit();
                    return true;
                } catch {
                    this.error = 'Could not save to the queue. Your edit is retained and the queue is still paused. Retry Save or Cancel.';
                    this.phase = 'error';
                    this.emit();
                    return false;
                } finally { this.inFlight = null; }
            });
            return this.inFlight;
        }
    }
    class QueuePause {
        constructor(adapter, notify = () => {}) {
            this.adapter = adapter;
            this.notify = notify;
        }
        async readHostPause(coordinator) {
            if (this.adapter.hostId !== 'local' || this.legacyHost) return;
            const state = await coordinator.deferAutomaticTurns(this.adapter.threadId, 'sweetiebot-user-pause');
            if (typeof state === 'boolean') return state;
            // Older hosts ignore the extra argument and acquire a real lease.
            // Releasing it can wake the queue, so never repeat this probe on
            // subsequent native store notifications (including dispatch itself).
            this.legacyHost = true;
            (state?.[Symbol.dispose] ?? state?.dispose)?.call(state);
        }
        async refresh() {
            if (this.pending || this.disposed || this.legacyHost || this.adapter.hostId !== 'local') return;
            this.pending = true;
            try {
                const paused = await this.readHostPause(await this.adapter.coordinator());
                if (!this.disposed && paused !== undefined) this.hostPaused = paused;
            } catch { /* The composer may be reconnecting to its host. */ }
            finally { this.pending = false; this.notify(this); }
        }
        async toggle() {
            if (this.pending || this.disposed) return;
            this.error = '';
            if (this.lease) {
                try {
                    (this.lease[Symbol.dispose] ?? this.lease.dispose).call(this.lease);
                    this.lease = null;
                } catch { this.error = 'Could not resume the queue. Try Resume again.'; }
                this.notify(this);
                return;
            }
            this.pending = true;
            this.notify(this);
            try {
                const coordinator = await this.adapter.coordinator();
                if (typeof coordinator?.deferAutomaticTurns !== 'function') throw Error('Unsupported');
                const paused = await this.readHostPause(coordinator);
                if (this.disposed) return;
                if (paused !== undefined) {
                    this.hostPaused = await coordinator.deferAutomaticTurns(this.adapter.threadId, 'sweetiebot-user-pause', !paused);
                } else {
                    const lease = await coordinator.deferAutomaticTurns(this.adapter.threadId);
                    if (typeof (lease?.[Symbol.dispose] ?? lease?.dispose) !== 'function') throw Error('Unsupported');
                    if (this.disposed) (lease[Symbol.dispose] ?? lease.dispose).call(lease);
                    else this.lease = lease;
                }
            } catch { this.error = 'Queue pause is unavailable in this Codex version.'; }
            finally { this.pending = false; this.notify(this); }
        }
        dispose() {
            this.disposed = true;
            const lease = this.lease;
            this.lease = null;
            try { (lease?.[Symbol.dispose] ?? lease?.dispose)?.call(lease); } catch {}
        }
    }
    if (globalThis.__SCM_TOOLKIT_QUEUE_EDIT_TEST__) {
        Object.assign(globalThis.__SCM_TOOLKIT_QUEUE_EDIT_TEST__, {QueueEdit, QueuePause, PREFIX});
        return;
    }
    if (globalThis.scmToolkitQueuedEditUi) return;
    globalThis.scmToolkitQueuedEditUi = true;
    const sessions = new Map();
    const pausedQueues = new Map();
    const storage = localStorage;
    const OWNER_KEY = PREFIX + 'owner';
    let owner = sessionStorage.getItem(OWNER_KEY);
    if (!owner) { owner = crypto.randomUUID(); sessionStorage.setItem(OWNER_KEY, owner); }
    const style = document.createElement('style');
    style.textContent = `
      :root[data-codex-window-type="extension"] [data-composer-rail] button:not(.scm-toolkit-queue-save):not(.scm-toolkit-queue-cancel) {
        color:var(--scm-toolkit-queue-accent,var(--color-codex-drop-overlay,var(--vscode-focusBorder))) !important;
      }
      :root[data-codex-window-type="extension"] [data-scm-toolkit-queue-preview] :is(.text-secondary,.text-codex-description) { color:var(--vscode-input-foreground,var(--vscode-foreground)) !important; }
      [data-scm-toolkit-queue-preview] { cursor:text; }
      [data-scm-toolkit-queue-id] button[aria-label="Queued message actions"] { display:none !important; }
      .scm-toolkit-queue-pause { display:var(--scm-toolkit-queue-pause-display,none); align-items:center; gap:6px; padding:4px 8px; }
      .scm-toolkit-queue-pause:has(button[aria-pressed="true"]) { display:flex; }
      .scm-toolkit-queue-pause button { display:inline-flex; align-items:center; justify-content:center; width:24px; height:24px; border:0; border-radius:4px; padding:3px; background:transparent; color:var(--scm-toolkit-queue-accent,var(--vscode-focusBorder)); cursor:pointer; font:inherit; font-size:12px; }
      .scm-toolkit-queue-pause button:hover { background:var(--vscode-toolbar-hoverBackground); }
      .scm-toolkit-queue-pause [role=status] { font-size:12px; color:var(--vscode-descriptionForeground); }
      .scm-toolkit-queue-editor { min-width:0; padding:8px; border:1px solid var(--vscode-focusBorder,#888); border-radius:8px; background:var(--vscode-input-background); margin:4px 0; }
      .scm-toolkit-queue-editor textarea { display:block; box-sizing:border-box; width:100%; min-height:72px; max-height:40vh; overflow-y:auto; resize:vertical; border:0; outline:0; background:transparent; color:inherit; font:inherit; line-height:1.5; white-space:pre-wrap; }
      .scm-toolkit-queue-editor footer { display:flex; align-items:center; flex-wrap:wrap; gap:6px; font-size:12px; }
      .scm-toolkit-queue-editor [role=status] { flex:1 1 100%; opacity:.8; }
      .scm-toolkit-queue-editor button { border:0; border-radius:4px; padding:3px 8px; background:var(--vscode-button-secondaryBackground); color:inherit; cursor:pointer; }
      .scm-toolkit-queue-editor .scm-toolkit-queue-save { margin-inline-start:auto; }
      .scm-toolkit-queue-editor .scm-toolkit-queue-cancel { width:24px; height:24px; padding:0; background:transparent; color:var(--vscode-descriptionForeground,inherit); font-size:18px; line-height:1; }
      .scm-toolkit-queue-editor .scm-toolkit-queue-cancel:hover { background:var(--vscode-toolbar-hoverBackground,rgba(127,127,127,.15)); color:var(--vscode-foreground,inherit); }
      .scm-toolkit-queue-editor .scm-toolkit-queue-cancel:focus-visible { outline:1px solid var(--vscode-focusBorder,#888); outline-offset:1px; }
    `;
    document.head.append(style);
    const autoSize = field => {
        const scroll = field.scrollTop;
        field.style.height = 'auto';
        field.style.height = Math.min(Math.max(72, field.scrollHeight), Math.max(72, window.innerHeight * .4)) + 'px';
        field.scrollTop = scroll;
    };
    function adapterFor(row) {
        const id = row.dataset.scmToolkitQueueId;
        const host = row.dataset.scmToolkitQueueHost;
        const matches = [...(globalThis.scmToolkitQueuedEditStores?.values() ?? [])].filter(a =>
            String(a.hostId) === host && a.actions.get(id));
        return matches.length === 1 ? matches[0] : null;
    }
    function stableHost(row) {
        let child = row;
        for (let parent = row.parentElement; parent && parent !== document.body; child = parent, parent = parent.parentElement) {
            if (parent.querySelector('[data-composer-body]')) return {host:parent, before:child};
        }
        return null;
    }
    function mount(adapter, id, anchor, recovery = null) {
        const sessionKey = JSON.stringify([adapter.hostId, adapter.threadId, id]);
        if (sessions.has(sessionKey)) { sessions.get(sessionKey).field.focus(); return; }
        const box = document.createElement('div');
        box.className = 'scm-toolkit-queue-editor';
        box.setAttribute('role', 'group');
        box.setAttribute('aria-label', 'Edit queued message');
        const field = document.createElement('textarea');
        field.setAttribute('aria-label', 'Queued message text');
        field.spellcheck = true;
        const footer = document.createElement('footer');
        const status = document.createElement('span');
        status.setAttribute('role', 'status');
        const save = document.createElement('button'); save.type = 'button'; save.textContent = 'Save';
        save.className = 'scm-toolkit-queue-save';
        const cancel = document.createElement('button'); cancel.type = 'button'; cancel.textContent = '×';
        cancel.className = 'scm-toolkit-queue-cancel';
        cancel.setAttribute('aria-label', 'Cancel edit'); cancel.title = 'Cancel edit';
        footer.append(status, cancel, save); box.append(field, footer);
        let focused = false;
        const edit = new QueueEdit(adapter, id, storage, state => {
            if (state.phase === 'closed') { box.remove(); sessions.delete(sessionKey); return; }
            field.readOnly = state.moved || state.receipt?.canRestore === false;
            field.disabled = state.phase === 'opening' || state.phase === 'saving' || !state.receipt;
            save.disabled = state.moved || field.disabled || state.receipt?.canRestore === false;
            cancel.disabled = state.phase === 'opening' || state.phase === 'saving' || state.receipt?.canRestore === false;
            status.textContent = state.error || (state.phase === 'saving' ? 'Saving…' : state.phase === 'opening' ? 'Pausing queue…' : 'Queue paused while you edit. Leaving the editor saves your changes.');
            if (document.activeElement !== field && field.value !== state.text) field.value = state.text;
            autoSize(field);
            if (state.phase === 'editing' && !focused && field.isConnected) { focused = true; field.focus(); }
        });
        edit.owner = owner;
        sessions.set(sessionKey, {edit, box, field, anchor, focus() {
            if (edit.phase === 'editing' && field.isConnected) { focused = true; field.focus(); }
        }});
        anchor.parent.insertBefore(box, anchor.before?.parentElement === anchor.parent ? anchor.before : null);
        field.addEventListener('input', () => { edit.update(field.value); autoSize(field); });
        field.addEventListener('keydown', event => {
            // Native composer shortcuts must never intercept editing keys or
            // IME Enter and accidentally submit a different queued message.
            event.stopPropagation();
            if (event.isComposing) return;
            if (event.key === 'Escape' || (event.key === 'Enter' && (event.metaKey || event.ctrlKey))) {
                event.preventDefault(); event.stopPropagation(); void edit.finish(event.key === 'Escape');
            }
        });
        save.addEventListener('click', () => void edit.finish());
        cancel.addEventListener('click', () => void edit.finish(true));
        box.addEventListener('focusout', () => setTimeout(() => {
            // React can briefly detach/reparent this editor. Losing focus to
            // the document body is not a request to commit an unfinished edit.
            if (!box.contains(document.activeElement) && document.activeElement !== document.body
                && document.activeElement !== document.documentElement && edit.phase === 'editing') void edit.finish();
        }, 250));
        void edit.begin(recovery);
    }
    document.addEventListener('click', event => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        const preview = event.target.closest?.('[data-scm-toolkit-queue-preview]');
        const row = preview?.closest('[data-scm-toolkit-queue-id]');
        if (!row) return;
        const adapter = adapterFor(row), fallback = stableHost(row);
        if (!adapter || !fallback) return;
        event.preventDefault(); event.stopImmediatePropagation();
        mount(adapter, row.dataset.scmToolkitQueueId, {
            // Native beginEdit removes the row and may unmount its entire rail.
            // Keep the editor in the stable composer from its first render.
            parent:fallback.host, before:fallback.before, fallback,
        });
    }, true);
    document.addEventListener('keydown', event => {
        if ((event.key === 'Enter' || event.key === ' ') && event.target.matches?.('[data-scm-toolkit-queue-preview]')) {
            event.preventDefault(); event.target.click();
        }
    }, true);
    function maintain() {
        const visible = new Set();
        for (const row of document.querySelectorAll('[data-scm-toolkit-queue-id]')) {
            const adapter = adapterFor(row);
            if (!adapter) continue;
            const key = JSON.stringify([adapter.hostId, adapter.threadId]);
            if (visible.has(key)) continue;
            visible.add(key);
            let entry = pausedQueues.get(key);
            if (!entry) {
                const bar = document.createElement('div'); bar.className = 'scm-toolkit-queue-pause';
                const button = document.createElement('button'); button.type = 'button';
                const message = document.createElement('span'); message.setAttribute('role', 'status');
                bar.append(button, message);
                const renderButton = (state = {}) => {
                    const paused = Boolean(state.hostPaused || state.lease);
                    const label = state.pending ? 'Updating queue…' : paused ? 'Resume queue' : 'Pause queue';
                    const icon = paused ? 'play' : 'pause';
                    if (button.dataset.icon !== icon) {
                        button.innerHTML = '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">'
                            + (paused ? '<path d="M4 2v12l10-6z"/>' : '<path d="M3 2h4v12H3zM9 2h4v12H9z"/>') + '</svg>';
                        button.dataset.icon = icon;
                    }
                    button.setAttribute('aria-label', label);
                    button.title = paused ? 'Resume automatic queued sends' : 'Pause automatic queued sends; the current response continues';
                    button.disabled = Boolean(state.pending);
                    button.setAttribute('aria-pressed', String(paused));
                    const text = state.error || (paused ? 'Queued messages are paused' : '');
                    if (message.textContent !== text) message.textContent = text;
                };
                const pause = new QueuePause(adapter, renderButton);
                renderButton();
                button.addEventListener('click', () => { void pause.toggle(); });
                entry = {bar, pause}; pausedQueues.set(key, entry);
                void pause.refresh();
            }
            const rail = row.closest('[data-composer-rail-item]');
            const host = rail?.firstElementChild || row.parentElement;
            if (host && entry.bar.parentElement !== host) host.prepend(entry.bar);
        }
        for (const [key, entry] of pausedQueues) if (!visible.has(key)) entry.bar.remove();
        for (const button of document.querySelectorAll('[data-composer-rail] button')) {
            if (button.textContent.trim() !== 'View changes') continue;
            const text = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
            while (text.nextNode()) {
                if (text.currentNode.nodeValue.includes('View changes')) {
                    text.currentNode.nodeValue = text.currentNode.nodeValue.replace('View changes', 'Changes');
                }
            }
            if (button.getAttribute('aria-label') === 'View changes') button.setAttribute('aria-label', 'Changes');
        }
        for (const {edit, box, anchor, focus} of sessions.values()) {
            if (box.isConnected) continue;
            if (anchor.fallback.host.isConnected) {
                const {host, before} = anchor.fallback;
                host.insertBefore(box, before?.parentElement === host ? before : null);
                focus();
            } else if (edit.phase === 'editing') void edit.finish();
        }
    }
    new MutationObserver(() => { try { maintain(); } catch {} }).observe(document.documentElement, {childList:true, subtree:true});
    window.addEventListener('scm-toolkit-queue-store', ({detail: adapter}) => {
        const key = JSON.stringify([adapter.hostId, adapter.threadId]);
        void pausedQueues.get(key)?.pause.refresh();
    });
    maintain();
    window.addEventListener('pagehide', () => {
        for (const {pause} of pausedQueues.values()) pause.dispose();
        pausedQueues.clear();
    });
    window.addEventListener('storage', event => {
        for (const {edit} of sessions.values()) if (event.key === edit.key) {
            try { edit.checkOwnership(); } catch {}
        }
    });
    const offered = new Set();
    function recover(adapter) {
        const host = document.querySelector('[data-composer-surface-variant]');
        if (!host || !adapter) return;
        for (let i = 0; i < storage.length; i++) {
            const key = storage.key(i);
            if (!key?.startsWith(PREFIX)) continue;
            let entry;
            try { entry = JSON.parse(storage.getItem(key)); } catch { continue; }
            if (!entry?.original || entry.threadId !== adapter.threadId || entry.hostId !== adapter.hostId) continue;
            const sessionKey = JSON.stringify([adapter.hostId, adapter.threadId, entry.messageId]);
            if (sessions.has(sessionKey) || offered.has(key)) continue;
            offered.add(key);
            if (!entry.receipt || entry.receipt.canRestore === false) {
                const button = document.createElement('button'); button.type = 'button';
                button.textContent = 'Show interrupted queued-message edit';
                button.addEventListener('click', () => {
                    const box = document.createElement('div'); box.className = 'scm-toolkit-queue-editor';
                    const note = document.createElement('p'); note.textContent = 'Queue status could not be confirmed. This saved text is retained for manual recovery.';
                    const field = document.createElement('textarea'); field.readOnly = true; field.value = entry.text; field.setAttribute('aria-label','Saved queued message');
                    box.append(note, field); button.replaceWith(box); autoSize(field);
                });
                host.prepend(button); continue;
            }
            const existing = adapter.actions.get(entry.receipt.message.id);
            if (existing?.text === entry.text) { storage.removeItem(key); continue; }
            const anchor = {parent:host, before:host.firstChild, fallback:{host,before:host.firstChild}};
            if (entry.owner === owner) mount(adapter, entry.messageId, anchor, entry);
            else {
                const button = document.createElement('button'); button.type = 'button';
                button.textContent = 'Resume saved queued-message edit';
                button.addEventListener('click', () => { button.remove(); mount(adapter, entry.messageId, anchor, entry); });
                host.prepend(button);
            }
        }
    }
    window.addEventListener('scm-toolkit-queue-store', event => {
        try { recover(event.detail); } catch {}
    });
    try { recover(globalThis.scmToolkitQueuedEditCurrent); } catch {}
})();
