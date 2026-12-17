"""Generate a commit message from staged changes and an in-memory chat snapshot."""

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


import json
import sys

import ai_commit


def main():
    if sys.argv[1:] == ['--normalize-staged-whitespace']:
        if ai_commit.staged_whitespace_enabled():
            ai_commit.normalize_staged_final_newlines()
        return
    if sys.argv[1:] == ['--preview-context']:
        request = json.loads(sys.stdin.read(128 * 1024))
        print(json.dumps(ai_commit.preview_commit_context(request.get('context'))))
        return
    request = json.load(sys.stdin)
    context = request.get('context', '')
    if not isinstance(context, str):
        raise ValueError('The Codex conversation snapshot is invalid.')
    if ai_commit.staged_whitespace_enabled():
        ai_commit.normalize_staged_final_newlines()
    stat, diff, files = ai_commit.staged_diff()
    if not stat and not diff:
        raise ValueError('Stage the intended changes before using the local Codex commit button.')
    repository_state = (
        ai_commit.git_output('rev-parse', 'HEAD'),
        ai_commit.git_output('symbolic-ref', '--short', '-q', 'HEAD'),
    )
    title, description = ai_commit.generate_message(
        stat, diff, files,
        include_description=ai_commit.should_add_default_branch_description(),
        conversation_context=context,
        **({'reviewed_context': request['reviewedContext']} if 'reviewedContext' in request else {}),
        **({'codex_metadata': request['codexMetadata']} if 'codexMetadata' in request else {}),
    )
    if ai_commit.staged_diff() != (stat, diff, files) or repository_state != (
        ai_commit.git_output('rev-parse', 'HEAD'),
        ai_commit.git_output('symbolic-ref', '--short', '-q', 'HEAD'),
    ):
        raise ValueError('The staged changes or branch changed during local generation. Try again.')
    print(json.dumps({'message': title + ('\n\n' + description if description else '')}))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
