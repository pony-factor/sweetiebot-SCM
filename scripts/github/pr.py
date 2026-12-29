"""Guarded, reversible fixes for the installed GitHub Pull Requests extension."""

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

import json
import re
from pathlib import Path
import github_pr_reactions

START = '\n/* sweetiebot-github-pr:start */\n'
END = '\n/* sweetiebot-github-pr:end */\n'
REFRESH_START = '\n/* sweetiebot-github-pr-refresh:start */\n'
REFRESH_END = '\n/* sweetiebot-github-pr-refresh:end */\n'
CHECKOUT_START = '\n/* sweetiebot-github-pr-checkout:start */\n'
CHECKOUT_END = '\n/* sweetiebot-github-pr-checkout:end */\n'
ASSOCIATION_START = '\n/* sweetiebot-github-pr-association:start */\n'
ASSOCIATION_END = '\n/* sweetiebot-github-pr-association:end */\n'
DESCRIPTION_START = '\n/* sweetiebot-github-pr-description:start */\n'
DESCRIPTION_END = '\n/* sweetiebot-github-pr-description:end */\n'
DESCRIPTION = re.compile(
    r'async updateItemNow\(([\w$]+)\)\{var [\w$]+,[\w$]+(?:,[\w$]+)?;'
    r'(?=(?:const [\w$]+=!!this\._item&&this\.getStackRecommendationKey\(this\._item\)'
    r'===this\.getStackRecommendationKey\(\1\);)?this\._item=\1,)'
)
TREE = re.compile(r'([\w$]+)\.window\.createTreeView\("pr:github",\{treeDataProvider:this,showCollapseAll:!0,(?:canSelectMany:(?:[\w$]+\(\)|![01]),)?manageCheckboxStateManually:!0\}\)')
REFRESH_COMMAND = re.compile(r'([\w$]+)=>\{this\.prsTreeModel\.forceClearCache\(\)(?:,this\.refreshAllQueryResults\(!0\))?\}')
FETCH_NOTICE = re.compile(
    r'[\w$]+\.l10n\.t\("Fetching pull requests failed: \{0\}",([\w$]+\([\w$]+\))\)'
)
CLEANUP = re.compile(
    r'else if\(\(await [\w$]+\.githubRepository\.getMetadata\(\)\)\.delete_branch_on_merge\)'
    r'\{const (?:[\w$]+=\([\w$]+=\([\w$]+=[\w$]+\.head\)==null\?void 0:'
    r'[\w$]+\.repositoryCloneUrl\.equals\([\w$]+\.base\.repositoryCloneUrl\)\)!=null\?'
    r'[\w$]+:!1,)?(?P<result>[\w$]+)=await [\w$]+\([\w$]+,[\w$]+(?:,[\w$]+)?\);'
    r'return (?P=result)\.isReply\?void 0:(?P=result)\.message\}'
)
NUMBER_LINK = re.compile(
    r'href:([\w$]+),title:\1,"data-vscode-context":JSON\.stringify\([\w$]+\),'
    r'onClick:[\w$]+\(([\w$]+)=>\{\2\.preventDefault\(\),([\w$]+)\(\)\},"onClick"\)'
)
TITLE_LINK = re.compile(
    r'href:([\w$]+),title:\1,"data-vscode-context":([\w$]+)\?JSON\.stringify\(\2\):void 0,'
    r'onClick:([\w$]+)\?([\w$]+)=>\{\4\.preventDefault\(\),(?:\4\.stopPropagation\(\),)?\3\(\)\}:void 0'
)
STICKY_LINK = re.compile(
    r'href:([\w$]+)\.url,title:\1\.url,"data-vscode-context":JSON\.stringify\('
    r'\{url:\1\.url,preventDefaultContextMenuItems:!0,owner:\1\.owner,repo:\1\.repo,'
    r'number:\1\.number,"github:copyMenu":!0\}\),'
    r'onClick:([\w$]+)\(([\w$]+)=>\{\3\.preventDefault\(\),(?:\3\.stopPropagation\(\),)?'
    r'([\w$]+)\(\)\},"onClick"\)'
)


def transform(source, kind, remove=False):
    if source.count(START) != source.count(END) or source.count(START) > 1:
        raise ValueError('Incomplete GitHub PR patch; refusing to overwrite it.')
    if START in source:
        before, remainder = source.split(START)
        metadata, after = remainder.split(END)
        edits = json.loads(metadata.removeprefix("/* edit:").removesuffix(" */"))
        if isinstance(edits[0], str):
            edits = [edits]  # Existing installations record one edit.
        source = before + after
        for original, replacement in reversed(edits):
            if source.count(replacement) != 1:
                raise ValueError('GitHub PR patch changed; refusing to overwrite it.')
            source = source.replace(replacement, original, 1)
    if remove:
        return source
    pattern = CLEANUP if kind == 'host' else NUMBER_LINK
    matches = list(pattern.finditer(source))
    modern = [] if kind == 'host' else [list(TITLE_LINK.finditer(source)), list(STICKY_LINK.finditer(source))]
    if kind == 'webview' and not matches and all(len(items) == 1 for items in modern):
        matches = [items[0] for items in modern]
    elif len(matches) != 1 or any(modern):
        raise ValueError(f'Unsupported GitHub PR {kind} build: expected one matching anchor.')
    edits = []
    for match in matches:
        original = match.group()
        if kind == 'host':
            # Leave explicitly configured native automatic deletion and manual deletion intact.
            replacement = original[:original.index('{')] + '{return void 0}'
        else:
            conditional = match.re is TITLE_LINK
            opener = match.group(4 if match.re is STICKY_LINK else 3)
            guard = f'&&{opener}' if conditional else ''
            fallback = f'href:{opener}?void 0:{match[1]},' if conditional else ''
            # React remains the sole opener when a handler exists. Preserve
            # native navigation for the shared title component without one.
            replacement = ('role:"link",tabIndex:0,onKeyDown:event=>{if(event.key==="Enter"'
                           + guard + '){event.preventDefault();' + opener + '()}},' + fallback
                           + original.replace('href:', '"data-sweetiebot-url":', 1))
        edits.append([original, replacement])
        source = source.replace(original, replacement, 1)
    return source + START + "/* edit:" + json.dumps(edits[0] if len(edits) == 1 else edits) + " */" + END


def bundled_refresh_helper():
    root = script_directory(__file__).parent / 'extension'

    def bundle(path):
        source = path.read_text(encoding="utf-8")

        def dependency(match):
            target = (path.parent / (match.group(1) + '.js')).resolve()
            if not target.is_relative_to(root.resolve()):
                raise ValueError('GitHub PR helper dependency escapes the extension.')
            return bundle(target)

        source = re.sub(r'require\([\"\'](\.[^\"\']+)[\"\']\)', dependency, source)
        return '(()=>{const module={exports:{}};\n' + source + '\nreturn module.exports;})()'

    # The helper executes inside GitHub's extension, so relative imports must
    # travel with it rather than resolve against GitHub's dist directory.
    return bundle(root / 'github/pr-refresh.js')


def transform_refresh(source, remove=False):
    if source.count(REFRESH_START) != source.count(REFRESH_END) or source.count(REFRESH_START) > 1:
        raise ValueError('Incomplete GitHub PR refresh patch; refusing to overwrite it.')
    if REFRESH_START in source:
        before, remainder = source.split(REFRESH_START)
        metadata, after = remainder.split(REFRESH_END)
        edits = json.loads(metadata.removeprefix('/* edits:').removesuffix(' */'))
        source = before + after
        for original, replacement in reversed(edits):
            if source.count(replacement) != 1:
                raise ValueError('GitHub PR refresh patch changed; refusing to overwrite it.')
            source = source.replace(replacement, original, 1)
    if remove:
        return source
    tree = list(TREE.finditer(source))
    commands = list(REFRESH_COMMAND.finditer(source))
    if len(tree) != 1 or len(commands) != 1:
        raise ValueError('Unsupported GitHub PR tree build: expected one matching anchor.')
    helper = bundled_refresh_helper()
    original = tree[0].group()
    factory = f'({helper}).installPullRequestRefresh'
    edits = [(original, f'({factory})({tree[0].group(1)},{original},this)'),
             (commands[0].group(), commands[0].group().replace('{this.', '{return this.', 1))]
    notices = list(FETCH_NOTICE.finditer(source))
    if len(notices) > 1:
        raise ValueError('Unsupported GitHub PR notification build: ambiguous fetch notice.')
    if notices:
        notice = notices[0]
        # Keep authentication and other errors intact; shorten only network timeouts.
        edits.append((notice.group(),
                      '((sweetiebotError)=>{globalThis.__sweetiebotGitHubPrRefreshError?.(sweetiebotError);'
                      'return /connect timeout|connection timeout|timed?\\s*out|UND_ERR_CONNECT_TIMEOUT/i.test(sweetiebotError)'
                      '?"⏳ GitHub took too long to respond. Try refreshing.":'
                      '/API rate limit exceeded|secondary rate limit|abuse detection|too many requests|HTTP 429/i.test(sweetiebotError)'
                      '?"GitHub API rate limit reached. Automatic refresh is paused; use Retry after reset in the GitHub notification.":'
                      + notice.group() + '})(' + notice.group(1) + ')'))
    for original, replacement in edits:
        source = source.replace(original, replacement, 1)
        # Keep nested dependency block comments from closing the reversible JSON metadata.
    return source + REFRESH_START + '/* edits:' + json.dumps(edits).replace('*/', '*\\/') + ' */' + REFRESH_END


def transform_description(source, remove=False):
    if source.count(DESCRIPTION_START) != source.count(DESCRIPTION_END) or source.count(DESCRIPTION_START) > 1:
        raise ValueError('Incomplete GitHub PR description patch; refusing to overwrite it.')
    if DESCRIPTION_START in source:
        before, remainder = source.split(DESCRIPTION_START)
        metadata, after = remainder.split(DESCRIPTION_END)
        original, replacement = json.loads(metadata.removeprefix('/* edit:').removesuffix(' */'))
        source = before + after
        if source.count(replacement) != 1:
            raise ValueError('GitHub PR description patch changed; refusing to overwrite it.')
        source = source.replace(replacement, original, 1)
    if remove:
        return source
    matches = list(DESCRIPTION.finditer(source))
    if len(matches) != 1:
        raise ValueError('Unsupported GitHub PR description build: expected one matching anchor.')
    original = matches[0].group()
    model = matches[0].group(1)
    # Tree models can contain raw body text without bodyHTML. Resolve that exact
    # PR before constructing the initial context, preserving GitHub's Markdown.
    hydration = (
        f'if({model}.body?.trim()&&!{model}.bodyHTML?.trim()){{'
        f'const sweetiebotResolved=await this._folderRepositoryManager.resolvePullRequest('
        f'{model}.remote.owner,{model}.remote.repositoryName,{model}.number);'
        'if(!sweetiebotResolved)throw new Error("Failed to load pull request description");'
        f'{model}=sweetiebotResolved;}}'
    )
    replacement = original + hydration
    return source.replace(original, replacement, 1) + DESCRIPTION_START + '/* edit:' + json.dumps([original, replacement]) + ' */' + DESCRIPTION_END


def transform_checkout(source, remove=False):
    if source.count(CHECKOUT_START) != source.count(CHECKOUT_END) or source.count(CHECKOUT_START) > 1:
        raise ValueError('Incomplete GitHub PR checkout patch; refusing to overwrite it.')
    if CHECKOUT_START in source:
        before, remainder = source.split(CHECKOUT_START)
        metadata, after = remainder.split(CHECKOUT_END)
        edits = json.loads(metadata.removeprefix('/* edit:').removesuffix(' */'))
        # Older installations stored a single pair rather than a list of pairs.
        if isinstance(edits[0], str):
            edits = [edits]
        source = before + after
        for original, replacement in reversed(edits):
            if source.count(replacement) != 1:
                raise ValueError('GitHub PR checkout patch changed; refusing to overwrite it.')
            source = source.replace(replacement, original, 1)
    if remove:
        return source
    # Intercept both native entry points before either can change the source
    # checkout. The three/four-argument helpers are distinct from the wrappers.
    vscode = re.search(r'([\w$]+)\.commands\.executeCommand\("pr\.pick"', source)
    edits = []
    for name, arguments, pr_index in [('checkoutExistingPullRequestBranch', 3, 1),
                                      ('fetchAndCheckout', 4, 2)]:
        signature = r'async ' + name + r'\((' + r'),('.join([r'[\w$]+'] * arguments) + r')\)\{'
        methods = list(re.finditer(signature, source))
        if len(methods) != 1 or not vscode:
            raise ValueError('Unsupported GitHub PR checkout build: expected both helper anchors.')
        method = methods[0]
        repository, pr = method[1], method[pr_index + 1]
        original = method.group()
        command = (vscode[1] + '.commands.executeCommand("sweetiebot.checkoutBranchStrip",'
                   + repository + '.rootUri,{pullRequest:{number:' + pr + '.number,head:'
                   + pr + '.head,base:' + pr + '.base}})')
        replacement = original + 'return await ' + command + ';'
        edits.append([original, replacement])
    # The review manager can merge/update the base after its checkout helper
    # returns. Exit the entire switch before that native code can touch main.
    switches = []
    for method in re.finditer(r'async switch\(([\w$]+)\)\{', source):
        body = source[method.end():method.end() + 1800]
        if ('this._switchedToPullRequest' in body and
                ('this._folderRepoManager.checkoutExistingPullRequestBranch(' in body or
                 'this._folderRepoManager.fetchAndCheckout(' in body)):
            switches.append(method)
    if len(switches) != 1:
        raise ValueError('Unsupported GitHub PR checkout build: expected review switch anchor.')
    method = switches[0]
    pr = method[1]
    original = method.group()
    body = source[method.end():method.end() + 1800]
    # New review managers first validate the source repository. Keep that
    # check ahead of the handoff and fail closed on an unfamiliar guard.
    if 'if(!await ' in body[:400]:
        guarded = re.match(
            rf'var [\w$,]+;if\(!await [\w$]+\({re.escape(pr)}\)\)'
            rf'\{{[\w$]+\.window\.showErrorMessage\((?:[^{{}}]|\{{\d+\}})*\);return\}}', body)
        if guarded is None:
            raise ValueError('Unsupported GitHub PR checkout build: unknown trust check.')
        original += guarded.group()
    command = (vscode[1] + '.commands.executeCommand("sweetiebot.checkoutBranchStrip",'
               + 'this._repository.rootUri,{pullRequest:{number:' + pr + '.number,head:'
               + pr + '.head,base:' + pr + '.base}})')
    edits.append([original, original + 'return await ' + command + ';'])
    for original, replacement in edits:
        source = source.replace(original, replacement, 1)
    return source + CHECKOUT_START + '/* edit:' + json.dumps(edits) + ' */' + CHECKOUT_END


def transform_association(source, remove=False):
    """Prevent same-owner forks being mistaken for the branch's actual head repository.

    The native fork-trust checks and explicit PR checkouts remain unchanged.
    """
    if source.count(ASSOCIATION_START) != source.count(ASSOCIATION_END) or source.count(ASSOCIATION_START) > 1:
        raise ValueError('Incomplete GitHub PR association patch; refusing to overwrite it.')
    if ASSOCIATION_START in source:
        before, remainder = source.split(ASSOCIATION_START)
        metadata, after = remainder.split(ASSOCIATION_END)
        edits = json.loads(metadata.removeprefix('/* edits:').removesuffix(' */'))
        source = before + after
        for original, replacement in reversed(edits):
            if source.count(replacement) != 1:
                raise ValueError('GitHub PR association patch changed; refusing to overwrite it.')
            source = source.replace(replacement, original, 1)
    if remove or 'Trust was revoked for {0} while pull request #{1} is checked out.' not in source:
        return source
    ident = r'[\w$]+'
    signature = list(re.finditer(r'async getPullRequestForBranch\((' + ident + r'),(' +
                                 ident + r'),(' + ident + r')=!1\)\{', source))
    if len(signature) != 1:
        raise ValueError('Unsupported GitHub PR association build: expected one method.')
    method = signature[0]
    owner = method[2]
    # The GraphQL adapter sets repo.name to refName, not repository name.
    # Compare its canonical cloneUrl against the expected repository URL.
    matches = list(re.finditer(
        r'\.filter\((' + ident + r')=>\1\.head&&(' + ident + r')\(\1\.head\.repo\.owner,' +
        re.escape(owner) + r'\)===0\)', source[method.end():method.end() + 2000]))
    if len(matches) != 1:
        raise ValueError('Unsupported GitHub PR association build: expected one head-owner filter.')
    match = matches[0]
    pr = match[1]
    expected = 'sweetiebotExpectedHeadUrl'
    original = match.group()
    if source.count(original) != 1:
        raise ValueError('Unsupported GitHub PR association build: ambiguous head-owner filter.')
    comparison = (
        '&&typeof ' + expected + '==="string"&&' + expected + '.length>0&&typeof ' + pr + '.head.repo.cloneUrl==="string"&&'
        + pr + r'.head.repo.cloneUrl.replace(/\/+$/,"").toLowerCase()==='
        + expected + r'.replace(/\/+$/,"").toLowerCase()'
    )
    if expected in source:
        raise ValueError('Unsupported GitHub PR association build: conflicting identifier.')
    edits = [(method.group(), method.group()[:-2] + ',' + expected + '){'),
             (original, original[:-1] + comparison + ')')]
    # All three upstream consumers must supply the canonical expected identity.
    # Leave an unknown version unpatched rather than partially changing lookup.
    stack = list(re.finditer(r'this\.getPullRequestForBranch\((' + ident + r'),this\.remote\.owner,!0\)', source))
    remote = list(re.finditer(r'(' + ident + r')\.getPullRequestForBranch\((' + ident + r'),(' +
                              ident + r')\.owner\.login\)', source))
    if len(stack) != 1 or len(remote) != 2 or source.count('.getPullRequestForBranch(') != 3:
        raise ValueError('Unsupported GitHub PR association build: expected all three callers.')
    original = stack[0].group()
    expected_url = (r'this.remote.normalizedHost.replace(/\/+$/,"")+"/"+this.remote.owner+"/"+'
                    'this.remote.repositoryName')
    edits.append((original, original[:-1] + ',' + expected_url + ')'))
    for call in remote:
        original = call.group()
        edits.append((original, original[:-1] + ',!1,' + call[3] + '.html_url)'))
    for original, replacement in edits:
        if source.count(original) != 1:
            raise ValueError('Unsupported GitHub PR association build: ambiguous edit.')
        source = source.replace(original, replacement, 1)
    return source + ASSOCIATION_START + '/* edits:' + json.dumps(edits) + ' */' + ASSOCIATION_END


def patch_files(extension_path=None, remove=False):
    candidates = ([Path(extension_path)] if extension_path else
                  sorted((Path.home() / '.vscode/extensions').glob('github.vscode-pull-request-github-*')))
    edits = []
    for extension in candidates:
        for filename, kind in [('extension.js', 'host'), ('browser/extension.js', 'host'),
                               ('webview-pr-description.js', 'webview')]:
            path = extension / 'dist' / filename
            if not path.is_file():
                continue
            old = path.read_text(encoding="utf-8")
            markers = (CHECKOUT_START, START, REFRESH_START, DESCRIPTION_START, ASSOCIATION_START, github_pr_reactions.CSP_START, github_pr_reactions.WEBVIEW_START)
            if remove and not any(marker in old for marker in markers):
                continue
            # Existing guarded patches must always unpatch cleanly. An unrelated
            # optional anchor in a newer build must not suppress tree commands.
            stripped = (github_pr_reactions.transform_csp(old, remove=True) if kind == 'host'
                        else github_pr_reactions.transform_webview(old, remove=True))
            stripped = transform_checkout(transform_description(transform_refresh(stripped, remove=True), remove=True), remove=True) if kind == 'host' else stripped
            if kind == 'host':
                stripped = transform_association(stripped, remove=True)
            try:
                new = transform(stripped, kind, remove)
            except ValueError:
                if START in old:
                    raise
                print(f'Warning: unsupported GitHub PR {kind} cleanup in {extension.name}/dist/{filename}; retaining independent tree and reaction repairs.')
                new = stripped
            if kind == 'host' and not remove:
                try:
                    new = transform_checkout(new)
                except ValueError:
                    if CHECKOUT_START in old:
                        raise
                    print(f'Warning: unsupported GitHub PR checkout in {extension.name}/dist/{filename}; skipping workspace routing.')
                try:
                    new = transform_association(new)
                except ValueError:
                    if ASSOCIATION_START in old:
                        raise
                    print(f'Warning: unsupported GitHub PR association in {extension.name}/dist/{filename}; preserving native matching.')
                try:
                    new = transform_description(new)
                except ValueError:
                    if DESCRIPTION_START in old:
                        raise
                    print(f'Warning: unsupported GitHub PR description in {extension.name}/dist/{filename}; skipping description hydration.')
                try:
                    new = transform_refresh(new)
                except ValueError:
                    if REFRESH_START in old:
                        raise
                    print(f'Warning: unsupported GitHub PR tree in {extension.name}/dist/{filename}; skipping automatic refresh.')
            if not remove:
                try:
                    new = (github_pr_reactions.transform_csp(new) if kind == 'host'
                           else github_pr_reactions.transform_webview(new))
                except ValueError:
                    marker = (github_pr_reactions.CSP_START if kind == 'host'
                              else github_pr_reactions.WEBVIEW_START)
                    if marker in old:
                        raise
                    print(f'Warning: unsupported GitHub PR reaction asset {extension.name}/dist/{filename}; skipping hover profiles.')
            edits.append((path, old, new))
    return edits
