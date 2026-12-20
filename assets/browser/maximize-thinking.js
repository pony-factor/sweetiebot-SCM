// Adapted from Flawless ChatGPT's force-high-thinking control selection.
// Called only by a marked Sweetiebot workflow, before its automatic Send.
globalThis.sweetiebotEnsureMaximumThinking = (() => {
  const controlsQuery = 'button[aria-haspopup="menu"], button[aria-haspopup="listbox"], [role="button"][aria-haspopup], [role="combobox"], [data-codex-intelligence-trigger]';
  const optionsQuery = '[role="menuitem"], [role="menuitemradio"], [role="option"], [role="radio"]';
  const ranks = { instant: 0, lite: 1, light: 1, low: 1, standard: 2, medium: 2,
    thinking: 3, high: 3, extended: 3, heavy: 4, xhigh: 4, 'extra high': 4,
    max: 5, maximum: 5, ultra: 6 };
  const levels = /\b(extra high|maximum|max|extended|standard|instant|medium|thinking|heavy|xhigh|ultra|high|light|lite|low)\b/i;
  let states = new WeakMap();
  let pending;
  const text = value => String(value || '').replace(/\s+/g, ' ').trim();
  const visible = element => element && !element.disabled
    && !element.closest('[aria-disabled="true"], [data-disabled], [inert]')
    && element.getClientRects().length > 0;
  const label = element => text(element.getAttribute('aria-label'))
    || text((element.getAttribute('aria-labelledby') || '').split(' ')
      .map(id => document.getElementById(id)?.textContent || '').join(' '))
    || text(element.getAttribute('title')) || text(element.textContent);
  const modelSelector = element => /^(select chatgpt model|select model)$/i.test(label(element));
  const visibleText = element => {
    const clone = element.cloneNode?.(true);
    clone?.querySelectorAll('[aria-hidden="true"]').forEach(node => node.remove());
    return text(clone?.textContent ?? element.innerText ?? element.textContent);
  };
  const numberedModel = /^(?:GPT[- ]?)?(\d+)(?:\.(\d+))?(?:\s*(extra high|standard|instant|low|medium|high|thinking|xhigh))?$/i;
  const modelVersion = name => {
    const match = numberedModel.exec(name);
    return match && {major: Number(match[1]), minor: Number(match[2] || 0)};
  };
  const compareVersions = (a, b) => a.major - b.major || a.minor - b.minor;
  const selectedModel = selector => modelVersion(visibleText(selector));
  const level = element => {
    const selected = text(element.getAttribute('data-selected-reasoning-effort')).toLowerCase();
    if (Object.hasOwn(ranks, selected)) return selected;
    const content = visibleText(element);
    const modelEffort = numberedModel.exec(content)?.[3];
    if (modelEffort && modelSelector(element)) return modelEffort.toLowerCase();
    const name = label(element);
    const isModelSelector = modelSelector(element);
    if (!/\b(thinking|reasoning|effort)\b/i.test(name + ' ' + content)
        && !isModelSelector
        && !Object.hasOwn(ranks, content.toLowerCase())
        && !Object.hasOwn(ranks, name.toLowerCase())) return '';
    return (content.match(levels) || name.match(levels))?.[1].toLowerCase()
      || (isModelSelector ? 'model' : '');
  };
  const key = (element, value) => {
    for (const type of ['keydown', 'keyup']) element.dispatchEvent(new KeyboardEvent(type,
      {key: value, code: value, bubbles: true, cancelable: true}));
  };
  const findMenu = selector => {
    const controlled = document.getElementById(selector.getAttribute('aria-controls'));
    if (visible(controlled)) return controlled;
    const menus = [...document.querySelectorAll('[role="menu"], [role="listbox"]')]
      .filter(menu => visible(menu) && !pending.before.has(menu));
    return menus.length === 1 ? menus[0] : undefined;
  };
  const finish = menu => {
    const {selector, state, discoverModel, requested} = pending;
    state.confirmed = level(selector);
    state.preference = discoverModel ? undefined : requested;
    pending = undefined;
    key(menu || selector, 'Escape');
    if (selector.getAttribute('aria-expanded') === 'true') selector.click();
  };
  const mark = message => {
    let status = document.getElementById('sweetiebot-thinking-status');
    if (!message) { status?.remove(); return; }
    if (!status) {
      const composer = document.querySelector('#prompt-textarea, [data-composer-markdown][contenteditable="true"]');
      if (!composer?.parentElement) return;
      status = document.createElement('div');
      status.id = 'sweetiebot-thinking-status';
      status.setAttribute('role', 'status');
      composer.parentElement.append(status);
    }
    if (status.textContent !== message) status.textContent = message;
  };
  const effortLabels = {
    standard: ['standard', 'medium'],
    high: ['high', 'extended'],
    'extra-high': ['extra high', 'xhigh', 'heavy'],
  };
  const ensure = (effort = 'maximum', responseMode = 'thinking') => {
    const instant = responseMode === 'instant';
    const explicit = instant ? ['instant'] : Object.hasOwn(effortLabels, effort) ? effortLabels[effort] : undefined;
    const matches = value => explicit?.includes(value) ?? false;
    const requested = explicit?.[0] ?? 'maximum';
    // New chats can inherit Work mode, with a separate model picker.
    const mode = [...document.querySelectorAll('button[aria-label^="Switch mode,"]')]
      .find(node => visible(node) && /^Switch mode, current mode:/i.test(label(node)));
    if (mode && !/^Switch mode, current mode: ChatGPT$/i.test(label(mode))) {
      const chat = [...document.querySelectorAll(optionsQuery)].find(node => visible(node) && /^ChatGPT$/i.test(label(node)));
      if (chat) chat.click();
      else if (mode.getAttribute('aria-expanded') !== 'true') mode.click();
      mark('Selecting the newest available ChatGPT model before sending…');
      return false;
    }
    if (pending && (!pending.selector.isConnected || Date.now() - pending.started > 10000)) {
      pending = undefined;
    }
    if (pending) {
      const {selector, state} = pending;
      const menu = findMenu(selector);
      if (instant && Date.now() - pending.started > 3000) {
        finish(menu);
        state.attempts = 5;
        mark('Instant is unavailable or could not be confirmed. No message was sent.');
        return false;
      }
      if (pending.discoverModel) {
        const current = selectedModel(selector);
        if (pending.model && current && compareVersions(current, pending.model) === 0) {
          state.model = pending.model;
          state.attempts = 0;
          finish(menu);
          return false;
        }
        const choices = [...document.querySelectorAll(optionsQuery)].filter(visible);
        if (!pending.model) {
          const [latest] = choices
            .map(option => ({option, version: modelVersion(label(option)) || modelVersion(visibleText(option))}))
            .filter(choice => choice.version)
            .sort((a, b) => compareVersions(b.version, a.version));
          const models = choices.find(node => /^Select model$/i.test(label(node)));
          if (latest) {
            pending.model = latest.version;
            if (!current || compareVersions(current, latest.version) !== 0) latest.option.click();
          } else if (models && models.getAttribute('aria-expanded') !== 'true') models.click();
          else if (!menu && Date.now() - pending.opened > 500) {
            selector.click();
            pending.opened = Date.now();
          }
        }
        mark(instant ? 'Selecting the newest available ChatGPT model before choosing Instant…' :
          'Selecting the newest available ChatGPT model before setting ' + requested + ' reasoning…');
        return false;
      }
      if (pending.target && (level(selector) === pending.target || matches(level(selector)))) finish(menu);
      else if (menu) {
        const slider = menu.querySelector('[role="slider"][aria-valuemax][aria-valuenow]');
        if (slider && !instant) {
          const maximum = Number(slider.getAttribute('aria-valuemax'));
          const current = Number(slider.getAttribute('aria-valuenow'));
          if (Number.isFinite(maximum) && Number.isFinite(current)) {
            if (explicit) {
              const sliderEffort = text(slider.getAttribute('aria-valuetext')).toLowerCase();
              if (matches(sliderEffort) || matches(level(selector))) finish(menu);
              else if (state.adjustments++ < 32) {
                const minimum = Number(slider.getAttribute('aria-valuemin') || 0);
                if (current <= minimum) pending.scanRight = true;
                if (!pending.scanRight || current < maximum)
                  key(slider.closest('[role="menuitem"]') || slider, pending.scanRight ? 'ArrowRight' : 'ArrowLeft');
              }
            } else if (current === maximum) {
              if (!modelSelector(selector) || level(selector) === 'high') finish(menu);
            }
            else if (state.adjustments++ < 32) key(slider.closest('[role="menuitem"]') || slider, 'ArrowRight');
          }
        } else {
          const options = [...menu.querySelectorAll(optionsQuery)].filter(visible)
            .filter(option => !instant || /^instant$/i.test(label(option)) ||
              numberedModel.exec(label(option))?.[3]?.toLowerCase() === 'instant')
            .map(option => ({option, value: level(option)}))
            .filter(item => explicit ? matches(item.value) : modelSelector(selector) ? item.value === 'high' : Object.hasOwn(ranks, item.value))
            .sort((a, b) => ranks[b.value] - ranks[a.value]);
          if (options.length) {
            const {option, value} = options[0];
            if (option.getAttribute('aria-checked') === 'true' || option.getAttribute('aria-selected') === 'true') finish(menu);
            else if (state.adjustments++ < 5) { pending.target = value; option.click(); }
          }
        }
      } else if (Date.now() - pending.opened > 500) {
        // Menus often hydrate after the initial keyboard action. Reopen to
        // verify a generic trigger whose visible label omits its selected level.
        selector.click();
        pending.opened = Date.now();
      }
      mark(instant ? 'Waiting for the ChatGPT picker to confirm Instant before sending…' :
        'Selecting ' + requested + ' thinking before sending…');
      return false;
    }
    const controls = [...document.querySelectorAll(controlsQuery)].filter(visible)
      .filter(control => level(control));
    const modelControl = controls.find(modelSelector);
    if (!modelControl) {
      mark(instant ? 'The ChatGPT model picker is unavailable. Instant has not been confirmed; no message was sent.' :
        'Waiting for the ChatGPT model picker before sending…');
      return false;
    }
    for (const selector of instant ? [modelControl] : [modelControl, ...controls.filter(control => !modelSelector(control))]) {
      const isModelSelector = selector === modelControl;
      let state = states.get(selector);
      if (!state) { state = {attempts: 0, adjustments: 0}; states.set(selector, state); }
      const current = isModelSelector && selectedModel(selector);
      const modelConfirmed = current && state.model && compareVersions(current, state.model) === 0;
      const observed = level(selector);
      const verified = state.confirmed === observed && state.preference === requested;
      if (modelConfirmed && (instant ? observed === 'instant' :
        explicit ? matches(observed) || verified : observed === 'high')) continue;
      if (!isModelSelector && (verified || matches(observed))) continue;
      if (state.attempts++ >= 5) {
        mark(instant ? 'Instant is unavailable or could not be confirmed. No message was sent.' :
          'The newest available model and ' + (explicit ? requested : 'High') + ' reasoning could not be confirmed. Check the model picker before sending manually.');
        return false;
      }
      state.adjustments = 0;
      pending = {selector, state, started: Date.now(), opened: Date.now(),
        requested, discoverModel: isModelSelector && !modelConfirmed,
        before: new Set(document.querySelectorAll('[role="menu"], [role="listbox"]'))};
      selector.click();
      mark(instant ? 'Waiting for the ChatGPT picker to confirm Instant before sending…' :
        'Selecting ' + requested + ' thinking before sending…');
      return false;
    }
    mark('');
    return true;
  };
  ensure.cancel = () => {
    if (pending) {
      const menu = findMenu(pending.selector);
      key(menu || pending.selector, 'Escape');
      if (pending.selector.getAttribute('aria-expanded') === 'true') pending.selector.click();
      pending = undefined;
    }
    states = new WeakMap();
    mark('');
  };
  return ensure;
})();
