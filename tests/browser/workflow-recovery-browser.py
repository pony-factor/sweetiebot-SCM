"""Render the controls users lost; exercise real DOM replacement and CSS."""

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
import base64
import os
import json
import sys
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts'))
from message_bar_configurator import MESSAGE_BAR_SCRIPT, MESSAGE_BAR_STYLE, render_message_bar_control

PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1cAAAAASUVORK5CYII='


def main():
    with sync_playwright() as engine:
        browser = engine.chromium.launch(headless=True, executable_path=os.environ.get('CODEX_TEST_CHROMIUM') or None)
        page = browser.new_page(viewport={'width': 380, 'height': 720})
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        # Render the actual Lindsey page, including the host-provided helpers.
        dashboard=(ROOT / 'extension/merge/dashboard.html').read_text()
        for marker, filename in {
            '__MARKDOWN_RENDERER__':'dashboard-markdown.js','__DIFF_RENDERER__':'dashboard-diff.js',
            '__COMMIT_TREE__':'commit-tree.js','__ACTIVITY_RENDERER__':'dashboard-activity.js',
            '__TIMESTAMP_FORMATTER__':'dashboard-timestamps.js',
        }.items():
            dashboard=dashboard.replace(marker,(ROOT / 'extension/merge' / filename).read_text())
        # Mirror production's inline celebration predicate so the dashboard script executes.
        celebration = (ROOT / 'extension/merge/celebration.js').read_text()
        predicate = celebration[celebration.index('function allPullRequestsMerged('):celebration.index('\nmodule.exports')]
        dashboard = dashboard.replace('__MERGE_CELEBRATION_PREDICATE__', predicate)
        dashboard = dashboard.replace('__CELEBRATION_PONY__', PNG)
        dashboard=dashboard.replace('__NONCE__','fixture').replace('__CSP_SOURCE__','https://fixture.invalid')
        dashboard=dashboard.replace('__RATE_LIMIT_FORMATTER__','function rateLimitMessage(){return "Rate limited";}')
        page.evaluate('window.acquireVsCodeApi=()=>({getState:()=>({}),setState(){},postMessage(){}})')
        page.route('https://**/*',lambda route:route.abort())
        page.set_content(dashboard)
        page.evaluate('''() => {
            const now=Date.now();
            const pr=number=>({number,title:'Feature '+number,head:'topic-'+number,base:'main',state:'waiting',
                files:[],commits:[],events:[],blockerOptions:[],manualActions:[],reviewComments:[]});
            const first=pr(1),second=pr(2);
            first.activity={phase:'integrating',location:'local',message:'Integrating in the isolated checkout',
                at:new Date(now-125000).toISOString(),updatedAt:new Date(now-4000).toISOString()};
            second.activity={phase:'waiting-checks',location:'upstream',message:'Waiting for integrated-head checks',
                at:new Date(now-65000).toISOString(),updatedAt:new Date(now-2000).toISOString(),nextPollAt:now+15000,
                checks:[{name:'Regression tests',result:'in_progress'}]};
            window.dashboardState={type:'state',repository:'fixture/repo',prs:[first,second],showPrCommits:false,
                events:[{id:1,number:1,state:'progress',location:'local',message:'Creating isolated checkout',details:'Existing worktree preserved',at:new Date(now).toISOString()},
                    {id:2,number:2,state:'progress',location:'upstream',message:'Pushing branch update to GitHub',at:new Date(now).toISOString()}]};
            window.postMessage(dashboardState,'*');
        }''')
        page.wait_for_selector('.activity-elapsed')
        assert page.locator('#current-activity .activity-origin.local').count() == 1
        assert page.locator('#current-activity .activity-origin.upstream').count() == 1
        assert page.locator('#events .activity-origin.local').count() == 1
        assert page.locator('#events .activity-origin.upstream').count() == 1
        assert 'Regression tests · in_progress' in page.inner_text('.activity-checks')
        assert 'next GitHub check in' in page.inner_text('#current-activity')
        clock=page.locator('.activity-elapsed').first.inner_text()
        page.locator('#events summary').first.click()
        page.evaluate("window.openActivity=document.querySelector('#events details')")
        page.wait_for_function("() => document.querySelector('.activity-elapsed').textContent!=="+repr(clock))
        assert page.evaluate("openActivity===document.querySelector('#events details') && openActivity.open"), 'Clock ticks cannot rebuild or close timeline entries'
        for width in (1100, 440, 320):
            page.set_viewport_size({'width':width,'height':900})
            page.wait_for_timeout(50)
            geometry=page.evaluate('''() => {
                const bar=document.getElementById('merge-progress'),r=bar.getBoundingClientRect();
                return {below:r.top>=document.querySelector('header').getBoundingClientRect().bottom,
                    left:r.left,right:r.right,radius:parseFloat(getComputedStyle(bar).borderRadius),
                    active:bar.dataset.active};
            }''')
            assert geometry['below'] and geometry['left'] >= 0 and geometry['right'] <= width, geometry
            assert geometry['radius'] > 0 and geometry['active'] == 'true'
        page.evaluate("dashboardState.error='GitHub request failed';window.postMessage(dashboardState,'*')")
        page.wait_for_function("() => document.getElementById('merge-progress').dataset.active==='false'")
        assert page.locator('.activity-elapsed').count() == 0, 'Failed work cannot keep claiming active elapsed progress'
        page.evaluate("dashboardState.prs[0].state='merged';window.postMessage(dashboardState,'*')")
        page.wait_for_selector('.flag.merged')
        assert page.locator('.flag.merged').first.evaluate("e=>getComputedStyle(e).backgroundColor") == 'rgb(255, 255, 255)', 'Merged pill must retain its white interior'
        assert not errors, errors
        page.unroute('https://**/*')
        page.goto('about:blank')
        page.set_viewport_size({'width':380,'height':720})
        picker = (ROOT / 'assets/workbench/picker.js').read_text()
        attach = picker[picker.index('function scmToolkitAttachCommitSettings('):picker.index('async function scmToolkitPullCleanRepository(')]
        page.set_content('<div class="scm-view" id="scm" style="width:350px"><div id="rows"><div class="monaco-list-row" data-index="0"><div class="scm-editor" id="input" style="height:30px"></div></div><div class="monaco-list-row" data-index="1"><div class="button-container"><div class="monaco-button-dropdown" id="actions" style="display:flex;height:30px"><button class="monaco-button">Commit</button><button class="monaco-button monaco-dropdown-button" aria-label="Commit options">⌄</button></div></div></div></div></div>')
        page.add_style_tag(content=(ROOT / 'assets/workbench/picker.css').read_text())
        page.add_style_tag(content=':root{--vscode-button-border:rgb(32,156,210);--vscode-foreground:white;--vscode-cornerRadius-small:5px}.monaco-button-dropdown{box-sizing:border-box;width:100%}.monaco-button{min-width:0;flex:1 1 auto;border:1px solid red}.monaco-dropdown-button{flex:0 0 24px}')
        page.add_style_tag(content=(ROOT / 'assets/workbench/outlined-buttons.css').read_text())
        page.add_script_tag(content=attach)
        page.evaluate('''() => {
            window.opened=0;
            const button=document.createElement('button'); button.className='scm-toolkit-settings';
            button.setAttribute('aria-label','Open Sweetiebot SCM settings');
            button.innerHTML='<span class="scm-toolkit-settings-icon">🪄</span>';
            button.onclick=()=>opened++;
            window.commits=0;window.menus=0;
            document.querySelector('#actions > .monaco-button').onclick=()=>commits++;
            document.querySelector('#actions > .monaco-dropdown-button').onclick=()=>menus++;
            scmToolkitAttachCommitSettings({element:document.getElementById('input'),layout(){},disposables:{add(){}}},button);
        }''')
        wand = page.get_by_role('button', name='Open Sweetiebot SCM settings')
        wand.click()
        assert page.evaluate('opened') == 1
        assert wand.inner_text() == '🪄'
        assert wand.bounding_box()['width'] >= 20
        # The old helper moved the wand into an invisible native action row.
        page.eval_on_selector('#actions', "el=>el.style.display='none'")
        page.wait_for_function("document.querySelector('.scm-toolkit-settings').parentElement.id==='input'")
        wand.click()
        assert page.evaluate('opened') == 2
        page.eval_on_selector('#actions', "el=>el.style.display='flex'")
        page.wait_for_function("document.querySelector('.scm-toolkit-settings').parentElement.id==='actions'")
        for disabled in (False, True, False):
            page.eval_on_selector('#actions', '''(el,disabled)=>{
                el.classList.toggle('disabled',disabled);
                for(const button of el.querySelectorAll('.monaco-button')){button.disabled=disabled;button.classList.toggle('disabled',disabled);}
                el.querySelector('.monaco-button').textContent=disabled?'Dash':'Commit';
            }''', disabled)
            for width in (350, 240, 180):
                page.eval_on_selector('#scm','(el,width)=>el.style.width=width+"px"',width)
                page.wait_for_function("document.querySelector('.scm-toolkit-settings').parentElement.id==='actions'")
                geometry=page.eval_on_selector('#actions', '''el=>{
                    const wand=el.querySelector('.scm-toolkit-settings'),arrow=el.querySelector('.monaco-dropdown-button');
                    const r=el.getBoundingClientRect(),w=wand.getBoundingClientRect(),a=arrow.getBoundingClientRect();
                    return {last:el.lastElementChild===wand,after:w.left>=a.right-1,inside:w.right<=r.right-1,
                        height:w.height,overflow:el.scrollWidth-el.clientWidth,border:getComputedStyle(el).borderRightColor,
                        borderWidth:getComputedStyle(el).borderRightWidth,wandBorder:getComputedStyle(wand).borderRightWidth,
                        disabled:wand.disabled,radius:getComputedStyle(el).borderTopRightRadius};
                }''')
                assert geometry['last'] and geometry['after'] and geometry['inside'], (disabled,width,geometry)
                assert geometry['height'] >= 24 and geometry['overflow'] <= 1, (disabled,width,geometry)
                assert geometry['border'] == 'rgb(32, 156, 210)' and geometry['borderWidth'] == '1px'
                assert geometry['wandBorder'] == '0px' and geometry['radius'] == '5px', 'One custom outline surrounds commit, dropdown and wand'
                assert not geometry['disabled']
            before=page.evaluate('opened')
            wand.click()
            wand.press('Enter')
            assert page.evaluate('opened') == before+2, 'Settings stays usable when commit and dropdown are disabled'
            assert page.evaluate('commits===0 && menus===0'), 'Settings cannot commit or open the commit menu'
        page.eval_on_selector('#actions', '''el=>{
            const replacement=el.cloneNode(false);
            replacement.innerHTML='<button class="monaco-button" disabled>Dash</button><button class="monaco-button monaco-dropdown-button" disabled>⌄</button>';
            el.replaceWith(replacement);
        }''')
        page.wait_for_function("document.querySelector('#actions').lastElementChild?.classList.contains('scm-toolkit-settings')")
        assert wand.is_visible(), 'A recycled disabled action retains the same settings control'
        page.eval_on_selector('#actions', "el=>el.remove()")
        page.wait_for_function("document.querySelector('.scm-toolkit-settings').parentElement.id==='input'")

        page.goto('about:blank')
        page.set_viewport_size({'width': 1100, 'height': 720})
        page.set_content('<div class="scm-view"><div class="scm-editor" id="bar" style="width:960px"></div></div>')
        page.add_style_tag(content=(ROOT / 'assets/workbench/picker.css').read_text())
        page.add_style_tag(content='.scm-editor-container{height:26px}.scm-editor-container textarea{box-sizing:border-box;height:26px;resize:none;white-space:pre;overflow:hidden}')
        message_bar = (ROOT / 'assets/workbench/message-bar.js').read_text().split('const scmToolkitCreateControlsWithoutMessageBarLayout')[0]
        page.add_script_tag(content=message_bar)
        page.evaluate('''() => {
            const bar=document.getElementById('bar');
            const classes={push:'push',branch:'branch',sync:'sync-branch',delete:'delete-branch',autocomplete:'autocomplete',spellcheck:'spellcheck','post-spellcheck':'post-spellcheck','codex-resume':'codex-resume',codex:'codex-coauthor','auto-commit':'auto-commit','auto-publish':'auto-publish',home:'home','pull-request':'pull-request','pony-branch':'pony-branch'};
            for(const id of SCM_TOOLKIT_MESSAGE_BAR_IDS){
                const node=document.createElement(id.startsWith('separator')?'span':'button');
                node.className='scm-toolkit-'+(classes[id]||'divider');
                node.textContent=id==='branch'?'hyper-sonic':id.startsWith('separator')?'':'x';
                bar.append(node);
            }
            const editor=document.createElement('div');editor.className='scm-editor-container';
            editor.innerHTML='<textarea aria-label="Commit message">A normal commit message</textarea>';bar.append(editor);
            window.controls={width:()=>500};
            window.widget={element:bar,inputEditor:{layout(size){editor.firstChild.style.width=size.width+'px';}},
                getContentHeight:()=>26,getToolbarWidth:()=>0,disposables:{add(){}},
                layout(){this.inputEditor.layout({width:bar.clientWidth-controls.width(),height:this.getContentHeight()});}};
            scmToolkitApplyMessageBarLayout(widget,{messageBarLayout:undefined},controls);
        }''')
        for width in (960, 440, 320, 240, 960):
            page.eval_on_selector('#bar', '(el,width)=>el.style.width=width+"px"', width)
            page.wait_for_timeout(75)
            geometry=page.evaluate('''() => {
                const root=document.getElementById('bar'),editor=root.querySelector('textarea');
                const r=root.getBoundingClientRect(),e=editor.getBoundingClientRect();
                return {width:e.width,height:e.height,barHeight:r.height,reserved:controls.width(),
                    overflow:root.scrollWidth-root.clientWidth,contentHeight:widget.getContentHeight()};
            }''')
            assert geometry['width'] >= 128, (width, geometry)
            assert geometry['height'] <= 30, (width, geometry)
            assert geometry['overflow'] <= 2, (width, geometry)
            assert geometry['barHeight'] < 160, (width, geometry)
            assert geometry['contentHeight'] >= geometry['barHeight'] - 2, (width, geometry)
        # Validate the shipped settings HTML, CSS and drag handlers in Chromium.
        page.goto('about:blank')
        page.set_viewport_size({'width': 1050, 'height': 720})
        page.set_content('<style>:root{--line:#777;--bg:#fff;--panel:#eee;--muted:#444;--accent:#0969da}</style>'
            + '<style>' + MESSAGE_BAR_STYLE + '</style>' + render_message_bar_control(None))
        page.add_script_tag(content=MESSAGE_BAR_SCRIPT)
        resume_item = page.locator('[data-message-bar-id="codex-resume"]')
        resume_checkbox = resume_item.locator('input[name="codexContinueAtReset"]')
        assert resume_item.count() == 1, 'Resume is a single draggable checkbox item'
        assert resume_item.evaluate('item => item.parentElement.dataset.messageBarZone') == 'hidden'
        assert resume_checkbox.is_disabled(), 'Available options must not toggle preferences'
        resume_item.locator('.message-bar-grip').drag_to(page.locator('[data-message-bar-zone="after"]'))
        assert resume_item.evaluate('item => item.parentElement.dataset.messageBarZone') == 'after'
        assert resume_checkbox.is_enabled(), 'Dragging into the SCM bar enables the checkbox'
        resume_checkbox.check()
        assert resume_checkbox.is_checked()
        assert 'codex-resume' in json.loads(page.locator('#message-bar-layout').input_value())['after']
        resume_item.locator('.message-bar-grip').drag_to(page.locator('[data-message-bar-zone="hidden"]'))
        assert resume_checkbox.is_disabled() and not resume_checkbox.is_checked()
        assert 'codex-resume' not in json.loads(page.locator('#message-bar-layout').input_value())['after']

        page.goto('about:blank')
        page.set_content('''<button id="mode" aria-label="Switch mode, current mode: Work" aria-expanded="false">Work</button>
            <div id="mode-menu" role="menu" hidden><button role="menuitem" id="chat">ChatGPT</button></div>
            <button id="model" aria-label="Select ChatGPT model" aria-haspopup="menu" aria-controls="power-menu" aria-expanded="false">6 Sol 6 Medium</button>
            <div id="power-menu" role="menu" hidden><button role="menuitem" id="models">Select model</button>
              <div id="power" role="slider" tabindex="0" aria-valuemin="0" aria-valuemax="2" aria-valuenow="1"></div></div>
            <div id="models-menu" role="menu" hidden><button role="menuitemradio" id="six">6</button>
              <button role="menuitemradio" id="six-two">6.2</button>
              <button role="menuitemradio" id="future" aria-disabled="true">6.10</button>
              <button role="menuitemradio" disabled>7</button>
              <button role="menuitemradio">GPT-5.6 Sol</button></div>
            <div><div id="prompt-textarea" contenteditable="true"></div></div>''')
        page.evaluate('''() => {
            window.selectedModel='6 Sol 6';window.power=1;
            const model=document.getElementById('model'),mode=document.getElementById('mode');
            const powers=['Instant','Medium','High'];
            const render=()=>{model.textContent=selectedModel+' '+powers[power];document.getElementById('power').setAttribute('aria-valuenow',power);};
            mode.onclick=()=>{document.getElementById('mode-menu').hidden=false;mode.setAttribute('aria-expanded','true');};
            document.getElementById('chat').onclick=()=>{mode.setAttribute('aria-label','Switch mode, current mode: ChatGPT');mode.textContent='ChatGPT';mode.setAttribute('aria-expanded','false');document.getElementById('mode-menu').hidden=true;};
            const open=()=>{document.getElementById('power-menu').hidden=false;model.setAttribute('aria-expanded','true');};
            model.onclick=open;model.onkeydown=e=>{if(e.key==='ArrowDown')open();};
            document.getElementById('models').onclick=()=>document.getElementById('models-menu').hidden=false;
            for (const id of ['six', 'six-two', 'future']) {
                document.getElementById(id).onclick=event=>{
                    selectedModel=event.currentTarget.textContent;
                    render();
                    document.getElementById('models-menu').hidden=true;
                };
            }
            document.getElementById('power').onkeydown=e=>{if(e.key==='ArrowRight'){power=Math.min(2,power+1);render();}};
            document.getElementById('power-menu').onkeydown=e=>{if(e.key==='Escape'){document.getElementById('power-menu').hidden=true;model.setAttribute('aria-expanded','false');}};
        }''')
        page.add_script_tag(content=(ROOT / 'assets/browser/maximize-thinking.js').read_text())
        page.wait_for_function('sweetiebotEnsureMaximumThinking()', polling=100)
        assert page.evaluate('selectedModel') == '6.2'
        assert page.evaluate('power') == 2
        assert page.get_attribute('#mode','aria-label') == 'Switch mode, current mode: ChatGPT'
        page.evaluate("""() => {
            sweetiebotEnsureMaximumThinking.cancel();
            document.getElementById('future').removeAttribute('aria-disabled');
            selectedModel = '6.2';
            power = 2;
            document.getElementById('model').textContent = '6.2 High';
            document.getElementById('power').setAttribute('aria-valuenow', '2');
        }""")
        page.wait_for_function('sweetiebotEnsureMaximumThinking()', polling=100)
        assert page.inner_text('#model') == '6.10 High'
        page.set_viewport_size({'width':380,'height':720})

        page.goto('about:blank')
        page.set_content('<div id="activity">Working for 6m 20s</div><span id="clock">Working for 6m 20s</span><div data-conversation-role="user"><span id="user">Working for 9m</span></div>')
        page.evaluate('(image)=>{globalThis.scmToolkitActivityCannonEnabled=true;globalThis.scmToolkitActivityCannonImage=image}', PNG)
        page.add_script_tag(content=(ROOT / 'assets/codex/activity-cannon.js').read_text())
        page.add_script_tag(content=(ROOT / 'assets/codex/hide/chat-timestamps.js').read_text())
        assert page.get_attribute('#clock', 'data-scm-toolkit-activity-dots') == '•' * 6
        assert page.get_attribute('#user', 'data-scm-toolkit-activity-cannon') is None
        page.eval_on_selector('#clock', "el=>el.textContent='Worked for 6m 20s'")
        page.wait_for_function("document.getElementById('clock').dataset.scmToolkitActivityDots==='••••••'")
        assert page.inner_text('#clock') == 'Worked for 6m 20s'
        page.eval_on_selector('#clock', "el=>el.textContent='Working for 7m 1s'")
        page.wait_for_function("document.getElementById('clock').dataset.scmToolkitActivityDots==='•••••••'")
        assert page.eval_on_selector('#clock', 'el=>getComputedStyle(el).fontSize') == '0px'
        # A long activity history must wrap without expanding a narrow chat or
        # rewriting the shared artwork when an attachment/progress node changes.
        page.goto('about:blank')
        page.set_content('''<div id="history" style="width:180px">
            <button id="disclosure" aria-label="Activity" aria-expanded="false" style="display:flex;max-width:100%;white-space:nowrap"><span id="long">Worked for 2h</span><span><svg id="activity-arrow" width="16" height="16"><path d="M1 1L8 8L1 15"/></svg></span></button>
            </div><div id="progress"></div><button aria-label="Other disclosure"><svg id="other-arrow" width="16" height="16"></svg></button>''')
        page.evaluate('''(image) => {
            globalThis.scmToolkitActivityCannonEnabled=true;globalThis.scmToolkitActivityCannonImage=image;
            for(let i=0;i<60;i++){const label=document.createElement('div');label.textContent='Worked for 30m';document.getElementById('history').append(label);}
            window.imageWrites=0;window.fullScans=0;window.opened=0;
            const set=CSSStyleDeclaration.prototype.setProperty;
            CSSStyleDeclaration.prototype.setProperty=function(name,...args){if(name==='--scm-toolkit-activity-cannon-image')imageWrites++;return set.call(this,name,...args);};
            const query=document.querySelectorAll.bind(document);
            document.querySelectorAll=function(selector){if(selector.includes('data-scm-toolkit-activity-cannon'))fullScans++;return query(selector);};
            document.getElementById('disclosure').onclick=()=>{opened++;document.getElementById('disclosure').setAttribute('aria-expanded',String(opened%2===1));};
        }''', PNG)
        page.add_script_tag(content=(ROOT / 'assets/codex/activity-cannon.js').read_text())
        for width in (180, 320, 100):
            page.eval_on_selector('#history', '(el,width)=>el.style.width=width+"px"', width)
            geometry=page.eval_on_selector('#history', '''el=>({overflow:el.scrollWidth-el.clientWidth,
                height:el.querySelector('#long').getBoundingClientRect().height,
                imageWidth:getComputedStyle(el.querySelector('#long'),'::after').width})''')
            assert geometry['overflow'] <= 1, (width, geometry)
            assert geometry['height'] > 24, (width, geometry)
            assert geometry['imageWidth'] == '22px'
        page.get_by_role('button', name='Activity', exact=True).click()
        assert page.evaluate('opened') == 1
        assert page.locator('#activity-arrow').is_hidden(), 'The expanded disclosure hides its separate arrow'
        page.get_by_role('button', name='Activity', exact=True).press('Enter')
        assert page.evaluate('opened') == 2
        assert page.locator('#activity-arrow').is_hidden(), 'The collapsed disclosure hides its separate arrow'
        assert page.locator('#other-arrow').is_visible(), 'Other disclosure icons remain native'
        page.eval_on_selector('#activity-arrow', 'el=>el.replaceWith(el.cloneNode(true))')
        assert page.locator('#activity-arrow').is_hidden(), 'React cannot bring the arrow back on rerender'
        assert page.evaluate('imageWrites') == 1, 'Artwork is shared once across the full history'
        before=page.evaluate('fullScans')
        page.evaluate('''() => {
            for(let i=0;i<30;i++){const img=document.createElement('img');img.alt='Upload progress '+i;document.getElementById('progress').append(img);}
            document.getElementById('long').textContent='Working for 3m';
        }''')
        page.wait_for_function("document.getElementById('long').dataset.scmToolkitActivityDots==='•••'")
        assert page.evaluate('imageWrites') == 1, 'Image/progress updates never rewrite the artwork'
        assert page.evaluate('fullScans') == before, 'Image/progress updates never rescan the transcript'
        page.add_script_tag(content=(ROOT / 'assets/codex/image-drop.js').read_text())
        image_bytes=base64.b64encode((ROOT / 'assets/imgs/activity-cannon.png').read_bytes()).decode()
        page.evaluate('''data => {
            window.dropDelivered=false;window.previewReady=false;
            scmToolkitRegisterImageDropTarget(document.getElementById('progress'),e=>e.preventDefault(),()=>{},e=>{
                e.preventDefault();window.dropDelivered=true;
                const file=e.dataTransfer.files[0],reader=new FileReader();
                reader.onload=()=>{const img=document.createElement('img');img.id='drop-preview';img.onload=()=>{window.previewReady=true;};img.src=reader.result;document.getElementById('progress').append(img);};
                reader.readAsDataURL(file);
            });
            const bytes=Uint8Array.from(atob(data),c=>c.charCodeAt(0)),transfer=new DataTransfer();
            transfer.items.add(new File([bytes],'cannon-upload-validation.png',{type:'image/png'}));
            document.getElementById('progress').dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:transfer}));
        }''', image_bytes)
        assert page.evaluate('dropDelivered'), 'The real File reaches the upload handler in the drop event'
        page.wait_for_function('previewReady')
        assert page.eval_on_selector('#drop-preview', 'el=>el.naturalWidth>0')
        assert page.evaluate('imageWrites') == 1
        assert page.evaluate('fullScans') == before
        page.eval_on_selector('#long', "el=>el.textContent='Unrelated action'")
        page.wait_for_function("!document.getElementById('disclosure').hasAttribute('data-scm-toolkit-activity-disclosure')")
        assert page.locator('#activity-arrow').is_visible(), 'A recycled non-activity control regains its own icon'

        page.goto('about:blank')
        page.set_content('''<div data-conversation-role="user"><p id="user-copy">You've hit your usage limit. Try again at 10:26 PM.</p></div>
            <article><p data-message-author-role="assistant" id="warning">You've hit your usage limit. Upgrade your plan or add credits to continue, or try again at 10:26 PM.</p>
              <p data-message-author-role="assistant" id="untimed-warning">You've hit your usage limit. Try again later.</p></article>
            <div style="position:absolute;bottom:20px;left:10px;width:350px">
              <div contenteditable="true" role="textbox" style="height:80px;border:1px solid"></div>
              <div role="status" id="footer">Rate limited</div></div>''')
        limit = (ROOT / 'assets/codex/rate-limit-controls.js').read_text().replace('"__SCM_TOOLKIT_TWILIGHT_STOP_IMAGE__"', repr(PNG)).replace('"__SCM_TOOLKIT_RATE_LIMIT_STICKER_ENABLED__"','true')
        page.add_script_tag(content=limit)
        for _ in range(15):
            # React may restore an untimed transcript warning repeatedly.
            # Preserve concrete reset-time warnings for the user and continuation.
            page.eval_on_selector('#untimed-warning', "el=>el.textContent=\"You've hit your usage limit. Try again later.\"")
            page.wait_for_function("document.getElementById('untimed-warning').textContent==='Rate limited'")
            assert '10:26 PM' in page.inner_text('#warning')
        assert page.inner_text('#user-copy').startswith("You've hit")
        assert page.eval_on_selector('#untimed-warning', 'el=>getComputedStyle(el).fontSize') == '0px'
        assert page.eval_on_selector('#warning', 'el=>getComputedStyle(el).fontSize') != '0px'
        page.wait_for_selector('[data-scm-toolkit-rate-limit-pony] img')
        assert page.eval_on_selector('[data-scm-toolkit-rate-limit-pony] img', 'el=>el.complete && el.naturalWidth>0')
        page.eval_on_selector('#footer', "el=>{el.textContent='Rated limited';el.style.width='100%';el.style.height='200px'}")
        page.wait_for_selector('#footer img')
        assert page.eval_on_selector('#footer', 'el=>el.getBoundingClientRect().height<150 && el.getBoundingClientRect().width<200'), 'React cannot restore the oversized empty footer'
        # The new webview initially requests the live opt-in state; the
        # read request is harmless and does not mean work was submitted.
        # The fixture's absolute reset is 10:26 PM; start before it regardless
        # of the CI runner's wall clock or time zone.
        page.evaluate('window.messages=[];Date.now=()=>new Date(2026,0,1,22,25,0).getTime()')
        page.add_script_tag(content=(ROOT / 'assets/codex/rate-limit-continuation.js').read_text())
        page.evaluate("scmToolkitInstallRateLimitContinuation({postMessage:m=>messages.push(m)},()=> 'test-thread')")
        assert page.get_by_role('button', name='Continue unanswered work at reset').count() == 0
        assert page.get_by_role('button', name='Cancel continuation at reset').count() == 0
        assert page.evaluate('messages.map(m=>m.type)') == ['scm-toolkit-read-resume-setting']
        page.evaluate("""window.dispatchEvent(new MessageEvent('message',
            {data:{type:'scm-toolkit-resume-setting',enabled:true}}))""")
        page.wait_for_timeout(50)
        assert not page.evaluate("messages.some(m=>m.type==='scm-toolkit-continue-at-reset')"), (
            'Never continue before the reset')
        page.evaluate('''() => {
            const deadline=scmToolkitRateLimitResetAt("Try again at 10:26 PM.");
            Date.now=()=>deadline+2000;
            document.body.append(document.createElement('hr'));
        }''')
        page.wait_for_function("messages.some(m=>m.type==='scm-toolkit-continue-at-reset')")
        assert page.evaluate("messages.filter(m=>m.type==='scm-toolkit-continue-at-reset').length") == 1
        assert page.evaluate("messages.find(m=>m.type==='scm-toolkit-continue-at-reset').threadId") == 'test-thread'
        page.wait_for_timeout(100)
        assert page.get_by_role('button', name='Continue unanswered work at reset').count() == 0
        page.eval_on_selector('#footer', 'el=>el.remove()')
        page.wait_for_timeout(100)
        page.evaluate("document.body.append(document.createElement('hr'))")
        assert page.evaluate("messages.filter(m=>m.type==='scm-toolkit-continue-at-reset').length") == 1, (
            'One continuation per thread/reset')

        # Unknown reset times rely on the bounded native lookup.
        for still_limited in [True, False]:
            page.goto('about:blank')
            page.set_content('<div role="status">Rate limited</div><form><textarea></textarea></form>')
            page.evaluate('window.messages=[];window.testNow=Date.now();Date.now=()=>testNow')
            page.add_script_tag(content=(ROOT / 'assets/codex/rate-limit-continuation.js').read_text())
            page.evaluate("scmToolkitInstallRateLimitContinuation({postMessage:m=>messages.push(m)},()=> 'lookup-thread')")
            assert page.evaluate('messages.map(m=>m.type)') == ['scm-toolkit-read-resume-setting']
            page.evaluate("""window.dispatchEvent(new MessageEvent('message',
                {data:{type:'scm-toolkit-resume-setting',enabled:true}}))""")
            page.wait_for_function("messages.some(m=>m.type==='scm-toolkit-read-limit-reset')")
            assert page.get_by_role('button', name='Continue unanswered work at reset').count() == 0
            page.evaluate("""limited => window.postMessage({type:'scm-toolkit-limit-reset-result',
                threadId:'lookup-thread',
                requestId:messages.find(m=>m.type==='scm-toolkit-read-limit-reset').requestId,
                known:true,limited,resetAt:testNow+60000},'*')""", still_limited)
            if still_limited:
                page.evaluate("testNow+=62000;document.body.append(document.createElement('hr'))")
                page.wait_for_function("messages.some(m=>m.type==='scm-toolkit-continue-at-reset')")
                assert page.evaluate("messages.filter(m=>m.type==='scm-toolkit-continue-at-reset').length") == 1
            else:
                page.evaluate("testNow+=120000;document.body.append(document.createElement('hr'))")
                page.wait_for_timeout(100)
                assert not page.evaluate("messages.some(m=>m.type==='scm-toolkit-continue-at-reset')"), (
                    'An account no longer limited cannot auto-continue')

        # Live opt-out cancels a previously armed continuation.
        page.goto('about:blank')
        page.set_content('<div role="status">Rate limited · resets in 1 second</div><form><textarea></textarea></form>')
        page.evaluate('window.messages=[]')
        page.add_script_tag(content=(ROOT / 'assets/codex/rate-limit-continuation.js').read_text())
        page.evaluate("scmToolkitInstallRateLimitContinuation({postMessage:m=>messages.push(m)},()=> 'toggle-thread')")
        page.evaluate("""window.dispatchEvent(new MessageEvent('message',
            {data:{type:'scm-toolkit-resume-setting',enabled:true}}))""")
        page.wait_for_timeout(50)
        page.evaluate("""window.dispatchEvent(new MessageEvent('message',
            {data:{type:'scm-toolkit-resume-setting',enabled:false}}))""")
        page.evaluate('''() => {
            const deadline=scmToolkitRateLimitResetAt('Rate limited · resets in 1 second');
            Date.now=()=>deadline+2000;
            document.body.append(document.createElement('hr'));
        }''')
        page.wait_for_timeout(100)
        assert not page.evaluate("messages.some(m=>m.type==='scm-toolkit-continue-at-reset')"), (
            'Disabling must cancel any pending continuation')
        assert not errors, errors
        browser.close()
        print('Rendered wand visibility, drag-and-drop resume checkbox, live opt-in and opt-out, rate-limit safety and workflow recovery passed.')


if __name__ == '__main__':
    main()
