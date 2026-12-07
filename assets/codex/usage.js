function scmToolkitUsageWindows(usage, selectedModel) {
    const additional = Array.isArray(usage?.additional_rate_limits)
        ? usage.additional_rate_limits.filter(limit => limit?.rate_limit) : [];
    const normalize = name => String(name || '').trim().toLowerCase().replace(/[_.\s]+/g, '-');
    const active = normalize(selectedModel || usage?.rate_limit_name);
    const named = active && additional.find(limit => normalize(limit.limit_name) === active);
    // Codex can expose the selected model's allowance only in
    // additional_rate_limits while leaving the general rate_limit empty.
    return named?.rate_limit || usage?.rate_limit
        || (additional.length === 1 ? additional[0].rate_limit : null);
}

function scmToolkitRemainingUsage(usage, selectedModel) {
    const windows = scmToolkitUsageWindows(usage, selectedModel);
    const bucket = [windows?.primary_window, windows?.secondary_window]
        .find(bucket => bucket?.limit_window_seconds === 300 * 60
            && Number.isFinite(bucket.used_percent));
    return bucket ? Math.round(Math.max(0, Math.min(100, 100 - bucket.used_percent))) : null;
}

function scmToolkitWeeklyRemainingUsage(usage, selectedModel) {
    const windows = scmToolkitUsageWindows(usage, selectedModel);
    const bucket = [windows?.primary_window, windows?.secondary_window]
        .find(bucket => bucket?.limit_window_seconds === 7 * 24 * 60 * 60
            && Number.isFinite(bucket.used_percent));
    return bucket ? Math.round(Math.max(0, Math.min(100, 100 - bucket.used_percent))) : null;
}

function scmToolkitUsagePiePercent(value) {
    if (value == null || value === '') return null;
    const percent = Number(value);
    if (!Number.isFinite(percent)) return null;
    return Math.round(Math.max(0, Math.min(100, percent)));
}

function scmToolkitUsageColor(percent) {
    return percent <= 10
        ? 'var(--vscode-button-hoverBackground, var(--vscode-focusBorder, #ffb900))'
        : 'currentColor';
}

function scmToolkitLocalComposerProps(props, useEffect) {
    const allowCloud = typeof scmToolkitCloudTasks !== 'undefined' && scmToolkitCloudTasks;
    useEffect(() => {
        if (!allowCloud && props.composerMode === 'cloud') props.setComposerMode('local');
    }, [allowCloud, props.composerMode, props.setComposerMode]);
    if (allowCloud) return props;
    return {...props,
        composerMode:props.composerMode === 'cloud' ? 'local' : props.composerMode,
        setComposerMode:mode => props.setComposerMode(mode === 'cloud' ? 'local' : mode),
    };
}

// Time progress is independent of usage allowance: 100% means a full reset
// interval remains; 0% means the next reset is due.
function scmToolkitResetTimePercent(resetAt, windowMinutes, now = Date.now()) {
    const reset = Number(resetAt);
    const minutes = Number(windowMinutes);
    const current = Number(now);
    if (resetAt == null || !Number.isFinite(reset) || !Number.isFinite(minutes)
        || minutes <= 0 || !Number.isFinite(current)) return null;
    return Math.round(Math.max(0, Math.min(100,
        ((reset * 1000 - current) / (minutes * 60000)) * 100)));
}

function scmToolkitRelativeUsageReset(resetAt, windowMinutes, now = Date.now()) {
    const reset = Number(resetAt);
    const current = Number(now);
    if (!Number.isFinite(reset) || !Number.isFinite(current)) return '';

    const remaining = Math.max(0, reset * 1000 - current);
    if (Number(windowMinutes) >= 10080) {
        const days = Math.ceil(remaining / 86400000);
        return `${days} ${days === 1 ? 'day' : 'days'}`;
    }

    const minutes = Math.ceil(remaining / 60000);
    if (minutes === 1) return '1m';
    return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function scmToolkitRelativeUsageResetLabel(text, now = Date.now()) {
    const match = String(text || '').trim().match(/^Resets\s+(.+)$/i);
    if (!match || /^in\b/i.test(match[1])) return null;

    const current = new Date(now);
    if (!Number.isFinite(current.getTime())) return null;

    const time = match[1].match(/^(\d{1,2}):(\d{2})\s*([AP]M)$/i);
    if (time) {
        const clockHour = Number(time[1]);
        const minute = Number(time[2]);
        if (clockHour < 1 || clockHour > 12 || minute < 0 || minute > 59) return null;

        let hour = clockHour % 12;
        if (time[3].toUpperCase() === 'PM') hour += 12;
        const reset = new Date(current);
        reset.setHours(hour, minute, 0, 0);
        if (reset.getTime() <= current.getTime()) reset.setDate(reset.getDate() + 1);
        return `Resets in ${scmToolkitRelativeUsageReset(reset.getTime() / 1000, 300, now)}`;
    }

    const date = match[1].match(/^([A-Za-z]{3,9})\s+(\d{1,2})(?:,\s*(\d{4}))?$/);
    if (!date) return null;
    const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun',
        'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
    const month = months.indexOf(date[1].slice(0, 3).toLowerCase());
    const day = Number(date[2]);
    if (month < 0 || day < 1 || day > 31) return null;

    let year = date[3] ? Number(date[3]) : current.getFullYear();
    let target = new Date(year, month, day);
    if (target.getMonth() !== month || target.getDate() !== day) return null;

    const todayUtc = Date.UTC(current.getFullYear(), current.getMonth(), current.getDate());
    let targetUtc = Date.UTC(target.getFullYear(), target.getMonth(), target.getDate());
    if (!date[3] && targetUtc < todayUtc) {
        year += 1;
        target = new Date(year, month, day);
        targetUtc = Date.UTC(target.getFullYear(), target.getMonth(), target.getDate());
    }
    const days = Math.max(0, Math.round((targetUtc - todayUtc) / 86400000));
    if (days === 0) return 'Resets today';
    return `Resets in ${days} ${days === 1 ? 'day' : 'days'}`;
}

function scmToolkitCorrectLastMinuteUsageLabels(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    const elements = root.nodeType === 1 ? [root, ...root.querySelectorAll('*')] : root.querySelectorAll('*');
    for (const element of elements) {
        if (Array.from(element.children || []).length) continue;
        const current = String(element.textContent || '');
        if (!/\bin 0m\b/i.test(current)) continue;
        if (!/(?:rate limit|usage limit|try again)/i.test(current)) continue;
        const corrected = current.replace(/\bin 0m\b/gi, 'in 1m');
        if (corrected !== current) element.textContent = corrected;
    }
}

function scmToolkitApplyUsageDialogRelativeTimes(root, now = Date.now()) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    const hideResetTimes =
        typeof scmToolkitHideUsageResetTimes !== 'undefined'
        && scmToolkitHideUsageResetTimes;
    const countdownEnabled =
        typeof scmToolkitUsageResetCountdown === 'undefined'
        || scmToolkitUsageResetCountdown;
    if (!countdownEnabled && !hideResetTimes) return;
    const dialogs = root.matches?.('[role="dialog"]') ? [root] : root.querySelectorAll('[role="dialog"]');
    for (const dialog of dialogs) {
        const dialogText = String(dialog.textContent || '');
        if (!/5 hour usage limit/i.test(dialogText) || !/Weekly usage limit/i.test(dialogText)) continue;

        const elements = Array.from(dialog.querySelectorAll('*'));
        for (const element of elements) {
            const current = String(element.textContent || '').trim();
            const absolute = /^Resets\s+(?!in\b|today\b)/i.test(current) ? current : null;
            if (absolute) element.scmToolkitUsageResetSource = absolute;

            const source = element.scmToolkitUsageResetSource;
            if (!source) continue;

            if (hideResetTimes) {
                if (current !== '') element.textContent = '';
                continue;
            }

            const childOwnsReset = Array.from(element.children || []).some(child => {
                const childText = String(child.textContent || '').trim();
                return child.scmToolkitUsageResetSource
                    || /^Resets\s+(?!in\b|today\b)/i.test(childText);
            });
            if (childOwnsReset) continue;

            const relative = scmToolkitRelativeUsageResetLabel(source, now);
            if (relative && current !== relative) element.textContent = relative;
        }
    }
}

let scmToolkitUsageRefetch = null;
let scmToolkitUsageRefreshTimer = null;

function scmToolkitKeepUsageFresh(refetch) {
    if (typeof refetch !== 'function') return;
    scmToolkitUsageRefetch = refetch;
    if (scmToolkitUsageRefreshTimer !== null) return;

    const refresh = () => {
        const current = scmToolkitUsageRefetch;
        if (typeof current !== 'function') return;
        try {
            const result = current();
            if (result && typeof result.catch === 'function') result.catch(() => {});
        } catch {}
    };

    scmToolkitUsageRefreshTimer = setInterval(refresh, 15000);
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('focus', refresh);
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) refresh();
        });
    }
}

(() => {
    const tag = 'scm-toolkit-usage-pie';
    if (customElements.get(tag)) return;
    customElements.define(tag, class extends HTMLElement {
        static get observedAttributes() { return ['percent', 'kind']; }
        connectedCallback() {
            this.style.display = 'inline-block';
            this.style.width = '12px';
            this.style.height = '12px';
            this.style.flex = 'none';
            this.style.borderRadius = '50%';
            this.style.verticalAlign = '-1px';
            this.update();
        }
        attributeChangedCallback() { this.update(); }
        update() {
            const percent = scmToolkitUsagePiePercent(this.getAttribute('percent'));
            const exhausted = percent === 0 && this.getAttribute('kind') !== 'reset';
            const warningColor = scmToolkitUsageColor(0);
            this.style.boxSizing = 'border-box';
            this.style.display = exhausted ? 'inline-grid' : 'inline-block';
            this.style.placeItems = exhausted ? 'center' : '';
            this.style.border = exhausted ? '1px solid ' + warningColor : '';
            this.style.color = exhausted ? warningColor : '';
            this.style.fontSize = exhausted ? '10px' : '';
            this.style.fontWeight = exhausted ? '700' : '';
            this.style.lineHeight = exhausted ? '1' : '';
            if (this.textContent !== (exhausted ? '!' : '')) {
                this.textContent = exhausted ? '!' : '';
            }
            if (percent == null) {
                this.style.background = 'transparent';
                this.removeAttribute('role');
                this.removeAttribute('aria-label');
                this.removeAttribute('title');
                return;
            }
            if (exhausted) {
                this.style.background = 'transparent';
                this.setAttribute('role', 'img');
                this.setAttribute('aria-label', this.getAttribute('kind') === 'weekly'
                    ? 'Rate limited — 0% weekly Codex usage remaining'
                    : 'Rate limited — 0% Codex usage remaining');
                this.setAttribute('title', 'Rate limited');
                return;
            }
            const degrees = (100 - percent) * 3.6;
            // An embedded Codex webview may not expose the VS Code theme token.
            // Use the configured hover accent rather than the focus-outline color.
            const foreground = scmToolkitUsageColor(percent);
            this.style.background =
                `conic-gradient(from 0deg, color-mix(in srgb, currentColor 20%, transparent) 0 ${degrees}deg, ${foreground} ${degrees}deg 360deg)`;
            const label = this.getAttribute('kind') === 'reset'
                ? `${percent}% of Codex reset interval remaining`
                : `${percent}% Codex usage remaining`;
            this.setAttribute('role', 'img');
            this.setAttribute('aria-label', label);
            this.setAttribute('title', label);
        }
    });
})();

(() => {
    const tag = 'scm-toolkit-usage-meter';
    if (customElements.get(tag)) return;
    customElements.define(tag, class extends HTMLElement {
        static get observedAttributes() { return ['percent', 'weekly-percent']; }
        connectedCallback() {
            if (!this.pie) {
                this.pie = document.createElement('scm-toolkit-usage-pie');
                this.append(this.pie);
            }
            this.update();
        }
        ensureBar() {
            if (!this.isConnected) return false;
            let surface = this.closest('[data-composer-surface-variant]');
            // Newer composers place the utility rail beside the input surface.
            // Stay within the nearest composer, rather than selecting another chat.
            if (!surface) for (let scope = this.parentElement;
                scope && scope !== document.body; scope = scope.parentElement) {
                if (!scope.querySelector('[data-composer-body]')) continue;
                surface = scope.querySelector('[data-composer-surface-variant]');
                break;
            }
            if (!surface) return false;
            if (!this.bar) {
                this.bar = document.createElement('div');
                this.bar.className = 'scm-toolkit-usage-bar';
                this.bar.setAttribute('role', 'progressbar');
                this.bar.setAttribute('aria-label', 'Five-hour Codex usage remaining');
                this.bar.setAttribute('aria-valuemin', '0');
                this.bar.setAttribute('aria-valuemax', '100');
            }
            if (this.bar.parentElement === surface) return false;
            const previous = this.bar.parentElement;
            surface.classList.add('scm-toolkit-usage-surface');
            surface.append(this.bar);
            if (previous && !previous.querySelector('.scm-toolkit-usage-bar')) {
                previous.classList.remove('scm-toolkit-usage-surface');
            }
            return true;
        }
        disconnectedCallback() {
            const surface = this.bar?.parentElement;
            this.bar?.remove();
            this.bar = null;
            if (surface && !surface.querySelector('.scm-toolkit-usage-bar')) {
                surface.classList.remove('scm-toolkit-usage-surface');
            }
        }
        attributeChangedCallback() { this.update(); }
        update() {
            this.ensureBar();
            const percent = scmToolkitUsagePiePercent(this.getAttribute('percent'));
            const weekly = this.hasAttribute('weekly-percent');
            const weeklyPercent = weekly ? scmToolkitUsagePiePercent(this.getAttribute('weekly-percent')) : null;
            // Either exhausted allowance blocks Codex, even if the five-hour
            // window has reset and its own remaining percentage is still 100%.
            const exhaustedWeekly = weeklyPercent === 0;
            const piePercent = exhaustedWeekly ? 0 : percent;
            if (this.pie) {
                this.pie.setAttribute('kind', exhaustedWeekly ? 'weekly' : 'usage');
                this.pie.setAttribute('percent', piePercent == null ? 'unavailable' : piePercent);
                // Preserve the hollow exclamation indicator for either limit.
                this.pie.style.display = piePercent === 0 ? 'inline-grid' : 'inline-block';
            }
            if (!this.bar) return;
            const barPercent = weekly ? weeklyPercent : percent;
            this.bar.setAttribute('aria-label', weekly ? 'Weekly Codex usage remaining' : 'Five-hour Codex usage remaining');
            this.bar.hidden = barPercent == null;
            if (barPercent == null) {
                this.bar.removeAttribute('aria-valuenow');
                return;
            }
            this.bar.setAttribute('aria-valuenow', barPercent);
            this.bar.style.width = `${barPercent}%`;
            // Resolve currentColor at the same control as the pie, rather than
            // inheriting a potentially different color from the outer surface.
            this.bar.style.color = getComputedStyle(this).color;
            this.bar.style.background = scmToolkitUsageColor(barPercent);
        }

    });
})();

(() => {
    const tag = 'scm-toolkit-menu-reset';
    if (customElements.get(tag)) return;
    customElements.define(tag, class extends HTMLElement {
        static get observedAttributes() { return ['reset-at', 'window-minutes']; }
        connectedCallback() {
            this.style.display = 'inline-flex';
            this.style.alignItems = 'center';
            this.style.justifyContent = 'center';
            this.update();
            this.timer = setInterval(() => this.update(), 1000);
        }
        disconnectedCallback() { clearInterval(this.timer); }
        attributeChangedCallback() { this.update(); }
        update() {
            const raw = this.getAttribute('reset-at');
            const reset = Number(raw);
            if (raw == null || !Number.isFinite(reset)) {
                this.textContent = '';
                return;
            }
            const windowMinutes = Number(this.getAttribute('window-minutes'));
            const relative = scmToolkitRelativeUsageReset(reset, windowMinutes);
            const label = windowMinutes >= 10080 && relative ? `${relative} left` : relative;
            const percent = this.hasAttribute('show-pie')
                ? scmToolkitResetTimePercent(reset, windowMinutes)
                : null;
            if (percent == null || !relative) {
                this.textContent = label;
                this._scmToolkitResetPie = null;
                this._scmToolkitResetLabel = null;
                return;
            }
            if (!this._scmToolkitResetPie || this._scmToolkitResetPie.parentElement !== this) {
                this.textContent = '';
                const pie = document.createElement('scm-toolkit-usage-pie');
                pie.setAttribute('kind', 'reset');
                pie.style.marginRight = '4px';
                const text = document.createElement('span');
                this.append(pie, text);
                this._scmToolkitResetPie = pie;
                this._scmToolkitResetLabel = text;
            }
            if (this._scmToolkitResetPie.getAttribute('percent') !== String(percent)) {
                this._scmToolkitResetPie.setAttribute('percent', percent);
            }
            if (this._scmToolkitResetLabel.textContent !== label) {
                this._scmToolkitResetLabel.textContent = label;
            }
        }
    });
})();

(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;

    // Keep pie-bearing location values visible under both native collapse rules.
    const style = document.createElement('style');
    const preserveRunLocation = typeof scmToolkitPreserveRunLocation !== 'undefined'
        && scmToolkitPreserveRunLocation;
    const localOnly = !preserveRunLocation && (typeof scmToolkitCloudTasks === 'undefined' || !scmToolkitCloudTasks);
    style.textContent = `
      button[data-composer-navigation-target="run-location"]
      [data-composer-footer-collapse]:has(:is(scm-toolkit-usage-pie, scm-toolkit-usage-meter)) {
        display: inline-flex !important;
      }
      button[data-composer-navigation-target="run-location"]
      [class~="[--footer-collapsed-display:none]"]:has(:is(scm-toolkit-usage-pie, scm-toolkit-usage-meter)) {
        --footer-collapsed-display: inline-flex !important;
      }
      scm-toolkit-usage-meter { display:inline-flex; align-items:center; flex:none; vertical-align:middle; }
      button[data-composer-navigation-target="run-location"]:has(scm-toolkit-usage-meter) {
        display:inline-flex; align-items:center;
      }
      .scm-toolkit-usage-surface { position:relative; }
      .scm-toolkit-usage-bar {
        position:absolute; left:0; bottom:0; height:2px; pointer-events:none;
        border-radius:0 1px 1px 0; z-index:1;
      }
    ` + (preserveRunLocation ? '' : `
      button[data-composer-navigation-target="run-location"]:has(scm-toolkit-usage-meter)
      :is(svg, [class*="ComposerDropdownLabelIcon_"]) {
        display:none;
      }
    `) + (localOnly ? `
      button[data-composer-navigation-target="run-location"]:not([data-scm-toolkit-direct-usage], :has(scm-toolkit-usage-meter, scm-toolkit-usage-pie)) { display:none !important; }
      button[data-composer-navigation-target="run-location"]:has(scm-toolkit-usage-meter) {
        opacity:1 !important; color:inherit !important; order:-1;
      }
    ` : '');
    document.head.append(style);

    const refresh = (roots = [document]) => {
        // Codex can replace the input surface without remounting its sibling
        // usage meter, or remove our bar while reconciling native children.
        for (const meter of document.querySelectorAll('scm-toolkit-usage-meter')) {
            if (meter.ensureBar?.()) meter.update();
        }
        if (localOnly) for (const button of document.querySelectorAll('button[data-composer-navigation-target="run-location"]')) {
            if (button.hasAttribute('data-scm-toolkit-direct-usage')) continue;
            if (!button.disabled) button.disabled = true;
            const exhausted = button.querySelector(
                'scm-toolkit-usage-meter[percent="0"], scm-toolkit-usage-meter[weekly-percent="0"]');
            const label = exhausted ? 'Rate limited' : 'Five-hour Codex usage remaining';
            if (button.getAttribute('aria-label') !== label) button.setAttribute('aria-label', label);
        }
        for (const root of roots) {
            const dialog = root.closest?.('[role="dialog"]');
            scmToolkitApplyUsageDialogRelativeTimes(dialog || root);
            scmToolkitCorrectLastMinuteUsageLabels(root);
        }
    };
    const observer = new MutationObserver(records => {
        // Composer edits and streamed tokens should not revisit every historic
        // message. Added subtrees and changed text contain the new labels;
        // meter rebinding above still handles removals and replaced composers.
        const roots = new Set();
        for (const record of records) {
            if (record.type === 'characterData') {
                if (record.target.parentElement) roots.add(record.target.parentElement);
            } else for (const node of record.addedNodes || []) {
                const root = node.nodeType === 3 ? node.parentElement : node;
                if (root?.querySelectorAll) roots.add(root);
            }
        }
        refresh(roots);
    });
    observer.observe(document, { childList: true, characterData: true, subtree: true });
    refresh();
    setInterval(refresh, 30000);
})();
