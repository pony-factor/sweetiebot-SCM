"""Run real Electron cookie checks in two processes with disposable profiles."""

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

import importlib
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts'))
sys.path.insert(0, str(ROOT))
import browser_pr
BrowserPullRequestPatchTests = importlib.import_module("tests.pr.browser-pr.core").BrowserPullRequestPatchTests


def main():
    with tempfile.TemporaryDirectory(prefix='sweetiebot-cookie-ci-') as directory:
        env = os.environ.copy()
        env.pop('ELECTRON_RUN_AS_NODE', None)
        git_config = Path(directory) / 'gitconfig'
        git_config.write_text('[sweetiebot]\n\tbrowser-session-cookie-days = 180\n')
        env['GIT_CONFIG_GLOBAL'] = str(git_config)
        for name, fixture in (
            ('legacy', BrowserPullRequestPatchTests.STORAGE_FIXTURE),
            ('affinity', BrowserPullRequestPatchTests.AFFINITY_STORAGE_FIXTURE),
        ):
            root = Path(directory) / name
            root.mkdir()
            patched = browser_pr.transform_storage(fixture)
            injection = patched.split(browser_pr.STORAGE_START)[1].split(browser_pr.STORAGE_END)[0]
            factory = patched.split('static getOrCreateWorkspace', 1)[0]
            config = root / 'routing.json'
            config.write_text(json.dumps({'root': str(root), 'injection': injection, 'factory': factory}))
            for phase in ('seed', 'restart', 'seed-abrupt', 'restart-abrupt'):
                run = subprocess.run(
                    [sys.argv[1], str(Path(__file__).with_suffix('.cjs')), str(config), phase],
                    cwd=ROOT, env=env, timeout=45,
                )
                if phase == 'seed-abrupt':
                    # The npm Electron launcher translates a child's signal into status 1.
                    if run.returncode not in (-signal.SIGKILL, 1) or not (root / 'abrupt-ready').is_file():
                        raise RuntimeError(f'{name} did not reach forced termination ({run.returncode})')
                else:
                    run.check_returncode()


if __name__ == '__main__':
    main()
