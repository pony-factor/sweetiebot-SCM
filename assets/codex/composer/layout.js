// Reorder and temporarily hide native Codex composer controls without moving React nodes.
// Hidden controls are restored in Settings; native event handlers and access prompts stay owned by Codex.
(() => {
  "use strict";
  if (globalThis.scmToolkitCodexComposerLayout) return;
  globalThis.scmToolkitCodexComposerLayout = true;
  const layout = __SCM_TOOLKIT_COMPOSER_LAYOUT__;
  const hidden = new Set((layout.hidden || []).filter(id => id !== "input"));
  const accessSelector = 'button[data-composer-navigation-target="permissions"]';
  const modelSelector = 'button:is([data-composer-navigation-target="model"], [data-composer-navigation-target="reasoning"])';
  const measuredControl = '[class~="@container/composer-control"]';
  const footerSelector = '[data-composer-footer-responsive], [class^="ComposerLayoutFooter-"], '
    + '[class*=" ComposerLayoutFooter-"], [class*="ComposerLayoutFooter_"]';
  const editorSelector = '[data-composer-input], [contenteditable="true"], textarea';
  const inputBoxSelector = '[class^="FooterInput-"], [class*=" FooterInput-"], [class*="AdaptiveFooterInput_"]';
  const nativeGroup = ':is([data-composer-leading-controls], [data-composer-trailing-controls])';
  const nativeAttachments = 'button:is([data-composer-navigation-target="attachments"], [data-composer-navigation-target="add-context"])';
  const conceal = "position:absolute!important;width:1px!important;height:1px!important;overflow:hidden!important;clip-path:inset(50%)!important;opacity:0!important;pointer-events:none!important;";
  const style = document.createElement("style");
  style.textContent = [
    ".scm-toolkit-custom-layout-controlled{display:flex!important;flex-wrap:wrap;align-items:center;justify-content:flex-start!important;box-sizing:border-box;min-width:0;max-width:100%;}",
    ".scm-toolkit-custom-layout-controlled .scm-toolkit-layout-group{display:contents!important;}",
    ".scm-toolkit-custom-layout-controlled .scm-toolkit-layout-empty-slot{display:none!important;}",
    ".scm-toolkit-custom-layout-controlled>*,.scm-toolkit-custom-layout-controlled .scm-toolkit-layout-group>*{flex:0 0 auto!important;margin-inline-start:0!important;}",
    ".scm-toolkit-custom-layout-controlled > .scm-toolkit-layout-input{box-sizing:border-box!important;min-width:0!important;max-width:100%!important;flex:1 1 100%!important;margin-inline:0!important;order:-1!important;}",
    `.scm-toolkit-layout-concealed{${conceal}}`,
    // Codex can mount access buttons outside the footer or in multiple composer variants.
    hidden.has("access") ? `:root[data-codex-window-type="extension"] ${accessSelector}{${conceal}}` : "",
    ".scm-toolkit-custom-layout-controlled .scm-toolkit-layout-aligned{margin-inline-start:0!important;}",
    // A thread's trailing group can take the entire footer width even when
    // the model picker is the only control in it.
    ".scm-toolkit-custom-layout-controlled .scm-toolkit-layout-model:not(button){inline-size:max-content!important;max-inline-size:100%;}",
    ".scm-toolkit-custom-layout-controlled .scm-toolkit-model-left{justify-content:flex-start;}",
    // Let native measured labels use the remaining space after the fixed-width buttons.
    `.scm-toolkit-custom-layout-controlled .scm-toolkit-layout-aligned:has(> ${measuredControl}){flex:1 1 0px!important;max-inline-size:max-content;}`,
    // The model trigger is positioned inside a wider box that measures its full label.
    `.scm-toolkit-custom-layout-controlled .scm-toolkit-model-left > ${measuredControl} > :has(> ${modelSelector}){justify-content:flex-start;}`,
    ".scm-toolkit-custom-layout-controlled .scm-toolkit-layout-ide-context{order:var(--scm-toolkit-ide-context-order)!important;flex:1 1 0px!important;max-inline-size:max-content;}",
    ".scm-toolkit-custom-layout-controlled .scm-toolkit-layout-resume:not(button){inline-size:max-content!important;min-inline-size:0!important;max-inline-size:100%;}",
    ".scm-toolkit-custom-layout-controlled .scm-toolkit-layout-right-start{margin-inline-start:auto!important;}"
  ].join("\n");
  document.head.append(style);

  function label(button) {
    return [button?.getAttribute?.("aria-label"), button?.getAttribute?.("title"),
      button?.getAttribute?.("data-testid"), button?.textContent].filter(Boolean).join(" ");
  }

  function isResume(button) {
    return ["aria-label", "title"].some(attribute => /^resume(?: execution)?$/i
      .test(button?.getAttribute(attribute)?.trim() || ""));
  }

  function locate() {
    // Prefer the mounted composer with the native Add menu, not a hidden
    // settings/measurement copy of the permissions button.
    const footers = [...document.querySelectorAll(footerSelector)];
    const active = footers.filter(node => !node.closest("[hidden], [inert], [aria-hidden=true]")
      && node.checkVisibility({visibilityProperty:true}));
    if (active.length > 1) {
      const withAttachments = active.filter(node => node.querySelector(nativeAttachments));
      if (withAttachments.length !== 1) return null;
      active.splice(0, active.length, ...withAttachments);
    }
    const footer = active[0];
    if (!footer || !footer.isConnected) return null;
    let composer = footer.closest("[data-composer-body]") || footer.parentElement;
    if (!composer) return null;
    // The utility rail can be a sibling of the input surface.
    while (!composer.querySelector('button[data-composer-navigation-target="run-location"]')
      && composer.parentElement && composer.parentElement !== document.body
      && composer.parentElement.querySelectorAll('[data-composer-body]').length <= 1) {
      composer = composer.parentElement;
    }
    const buttons = [...composer.querySelectorAll("button")];
    const find = predicate => buttons.find(predicate);
    for (const child of footer.children) {
      const isInput = child.matches(editorSelector)
        || child.matches(inputBoxSelector) && child.querySelector(editorSelector)
        || child.querySelector("[data-composer-input]") && !child.matches(nativeGroup);
      child.classList.toggle("scm-toolkit-layout-input", Boolean(isInput));
    }
    return {
      footer,
      controls: {
        model: footer.querySelector(modelSelector),
        attachments: footer.querySelector(nativeAttachments)
          || find(b => footer.contains(b) && /^(add (context|files?|attachment)|attach files?)/i.test(label(b))),
        access: footer.querySelector(accessSelector) || find(b => b.matches(accessSelector)),
        location: find(b => b.getAttribute("data-composer-navigation-target") === "run-location"),
        clipboard: find(b => b.id === "scm-toolkit-codex-clipboard-submit"),
        send: find(b => footer.contains(b)
          && b.matches("button.bg-composer-primary, button.bg-primary-solid")
          && (isResume(b) || /\b(send|stop|interrupt|submit|cancel run|queue|steer)\b/i.test(label(b)))
          && !/\b(settings|dictation)\b/i.test(label(b)))
      }
    };
  }

  function slot(node, footer) {
    if (!node) return null;
    if (node.scmToolkitLayoutSlot?.parentElement === footer) return node.scmToolkitLayoutSlot;
    if (!footer.contains(node)) return node;
    const modelBox = node.matches(modelSelector) ? node.closest(measuredControl)?.parentElement : null;
    let control = node;
    // Order the outermost single-button wrapper that generates a flex item.
    // Native display:contents wrappers have no box for order or auto margins.
    for (let parent = node.parentElement; parent !== footer;
      parent = parent.parentElement) {
      if (parent.querySelectorAll("button").length > 1) break;
      if (getComputedStyle(parent).display !== "contents") control = parent;
      if (parent === modelBox) break;
    }
    for (let parent = control.parentElement; parent !== footer;
      parent = parent.parentElement) {
      if (!parent.classList.contains("scm-toolkit-layout-group"))
        parent.classList.add("scm-toolkit-layout-group");
    }
    return control;
  }

  function updateEmptySlots(footer, assigned) {
    // Native leading/trailing control wrappers may retain an intrinsic width
    // after their controls have been hidden or unmounted. Only compact those
    // identified wrappers when nothing in them can currently render.
    function hasContent(node) {
      if (node.matches("[hidden], .scm-toolkit-layout-concealed, [data-scm-toolkit-hidden-dictation]")) return false;
      const computed = getComputedStyle(node);
      if (!node.classList.contains("scm-toolkit-layout-empty-slot") && computed.display === "none") return false;
      if (node.matches("button, a, input, textarea, select, [role], [tabindex], [contenteditable], svg, img, canvas")
        || node.localName.includes("-")) return true;
      if (computed.backgroundImage !== "none" || computed.backgroundColor !== "rgba(0, 0, 0, 0)"
        || ["::before", "::after"].some(pseudo => !["none", "normal"].includes(getComputedStyle(node, pseudo).content))) {
        return true;
      }
      return [...node.childNodes].some(child => child.nodeType === Node.TEXT_NODE
        ? Boolean(child.nodeValue.trim()) : child.nodeType === Node.ELEMENT_NODE && hasContent(child));
    }
    for (const group of footer.querySelectorAll(nativeGroup)) {
      group.classList.toggle("scm-toolkit-layout-empty-slot", !hasContent(group));
    }
    // Inline location is rendered outside the React footer. Copies that are
    // not paired to this footer's selected location must not reserve width.
    for (const child of footer.querySelectorAll(":scope > .scm-toolkit-location-slot")) {
      child.classList.toggle("scm-toolkit-layout-empty-slot", child !== assigned);
    }
  }

  function scan() {
    if (document.documentElement.getAttribute("data-codex-window-type") !== "extension") return;
    const found = locate();
    if (!found) return;
    const { footer, controls } = found;
    const left = layout.left || (layout.visible || []).filter(id => id !== "send");
    const right = layout.right || (layout.visible || []).filter(id => id === "send");
    const ordered = [...left, ...right];
    // In the native Codex footer the IDE-context measurement box is a flex
    // item once its surrounding contents wrappers are flattened. Give it a
    // slot after the configured left rail instead of leaving it at order 0.
    const ideContext = left.includes("attachments") && !hidden.has("attachments")
      ? [...footer.querySelectorAll('button[aria-label="Turn off IDE context"], button[aria-label="Turn on IDE context"]')]
        .map(button => button.closest('span.flex-row-reverse'))
        .find(wrapper => wrapper && footer.contains(wrapper)
          && wrapper.querySelectorAll("button").length === 1
          && wrapper.parentElement.matches(".contents"))
      : null;
    for (const stale of footer.querySelectorAll(".scm-toolkit-layout-ide-context")) {
      if (stale !== ideContext) {
        stale.classList.remove("scm-toolkit-layout-ide-context");
        stale.style.removeProperty("--scm-toolkit-ide-context-order");
      }
    }
    if (ideContext) {
      if (!ideContext.classList.contains("scm-toolkit-layout-ide-context"))
        ideContext.classList.add("scm-toolkit-layout-ide-context");
      const order = String(left.length);
      if (ideContext.style.getPropertyValue("--scm-toolkit-ide-context-order") !== order)
        ideContext.style.setProperty("--scm-toolkit-ide-context-order", order);
    }
    const targets = Object.fromEntries(Object.entries(controls).map(([id, node]) => [id, slot(node, footer)]));
    const resumeSlot = isResume(controls.send) && ordered.includes("send") ? targets.send : null;
    for (const stale of footer.querySelectorAll(".scm-toolkit-layout-resume")) {
      if (stale !== resumeSlot) stale.classList.remove("scm-toolkit-layout-resume");
    }
    if (resumeSlot && !resumeSlot.classList.contains("scm-toolkit-layout-resume")) {
      resumeSlot.classList.add("scm-toolkit-layout-resume");
    }
    const firstRight = right.find(id => {
      const target = targets[id];
      return target && footer.contains(target) && !hidden.has(id);
    });
    if (!footer.classList.contains("scm-toolkit-custom-layout-controlled"))
      footer.classList.add("scm-toolkit-custom-layout-controlled");
    const reserved = new Set();
    // Keep React's native nodes in place and use footer flex order for the
    // left/right rail. A single auto margin starts the right-aligned group.
    ordered.forEach((id, index) => {
      const target = targets[id];
      if (!target || reserved.has(target)) return;
      reserved.add(target);
      const order = String(index + (ideContext && index >= left.length ? 1 : 0));
      if (target.style.order !== order) target.style.order = order;
      if (footer.contains(target)) {
        target.classList.toggle("scm-toolkit-layout-aligned", true);
        if (id === "model") {
          target.classList.add("scm-toolkit-layout-model");
          target.classList.toggle("scm-toolkit-model-left", index < left.length);
        }
        target.classList.toggle("scm-toolkit-layout-right-start", id === firstRight);
      }
    });
    for (const [id, target] of Object.entries(targets)) {
      if (!target) continue;
      const node = controls[id];
      const shouldHide = hidden.has(id);
      if (target.classList.contains("scm-toolkit-layout-concealed") !== shouldHide) {
        target.classList.toggle("scm-toolkit-layout-concealed", shouldHide);
      }
      if (node.scmToolkitLayoutSlot === target
        && node.classList.contains("scm-toolkit-layout-concealed") !== shouldHide) {
        node.classList.toggle("scm-toolkit-layout-concealed", shouldHide);
      }
    }
    updateEmptySlots(footer, targets.location);
  }

  let pending = false;
  function schedule() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      try { scan(); } catch (error) {
        console.warn("Sweetiebot Codex composer layout unavailable", error);
      }
    });
  }
  if (globalThis.__SCM_TOOLKIT_COMPOSER_LAYOUT_TEST__) {
    Object.assign(globalThis.__SCM_TOOLKIT_COMPOSER_LAYOUT_TEST__, {locate, slot, scan, label});
    return;
  }
  schedule();
  new MutationObserver(records => {
    if (records.some(record => record.type === "childList" || record.target === document.documentElement
      || record.target.parentElement?.closest(footerSelector) || record.target.closest?.(footerSelector)
      || record.target.matches?.('button[data-composer-navigation-target="run-location"]'))) schedule();
  }).observe(document.documentElement, {
    subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ["class", "style", "hidden", "inert", "aria-hidden", "aria-label",
      "data-composer-navigation-target", "data-codex-window-type"]
  });
})();
