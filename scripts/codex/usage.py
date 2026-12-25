"""Reversible composer usage labels and reset countdowns."""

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

from importaliases import script_directory
from codex_bundles import bundles


import json
import re
from pathlib import Path

START = '\n/* scm-toolkit-codex-usage:start */\n'
END = '\n/* scm-toolkit-codex-usage:end */\n'
ASSET = script_directory(__file__).parent / 'assets/codex/usage.js'
HIDE_ASSET = ASSET.parent / 'hide/reset-times.js'
IDENTIFIER = r'[A-Za-z_$][\w$]*'
ASYNC_TRIGGER = '"data-composer-navigation-target":"run-location"'
ASYNC_HEADING = 'id:"composer.mode.rateLimit.heading"'
AUTH_EXPORT = re.compile(
    rf'(?P<module>{IDENTIFIER})\({IDENTIFIER},{IDENTIFIER},{IDENTIFIER}\)\{{'
    rf'[^{{}}]{{0,80}}\{{[^{{}}]{{0,1500}}chatGptAuthenticatedAccountId\$:\(\)=>'
    rf'(?P<binding>{IDENTIFIER})\.{IDENTIFIER},[^{{}}]{{0,500}}'
    rf'(?P<signal>{IDENTIFIER}):\(\)=>(?P=binding)\.(?P=signal),'
)


def is_async_usage_bundle(source):
    return 'ComposerUtilityBar:()=>' in source and ASYNC_TRIGGER in source and ASYNC_HEADING in source


def mode_edits(js):
    """Use native controlled mode props and the component's React effect API."""
    edits = []
    modes = re.finditer(rf'function(?: {IDENTIFIER})?\(({IDENTIFIER})\)\{{'
                        rf'let [^;]{{0,120}}\{{composerMode:[^{{}}]*setComposerMode:'
                        rf'[^{{}}]*\}}=\1', js)
    for mode in modes:
        segment = js[mode.end():mode.start() + 2500]
        boundary = re.search(rf'function(?: {IDENTIFIER})?\(', segment)
        if boundary:
            segment = segment[:boundary.start()]
        react = re.search(rf'\(0,({IDENTIFIER})\.useState\)', segment)
        if react:
            replacement = mode[0].replace('{', '{' + f'{mode[1]}=scmToolkitLocalComposerProps({mode[1]},{react[1]}.useEffect);', 1)
            edits.append((mode[0], replacement))
    if 'composerMode:' in js and 'setComposerMode:' in js and not edits:
        raise ValueError('Unsupported Codex build: native execution mode controls could not be identified.')
    return edits


def direct_usage_edits(js):
    """Keep the native menu trigger and render its usage rows at the root."""
    trigger = re.search(
        rf'"aria-label":{IDENTIFIER},"data-composer-navigation-target":`run-location`,'
        rf'categoryLabel:null,collapse:`xs`,icon:{IDENTIFIER},indicator:`chevron`,'
        rf'value:{IDENTIFIER},valueClassName:`max-w-40`', js)
    heading = js.find('id:`composer.mode.rateLimit.heading`')
    if trigger is None and heading == -1:
        return []
    if trigger is None or heading == -1:
        raise ValueError('Unsupported Codex build: native usage menu trigger could not be identified.')
    summary = re.search(
        rf'({IDENTIFIER})=\(0,{IDENTIFIER}\.jsx\)\({IDENTIFIER},\{{trigger:{IDENTIFIER},children:({IDENTIFIER})\}}\)',
        js[heading:heading + 6000])
    menu = re.search(
        rf'(?P<usage>{IDENTIFIER})={IDENTIFIER}&&\(0,{IDENTIFIER}\.jsx\)\({IDENTIFIER},\{{'
        rf'rateLimits:{IDENTIFIER},activeLimitName:{IDENTIFIER},planType:{IDENTIFIER},[^{{}}]+\}}\)'
        r'.{0,1800}?'
        rf'(?P<root>className:`flex max-w-78 min-w-\[175px\] flex-col`,)'
        rf'(?P<children>children:\[{IDENTIFIER}(?:,{IDENTIFIER}){{6}}\])', js, re.DOTALL)
    if summary is None or menu is None:
        raise ValueError('Unsupported Codex build: native usage menu contents could not be identified.')
    return [
        (trigger[0], re.sub(r'^"aria-label":' + IDENTIFIER, '"aria-label":`Usage remaining`', trigger[0])
         .replace('indicator:`chevron`', 'indicator:`none`')
         .replace('categoryLabel:null', '"data-scm-toolkit-direct-usage":true,categoryLabel:null')),
        (summary[0], f'{summary[1]}=({summary[2]})'),
        (menu['root'] + menu['children'], menu['root'] + 'children:' + menu['usage']),
    ]


def api_location_component(js, composer_start, composer, native_icon, jsx, query, auth_signal):
    # The native laptop asset is the last branch of the run-location icon.
    # Preserve the location labels for remote, worktree and cloud execution.
    local_asset = re.search(
        rf'asset:({IDENTIFIER}\.{IDENTIFIER})\}}\),'
        rf'{IDENTIFIER}\[\d+\]=[^;]{{0,320}};let {re.escape(native_icon)}={IDENTIFIER};',
        composer)
    reader = query.removeprefix('(0,').split(')(', 1)[0].split('(', 1)[0]
    reader_module = reader.split('.', 1)[0]
    loader = re.search(
        rf'\b{re.escape(reader_module)}=({IDENTIFIER})\("[\w$]+"\)', js[:composer_start])
    if not local_asset or not loader:
        return ''
    auth_module, auth_export = auth_signal
    return (
        'function SweetiebotRunLocation({nativeTrigger,nativeIcon,...props}){'
        f'const auth=(0,{reader})({loader[1]}({json.dumps(auth_module)}).{auth_export});'
        f'if(nativeIcon?.props?.asset!=={local_asset[1]})return (0,{jsx}.jsx)(nativeTrigger,props);'
        f'if(auth?.authMethod!=="apikey")return (0,{jsx}.jsx)(nativeTrigger,'
        '{...props,value:null,indicator:"none",style:{...props.style,paddingInlineEnd:0}});'
        f'const icon=(0,{jsx}.jsx)("svg",{{width:16,height:16,viewBox:"0 0 16 16",'
        'fill:"none",stroke:"currentColor",strokeWidth:1.4,strokeLinecap:"round",'
        'strokeLinejoin:"round","aria-hidden":true,'
        f'children:(0,{jsx}.jsx)("path",{{d:"M9.5 7.5a3 3 0 1 0-2-2L2 11v3h3v-2h2v-2l2.5-2.5Z"}})}});'
        f'return (0,{jsx}.jsx)(nativeTrigger,{{...props,"aria-label":"API on. Select where to run the chat",'
        'icon,value:"API on"});}'
    )


def model_location_component(jsx, model_hook):
    return (
        'function SweetiebotModelRunLocation({nativeTrigger,conversationId,baseTrigger,...props}){'
        f'const scmToolkitActiveMode={model_hook}(conversationId)?.activeMode;'
        'const scmToolkitSettings=scmToolkitActiveMode?.settings;'
        'const scmToolkitModels=globalThis.scmToolkitActiveCodexModels'
        '??(globalThis.scmToolkitActiveCodexModels=Object.create(null));'
        'if(typeof conversationId==="string")scmToolkitModels[conversationId]={'
        'model:scmToolkitSettings?.model,'
        'effort:scmToolkitSettings?.reasoningEffort??scmToolkitSettings?.reasoning_effort??scmToolkitSettings?.effort};'
        'if(typeof conversationId==="string")globalThis.scmToolkitActiveCodexModel='
        '{conversationId,model:scmToolkitSettings?.model,effort:scmToolkitSettings?.reasoningEffort'
        '??scmToolkitSettings?.reasoning_effort??scmToolkitSettings?.effort};'
        f'return (0,{jsx}.jsx)(nativeTrigger,baseTrigger?{{...props,nativeTrigger:baseTrigger}}:props);}}'
    )


def async_usage_edits(js, pie_indicator, reset_countdown, reset_time_pie, hide_reset_times,
                      auth_signal, model_bridge=False):
    """Use the native query and render inside the native run-location trigger."""
    trigger = re.search(
        rf'\(0,({IDENTIFIER})\.jsx\)\(({IDENTIFIER}\.{IDENTIFIER}),\{{'
        rf'"aria-label":{IDENTIFIER},{ASYNC_TRIGGER},[^{{}}]*?'
        rf'icon:({IDENTIFIER}),indicator:"chevron",value:{IDENTIFIER},valueClassName:"max-w-40"', js)
    if trigger is None:
        raise ValueError('Unsupported Codex build: async usage menu trigger could not be identified.')
    jsx, native_trigger, native_icon = trigger.groups()
    edits = []
    if pie_indicator or auth_signal or model_bridge:
        model_hook = re.search(
            rf'\{{activeMode:{IDENTIFIER}\}}=(\(0,{IDENTIFIER}\.c\)|{IDENTIFIER}\.c)\({IDENTIFIER}\)', js)
        composer_starts = list(re.finditer(
            rf'(?:let|const|var) {IDENTIFIER}=\(0,{IDENTIFIER}\.memo\)\(function\(',
            js[:trigger.start()]))
        composer_start = composer_starts[-1] if composer_starts else None
        composer = js[composer_start.start():trigger.start()] if composer_start else ''
        conversation = re.search(rf'conversationId:({IDENTIFIER})', composer[:1000])
        if pie_indicator and (model_hook is None or conversation is None):
            raise ValueError('Unsupported Codex build: selected composer model could not be identified.')
        query = re.search(
            rf'\{{data:({IDENTIFIER})\}}=((?:\(0,{IDENTIFIER}\.{IDENTIFIER}\)|{IDENTIFIER}\.{IDENTIFIER})\({IDENTIFIER}\.{IDENTIFIER}\)),'
            rf'({IDENTIFIER})=void 0===\1\?null:\1,({IDENTIFIER})=\3\?\.plan_type', js)
        if pie_indicator and query is None:
            raise ValueError('Unsupported Codex build: async composer usage query could not be identified.')
        # Keep the native hook references outside the composer scope, where
        # the minifier can reuse their identifiers for unrelated locals.
        component = (
            'function SweetiebotUsage(scmToolkitUsageProps){'
            f'const scmToolkitUsageData={query[2]}?.data;'
            f'const scmToolkitSelectedModel={model_hook[1]}(scmToolkitUsageProps.conversationId)?.activeMode?.settings?.model;'
            'const scmToolkitUsagePercent=scmToolkitRemainingUsage(scmToolkitUsageData,scmToolkitSelectedModel);'
            f'return scmToolkitUsagePercent==null?scmToolkitUsageProps.fallback:(0,{jsx}.jsx)(`scm-toolkit-usage-meter`,'
            '{percent:scmToolkitUsagePercent,"weekly-percent":scmToolkitWeeklyRemainingUsage(scmToolkitUsageData,scmToolkitSelectedModel)??"unavailable"});'
            '}'
        ) if pie_indicator else ''
        patched_trigger = trigger[0]
        api_wrapped = False
        if pie_indicator:
            icon = f'(0,{jsx}.jsx)(SweetiebotUsage,{{fallback:{native_icon},conversationId:{conversation[1]}}})'
            patched_trigger = patched_trigger.replace(f'icon:{native_icon},', f'icon:{icon},', 1)
        if auth_signal and composer_start and query:
            api_location = api_location_component(
                js, composer_start.start(), composer, native_icon, jsx, query[2], auth_signal)
            if api_location:
                component += api_location
                api_wrapped = True
                patched_trigger = patched_trigger.replace(
                    f'({native_trigger},{{', f'(SweetiebotRunLocation,{{nativeTrigger:{native_trigger},nativeIcon:{native_icon},', 1)
        model_location = bool(model_bridge and model_hook and conversation)
        if model_location:
            component = model_location_component(jsx, model_hook[1]) + component
        if component:
            edits.append((composer_start[0], component + composer_start[0]))
            if model_location:
                wrapper = 'SweetiebotRunLocation' if api_wrapped else native_trigger
                if api_wrapped:
                    needle = f'({wrapper},{{nativeTrigger:{native_trigger},'
                    replacement = (
                        f'(SweetiebotModelRunLocation,{{nativeTrigger:{wrapper},'
                        f'conversationId:{conversation[1]},baseTrigger:{native_trigger},')
                else:
                    needle = f'({wrapper},{{'
                    replacement = (
                        f'(SweetiebotModelRunLocation,{{nativeTrigger:{wrapper},'
                        f'conversationId:{conversation[1]},')
                patched_trigger = patched_trigger.replace(needle, replacement, 1)
            edits.append((trigger[0], patched_trigger))
    if reset_countdown or reset_time_pie or hide_reset_times:
        reset = re.search(
            rf'({IDENTIFIER})=null==({IDENTIFIER})\?null:\(0,{IDENTIFIER}\.{IDENTIFIER}\)\(\2\),'
            rf'({IDENTIFIER})\[0\]=({IDENTIFIER})\.resetsAt', js)
        if reset is None:
            reset = re.search(
                rf'({IDENTIFIER})=null==({IDENTIFIER})\?null:{IDENTIFIER}\.{IDENTIFIER}\(\2\),'
                rf'({IDENTIFIER})\[0\]=({IDENTIFIER})\.resetsAt', js)
        if reset is None:
            raise ValueError('Unsupported Codex build: async usage reset could not be identified.')
        timestamp = 'null' if hide_reset_times else (
            f'null=={reset[2]}?null:(0,{jsx}.jsx)(`scm-toolkit-menu-reset`,{{'
            f'"reset-at":{reset[4]}.resetsAt,"window-minutes":{reset[4]}.windowDurationMins'
            + (',"show-pie":"true"' if reset_time_pie else '') + '})'
        )
        edits.append((reset[0], f'{reset[1]}={timestamp},{reset[3]}[0]={reset[4]}.resetsAt'))
    return edits


def hide_reset_runtime():
    # The installer may also add reset hiding to this same ES module.
    # Keep this copy's helper declarations out of the shared module scope.
    return ';(() => {\n' + HIDE_ASSET.read_text(encoding="utf-8") + '\n})();\n'


def transform(js, enabled=True, hide_reset_times=False, pie_indicator=False, reset_countdown=True,
              reset_time_pie=False, cloud_tasks=False, auth_signal=None, model_bridge=False):
    # The explicit hide-time preference wins over time visualizations.
    reset_time_pie = bool(reset_time_pie and not hide_reset_times)
    if js.count(START) != js.count(END) or js.count(START) > 1:
        raise ValueError('Incomplete Codex usage patch; refusing to overwrite it.')
    if START in js:
        before, rest = js.split(START, 1)
        payload, after = rest.split(END, 1)
        metadata = re.search(r'^/\* edits:(.*?) \*/$', payload, re.MULTILINE)
        if metadata is None:
            raise ValueError('Codex usage patch is missing edit metadata.')
        js = before + after
        for original, replacement in reversed(json.loads(metadata[1])):
            if js.count(replacement) != 1:
                raise ValueError('Codex usage patch changed; refusing to remove unrelated edits.')
            js = js.replace(replacement, original, 1)
    if not enabled:
        return js

    if is_async_usage_bundle(js):
        if not (pie_indicator or reset_countdown or reset_time_pie or hide_reset_times or auth_signal
                or model_bridge):
            return js
        edits = async_usage_edits(
            js, pie_indicator, reset_countdown, reset_time_pie, hide_reset_times, auth_signal,
            model_bridge,
        )
        if not edits:
            return js
        for original, replacement in edits:
            if js.count(original) != 1:
                raise ValueError('Unsupported Codex build: async composer usage anchor is ambiguous.')
            js = js.replace(original, replacement, 1)
        asset = 'const scmToolkitPreserveRunLocation = true;\n' + ASSET.read_text(encoding="utf-8")
        return js + START + '/* edits:' + json.dumps(edits) + ' */\n' + asset + END

    if not (pie_indicator or reset_countdown or reset_time_pie or hide_reset_times) and cloud_tasks:
        return js
    usage_menu_edits = [] if cloud_tasks else direct_usage_edits(js)

    # Hiding times alone must not replace the native usage percentage/label.
    if hide_reset_times and not reset_countdown and not pie_indicator:
        edits = mode_edits(js) + usage_menu_edits
        for original, replacement in edits:
            if js.count(original) != 1:
                raise ValueError('Unsupported Codex build: execution mode anchor is ambiguous.')
            js = js.replace(original, replacement, 1)
        asset = 'const scmToolkitHideUsageResetTimes = true;\n'
        asset += f'const scmToolkitCloudTasks = {str(bool(cloud_tasks)).lower()};\n'
        asset += ASSET.read_text(encoding="utf-8") + '\n' + hide_reset_runtime()
        return js + START + '/* edits:' + json.dumps(edits) + ' */\n' + asset + END

    functions = list(re.finditer(rf'function ({IDENTIFIER})\(', js))
    label = None
    for index, match in enumerate(functions[:-1]):
        body = js[match.start():functions[index + 1].start()]
        if 'id:`composer.mode.local`' in body and 'rateLimit:' in body:
            label = (match[1], body)
            break
    if label is None:
        raise ValueError('Unsupported Codex build: composer usage label anchor does not match.')
    jsx = re.search(rf'\(0,({IDENTIFIER})\.jsx\)', label[1])
    query = re.search(rf'\{{data:({IDENTIFIER})\}}=({IDENTIFIER})\(({IDENTIFIER})\),'
                      rf'({IDENTIFIER})=\1===void 0\?null:\1,({IDENTIFIER})=\4\?\.plan_type', js)
    if jsx is None or query is None:
        raise ValueError('Unsupported Codex build: composer usage data anchor does not match.')
    usage_label = (
        f'(0,{jsx[1]}.jsx)(`scm-toolkit-usage-meter`,{{percent,"weekly-percent":scmToolkitWeeklyRemainingUsage(usage)??"unavailable"}})'
        if pie_indicator else '`${percent}%`'
    )
    replacement = (
        f'function {label[0]}(e){{let{{data:usage,refetch}}={query[2]}({query[3]}),'
        'percent=scmToolkitRemainingUsage(usage);'
        'scmToolkitKeepUsageFresh(refetch);'
        f'return e.isRemoteHost?`Remote`:percent==null?`…`:{usage_label};}}'
    )
    edits = [(label[1], replacement)] + mode_edits(js) + usage_menu_edits
    home = re.search(
        rf'className:`hidden in-data-\[composer-placement=home\]:inline`,'
        rf'children:\(0,({IDENTIFIER})\.jsx\)\(({IDENTIFIER}),\{{\.\.\.({IDENTIFIER})\.localShort\}}\)', js)
    if home is None:
        raise ValueError('Unsupported Codex build: home composer usage label anchor does not match.')
    edits.append((home[0],
                  f'className:`hidden in-data-[composer-placement=home]:inline`,'
                  f'children:(0,{home[1]}.jsx)({label[0]},{{isRemoteHost:!1}})'))
    if reset_countdown or hide_reset_times or reset_time_pie:
        reset = re.search(rf'({IDENTIFIER})=({IDENTIFIER})==null\?null:({IDENTIFIER})\(\2\),'
                          rf'({IDENTIFIER})\[0\]=({IDENTIFIER})\.resetsAt', js)
        if reset is None:
            raise ValueError('Unsupported Codex build: composer reset anchor does not match.')
        segment = js[reset.start():reset.start() + 4500]
        original = reset[0]
        if hide_reset_times:
            replacement = f'{reset[1]}=null,{reset[4]}[0]={reset[5]}.resetsAt'
            edits.append((original, replacement))
        else:
            bucket_jsx = re.search(rf'\(0,({IDENTIFIER})\.jsx\)', segment)
            if bucket_jsx is None:
                raise ValueError('Unsupported Codex build: composer reset JSX anchor does not match.')
            replacement = (
                f'{reset[1]}={reset[2]}==null?null:(0,{bucket_jsx[1]}.jsx)('
                '`scm-toolkit-menu-reset`,{'
                f'"reset-at":{reset[5]}.resetsAt,"window-minutes":{reset[5]}.windowDurationMins'
                + (',"show-pie":"true"' if reset_time_pie else '')
                + f'}}),{reset[4]}[0]={reset[5]}.resetsAt'
            )
            edits.append((original, replacement))
            title = re.search(rf'title:({IDENTIFIER}),className:[^;]{{0,250}}children:\1', segment)
            if title is None:
                raise ValueError('Unsupported Codex build: composer reset title anchor does not match.')
            edits.append((title[0], title[0].replace(f'title:{title[1]},', '')))
    for original, replacement in edits:
        if js.count(original) != 1:
            raise ValueError('Unsupported Codex build: composer usage anchor is ambiguous.')
        js = js.replace(original, replacement, 1)
    asset = f'const scmToolkitCloudTasks = {str(bool(cloud_tasks)).lower()};\n' + ASSET.read_text(encoding="utf-8")
    asset = f'const scmToolkitUsageResetCountdown = {str(bool(reset_countdown)).lower()};\n' + asset
    if hide_reset_times:
        asset = 'const scmToolkitHideUsageResetTimes = true;\n' + asset
        asset += '\n' + hide_reset_runtime()
    return js + START + '/* edits:' + json.dumps(edits) + ' */\n' + asset + END


def patch_files(extension_path=None, enabled=True, hide_reset_times=False, pie_indicator=False,
                reset_countdown=True, reset_time_pie=False, cloud_tasks=False,
                model_bridge=True):
    candidates = ([Path(extension_path)] if extension_path else
                  sorted((Path.home() / '.vscode/extensions').glob('openai.chatgpt-*'), reverse=True))
    for candidate in candidates:
        assets = candidate / 'webview/assets'
        async_bundles = []
        auth_signals = set()
        for path, original in bundles(assets / 'async'):
            if START in original or is_async_usage_bundle(original):
                async_bundles.append((path, original))
            if enabled and 'chatGptAuthenticatedAccountId$:' in original:
                auth_signals.update(match.group('module', 'signal') for match in AUTH_EXPORT.finditer(original))
        auth_signal = next(iter(auth_signals)) if len(auth_signals) == 1 else None
        for path, original in async_bundles:
            yield path, original, transform(
                original, enabled, hide_reset_times, pie_indicator, reset_countdown, reset_time_pie,
                cloud_tasks, auth_signal, model_bridge,
            )
        for path in assets.glob('composer-utility-bar-*.js'):
            original = path.read_text(encoding="utf-8")
            if START in original or 'id:`composer.mode.local`' in original:
                yield path, original, transform(
                    original, enabled, hide_reset_times, pie_indicator, reset_countdown, reset_time_pie,
                    cloud_tasks, model_bridge=model_bridge,
                )
