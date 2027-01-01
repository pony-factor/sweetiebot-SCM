function scmToolkitBranchStripSearchName(query) {
    const search = String(query || '').trim();
    const qualifiedBranch = search.match(/^[a-z0-9-]+:([^/:\s][^:\s]*)$/i);
    return qualifiedBranch?.[1] ?? search;
}

// Git refs are case-sensitive; a substring or a case-insensitive match is not
// enough to automatically navigate away from the current worktree.
function scmToolkitPastedBranchMatch(branches, query) {
    const name = scmToolkitBranchStripSearchName(query);
    const matches = name ? branches.filter(item => item.name === name) : [];
    return matches.length === 1 ? matches[0] : undefined;
}

// Preserve branch order and featured membership when searching by name.
function scmToolkitFilterBranchStrip(branches, featuredCount, query) {
    const needle = scmToolkitBranchStripSearchName(query).toLowerCase();
    if (!needle) return { branches, featuredCount };
    const matching = [];
    let matchingFeatured = 0;
    branches.forEach((item, index) => {
        if (item.name.toLowerCase().includes(needle)) {
            matching.push(item);
            if (index < featuredCount) matchingFeatured++;
        }
    });
    return { branches: matching, featuredCount: matchingFeatured };
}

// Keep recent branch visits ahead of branches with only recent commits.
function scmToolkitSortBranchStrip(branches, recent = {}) {
    return [...branches].sort((a, b) =>
        (Number(recent[b.name]) || 0) - (Number(recent[a.name]) || 0)
        || (Number(b.modified) || 0) - (Number(a.modified) || 0)
        || a.name.localeCompare(b.name));
}

// Avoid rebuilding the branch list (and briefly repainting PR pills) when a
// background refresh returns the same verified information.
function scmToolkitBranchStripSameSnapshot(branches, featuredCount, prStatus, remoteStatus, next) {
    return featuredCount === (next?.featuredCount ?? 0)
        && prStatus === (next?.prStatus ?? 'unavailable')
        && remoteStatus === (next?.remoteStatus ?? 'unavailable')
        && JSON.stringify(branches) === JSON.stringify(Array.isArray(next?.branches) ? next.branches : []);
}

function scmToolkitBranchStripPrLabel(pr) {
    return pr?.number ? `#${pr.number}` : 'PR';
}

function scmToolkitBranchStripPlacement(rect, viewportWidth, viewportHeight, contentHeight) {
    const margin = 8, gap = 4;
    const width = Math.max(0, Math.min(Math.max(320, rect.width), 420, viewportWidth - margin * 2));
    const above = Math.max(0, rect.top - margin - gap);
    const below = Math.max(0, viewportHeight - margin - rect.bottom - gap);
    const desired = Math.min(360, contentHeight);
    const placeBelow = below >= desired || below >= above;
    const height = Math.min(desired, placeBelow ? below : above);
    return { width, height,
        left: Math.max(margin, Math.min(rect.left, viewportWidth - width - margin)),
        top: placeBelow ? rect.bottom + gap : rect.top - height - gap };
}

// A compact, vertical branch popup opened from the existing SCM branch button.
// The native branch picker stays available as the overflow action and elsewhere.
function scmToolkitCreateBranchStrip(widget, commands, notifications, settings, openNativePicker, trigger) {
    const doc = widget.element.ownerDocument;
    const win = doc.defaultView;
    const bar = doc.createElement('div');
    // The native browser overlay manager tracks context views so its separate
    // composited surface yields to this popup and returns when it is removed.
    bar.className = 'scm-toolkit-branch-strip context-view';
    bar.setAttribute('role', 'dialog');
    bar.setAttribute('aria-label', 'Git branches');
    const filterInput = doc.createElement('input');
    filterInput.type = 'search';
    filterInput.className = 'scm-toolkit-branch-strip-filter';
    filterInput.placeholder = 'Filter branches';
    filterInput.setAttribute('aria-label', 'Filter branches');
    filterInput.setAttribute('autocomplete', 'off');
    filterInput.spellcheck = false;
    const scroll = doc.createElement('div');
    scroll.className = 'scm-toolkit-branch-strip-scroll';
    scroll.setAttribute('aria-label', 'Branches');
    scroll.setAttribute('tabindex', '0');
    const rows = doc.createElement('div');
    rows.className = 'scm-toolkit-branch-strip-rows';
    scroll.append(rows);
    const nativeButton = doc.createElement('button');
    nativeButton.type = 'button';
    nativeButton.className = 'scm-toolkit-branch-strip-native codicon codicon-ellipsis';
    nativeButton.title = 'Open Git branch and tag picker';
    nativeButton.setAttribute('aria-label', nativeButton.title);
    nativeButton.addEventListener('click', event => {
        close();
        openNativePicker(event);
    });
    const header = doc.createElement('div');
    header.className = 'scm-toolkit-branch-strip-header';
    header.append(filterInput, nativeButton);
    bar.append(header, scroll);

    let repository, branch, base, pickerReady = false, panelMode = false, disposed = false;
    let generation = 0, refreshedAt = 0, refreshedRepository = '';
    let refreshTimer, pending = false, knownBranches = [], lastFeaturedCount = 0;
    let lastPrStatus = 'unavailable', lastRemoteStatus = 'available', showingLoading = false;
    let renderedLocalPreview = false, pendingPaste = null;
    let repositoryIdRequest, recentRepositoryId;
    const recentKey = id => `sweetiebot.branchRecent.v1:${id}`;
    const readRecentBranches = id => {
        try {
            return Object.assign(Object.create(null), JSON.parse(win.localStorage.getItem(recentKey(id)) || '{}'));
        } catch { return Object.create(null); }
    };
    const rememberBranch = (id, name, stamp) => {
        if (!id || !name) return;
        const visits = readRecentBranches(id);
        visits[name] = Math.max(Number(visits[name]) || 0, stamp);
        const recent = Object.entries(visits)
            .filter(([, time]) => Number.isFinite(Number(time)))
            .sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, 60);
        try { win.localStorage.setItem(recentKey(id), JSON.stringify(Object.fromEntries(recent))); }
        catch { /* Storage can be disabled. */ }
    };
    const recordVisit = async () => {
        const uri = repository, name = branch, stamp = Date.now();
        if (!uri || !name || !doc.hasFocus()) return;
        try {
            repositoryIdRequest ??= commands.executeCommand('sweetiebot.branchStripRepositoryId', uri);
            const id = await repositoryIdRequest;
            if (disposed || repository !== uri) return;
            recentRepositoryId = id;
            rememberBranch(id, name, stamp);
        } catch {
            if (repository === uri) repositoryIdRequest = undefined;
        }
    };
    let opened = false;
    trigger.setAttribute('aria-haspopup', 'dialog');
    trigger.setAttribute('aria-expanded', 'false');
    const close = (restoreFocus = false) => {
        opened = false;
        showingLoading = false;
        renderedLocalPreview = false;
        filterInput.value = '';
        pendingPaste = null;
        generation++; // Reject refresh results arriving after close.
        bar.remove();
        trigger.setAttribute('aria-expanded', 'false');
        if (restoreFocus && trigger.isConnected) trigger.focus();
    };
    const position = () => {
        const rect = trigger.getBoundingClientRect();
        // Establish the final width before measuring wrapped notes and rows.
        const initial = scmToolkitBranchStripPlacement(rect, win.innerWidth, win.innerHeight, 360);
        bar.style.width = `${initial.width}px`;
        const placement = scmToolkitBranchStripPlacement(rect, win.innerWidth, win.innerHeight,
            header.getBoundingClientRect().height + rows.getBoundingClientRect().height + 2);
        for (const property of ['width', 'height', 'left', 'top']) {
            bar.style[property] = `${placement[property]}px`;
        }
    };

    const render = (list, featuredCount, prStatus, remoteStatus = lastRemoteStatus, preserveScroll = true) => {
        const recentBranches = readRecentBranches(recentRepositoryId);
        const filtered = scmToolkitFilterBranchStrip(list, featuredCount, filterInput.value);
        list = scmToolkitSortBranchStrip(filtered.branches, recentBranches);
        const previousScroll = preserveScroll ? scroll.scrollTop : 0;
        const viewportTop = scroll.getBoundingClientRect().top;
        const anchor = previousScroll && [...rows.children].find(row =>
            row.dataset.branch && row.getBoundingClientRect().bottom > viewportTop);
        const anchorOffset = anchor && anchor.getBoundingClientRect().top - viewportTop;
        let replacementAnchor;
        const fragment = doc.createDocumentFragment();
        if (remoteStatus === 'loading' || prStatus === 'loading') {
            const note = doc.createElement('span');
            note.className = 'scm-toolkit-branch-strip-note';
            note.textContent = 'Checking origin and pull requests…';
            fragment.append(note);
        } else if (remoteStatus !== 'available' || prStatus !== 'available') {
            const note = doc.createElement('span');
            note.className = 'scm-toolkit-branch-strip-note';
            note.textContent = remoteStatus !== 'available'
                ? 'Origin unavailable — local branches only'
                : 'PR status unavailable';
            fragment.append(note);
        }
        const section = title => {
            const heading = doc.createElement('span');
            heading.className = 'scm-toolkit-branch-strip-section';
            heading.textContent = title;
            fragment.append(heading);
        };
        let seenOther = false;
        list.forEach((item, index) => {
            const isRecent = Number(recentBranches[item.name]) > 0;
            if (!index) section(isRecent ? 'Recently used' : 'Branches');
            else if (!isRecent && !seenOther) {
                section('Other branches');
                seenOther = true;
            }
            const button = doc.createElement('button');
            button.type = 'button';
            button.dataset.branch = item.name;
            if (anchor && item.name === anchor.dataset.branch) replacementAnchor = button;
            button.className = 'scm-toolkit-branch-strip-item';
            const isCurrent = item.name === branch;
            button.classList.toggle('current', isCurrent);
            button.setAttribute('aria-current', isCurrent ? 'true' : 'false');
            const locations = [item.local && 'local', item.origin && settings.remote]
                .filter(Boolean).join(' + ');
            const pr = item.pr;
            const state = pr?.number ? `PR #${pr.number} (${String(pr.state || 'unknown').toLowerCase()})`
                : item.hasPr === true ? 'has a PR'
                : item.merged ? 'merged into base'
                : item.hasPr === null ? 'PR status unknown' : 'no PR';
            button.title = `${item.name} (${locations || 'unknown location'}; ${state})`;
            button.setAttribute('aria-label', `Check out ${button.title}`);
            const icon = (name, title) => {
                const el = doc.createElement('span');
                el.className = `codicon codicon-${name}`;
                el.title = title;
                el.setAttribute('aria-hidden', 'true');
                return el;
            };
            const label = doc.createElement('span');
            label.className = 'scm-toolkit-branch-strip-label';
            label.textContent = item.name;
            button.append(label);
            const metadata = doc.createElement('span');
            metadata.className = 'scm-toolkit-branch-strip-metadata';
            if (item.local) metadata.append(icon('git-branch', 'Local branch'));
            if (item.origin) metadata.append(icon('cloud', `On ${settings.remote}`));
            if (item.hasPr === true) {
                const badge = doc.createElement('span');
                badge.className = 'scm-toolkit-branch-strip-pr';
                badge.textContent = scmToolkitBranchStripPrLabel(pr);
                badge.title = pr?.url ? `${state}: ${pr.url}` : state;
                metadata.append(badge);
            }
            button.append(metadata);
            button.disabled = pending;
            button.addEventListener('click', () => {
                if (pending || !repository) return;
                if (isCurrent) close(true);
                else void checkout(item.name);
            });
            fragment.append(button);
        });
        if (!list.length) {
            const label = doc.createElement('span');
            label.className = 'scm-toolkit-branch-strip-note';
            label.textContent = filterInput.value.trim() ? 'No matching branches' : 'No branches found';
            fragment.append(label);
        }
        rows.replaceChildren(fragment);
        if (opened) position();
        if (replacementAnchor) {
            scroll.scrollTop += replacementAnchor.getBoundingClientRect().top
                - scroll.getBoundingClientRect().top - anchorOffset;
        } else {
            scroll.scrollTop = previousScroll;
        }
        if (opened && !pending && pendingPaste !== null && pendingPaste === filterInput.value) {
            const loading = remoteStatus === 'loading' || renderedLocalPreview;
            const match = scmToolkitPastedBranchMatch(list, pendingPaste);
            // A cached remote-only ref must be verified before automatic checkout.
            if (match && (!loading || match.local)) {
                pendingPaste = null;
                if (match.name === branch) close(true);
                else void checkout(match.name);
            } else if (!loading) pendingPaste = null;
        }
    };

    const renderSearch = () => {
        if (showingLoading) return;
        if (renderedLocalPreview) {
            render(knownBranches.filter(item => item.local).map(item => ({ ...item, origin: false })),
                0, 'loading', 'loading', false);
        } else render(knownBranches, lastFeaturedCount, lastPrStatus, lastRemoteStatus, false);
    };
    filterInput.addEventListener('input', event => {
        pendingPaste = event.inputType === 'insertFromPaste' ? filterInput.value : null;
        renderSearch();
    });
    // Typing continues to search after keyboard focus moves into the branch buttons.
    bar.addEventListener('keydown', event => {
        if (!opened || event.target === filterInput || event.ctrlKey || event.metaKey
            || event.altKey || event.isComposing || event.key.length !== 1
            || event.key === ' ') return;
        pendingPaste = null;
        filterInput.value += event.key;
        filterInput.focus();
        renderSearch();
        event.preventDefault();
    });

    const refresh = async (force = false) => {
        if (!opened || !panelMode || !repository || !base || disposed) return;
        const uri = repository;
        const key = `${uri.toString()}:${base}`;
        if (!force && key === refreshedRepository && Date.now() - refreshedAt < 20000) return;
        const request = ++generation;
        const active = () => !disposed && opened && request === generation
            && repository === uri && panelMode;
        refreshedAt = Date.now();
        refreshedRepository = key;
        // Initial opening still renders local refs immediately. During later
        // refreshes retain the last verified list and its PR associations until
        // fresh results are ready, rather than hiding badges every 20 seconds.
        if (!knownBranches.length) {
            try {
                // Render local refs before any remote network or GitHub CLI request.
                const local = await commands.executeCommand('sweetiebot.listBranchStrip', uri,
                    { remote: settings.remote, defaultBranch: base, localOnly: true });
                if (!active()) return;
                recentRepositoryId = local?.repositoryId ?? recentRepositoryId;
                showingLoading = false;
                knownBranches = Array.isArray(local?.branches) ? local.branches : [];
                lastFeaturedCount = local?.featuredCount ?? 0;
                lastPrStatus = 'loading';
                lastRemoteStatus = 'loading';
                render(knownBranches, lastFeaturedCount, lastPrStatus, lastRemoteStatus);
            } catch (error) {
                if (!active()) return;
                showingLoading = false;
                refreshedAt = 0;
                lastPrStatus = 'unavailable';
                lastRemoteStatus = 'unavailable';
                render(knownBranches, lastFeaturedCount, lastPrStatus, lastRemoteStatus);
                console.warn('Sweetiebot local branch refresh failed:', error);
                return;
            }
        }
        try {
            const result = await commands.executeCommand('sweetiebot.listBranchStrip', uri,
                { remote: settings.remote, defaultBranch: base });
            if (!active()) return;
            recentRepositoryId = result?.repositoryId ?? recentRepositoryId;
            const unchanged = scmToolkitBranchStripSameSnapshot(
                knownBranches, lastFeaturedCount, lastPrStatus, lastRemoteStatus, result);
            knownBranches = Array.isArray(result?.branches) ? result.branches : [];
            lastFeaturedCount = result?.featuredCount ?? 0;
            lastPrStatus = result?.prStatus ?? 'unavailable';
            lastRemoteStatus = result?.remoteStatus ?? 'unavailable';
            // A reopened popup first shows a local-only preview for safety;
            // repaint the verified snapshot even if its data is unchanged.
            const repaint = !unchanged || renderedLocalPreview || pendingPaste !== null;
            renderedLocalPreview = false;
            if (repaint) {
                render(knownBranches, lastFeaturedCount, lastPrStatus, lastRemoteStatus);
            }
        } catch (error) {
            if (!active()) return;
            refreshedAt = 0;
            lastPrStatus = 'unavailable';
            lastRemoteStatus = 'unavailable';
            // A failed verification must not leave unverified remote refs or
            // PR pills visible from a previous successful refresh.
            knownBranches = knownBranches.filter(item => item.local)
                .map(item => ({ ...item, origin: false, hasPr: null, pr: undefined, featured: false }));
            lastFeaturedCount = 0;
            renderedLocalPreview = false;
            render(knownBranches, lastFeaturedCount, lastPrStatus, lastRemoteStatus);
            console.warn('Sweetiebot remote branch refresh failed:', error);
        }
    };

    const checkout = async name => {
        if (pending || !repository) return;
        pending = true;
        const repo = repository;
        const id = recentRepositoryId;
        for (const el of scroll.querySelectorAll('button')) el.disabled = true;
        try {
            await commands.executeCommand('sweetiebot.checkoutBranchStrip', repo,
                { branch: name, remote: settings.remote });
            rememberBranch(id, name, Date.now());
            refreshedAt = 0;
            close(true);
        } catch (error) {
            notifications.error(error);
        } finally {
            pending = false;
            for (const el of scroll.querySelectorAll('button')) el.disabled = false;
        }
    };

    const syncPlacement = () => {
        if (disposed) return false;
        const panel = widget.element.closest('.part.panel, .part.sidebar, .part.auxiliarybar');
        const view = widget.element.closest('.scm-view');
        // The default branch resolves asynchronously. Show the loading row
        // while refresh waits for it instead of falling back to native checkout.
        const eligible = Boolean(panel && view && repository && pickerReady
            && settings.horizontalBranchSelector);
        panelMode = eligible;
        if (!eligible) {
            close();
            generation++;
            return false;
        }
        if (opened) {
            const host = doc.querySelector('.monaco-workbench') || doc.body;
            if (bar.parentElement !== host) host.append(bar);
            position();
        }
        return true;
    };

    const update = (uri, currentBranch, defaultBranch, hasNativePicker) => {
        const repositoryChanged = repository?.toString() !== uri?.toString();
        const baseChanged = base !== defaultBranch;
        const resolvingBase = !base && defaultBranch && !repositoryChanged;
        const branchChanged = branch !== currentBranch;
        if (repositoryChanged) repository = uri;
        branch = currentBranch;
        base = defaultBranch;
        pickerReady = hasNativePicker;
        if (!syncPlacement()) return false;
        if (repositoryChanged || (baseChanged && !resolvingBase)) {
            close();
            refreshedAt = 0;
            knownBranches = [];
            rows.replaceChildren();
            recentRepositoryId = undefined;
            repositoryIdRequest = undefined;
        }
        if (repositoryChanged || branchChanged) void recordVisit();
        if (!showingLoading && branchChanged && knownBranches.length) {
            render(knownBranches, lastFeaturedCount, lastPrStatus);
        }
        if (repositoryChanged || baseChanged || branchChanged || Date.now() - refreshedAt >= 20000) {
            void refresh();
        }
        return true;
    };

    // The selector follows SCM when it moves between the panel and either sidebar.
    const observer = new win.MutationObserver(() => {
        const wasPanelMode = panelMode;
        if (syncPlacement() && !wasPanelMode) void refresh(true);
    });
    observer.observe(doc.querySelector('.monaco-workbench') || doc.body,
        { childList: true, subtree: true });
    const focus = () => {
        if (syncPlacement()) void refresh();
    };
    const windowFocused = () => {
        void recordVisit();
        focus();
    };
    win.addEventListener('focus', windowFocused);
    const dismiss = event => {
        if (opened && !bar.contains(event.target) && !trigger.contains(event.target)) close();
    };
    const escape = event => {
        if (opened && event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            close(true);
        }
    };
    const resized = () => close();
    doc.addEventListener('pointerdown', dismiss, true);
    doc.addEventListener('keydown', escape, true);
    win.addEventListener('resize', resized);
    refreshTimer = win.setInterval(focus, 20000);
    return {
        update,
        toggle() {
            if (!syncPlacement()) return false;
            if (opened) close();
            else {
                opened = true;
                trigger.setAttribute('aria-expanded', 'true');
                syncPlacement();
                showingLoading = !knownBranches.length;
                if (knownBranches.length) {
                    const cachedLocal = knownBranches.filter(item => item.local)
                        .map(item => ({ ...item, origin: false }));
                    renderedLocalPreview = true;
                    render(cachedLocal, 0, 'loading', 'loading', false);
                } else rows.textContent = 'Loading local branches…';
                position();
                void refresh(true);
                filterInput.focus();
            }
            return true;
        },
        get visible() { return opened; },
        dispose() {
            disposed = true;
            win.clearInterval(refreshTimer);
            observer.disconnect();
            win.removeEventListener('focus', windowFocused);
            doc.removeEventListener('pointerdown', dismiss, true);
            doc.removeEventListener('keydown', escape, true);
            win.removeEventListener('resize', resized);
            generation++;
            close();
        }
    };
}
