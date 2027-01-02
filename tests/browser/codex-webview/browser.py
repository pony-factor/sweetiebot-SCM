#!/usr/bin/env python3
"""Chromium host simulation for Codex webview patches.

Run: python tests/browser/codex-webview/browser.py
Requires: pip install playwright; python -m playwright install chromium
Set CODEX_TEST_CHROMIUM to an existing executable to avoid downloading Chromium.
This runs real JS assets in a browser DOM, not the proprietary Codex extension.
"""

import sys as _sb_sys
from pathlib import Path as _sb_path
for _sb_parent in _sb_path(__file__).resolve().parents:
    _sb_scripts = (_sb_parent if (_sb_parent / 'importaliases.py').is_file()
                   else _sb_parent / 'scripts')
    if (_sb_scripts / 'importaliases.py').is_file():
        if str(_sb_scripts) not in _sb_sys.path:
            _sb_sys.path.insert(0, str(_sb_scripts))
        import importaliases
        importaliases.install()
        break


from pathlib import Path
import os
import base64
import sys

ROOT = Path(__file__).resolve().parents[3]
ASSETS = ROOT / "assets" / "codex"

HTML = """<!doctype html><html><head><style>
body {background:#101010;color:white;font:14px system-ui;margin:0}
header {padding:10px;background:#222}
#clock {display:inline-flex;background:#555;padding:4px}
.row {display:flex;gap:10px;margin:20px}
</style></head><body>
<header><div id="title"><span>CelestAI:</span><span> Codex</span><button id="new-chat">New Chat</button></div></header>
<div id="activity-row" class="row"><div id="clock"><span>9:</span><span>18 PM</span></div><span id="summary">Read files, ran commands</span></div>
<div class="row"><time id="single">9:19 PM</time><span>Another activity</span></div>
<div class="row"><span id="relative">Today at 6:44 PM</span><span>Something else</span></div>
<article data-message-id="m1"><p>Meet at <span id="prose">9:18 PM</span></p><span id="message">CelestAI: Codex, says the message</span><div class="markdown"><span id="markdown-time">9:18 PM</span></div><a id="link-time" href="#activity-row">9:18 PM</a></article>
<button id="activity" aria-expanded="false" aria-label="Worked for 1m 48s"><span>Worked for 1m 48s</span><svg width="16" height="16"></svg></button>
<button id="native-activity" aria-expanded="false"><span>Activity</span><svg width="16" height="16"></svg></button>
<div id="ordinary">9:18 PM is not a separator</div>
</body></html>"""

def verify_resume_toolbar(browser):
    page = browser.new_page(viewport={"width": 220, "height": 300})
    page.set_content("""<html data-codex-window-type="extension"><style>
        #footer {gap:4px;padding:0 8px}
        #footer button {width:28px;height:28px;padding:0}
        #primary-slot.resume {width:100%;min-width:100%}
      </style><body><div data-composer-body>
      <div id="footer" data-composer-footer-responsive>
        <textarea data-composer-input></textarea>
        <button id="plus" data-composer-navigation-target="add-context">+</button>
        <button data-composer-navigation-target="reasoning">AI</button>
        <div id="primary-slot"><button id="primary" class="bg-composer-primary" aria-label="Send">▶</button></div>
      </div></div></body></html>""")
    page.evaluate("""() => {
      window.primary = document.querySelector("#primary");
      window.clicks = 0;
      primary.addEventListener("click", () => window.clicks++);
    }""")
    runtime = (ASSETS / "composer/layout.js").read_text().replace(
        "__SCM_TOOLKIT_COMPOSER_LAYOUT__",
        '{"left":["input","attachments","model"],"right":["send"],"hidden":[]}',
    )
    page.add_script_tag(content=runtime)
    for label in ("Send", "Stop", "Resume", "Resume execution", "Send"):
        resume = label.startswith("Resume")
        page.evaluate("""([label, resume]) => {
          primary.setAttribute("aria-label", label);
          primary.parentElement.classList.toggle("resume", resume);
        }""", [label, resume])
        page.wait_for_function("""resume => {
          const slot = primary.parentElement;
          return slot.classList.contains("scm-toolkit-layout-right-start")
            && slot.classList.contains("scm-toolkit-layout-resume") === resume;
        }""", arg=resume)
        action = page.locator("#primary").bounding_box()
        plus = page.locator("#plus").bounding_box()
        footer = page.locator("#footer").bounding_box()
        assert abs(action["y"] - plus["y"]) <= 1, label
        assert abs(action["x"] + action["width"] - footer["x"] - footer["width"] + 8) <= 1, label
        page.get_by_role("button", name=label, exact=True).click()
        assert page.evaluate('primary === document.querySelector("#primary") && primary.parentElement.id === "primary-slot"')
    assert page.evaluate("window.clicks") == 5
    page.close()


def verify_composer_toolbar(browser):
    # Structure from the native 26.1204 adaptive footer (no proprietary assets).
    # A native control wrapper or unassigned inline-location slot can occupy
    # space even though it paints no control. Do not collapse real controls.
    fixture = """<!doctype html><html><head><style>
      [data-composer-body] { max-width:640px; margin:auto; }
      .ComposerLayoutFooter-fixture { display:flex; flex-wrap:wrap; gap:4px; padding:0 8px; }
      .FooterInput-fixture { min-width:0; }
      .reserved { width:126px; height:28px; }
      button { min-height:28px; } button:focus-visible { outline:2px solid blue; }
    </style></head><body><div data-composer-body>
      <div id="archived" data-composer-footer-responsive inert aria-hidden="true">
        <button data-composer-navigation-target="permissions">Archived access</button>
      </div>
      <div id="footer" class="ComposerLayoutFooter-fixture">
        <div class="FooterInput-fixture"><div contenteditable="true" role="textbox" aria-label="Prompt"></div></div>
        <div class="reserved" id="native-slot" data-composer-leading-controls>
          <button data-scm-toolkit-hidden-dictation hidden>Dictation</button>
        </div>
        <span class="scm-toolkit-location-slot reserved" aria-hidden="true" id="orphan"></span>
        <div data-composer-leading-controls><button id="plus" data-composer-navigation-target="add-context"
          aria-label="Datei hinzufügen" aria-expanded="false">+</button></div>
        <div data-composer-trailing-controls>
          <button data-composer-navigation-target="reasoning">Model</button>
          <button id="scm-toolkit-codex-clipboard-submit">Clipboard</button>
          <button class="bg-composer-primary" aria-label="Send">↑</button>
        </div>
      </div>
      <button data-composer-navigation-target="run-location" hidden>Local</button>
    </div>
    <script>
      document.getElementById("plus").addEventListener("click", e => {
        e.currentTarget.setAttribute("aria-expanded", "true");
      });
    </script></body></html>"""
    runtime = (ASSETS / "composer/layout.js").read_text().replace(
        "__SCM_TOOLKIT_COMPOSER_LAYOUT__",
        '{"left":["input","attachments","location","model"],"right":["clipboard","send"],"hidden":["access"]}',
    )
    for mode in ("electron", "extension"):
        page = browser.new_page(viewport={"width": 390, "height": 600})
        page.set_content(fixture)
        page.evaluate("(mode) => document.documentElement.dataset.codexWindowType = mode", mode)
        original = page.locator("#plus").bounding_box()["x"]
        assert original - page.locator("#footer").bounding_box()["x"] >= 126
        page.add_script_tag(content=runtime)
        if mode == "electron":
            page.evaluate("() => new Promise(requestAnimationFrame)")
            assert page.locator("#plus").bounding_box()["x"] == original
            assert page.locator("#native-slot").is_visible()
            page.close()
            continue
        page.wait_for_selector("#footer.scm-toolkit-custom-layout-controlled")
        assert not page.locator("#native-slot").is_visible()
        assert not page.locator("#orphan").is_visible()
        assert page.locator("#archived.scm-toolkit-custom-layout-controlled").count() == 0
        for width in (260, 340, 640):
            page.set_viewport_size({"width": width, "height": 600})
            assert abs(page.locator("#plus").bounding_box()["x"] -
                       page.locator("#footer").bounding_box()["x"] - 8) <= 1
            assert page.get_by_role("textbox").bounding_box()["y"] < page.locator("#plus").bounding_box()["y"]
            assert page.get_by_role("button", name="Model").is_visible()
            assert page.get_by_role("button", name="Clipboard").is_visible()
            assert page.get_by_role("button", name="Send").is_visible()
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        page.get_by_role("textbox").focus()
        page.keyboard.press("Tab")
        assert page.locator("#plus").evaluate("el => el.matches(':focus-visible')")
        page.keyboard.press("Enter")
        assert page.locator("#plus").get_attribute("aria-expanded") == "true"
        # React can populate an empty native wrapper later; restore it and keep
        # its contents untouched, even when the control is not customizable.
        page.evaluate("""() => {
          const nav = document.createElement("button");
          nav.textContent = "Workspace";
          document.getElementById("native-slot").append(nav);
        }""")
        page.get_by_role("button", name="Workspace").wait_for(state="visible")
        page.get_by_role("button", name="Workspace").evaluate("el => el.hidden = true")
        page.wait_for_selector("#native-slot", state="hidden")
        page.close()


    # The live adaptive rail also leaves a visible IDE-context measurement
    # wrapper at native order zero; preserve it, but not ahead of left Add.
    ide_fixture = fixture.replace(
        '<div data-composer-leading-controls><button id="plus"',
        '<div data-composer-leading-controls><span class="contents" style="display:contents">'
        '<span class="flex-row-reverse reserved" id="ide-box">'
        '<button aria-label="Turn off IDE context">IDE</button></span></span><button id="plus"',
    )
    for left, right, hidden in (
        (["input", "attachments", "model"], ["clipboard", "send"], ["access"]),
        (["input", "model"], ["attachments", "clipboard", "send"], ["access"]),
        (["input", "attachments", "model"], ["clipboard", "send"], ["access", "attachments"]),
    ):
        import json
        page = browser.new_page(viewport={"width": 291, "height": 600})
        page.set_content(ide_fixture)
        page.evaluate("document.documentElement.dataset.codexWindowType = 'extension'")
        page.add_script_tag(content=(ASSETS / "composer/layout.js").read_text().replace(
            "__SCM_TOOLKIT_COMPOSER_LAYOUT__", json.dumps({"left": left, "right": right, "hidden": hidden})))
        page.wait_for_selector("#footer.scm-toolkit-custom-layout-controlled")
        ide = page.get_by_role("button", name="Turn off IDE context")
        ide_box = page.locator("#ide-box")
        left_attachments = "attachments" in left and "attachments" not in hidden
        for width in (260, 291, 340, 640):
            page.set_viewport_size({"width": width, "height": 600})
            assert ide.is_visible() and ide.is_enabled()
            footer_box = page.locator("#footer").bounding_box()
            wrapper = ide_box.bounding_box()
            button = ide.bounding_box()
            # The controlled IDE box can shrink to the native label. The
            # button must remain completely inside its wrapper and footer.
            assert button["width"] > 0
            assert button["x"] >= wrapper["x"] - 1
            assert button["x"] + button["width"] <= wrapper["x"] + wrapper["width"] + 1
            assert wrapper["width"] <= 126 + 1
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            controls = [ide, page.get_by_role("button", name="Model"),
                        page.get_by_role("button", name="Clipboard"),
                        page.get_by_role("button", name="Send")]
            if "attachments" not in hidden:
                controls.append(page.locator("#plus"))
            boxes = []
            for control in controls:
                assert control.is_visible() and control.is_enabled()
                box = control.bounding_box()
                assert box["x"] >= footer_box["x"] - 1
                assert box["x"] + box["width"] <= footer_box["x"] + footer_box["width"] + 1
                assert box["y"] >= footer_box["y"] - 1
                assert box["y"] + box["height"] <= footer_box["y"] + footer_box["height"] + 1
                for other in boxes:
                    overlap_x = min(box["x"] + box["width"], other["x"] + other["width"]) - max(box["x"], other["x"])
                    overlap_y = min(box["y"] + box["height"], other["y"] + other["height"]) - max(box["y"], other["y"])
                    assert overlap_x <= 1 or overlap_y <= 1
                boxes.append(box)
            if left_attachments:
                if width == 291:
                    assert wrapper["width"] < 126
                assert abs(page.locator("#plus").bounding_box()["x"] - footer_box["x"] - 8) <= 1
                assert ide_box.evaluate("el => getComputedStyle(el).order") == "3"
                assert page.get_by_role("button", name="Clipboard").evaluate("el => getComputedStyle(el).order") == "4"
            else:
                assert ide_box.evaluate("el => getComputedStyle(el).order") == "0"
                assert abs(wrapper["width"] - 126) <= 1
        # A resized measurement wrapper must not impair keyboard activation.
        page.evaluate("""() => {
          window.ideActivations = 0;
          document.querySelector("#ide-box button").addEventListener("click", () => window.ideActivations++);
        }""")
        ide.focus()
        assert ide.evaluate("el => el === document.activeElement")
        page.keyboard.press("Enter")
        assert page.evaluate("window.ideActivations") == 1
        page.close()


def run():
    # Keep Python unittest discovery dependency-free; Playwright belongs only to
    # the dedicated browser integration job.
    from playwright.sync_api import sync_playwright

    # Prefer the browser revision installed with Playwright; local overrides are explicit.
    custom_browser = os.environ.get("CODEX_TEST_CHROMIUM")
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            executable_path=custom_browser or None, headless=True, args=["--no-sandbox"]
        )
        verify_composer_toolbar(browser)
        verify_resume_toolbar(browser)
        page = browser.new_page(viewport={"width": 740, "height": 600})
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        # Exercise the real composer stylesheet at sidebar widths before the
        # rest of the webview tests replace the document.
        page.set_content('<html data-codex-window-type="extension"><head></head><body style="margin:0;--vscode-focusBorder:#12ab34;--color-border:#444"><div data-composer-surface-variant="default" data-composer-utility-bar-variant="home"><div data-composer-body style="border-radius:28px;box-shadow:0 5px 20px black"><textarea aria-label="Prompt"></textarea><button>Send</button></div></div><div id="document" data-composer-surface-variant="document" style="border-radius:20px">Document</div></body></html>')
        page.add_style_tag(content='@layer theme, base, components, utilities; @layer components { [data-composer-body] { border:0 !important; } }')
        page.add_style_tag(content='@layer theme {' + (ASSETS / 'flat-composer.css').read_text() + '}')
        for width in (260, 340, 640):
            page.set_viewport_size({'width': width, 'height': 600})
            surface = '[data-composer-body]'
            assert page.eval_on_selector(surface, 'el => getComputedStyle(el).borderRadius') == '8px'
            assert page.eval_on_selector(surface, 'el => getComputedStyle(el).boxShadow') == 'none'
            assert page.eval_on_selector(surface, 'el => getComputedStyle(el).borderTopWidth') == '1px'
            assert page.eval_on_selector('#document', 'el => getComputedStyle(el).borderRadius') == '20px'
            page.locator('textarea').fill('A prompt that remains editable')
            assert page.locator('textarea').input_value() == 'A prompt that remains editable'
            assert page.eval_on_selector(surface, 'el => getComputedStyle(el).borderTopColor') == 'rgb(18, 171, 52)'
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        page.evaluate("document.documentElement.dataset.codexWindowType = 'electron'")
        assert page.eval_on_selector('[data-composer-body]', 'el => getComputedStyle(el).borderRadius') == '28px'
        page.set_viewport_size({'width': 740, 'height': 600})
        # Both native chat-dot generations and unread counts follow the user's
        # configured color without recoloring unrelated info/status elements.
        sys.path.insert(0, str(ROOT / 'scripts'))
        import codex_colors
        queue_frame = browser.new_page(viewport={'width': 320, 'height': 200})
        queue_frame.set_content('''<!doctype html><html data-codex-window-type="extension">
          <style>
            @layer theme, components;
            @layer components {
              [data-composer-rail] {
                margin-bottom:-16px; padding-bottom:16px; overflow:clip;
                border:1px solid var(--vscode-widget-border); border-bottom-width:0;
                border-radius:16px 16px 0 0;
              }
              [data-composer-rail-item] {border:1px solid; padding:6px; margin-bottom:-4px}
            }
            html {--vscode-widget-border:#33bb55; --vscode-input-background:#111; background:#000; color:#ccc}
            #queue-frame, #composer-frame {width:220px}
          </style>
          <div id="queue-frame" data-composer-rail data-composer-rail-placement="above">
            <div data-composer-rail-item data-composer-rail-framed>Queue paused</div>
            <div data-composer-rail-item data-composer-rail-framed>Queued message</div>
          </div>
          <div id="composer-frame"><textarea>Draft</textarea></div>
        ''')
        queue_frame.add_style_tag(content=codex_colors.transform('', {}))
        rail = queue_frame.locator('#queue-frame')
        assert rail.evaluate('el => getComputedStyle(el).borderBottomLeftRadius') == '8px'
        assert rail.evaluate('el => getComputedStyle(el).borderBottomWidth') == '1px'
        assert queue_frame.locator('#composer-frame').bounding_box()['y'] == (
            rail.bounding_box()['y'] + rail.bounding_box()['height'] + 8
        )
        screenshot = base64.b64encode(rail.screenshot()).decode('ascii')
        bottom_pixel = queue_frame.evaluate('''async screenshot => {
          const image = new Image();
          image.src = 'data:image/png;base64,' + screenshot;
          await image.decode();
          const canvas = document.createElement('canvas');
          canvas.width = image.width;
          canvas.height = image.height;
          const context = canvas.getContext('2d');
          context.drawImage(image, 0, 0);
          return Array.from(context.getImageData(image.width >> 1, image.height - 1, 1, 1).data);
        }''', screenshot)
        assert bottom_pixel == [51, 187, 85, 255], bottom_pixel
        queue_frame.close()
        page.set_content('<html data-codex-window-type="extension"><head><style>@layer theme,base,components,utilities; @layer utilities {.bg-info-solid{background:blue} .fill-text-info{fill:blue}}</style></head><body><button><span data-thread-title>Chat</span><span class="icon-xs scale-50"><span id="unread-dot" class="bg-info-solid"></span></span><span id="unread-count" style="color:var(--color-text-info)">3</span></button><span id="unrelated-dot" class="bg-info-solid"></span><svg><circle id="side-chat-dot" class="fill-text-info" cx="12.6" cy="3.2" r="2.6"/></svg></body></html>')
        page.add_style_tag(content=codex_colors.transform('', {'codexNewChatDotColor':'#ab12cd'}))
        assert page.eval_on_selector('#unread-dot', 'el => getComputedStyle(el).backgroundColor') == 'rgb(171, 18, 205)'
        assert page.eval_on_selector('#unread-count', 'el => getComputedStyle(el).color') == 'rgb(171, 18, 205)'
        assert page.eval_on_selector('#side-chat-dot', 'el => getComputedStyle(el).fill') == 'rgb(171, 18, 205)'
        assert page.eval_on_selector('#unrelated-dot', 'el => getComputedStyle(el).backgroundColor') == 'rgb(0, 0, 255)'
        page.set_content(HTML)
        title = (ASSETS / "window-label.js").read_text().replace(
            "__SCM_TOOLKIT_CODEX_WINDOW_LABEL__", '"CelestAI"'
        )
        page.add_script_tag(content=title)
        timestamp = (ASSETS / "hide/chat-timestamps.js").read_text().replace(
            '__SCM_TOOLKIT_ACTIVITY_CANNON__', 'data:image/png;base64,' + base64.b64encode(
                (ROOT / 'assets/imgs/activity-cannon.png').read_bytes()).decode('ascii'))
        page.add_script_tag(content=timestamp)

        def state(selector):
            return page.eval_on_selector(selector, """el => ({
                display:getComputedStyle(el).display,
                aria:el.getAttribute('aria-hidden'),
                marker:el.getAttribute('data-scm-toolkit-hidden-chat-timestamp'),
                text:el.textContent
            })""")

        for selector in ["#clock", "#single", "#relative"]:
            assert state(selector)["display"] == "none", (selector, state(selector))
        for selector in ["#summary", "#prose", "#message", "#markdown-time", "#link-time", "#ordinary"]:
            assert state(selector)["display"] != "none", (selector, state(selector))
        assert state("#title")["text"] == "CelestAINew Chat"
        assert state("#activity")["text"] == "Worked for 1m 48s"
        assert page.locator("#activity").get_attribute("data-scm-toolkit-activity-dots") == "•"
        assert page.eval_on_selector("#activity", 'el => getComputedStyle(el, "::after").order') == "-1"
        assert page.eval_on_selector("#activity", 'el => getComputedStyle(el, "::after").fontSize') == "24px"
        for selector in ['#activity', '#native-activity']:
            assert page.locator(selector).get_attribute('data-scm-toolkit-activity-cannon') == 'true'
            assert page.locator(selector).get_attribute('aria-label') == 'Activity'
            assert page.eval_on_selector(selector + ' svg', 'el => getComputedStyle(el).display') == 'none'
            assert page.eval_on_selector(selector, 'el => getComputedStyle(el, "::before").width') == '19px'
            assert 'data:image/png;base64,' in page.eval_on_selector(selector, 'el => getComputedStyle(el, "::before").backgroundImage')
            page.eval_on_selector(selector, "el => el.onclick = () => el.setAttribute('aria-expanded', String(el.getAttribute('aria-expanded') !== 'true'))")
            page.locator(selector).click()
            assert page.locator(selector).get_attribute('aria-expanded') == 'true'
            page.locator(selector).focus()
            page.keyboard.press('Enter')
            assert page.locator(selector).get_attribute('aria-expanded') == 'false'
        page.eval_on_selector('#activity span', "el => el.textContent = 'Worked for 3m 59s'")
        page.wait_for_function("document.querySelector('#activity').getAttribute('data-scm-toolkit-activity-dots') === '• • •'")
        assert state("#message")["text"] == "CelestAI: Codex, says the message"
        assert page.locator("#link-time").get_attribute("href") == "#activity-row"
        assert page.locator("#new-chat").is_enabled()

        # Regression: React can clear the hidden marker and apply inline !important.
        page.evaluate("""() => {
            const el=document.getElementById('clock');
            el.removeAttribute('data-scm-toolkit-hidden-chat-timestamp');
            el.setAttribute('aria-hidden','false');
            el.style.setProperty('display','inline-flex','important');
        }""")
        page.wait_for_timeout(50)
        assert state("#clock")["display"] == "none"
        assert state("#clock")["aria"] == "true"

        # Reconstruct the activity row as React might replace its DOM nodes.
        page.eval_on_selector("#activity-row", """row => {
            row.innerHTML = '<div id="clock"><span>9:</span><span>18 PM</span></div><span id="summary">Read files, ran commands</span>';
        }""")
        page.wait_for_timeout(50)
        assert state("#clock")["display"] == "none"

        # Seventy-five rewrites detect flicker regressions in real computed CSS.
        for index in range(75):
            page.evaluate("""index => {
                const el=document.getElementById('clock');
                el.removeAttribute('data-scm-toolkit-hidden-chat-timestamp');
                el.setAttribute('aria-hidden','false');
                el.style.setProperty('display','inline-block','important');
                if(index % 5 === 0) el.querySelectorAll('span')[1].firstChild.textContent = '18 PM';
            }""", index)
            page.wait_for_timeout(5)
            assert state("#clock")["display"] == "none", (index, state("#clock"))

        # Exercise actual paint frames: none may show the timestamp.
        visible_frames = page.evaluate("""async () => {
            let visible = 0;
            for (let i = 0; i < 60; i++) {
                const el = document.getElementById('clock');
                el.removeAttribute('data-scm-toolkit-hidden-chat-timestamp');
                el.style.setProperty('display', 'inline-flex', 'important');
                await new Promise(requestAnimationFrame);
                if (getComputedStyle(el).display !== 'none') visible++;
            }
            return visible;
        }""")
        assert visible_frames == 0, f"{visible_frames} painted frames exposed the timestamp"

        # The label must persist after the host rebuilds a header with controls.
        page.eval_on_selector("#title", """el => {
            el.innerHTML = '<span>CelestAI:</span><span> Codex</span><button>New Chat</button>';
        }""")
        page.wait_for_timeout(50)
        assert state("#title")["text"] == "CelestAINew Chat"
        # Browser-level regression: CSS must resolve to an accent even when the
        # Codex host does not expose the VS Code focus-border theme variable.
        page.add_script_tag(content=(ASSETS / "usage.js").read_text())
        page.evaluate("""() => {
            const pie = document.createElement('scm-toolkit-usage-pie');
            pie.id = 'codex-usage-pie';
            document.body.appendChild(pie);
            document.documentElement.style.removeProperty('--vscode-focusBorder');
        }""")

        def gradient(percent):
            return page.evaluate("""percent => {
                const pie = document.getElementById('codex-usage-pie');
                pie.setAttribute('percent', percent);
                return getComputedStyle(pie).backgroundImage;
            }""", percent)

        normal = gradient(11)
        assert '255, 185, 0' not in normal and 'rgb(255, 255, 255)' in normal, normal
        no_host_token = gradient(10)
        assert '255, 185, 0' in no_host_token, no_host_token
        assert '255, 185, 0' in gradient(1)
        page.evaluate("document.documentElement.style.setProperty('--vscode-focusBorder', '#12ab34')")
        configured_accent = gradient(10)
        assert '18, 171, 52' in configured_accent, configured_accent
        assert '255, 185, 0' not in configured_accent, configured_accent
        reset = gradient(50)
        assert '18, 171, 52' not in reset and 'rgb(255, 255, 255)' in reset, reset
        # Native footer container queries hide values below 300px even after
        # the controls wrap. Preserve the pie without expanding other labels.
        page.evaluate("""() => {
            document.body.insertAdjacentHTML('beforeend', `
                <style>
                  #compact-footer { container: composer-footer / inline-size; width:260px; }
                  #compact-controls { display:flex; flex-wrap:wrap; }
                  #model-row { flex-basis:100%; }
                  [class~="[--footer-collapsed-display:none]"] { --footer-collapsed-display:none; }
                  @container composer-footer (width <= 300px) {
                    [data-composer-footer-collapse=xs] { display:none; }
                    .native-collapsible-value { display:var(--footer-collapsed-display); }
                  }
                </style>
                <div id="compact-footer"><div id="compact-controls">
                  <button id="model-row">Model</button>
                  <button data-composer-navigation-target="permissions">
                    <span id="permissions-label" data-composer-footer-collapse="xs">Full access</span>
                  </button>
                  <button data-composer-navigation-target="run-location">
                    <span data-composer-footer-collapse="xs"><span id="usage-value"></span></span>
                  </button>
                </div></div>`);
            document.getElementById('usage-value').append(document.getElementById('codex-usage-pie'));
        }""")
        for native_collapse in (False, True):
            if native_collapse:
                page.eval_on_selector('#compact-controls', """el => {
                    for (const label of el.querySelectorAll('[data-composer-footer-collapse]')) {
                        label.removeAttribute('data-composer-footer-collapse');
                        label.className = 'native-collapsible-value [--footer-collapsed-display:none]';
                    }
                }""")
            for width in (240, 640, 280):
                page.eval_on_selector('#compact-footer', '(el, width) => el.style.width = width + "px"', width)
                assert page.locator('#codex-usage-pie').is_visible(), (native_collapse, width)
                assert page.locator('#permissions-label').is_visible() == (width > 300), width
                assert page.eval_on_selector('#compact-footer', 'el => el.scrollWidth <= el.clientWidth'), width
        assert page.locator('#codex-usage-pie').bounding_box()['width'] == 12
        # The five-hour bar stays flush with the input surface, retreating from
        # right to left, and shares the pie's normal and final-ten-percent colors.
        page.evaluate("""() => {
            document.body.insertAdjacentHTML('beforeend', `
              <style>._ComposerDropdownLabelIcon_fixture { display:inline-flex; width:16px; }</style>
              <section id="meter-surface" data-composer-surface-variant="default"
                       style="width:320px;height:100px;color:#43af49">
                <div data-composer-body><textarea>Untouched draft</textarea></div>
                <div class="ComposerLayoutFooter_fixture" style="display:flex;position:absolute;bottom:8px;left:8px">
                  <button id="access-control" data-composer-navigation-target="permissions">Full access</button>
                </div>
                <button id="meter-control" data-composer-navigation-target="run-location">
                  <span class="_ComposerDropdownLabelIcon_fixture"><svg width="12" height="12"></svg></span>
                  <scm-toolkit-usage-meter percent="100"></scm-toolkit-usage-meter>
                </button>
              </section>`);
        }""")
        assert page.locator('#meter-control span[class*="ComposerDropdownLabelIcon_"]').bounding_box() is None
        meter = page.locator('scm-toolkit-usage-meter')
        bar = page.get_by_role('progressbar', name='Five-hour Codex usage remaining')
        surface = page.locator('#meter-surface')
        page.wait_for_function('document.getElementById("meter-control").disabled')
        # The transformed native trigger remains keyboard- and pointer-operable
        # while non-usage location controls are hidden in the local-only view.
        page.evaluate("""() => {
            const trigger = document.createElement('button');
            trigger.id = 'direct-usage';
            trigger.setAttribute('data-composer-navigation-target', 'run-location');
            trigger.setAttribute('data-scm-toolkit-direct-usage', 'true');
            trigger.setAttribute('aria-label', 'Usage remaining');
            trigger.textContent = '70%';
            trigger.onclick = () => { trigger.dataset.opened = 'true'; };
            document.body.append(trigger);
        }""")
        direct_usage = page.get_by_role('button', name='Usage remaining', exact=True)
        direct_usage.press('Enter')
        assert direct_usage.get_attribute('data-opened') == 'true'
        direct_usage.evaluate('el => el.remove()')
        # Native footer label line boxes must not lift the pie above the
        # vertical center of its neighboring toolbar buttons.
        page.locator('#meter-control').evaluate('''button => {
            button.style.cssText='height:32px;padding:0 8px;line-height:24px';
            const label=document.createElement('span');
            const meter=button.querySelector('scm-toolkit-usage-meter');
            button.append(label); label.append(meter);
        }''')
        pie_bounds = meter.locator('scm-toolkit-usage-pie').bounding_box()
        button_bounds = page.locator('#meter-control').bounding_box()
        assert abs(pie_bounds['y']+pie_bounds['height']/2-button_bounds['y']-button_bounds['height']/2) < 1
        for width in (320, 200, 640):
            surface.evaluate('(el,width) => el.style.width=width+"px"', width)
            for percent in (100, 50, 11, 10, 1, 0):
                meter.evaluate('(el,p) => el.setAttribute("percent",p)', percent)
                bounds, outer = bar.bounding_box(), surface.bounding_box()
                assert abs(bounds['x'] - outer['x']) < 1
                assert abs(bounds['y'] + bounds['height'] - outer['y'] - outer['height']) < 1
                assert bounds['height'] == 2
                assert abs(bounds['width'] - width * percent / 100) < 1
                color = bar.evaluate('el => getComputedStyle(el).backgroundColor')
                assert color == ('rgb(18, 171, 52)' if percent <= 10 else 'rgb(67, 175, 73)'), color
                assert bar.get_attribute('aria-valuenow') == str(percent)
        assert not page.locator('#meter-control svg').is_visible()
        assert page.locator('#meter-surface textarea').input_value() == 'Untouched draft'
        page.add_script_tag(content=(ASSETS / 'composer/controls.js').read_text())
        page.wait_for_function('document.getElementById("meter-control").classList.contains("scm-toolkit-inline-location")')
        circle_bounds = meter.bounding_box()
        access_bounds = page.locator('#access-control').bounding_box()
        outer = surface.bounding_box()
        assert circle_bounds['x'] < access_bounds['x']
        assert circle_bounds['x'] >= outer['x']
        assert circle_bounds['y'] > outer['y'] + outer['height'] / 2
        # Keep the original attachment glyph and click target separate from usage.
        surface.evaluate('''el => {
            const add = document.createElement('button');
            add.id = 'add-files'; add.setAttribute('aria-label', 'Add files and more');
            add.innerHTML = '<svg width="12" height="12"></svg>';
            window.attachmentClicks = 0;
            add.onclick = () => { window.attachmentClicks++; };
            el.append(add);
        }''')
        attachments = page.get_by_role('button', name='Add files and more', exact=True)
        assert attachments.locator('svg').is_visible(), 'Attachment icon must remain visible'
        assert attachments.locator('scm-toolkit-usage-pie').count() == 0, 'Usage never replaces attachments'
        pie = meter.locator('scm-toolkit-usage-pie')
        assert pie.is_visible(), 'Exhausted usage keeps its warning pie visible'
        assert pie.inner_text() == '!', 'The hollow warning pie displays a centered exclamation mark'
        assert pie.get_attribute('aria-label') == 'Rate limited — 0% Codex usage remaining'
        assert pie.get_attribute('title') == 'Rate limited'
        assert pie.evaluate('(el) => getComputedStyle(el).borderStyle') == 'solid'
        assert pie.evaluate('(el) => getComputedStyle(el).backgroundImage') == 'none'
        assert meter.locator('[data-scm-toolkit-rate-limit-label]').count() == 0
        page.wait_for_function('document.getElementById("meter-control").getAttribute("aria-label") === "Rate limited"')
        attachments.click()
        assert page.evaluate('attachmentClicks') == 1
        meter.evaluate('(el) => el.setAttribute("weekly-percent", "35")')
        bar = page.get_by_role('progressbar', name='Weekly Codex usage remaining')
        assert bar.get_attribute('aria-valuenow') == '35'
        meter.evaluate('(el) => el.setAttribute("percent", "80")')
        assert meter.locator('scm-toolkit-usage-pie').is_visible(), 'Usage indicator returns after replenishment'
        assert meter.locator('scm-toolkit-usage-pie').get_attribute('percent') == '80'
        assert pie.inner_text() == '', 'The warning disappears when allowance recovers'
        assert pie.get_attribute('aria-label') == '80% Codex usage remaining'
        assert meter.locator('[data-scm-toolkit-rate-limit-label]').count() == 0
        assert attachments.locator('svg').is_visible(), 'Attachments stay intact as usage changes'
        assert attachments.locator('scm-toolkit-usage-pie').count() == 0
        assert bar.get_attribute('aria-valuenow') == '35', 'Weekly progress is independent of five-hour allowance'
        meter.evaluate('(el) => el.setAttribute("weekly-percent", "unavailable")')
        assert not bar.is_visible(), 'Unknown weekly usage must never appear full'
        # Current Codex puts the usage rail beside the input surface, while
        # queue styling clips the collapsed rail. Both indicators must survive.
        surface.evaluate('''surface => {
            const scope = document.createElement('section');
            surface.before(scope); scope.append(surface);
            const rail = document.createElement('div');
            rail.setAttribute('data-composer-rail', '');
            rail.setAttribute('data-composer-rail-placement', 'above');
            rail.style.height = '2px';
            // Native horizontal scroll fades also mask descendants outside
            // the rail vertically, even when overflow is made visible.
            rail.style.maskImage = 'linear-gradient(to right, transparent, black 0px, black 100%, transparent)';
            scope.prepend(rail);
            rail.append(document.getElementById('meter-control'));
            const style = document.createElement('style');
            style.textContent = ':root[data-codex-window-type="extension"] [data-composer-rail][data-composer-rail-placement="above"] {overflow:clip!important}';
            document.head.append(style);
        }''')
        meter.evaluate('(el) => el.setAttribute("weekly-percent", "35")')
        page.wait_for_function('getComputedStyle(document.querySelector("[data-composer-rail]")).overflow === "visible"')
        assert page.eval_on_selector('[data-composer-rail]', 'el => getComputedStyle(el).maskImage') == 'none'
        assert meter.locator('scm-toolkit-usage-pie').is_visible()
        assert bar.get_attribute('aria-valuenow') == '35'
        assert bar.evaluate('el => el.parentElement.id') == 'meter-surface'
        bounds, outer = bar.bounding_box(), surface.bounding_box()
        assert abs(bounds['y'] + bounds['height'] - outer['y'] - outer['height']) < 1
        # React can remove an injected child or replace the input surface
        # while the sibling usage meter remains mounted and unchanged.
        bar.evaluate('el=>el.remove()')
        page.wait_for_function('document.querySelector("#meter-surface > .scm-toolkit-usage-bar")?.getAttribute("aria-valuenow")==="35"')
        surface.evaluate('''surface => {
            const replacement=surface.cloneNode(true);
            replacement.querySelectorAll('.scm-toolkit-usage-bar').forEach(el=>el.remove());
            surface.replaceWith(replacement);
        }''')
        page.wait_for_function('document.querySelector("#meter-surface > .scm-toolkit-usage-bar")?.getAttribute("aria-valuenow")==="35"')
        assert bar.is_visible(), 'Weekly bar recovers without another usage-data update'
        assert page.locator('.scm-toolkit-usage-bar').count() == 1
        assert surface.locator('textarea').input_value() == 'Untouched draft'
        # Custom layouts must find sibling-rail usage and position it even when
        # access is hidden. Test actual painting, not just nonzero DOM bounds.
        page.evaluate('''() => {
            document.documentElement.dataset.codexWindowType = 'extension';
            document.getElementById('compact-footer').remove();
            const footer = document.querySelector('.ComposerLayoutFooter_fixture');
            footer.classList.remove('ComposerLayoutFooter_fixture');
            footer.setAttribute('data-composer-footer-responsive', '');
            footer.style.right = '8px';
            footer.append(document.getElementById('add-files'));
            window.usageLayout = {left:['location','input','attachments'],
                right:['clipboard','send'], hidden:['access']};
            window.originalUsageParent = document.getElementById('meter-control').parentElement;
        }''')
        page.add_script_tag(content=(ASSETS / 'composer/layout.js').read_text().replace(
            '__SCM_TOOLKIT_COMPOSER_LAYOUT__', 'window.usageLayout'))
        page.wait_for_function('document.querySelector(".scm-toolkit-location-slot")')
        page.wait_for_function('document.getElementById("access-control").classList.contains("scm-toolkit-layout-concealed")')
        page.evaluate('''() => {
            const alternate = document.getElementById('access-control').cloneNode(true);
            alternate.id = 'alternate-access-control';
            alternate.className = '';
            document.body.prepend(alternate);
        }''')
        alternate_access = page.locator('#alternate-access-control')
        assert alternate_access.evaluate('el => getComputedStyle(el).opacity') == '0'
        assert alternate_access.evaluate('el => el.getClientRects().length') > 0
        for width in (260, 640, 280):
            surface.evaluate('(el,width) => el.style.width=width+"px"', width)
            page.wait_for_function('''() => {
                const pie = document.querySelector('#meter-control scm-toolkit-usage-pie');
                const r = pie.getBoundingClientRect();
                return document.elementsFromPoint(r.x+r.width/2,r.y+r.height/2).includes(pie);
            }''')
            bounds, outer = meter.bounding_box(), surface.bounding_box()
            assert outer['x'] <= bounds['x'] < outer['x'] + outer['width']
            assert page.locator('#access-control').evaluate('el => getComputedStyle(el).opacity') == '0'
            assert attachments.is_visible()
            assert page.evaluate('document.getElementById("meter-control").parentElement === originalUsageParent')
        page.evaluate('''() => {
            usageLayout.left = ['attachments','location','input'];
            document.getElementById('meter-control').classList.add('attachments-first');
        }''')
        page.wait_for_function('''() => {
            const add = document.getElementById('add-files').getBoundingClientRect();
            const pie = document.querySelector('#meter-control scm-toolkit-usage-pie').getBoundingClientRect();
            return add.width > 0 && pie.width > 0 && add.right <= pie.left
                && add.top < pie.bottom && pie.top < add.bottom;
        }''')
        page.evaluate('''() => {
            usageLayout.left = ['input','attachments'];
            usageLayout.right = ['location','clipboard','send'];
            document.getElementById('meter-control').classList.add('rescan-layout');
        }''')
        page.wait_for_function('document.querySelector(".scm-toolkit-location-slot").classList.contains("scm-toolkit-layout-right-start")')
        assert meter.bounding_box()['x'] > attachments.bounding_box()['x']
        meter.evaluate('(el) => el.removeAttribute("percent")')
        meter.evaluate('el => el.remove()')
        assert page.locator('.scm-toolkit-usage-bar').count() == 0
        page.locator('#meter-control').evaluate('el => el.remove()')
        page.wait_for_function('!document.querySelector(".scm-toolkit-location-slot")')
        # Promotion hiding removes the exhausted-messages upsell without hiding
        # the actual error or composer sharing its outer container.
        page.set_content("""<main>
            <p id="error">You've hit your usage limit. Try again later.</p>
            <section id="upsell"><span>You're out of Codex messages</span>
                <p>Your rate limit resets. To continue using Codex, add credits or upgrade to Pro today.</p>
                <div><button>Upgrade</button><button>Add Credits</button></div></section>
            <section id="fast"><span>Enable Fast mode</span><button>Enable now</button></section>
            <section id="ordinary-upgrade"><button>Upgrade</button></section>
            <textarea id="composer">continue</textarea></main>""")
        page.add_script_tag(content=(ASSETS / "hide/promotions.js").read_text())
        page.add_script_tag(content=(ASSETS / "hide/reset-times.js").read_text())
        assert page.locator('#upsell').is_visible()
        assert page.locator('#upsell [role="status"]').inner_text() == 'Rate limited'
        assert not page.locator('#upsell button').first.is_visible()
        assert not page.locator('#upsell p').is_visible()
        assert not page.locator('#fast').is_visible()
        for selector in ['main', '#error', '#ordinary-upgrade', '#composer']:
            assert page.locator(selector).is_visible(), selector
        page.evaluate("""() => {
            document.querySelector('#upsell').remove();
            const card = document.createElement('section');
            card.id = 'replacement';
            card.innerHTML = '<span>You’re out of Codex messages</span><div><button>Upgrade</button><button>Add Credits</button></div>';
            document.querySelector('main').prepend(card);
        }""")
        page.wait_for_function("document.querySelector('#replacement [role=status]')?.textContent === 'Rate limited'")
        assert page.locator('#replacement').is_visible()
        assert not page.locator('#replacement button').first.is_visible()
        page.eval_on_selector('#replacement', """card => {
            card.innerHTML = '<span>You’re out of Codex messages</span><p>Your rate limit resets at 2:00 AM.</p><div><button>Upgrade</button><button>Add Credits</button></div>';
        }""")
        page.wait_for_function("document.querySelector('#replacement [role=status]')?.textContent === 'Rate limited'")
        assert page.locator('#replacement').inner_text() == 'Rate limited'
        assert page.locator('#composer').input_value() == 'continue'

        # Native generated content appears in the editor's accessibility
        # subtree. Keep the hint visible outside that editable subtree.
        page.set_content('''<style>
            :root { --color-text-tertiary: #999; }
            .ProseMirror { padding: 8px; }
            .placeholder { position:relative; }
            .placeholder::before { content:attr(data-placeholder);position:absolute; }
            </style><div id="host"><div class="ProseMirror" contenteditable="true"
            role="textbox" aria-label="Flap"><p class="placeholder" data-placeholder="Flap"><br></p></div></div><button id="elsewhere">Elsewhere</button>''')
        cdp = page.context.new_cdp_session(page)
        def editor_value():
            nodes = cdp.send('Accessibility.getFullAXTree')['nodes']
            return next(node.get('value', {}).get('value', '') for node in nodes
                        if node.get('role', {}).get('value') == 'textbox')
        def accessible_hint_count():
            return sum(node.get('role', {}).get('value') == 'StaticText'
                       and node.get('name', {}).get('value') in ('Flap', 'Soar')
                       for node in cdp.send('Accessibility.getFullAXTree')['nodes'])
        assert accessible_hint_count() == 1
        placeholders = (ASSETS / 'placeholders.js').read_text().replace(
            '__SCM_TOOLKIT_PLACEHOLDERS__', '["Flap", "Soar"]')
        page.add_script_tag(content=placeholders)
        page.wait_for_function("document.querySelector('.scm-toolkit-placeholder-display')?.textContent === 'Flap'")
        assert editor_value().strip() == '', editor_value()
        assert accessible_hint_count() == 0
        assert page.locator('.scm-toolkit-placeholder-display').is_visible()
        for _ in range(3):
            page.locator('#elsewhere').focus()
            page.locator('.ProseMirror').focus()
            assert editor_value().strip() == ''
            assert accessible_hint_count() == 0
        page.locator('.ProseMirror').fill('Actual draft')
        page.eval_on_selector('.ProseMirror p', 'p => {p.className="";p.removeAttribute("data-placeholder")}')
        page.wait_for_function("!document.querySelector('.scm-toolkit-placeholder-display')")
        assert editor_value().strip() == 'Actual draft', editor_value()
        page.eval_on_selector('.ProseMirror', '''editor => {
            editor.innerHTML = '<p class="placeholder" data-placeholder="Soar"><br></p>';
        }''')
        page.wait_for_function("document.querySelector('.scm-toolkit-placeholder-display')?.textContent === 'Soar'")
        assert editor_value().strip() == '', editor_value()
        page.eval_on_selector('#host', 'host => host.remove()')
        page.wait_for_function("!document.querySelector('.scm-toolkit-placeholder-display')")
        assert not errors, errors
        print("PASS: custom placeholders stay visible outside the accessible editor value and survive draft changes")
        print("PASS: exhausted-message promotions retain Rate limited initially and after dynamic insertion")
        print("PASS: Chromium usage accent with absent theme token, override and reset")
        print("PASS: headless Chromium computed CSS, header, activity and 75 React-style rewrites")
        # Queued previews repeat arbitrary user text in aria-label. They must
        # never be interpreted as native rate-limit statuses or attachments.
        queue_page = browser.new_page()
        queue_page.set_content("""<main><section id="composer-region">
          <div id="queue-row">
            <div data-scm-toolkit-rate-limit-pony-companion="true"><img id="old-decoration"></div>
            <div role="group" tabindex="0" aria-label="Preview queued message 1: rate limit reached">
              <span id="queued-copy">Rate limited</span><img id="real-attachment" src="user-image.png">
            </div><button aria-label="Queued message actions">More</button>
          </div><textarea id="queued-editor">Keep this draft</textarea>
        </section></main>""")
        rate_script = (ASSETS / 'rate-limit-controls.js').read_text().replace(
            '"__SCM_TOOLKIT_TWILIGHT_STOP_IMAGE__"', '"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1cAAAAASUVORK5CYII="'
        ).replace('"__SCM_TOOLKIT_RATE_LIMIT_STICKER_ENABLED__"', 'true')
        queue_page.add_script_tag(content=rate_script)
        assert queue_page.evaluate('scmToolkitFooterRateLimitNotice(document).card === null')
        assert queue_page.locator('#queued-copy').inner_text() == 'Rate limited'
        assert queue_page.locator('#old-decoration').count() == 0
        assert queue_page.locator('#real-attachment').count() == 1
        assert queue_page.locator('#queued-editor').input_value() == 'Keep this draft'
        queue_page.evaluate("""() => {
          const status = document.createElement('div');
          status.id = 'native-limit'; status.setAttribute('role', 'status');
          status.textContent = 'Rate limited';
          document.querySelector('#composer-region').append(status);
          scmToolkitSyncRateLimitPony(document);
        }""")
        queue_page.wait_for_selector('#native-limit[data-scm-toolkit-rate-limit-pony] img')
        assert queue_page.locator('#queue-row [data-scm-toolkit-rate-limit-pony]').count() == 0
        assert queue_page.locator('#real-attachment').count() == 1
        queue_page.close()
        print('PASS: queued rate-limit prose is untouched; only native status gets artwork; real attachments survive')
        sticker_page = browser.new_page(viewport={"width": 320, "height": 600})
        sticker_page.set_content("""<main><section data-codex-composer-root>
          <aside id="native-card"><div><strong>You're out of Codex messages</strong>
            <p>Your rate limit resets on 6:00 PM.</p></div>
            <div><button>Upgrade</button><button>Add Credits</button></div></aside>
          <textarea>Retained draft</textarea>
        </section></main>""")
        sticker_page.add_script_tag(content=(ASSETS / 'hide/reset-times.js').read_text())
        sticker_page.add_script_tag(content=rate_script)
        sticker_page.wait_for_selector('#native-card img', state='attached')
        sticker_page.wait_for_function('''() => {
            const img = document.querySelector('#native-card img');
            return img.complete && img.naturalWidth > 0;
        }''')
        assert sticker_page.locator('#native-card img').is_visible(), 'Reset-time compaction must preserve Twilight artwork'
        for _ in range(3):
            sticker_page.locator('#native-card').evaluate('''card => {
                card.innerHTML = '<div><strong>You’re out of Codex messages</strong><p>Your rate limit resets on 6:00 PM.</p></div><div><button>Upgrade</button><button>Add Credits</button></div>';
            }''')
            sticker_page.wait_for_selector('#native-card img', state='visible')
            assert sticker_page.locator('#native-card img').get_attribute('aria-hidden') is None
            assert not sticker_page.get_by_role('button', name='Upgrade').is_visible()
            assert not sticker_page.get_by_role('button', name='Add Credits').is_visible()
        assert sticker_page.locator('textarea').input_value() == 'Retained draft'
        sticker_page.close()
        print('PASS: native rate-limit artwork survives reset-time compaction')
        compact_page = browser.new_page(viewport={"width": 320, "height": 600})
        # Actual pre-render compaction has already removed the CTA copy. The
        # marker is recognized only within a live composer-owned status card.
        compact_page.set_content('''<style>
          #shell, #shell-inner {background: black}
          #shell::before, #shell-inner::after {content: ""; background: linear-gradient(black, black)}
          #prompt-surface, #queue-rail {background: rgb(20, 30, 40)}
        </style><main><section id="shell" data-codex-composer-root>
          <div id="shell-inner">
            <div id="queue-rail" data-composer-rail>Queued message</div>
            <aside id="compact-card"><div><strong>Rate limited</strong>
              <span data-scm-toolkit-rate-limited="true"></span></div>
              <button aria-label="Dismiss usage banner">Dismiss</button></aside>
            <div id="prompt-surface" data-composer-surface-variant="default"><textarea>Retained draft</textarea></div>
          </div>
        </section></main>''')
        compact_page.add_script_tag(content=rate_script)
        compact_page.wait_for_selector('#compact-card img', state='visible')
        assert compact_page.locator('#compact-card strong').is_visible()
        assert compact_page.get_by_role('button', name='Dismiss usage banner').is_visible()
        assert compact_page.locator('textarea').input_value() == 'Retained draft'
        for selector in ('#shell', '#shell-inner'):
            assert compact_page.locator(selector).evaluate('(el) => getComputedStyle(el).backgroundColor') == 'rgba(0, 0, 0, 0)'
        for selector, pseudo in (('#shell', '::before'), ('#shell-inner', '::after')):
            assert compact_page.locator(selector).evaluate('(el, pseudo) => getComputedStyle(el, pseudo).backgroundImage', pseudo) == 'none'
        for selector in ('#prompt-surface', '#queue-rail'):
            assert compact_page.locator(selector).evaluate('(el) => getComputedStyle(el).backgroundColor') == 'rgb(20, 30, 40)'
        assert compact_page.locator('#compact-card img').evaluate('(el) => getComputedStyle(el).borderTopWidth') == '1px'
        compact_page.locator('#compact-card').evaluate('card => card.remove()')
        assert compact_page.locator('#shell').evaluate('(el) => getComputedStyle(el).backgroundColor') == 'rgb(0, 0, 0)'
        assert compact_page.locator('[data-scm-toolkit-native-rate-limit-pony]').count() == 0
        compact_page.close()
        print('PASS: composer-owned pre-render marker mounts Twilight and retains native heading')
        hidden_page = browser.new_page()
        hidden_page.set_content("""<div data-conversation-role="assistant"><p id="limit-notice"></p></div>
          <div data-conversation-role="user"><p id="user-copy"></p></div>
          <div data-scm-toolkit-queue-id="sample"><p id="queued-warning"></p></div>
          <section id="limit-card"><strong>You're out of Codex messages</strong>
          <p>Your rate limit resets on 6:00 PM.</p><button>Upgrade</button><button>Add Credits</button></section>
          <div data-composer-surface-variant="default"><textarea>Retained draft</textarea></div>""")
        warning = "You've hit your usage limit. Upgrade your plan or add credits to continue, or try again at 6:00 PM."
        hidden_page.evaluate("""text => {
            for (const id of ['limit-notice', 'user-copy', 'queued-warning']) document.getElementById(id).textContent = text;
        }""", warning)
        hidden_page.add_script_tag(content=rate_script.replace('const scmToolkitRateLimitStickerEnabled = true;', 'const scmToolkitRateLimitStickerEnabled = false;'))
        assert hidden_page.locator('#limit-notice').inner_text() == warning
        hidden_page.add_script_tag(content=(ASSETS / 'hide/reset-times.js').read_text())
        hidden_page.wait_for_function('document.getElementById("limit-notice").textContent === "Rate limited"')
        for _ in range(5):
            rendered = hidden_page.evaluate("""text => new Promise(resolve => {
                document.getElementById('limit-notice').textContent = text;
                document.getElementById('limit-card').innerHTML = "<strong>You're out of Codex messages</strong><p>Your rate limit resets on 6:00 PM.</p><button>Upgrade</button><button>Add Credits</button>";
                requestAnimationFrame(() => resolve([document.getElementById('limit-notice').innerText, document.getElementById('limit-card').innerText]));
            })""", warning)
            assert rendered == ['Rate limited', 'Rate limited'], rendered
        assert hidden_page.locator('#user-copy').inner_text() == warning
        assert hidden_page.locator('#queued-warning').inner_text() == warning
        assert hidden_page.locator('textarea').input_value() == 'Retained draft'
        hidden_page.close()
        print('PASS: hide-times compacts native transcript and composer notices before paint without changing user text')
        # Saved layouts may list icons before the input. The input still owns
        # the first row, with both alignment groups below its retained draft.
        layout_page = browser.new_page()
        layout_page.set_content('''<html data-codex-window-type="extension"><head><style>
            .ComposerLayoutFooter_fixture {width:560px;gap:4px;align-items:center}
            ._StackedFooterInput_fixture {padding:0 12px;margin-inline:-8px}
            .native-contents {display:contents}
            .fit-control {display:flex;align-items:center;min-width:28px;position:relative}
            .native-model-trigger {position:absolute;inset:0;display:flex;justify-content:flex-end}
            .fit-control [aria-hidden] {width:137px;max-width:100%;height:28px;visibility:hidden}
            textarea {box-sizing:border-box;width:100%;height:40px}
            button {width:28px;height:28px}
            </style></head><body><div data-composer-body>
            <div class="ComposerLayoutFooter_fixture">
            <div class="_FooterInput_fixture _StackedFooterInput_fixture">
              <div data-composer-input><textarea placeholder="Ask Codex">Retained draft</textarea></div>
            </div>
            <div>
            <div class="native-contents">
            <button data-composer-navigation-target="attachments">+</button>
            <button data-composer-navigation-target="permissions">A</button>
            <button data-composer-navigation-target="run-location">U</button>
            </div>
            <div class="native-contents">
              <div class="native-contents">
                <div class="fit-control">
                  <span class="@container/composer-control">
                    <span class="native-model-trigger">
                      <button data-composer-navigation-target="reasoning">M</button>
                    </span>
                  </span>
                  <span aria-hidden="true">Full model label</span>
                </div>
              </div>
              <div>
                <div><button id="scm-toolkit-codex-clipboard-submit">C</button></div>
                <div><button class="bg-composer-primary" aria-label="Send">S</button></div>
              </div>
            </div>
            </div>
            </div></div></body></html>''')
        layout_page.add_script_tag(content=(ASSETS / 'composer/layout.js').read_text().replace(
            '__SCM_TOOLKIT_COMPOSER_LAYOUT__',
            '{left:["attachments","access","input","location","model"],right:["clipboard","send"],hidden:[]}'))
        layout_page.wait_for_function('document.querySelector(".scm-toolkit-custom-layout-controlled")')
        for width in (560, 454, 240):
            layout_page.eval_on_selector('.ComposerLayoutFooter_fixture', '(el,w)=>el.style.width=w+"px"', width)
            assert layout_page.evaluate('''() => {
                const footer=document.querySelector('.ComposerLayoutFooter_fixture').getBoundingClientRect();
                const input=document.querySelector('textarea').getBoundingClientRect();
                const buttons=[...document.querySelectorAll('button')].map(button=>button.getBoundingClientRect());
                return Math.abs(input.left-footer.left-12)<1 && Math.abs(footer.right-input.right-12)<1
                    && buttons.every(button=>button.top>=input.bottom && button.top===buttons[0].top)
                    && buttons.every((button,i)=>i===0 || button.left>=buttons[i-1].right)
                    && Math.abs(buttons[3].left-buttons[2].right-4)<1
                    && Math.abs(footer.right-buttons.at(-1).right)<1;
            }'''), width
            assert layout_page.eval_on_selector('.ComposerLayoutFooter_fixture', 'el=>el.scrollWidth<=el.clientWidth'), width
            assert layout_page.locator('textarea').input_value() == 'Retained draft'
            assert layout_page.locator('button').count() == 6

        # A native IDE-context label must shrink before the Send button wraps.
        layout_page.evaluate("""() => {
            const parent = document.querySelector('[data-composer-navigation-target="attachments"]').parentElement;
            parent.classList.add("contents");
            parent.insertAdjacentHTML("beforeend", `<span class="relative flex flex-row-reverse" style="display:flex;flex-direction:row-reverse;position:relative;min-width:28px"><span class="@container/composer-control" style="display:block;width:104px;height:28px;max-width:100%"><button aria-label="Turn off IDE context" style="position:absolute;right:0">I</button></span></span>`);
        }""")
        layout_page.wait_for_selector(".scm-toolkit-layout-ide-context")
        for width in (560, 271):
            layout_page.eval_on_selector(".ComposerLayoutFooter_fixture", "(el,w)=>el.style.width=w+'px'", width)
            assert layout_page.evaluate("""() => {
                const footer = document.querySelector(".ComposerLayoutFooter_fixture");
                const rect = selector => document.querySelector(selector).getBoundingClientRect();
                const add = rect('[data-composer-navigation-target="attachments"]');
                const ide = rect(".scm-toolkit-layout-ide-context");
                const clip = rect("#scm-toolkit-codex-clipboard-submit");
                const send = rect('[aria-label="Send"]');
                return Math.abs(add.top-clip.top)<1 && Math.abs(ide.top-clip.top)<1 && Math.abs(send.top-clip.top)<1 && ide.right<=clip.left && clip.right<=send.left && footer.scrollWidth===footer.clientWidth;
            }"""), width
        layout_page.locator(".scm-toolkit-layout-ide-context").evaluate("(el)=>el.remove()")
        editor = layout_page.locator('textarea')
        editor.fill('')
        assert editor.evaluate('el => el.matches(":placeholder-shown") && document.activeElement === el')
        editor.press_sequentially('New chat draft')
        assert editor.input_value() == 'New chat draft'
        # Existing threads can use a full-width, end-aligned trailing group
        # with an ordinary model button instead of the measured home control.
        layout_page.eval_on_selector('.ComposerLayoutFooter_fixture', '''footer => {
            footer.style.width = '210px';
            footer.innerHTML = `
                <div><div class="native-contents"><div data-composer-input>
                    <textarea>Existing chat draft</textarea>
                </div></div></div>
                <button data-composer-navigation-target="attachments">+</button>
                <button data-composer-navigation-target="run-location">U</button>
                <div data-composer-trailing-controls style="width:100%;display:flex;justify-content:flex-end">
                    <div style="display:flex;flex:1;justify-content:flex-end">
                        <button data-composer-navigation-target="reasoning" style="width:112px">6.2 Sol Med</button>
                    </div>
                </div>`;
        }''')
        layout_page.wait_for_function('document.querySelector(".scm-toolkit-model-left")')
        assert layout_page.evaluate('''() => {
            const footer = document.querySelector('.ComposerLayoutFooter_fixture');
            const input = document.querySelector('textarea').getBoundingClientRect();
            const pie = document.querySelector('[data-composer-navigation-target="run-location"]').getBoundingClientRect();
            const model = document.querySelector('[data-composer-navigation-target="reasoning"]').getBoundingClientRect();
            return pie.top >= input.bottom && model.top === pie.top
                && Math.abs(model.left - pie.right - 4) < 1
                && footer.scrollWidth <= footer.clientWidth;
        }''')
        assert layout_page.locator('textarea').input_value() == 'Existing chat draft'
        layout_page.close()
        # Native action groups share one wrapper across left/right controls.
        # Saved alignment must work without reparenting those React nodes.
        alignment_page = browser.new_page()
        alignment_page.set_content('''<html data-codex-window-type="extension"><head><style>
            .ComposerLayoutFooter_fixture {width:560px;gap:4px}
            .actions {display:flex;gap:4px}
            textarea {box-sizing:border-box;width:100%;height:40px}
            button {width:28px;height:28px}
            </style></head><body><div data-composer-body>
            <div class="ComposerLayoutFooter_fixture">
            <div class="AdaptiveFooterInput_fixture"><textarea>Retained draft</textarea></div>
            <div class="actions">
            <button data-composer-navigation-target="attachments">+</button>
            <button data-composer-navigation-target="permissions">A</button>
            <button id="scm-toolkit-codex-clipboard-submit">C</button>
            <button class="bg-composer-primary" aria-label="Stop">S</button>
            <button data-composer-navigation-target="run-location">U</button>
            </div></div></div></body></html>''')
        alignment_page.evaluate('''() => {
            window.composerLayout = {left:["input","model","location","attachments"],
                right:["clipboard","send"],hidden:["access"]};
        }''')
        alignment_page.add_script_tag(content=(ASSETS / 'composer/layout.js').read_text().replace(
            '__SCM_TOOLKIT_COMPOSER_LAYOUT__', 'window.composerLayout'))
        alignment_page.wait_for_function('document.querySelector(".scm-toolkit-layout-right-start")')
        for width in (560, 240):
            alignment_page.eval_on_selector('.ComposerLayoutFooter_fixture', '(el,w)=>el.style.width=w+"px"', width)
            geometry = alignment_page.evaluate('''() => {
                const root=document.querySelector('.ComposerLayoutFooter_fixture').getBoundingClientRect();
                const input=document.querySelector('textarea').getBoundingClientRect();
                const pie=document.querySelector('[data-composer-navigation-target="run-location"]').getBoundingClientRect();
                const send=document.querySelector('[aria-label="Stop"]').getBoundingClientRect();
                const add=document.querySelector('[data-composer-navigation-target="attachments"]').getBoundingClientRect();
                return {pieLeft:pie.left-root.left,sendRight:root.right-send.right,
                    ordered:pie.right<=add.left && add.right<send.left,
                    below:pie.top>=input.bottom && send.top>=input.bottom};
            }''')
            assert abs(geometry['pieLeft']) < 1 and abs(geometry['sendRight']) < 1, (width, geometry)
            assert geometry['ordered'] and geometry['below'], (width, geometry)
            assert alignment_page.locator('textarea').input_value() == 'Retained draft'
            assert alignment_page.locator('.actions > button').count() == 5
        # The native model wrapper can expand and right-align its
        # contents. It must not consume the free space ahead of the left icons.
        alignment_page.evaluate('''() => {
            const model=document.createElement('div');
            model.id='native-model';
            model.style.cssText='flex:1;min-width:0;margin-inline-start:auto;display:flex;justify-content:flex-end';
            model.innerHTML='<button data-composer-navigation-target="reasoning" style="width:100px">6.1 Sol Med</button>';
            model.firstElementChild.onclick = () => { window.modelMenuOpened = true; };
            document.querySelector('.actions').prepend(model);
        }''')
        for width in (560, 360):
            alignment_page.eval_on_selector('.ComposerLayoutFooter_fixture', '(el,w)=>el.style.width=w+"px"', width)
            alignment_page.wait_for_function('''() => {
                const root=document.querySelector('.ComposerLayoutFooter_fixture').getBoundingClientRect();
                const model=document.getElementById('native-model').getBoundingClientRect();
                const pie=document.querySelector('[data-composer-navigation-target="run-location"]').getBoundingClientRect();
                const send=document.querySelector('[aria-label="Stop"]').getBoundingClientRect();
                const label=model.width>=99;
                return label && Math.abs(model.left-root.left)<1 && pie.left>=model.right && pie.left<=model.right+8 && Math.abs(root.right-send.right)<1;
            }''')
        # React replaces the action button when moving between idle, working,
        # and queued states. Queue uses the native primary-solid color class.
        alignment_page.locator('#scm-toolkit-codex-clipboard-submit').evaluate('el=>el.remove()')
        for action, color in [('Queue', 'bg-primary-solid'), ('Steer', 'bg-primary-solid'),
                              ('Send', 'bg-composer-primary'), ('Stop', 'bg-composer-primary')]:
            alignment_page.evaluate('''([action,color]) => {
                const old=document.querySelector('.actions > button.bg-composer-primary, .actions > button.bg-primary-solid');
                const replacement=document.createElement('button');
                replacement.className=color;
                replacement.setAttribute('aria-label',action);
                replacement.textContent='S';
                old.replaceWith(replacement);
            }''', [action, color])
            alignment_page.wait_for_function('''() => {
                const footer=document.querySelector('.ComposerLayoutFooter_fixture');
                const button=footer.querySelector('button.bg-composer-primary, button.bg-primary-solid');
                return button.classList.contains('scm-toolkit-layout-right-start')
                    && Math.abs(footer.getBoundingClientRect().right-button.getBoundingClientRect().right)<1;
            }''')
        alignment_page.evaluate('''() => {
            composerLayout.left.splice(composerLayout.left.indexOf('model'), 1);
            composerLayout.right.unshift('model');
            document.getElementById('native-model').classList.add('model-moved');
        }''')
        alignment_page.wait_for_function('''() => {
            const model = document.getElementById('native-model');
            const attachments = document.querySelector('[data-composer-navigation-target="attachments"]');
            return model.classList.contains('scm-toolkit-layout-right-start')
                && attachments.getBoundingClientRect().right < model.getBoundingClientRect().left;
        }''')
        alignment_page.locator('#native-model button').click()
        assert alignment_page.evaluate('window.modelMenuOpened')
        alignment_page.close()
        # Codex renders complementary home/chat labels in one location button.
        # Usage alignment must preserve their native display rules.
        duplicate_page = browser.new_page()
        duplicate_page.set_content('''<html data-codex-window-type="extension"><head></head><body>
          <section data-composer-surface-variant="default"><div data-composer-body></div>
            <button data-composer-navigation-target="run-location"><span data-composer-footer-collapse>
              <span class="in-data-[composer-placement=home]:hidden"><scm-toolkit-usage-meter percent="75"></scm-toolkit-usage-meter></span>
              <span class="hidden in-data-[composer-placement=home]:inline"><scm-toolkit-usage-meter percent="75"></scm-toolkit-usage-meter></span>
            </span></button>
          </section></body></html>''')
        duplicate_page.evaluate('''() => {
          const style=document.createElement('style');
          style.textContent='.hidden{display:none}'
            +'[data-composer-placement="home"] .'+CSS.escape('in-data-[composer-placement=home]:hidden')+'{display:none}'
            +'[data-composer-placement="home"] .'+CSS.escape('in-data-[composer-placement=home]:inline')+'{display:inline}';
          document.head.append(style);
        }''')
        duplicate_page.add_script_tag(content=(ASSETS / 'usage.js').read_text())
        for width in (260, 360, 640):
            duplicate_page.set_viewport_size({'width': width, 'height': 400})
            for placement in ('chat', 'home', 'chat'):
                duplicate_page.evaluate('(value)=>document.body.setAttribute("data-composer-placement",value)', placement)
                pies = duplicate_page.locator('scm-toolkit-usage-pie')
                assert pies.count() == 2
                assert sum(pies.nth(i).is_visible() for i in range(2)) == 1, (width, placement)
        duplicate_page.close()
        browser.close()

if __name__ == "__main__":
    run()
