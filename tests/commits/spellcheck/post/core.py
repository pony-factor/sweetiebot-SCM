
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
from pathlib import Path
import subprocess
import shutil
import tempfile
from contextlib import nullcontext
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import post_commit_spellcheck as worker


class InkwellHandoffTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("node"), "Node.js is required")
    def test_inkwell_bootstrap_rejects_nonlocal_endpoints_and_cloud_tags(self):
        with tempfile.TemporaryDirectory() as directory:
            entry = Path(directory) / "fixture.mjs"
            entry.write_text("""
import assert from 'node:assert/strict';
const payload = {model: 'fixture:latest', messages: [{role: 'user', content: 'fixture'}]};
const request = (url, value = payload) => fetch(url, {
  method: 'POST', body: JSON.stringify(value)
});
await assert.rejects(request('https://example.invalid/api/chat'), /local Ollama service/);
await assert.rejects(request('http://127.0.0.1:11435/api/chat'), /local Ollama service/);
await assert.rejects(request('http://127.0.0.1:11434/api/pull'), /local Ollama service/);
await assert.rejects(request('http://127.0.0.1:11434/api/chat',
  {...payload, model: 'fixture:cloud'}), /installed local model/);
process.stdout.write('ok');
""")
            result = subprocess.run(
                [shutil.which("node"), "--input-type=module", "-e",
                 worker.INKWELL_LOCAL_BOOTSTRAP, str(entry)],
                capture_output=True, text=True, timeout=15,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout, "ok")

    def test_transfers_document_ranges_and_applies_only_returned_lines(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            original = b"Unchanged.\r\nA teh sentence.\r\nLast line."
            (root / "note.md").write_bytes(original)
            response = {"version": 2, "model": "inkwell:0.1.0", "corrections": [
                {"index": 1, "before": "A teh sentence.", "after": "A the sentence."}
            ]}
            result = subprocess.CompletedProcess([], 0, stdout=json.dumps(response).encode())
            command = ["/node", "/inkwell/src/post-commit-cli.mjs"]
            with patch.object(worker, "changed_line_ranges", return_value=[(2, 2)]), patch.object(
                worker.ollama_scheduler, "request_slot", return_value=nullcontext()
            ) as lease, patch.object(worker.subprocess, "run", return_value=result) as run:
                proposal = worker.spellcheck_file(command, root, [], "note.md")
            lease.assert_called_once_with("background", reserve_mib=0, source="inkwell", operation="/api/chat")
            self.assertEqual(proposal, ("inkwell:0.1.0", original, original.replace(b"teh", b"the")))
            self.assertEqual(run.call_args.args[0], command)
            self.assertEqual(json.loads(run.call_args.kwargs["input"]), {
                "version": 2, "file": "note.md", "content": original.decode(), "ranges": [[2, 2]],
            })
            self.assertEqual((root / "note.md").read_bytes(), original)

    def test_current_file_reviews_the_unsaved_snapshot_without_writing(self):
        content = "Teh first.\r\nTeh second."
        response = {"model": "inkwell:0.1.0", "corrections": [
            {"index": 0, "before": "Teh first.", "after": "The first."},
            {"index": 1, "before": "Teh second.", "after": "The second."},
        ]}
        with patch.object(worker, "inkwell_command", return_value=["node"]), patch.object(
            worker, "request_inkwell", return_value=response
        ) as request:
            result = worker.review_current_file({"file": "note.md", "content": content}, None)
        request.assert_called_once_with(["node"], "note.md", content, [(1, 2)])
        self.assertEqual(result, {"content": "The first.\r\nThe second."})
        with self.assertRaises(ValueError):
            worker.review_current_file({"file": "note.js", "content": content}, None)

    def test_missing_scheduler_fails_closed_before_launching_inkwell(self):
        with patch.object(worker, "ollama_scheduler", None), patch.object(worker.subprocess, "run") as run:
            with self.assertRaisesRegex(RuntimeError, "shared inference scheduler"):
                worker.request_inkwell(["node"], "note.md", "text", [(1, 1)])
            run.assert_not_called()

    def test_queue_rejection_does_not_bypass_shared_scheduler(self):
        with patch.object(worker.ollama_scheduler, "request_slot", side_effect=RuntimeError("queue full")), patch.object(
            worker.subprocess, "run"
        ) as run:
            with self.assertRaisesRegex(RuntimeError, "queue full"):
                worker.request_inkwell(["node"], "note.md", "text", [(1, 1)])
            run.assert_not_called()

    def test_soft_wrap_join_preserves_other_lines_and_endings(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            original = b"Before.\r\nSee the\r\n[link](https://example.com).\r\nAfter."
            (root / "note.md").write_bytes(original)
            response = {"model": "inkwell:0.1.0", "corrections": [
                {"index": 1, "before": "See the\r\n[link](https://example.com).",
                 "after": "See the [link](https://example.com)."}
            ]}
            with patch.object(worker, "changed_line_ranges", return_value=[(2, 3)]), patch.object(
                worker, "request_inkwell", return_value=response
            ):
                result = worker.spellcheck_file(["node"], root, [], "note.md")
            self.assertEqual(result[2], original.replace(b"See the\r\n", b"See the "))

    def test_rejects_edits_outside_ranges_or_with_stale_original(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            (root / "note.md").write_text("Unchanged.\nA teh sentence.\n")
            for index, before in [(0, "Unchanged."), (1, "stale")]:
                response = {"model": "inkwell:0.1.0", "corrections": [
                    {"index": index, "before": before, "after": "A the sentence."}
                ]}
                with self.subTest(index=index, before=before), patch.object(
                    worker, "changed_line_ranges", return_value=[(2, 2)]
                ), patch.object(worker, "request_inkwell", return_value=response):
                    with self.assertRaises(ValueError):
                        worker.spellcheck_file(["node"], root, [], "note.md")

    def test_skips_symlinks_and_outside_paths(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            (root / "target.md").write_text("Some text.")
            (root / "alias.md").symlink_to(root / "target.md")
            with patch.object(worker, "request_inkwell") as request:
                self.assertIsNone(worker.spellcheck_file(["node"], root, [], "alias.md"))
                self.assertIsNone(worker.spellcheck_file(["node"], root, [], "../other.md"))
                request.assert_not_called()


class RepositoryOptOutTests(unittest.TestCase):
    def test_jsonc_override_and_unset_keep_other_repositories_enabled(self):
        cases = [
            ('{"sweetiebot.postCommitSpellcheck": false}', True),
            ('{"scmToolkit.postCommitSpellcheck": false}', True),
            ('{"scmToolkit.postCommitSpellcheck": false, "sweetiebot.postCommitSpellcheck": true}', False),
            ('{// comment\n"sweetiebot.postCommitSpellcheck": false, /* end */\n}', True),
            ('{"sweetiebot.postCommitSpellcheck": false, // comment\n}', True),
            ('{"url": "https://example.com/a,b", "sweetiebot.postCommitSpellcheck": true}', False),
            ('{"sweetiebot.postCommitSpellcheck": "false"}', False),
            ('{"note": "sweetiebot.postCommitSpellcheck: false"}', False),
            ('{"sweetiebot.postCommitSpellcheck": false', False),
            ('{}', False),
        ]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / ".vscode").mkdir()
            config = root / ".vscode" / "settings.json"
            git_root = subprocess.CompletedProcess([], 0, stdout=str(root).encode())
            with patch.object(worker, "git_run", return_value=git_root):
                self.assertFalse(worker.repository_spellcheck_disabled([]))
                for content, expected in cases:
                    with self.subTest(content=content):
                        config.write_text(content, encoding="utf-8")
                        self.assertIs(worker.repository_spellcheck_disabled([]), expected)
                config.write_text('{"sweetiebot.postCommitSpellcheck": false}')
                with patch.object(worker, "git_run", return_value=subprocess.CompletedProcess([], 1, stdout=b"")):
                    self.assertFalse(worker.repository_spellcheck_disabled([]))

    def test_repository_opt_out_skips_background_job_before_loading_model(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / ".vscode").mkdir()
            (root / ".vscode" / "settings.json").write_text('{"sweetiebot.postCommitSpellcheck": false}')
            git_root = subprocess.CompletedProcess([], 0, stdout=str(root).encode())
            job = {"global_args": [], "paths": ["note.md"], "head": "expected"}
            with patch.object(worker, "git_run", return_value=git_root), patch.object(
                worker, "load_core"
            ) as load_core, patch.object(worker.subprocess, "Popen") as popen, patch.dict(
                worker.os.environ, {worker.SPELLCHECK_JOB_ENV: json.dumps(job)}
            ):
                worker.spawn_post_commit([], ["note.md"], "expected", "/tmp/ai-commit.py")
                popen.assert_not_called()
                self.assertEqual(worker.run_post_commit_job(), 0)
                load_core.assert_not_called()


class ProposalTests(unittest.TestCase):
    def test_applies_only_while_head_index_toggle_and_worktree_match(self):
        for reason in ["safe", "head", "index", "dirty", "toggle", "edited", "no_proposal"]:
            with self.subTest(reason=reason), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                original, corrected = b"A teh sentence.\n", b"A the sentence.\n"
                path = root / "note.md"
                path.write_bytes(b"local edits\n" if reason == "edited" else original)
                before = path.read_bytes()
                core = SimpleNamespace(
                    git_config_bool=lambda *args: reason != "toggle",
                )
                result = subprocess.CompletedProcess([], 0, stdout=str(root).encode())
                with patch.object(worker, "git_run", return_value=result), patch.object(
                    worker, "inkwell_command", return_value=["node"]
                ), patch.object(
                    worker, "spellcheck_file", return_value=None if reason == "no_proposal" else ("model", original, corrected)
                ), patch.object(worker, "head_sha", return_value="other" if reason == "head" else "expected"), patch.object(
                    worker, "index_is_clean", return_value=reason != "index"
                ), patch.object(worker, "has_unstaged_changes", return_value=reason == "dirty"):
                    proposals, _ = worker.apply_spellcheck(core, [], ["note.md"], "expected")
                self.assertEqual(bool(proposals), reason == "safe")
                self.assertEqual(path.read_bytes(), corrected if reason == "safe" else before)

    def test_push_gate_waits_for_push_and_skips_failure_or_branch_change(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as directory:
            gate_path = Path(directory) / worker.PUSH_GATE_NAME
            gate = {"token": "test-token", "state": "pending", "previous_head": "old",
                    "branch": "topic", "created_ms": worker.time.time() * 1000}
            gate_path.write_text(json.dumps(gate))
            result = subprocess.CompletedProcess([], 0, stdout=directory)
            with patch.object(worker, "git_run", return_value=result), patch.object(
                worker, "active_branch", return_value="topic"
            ), patch.object(worker, "head_sha", return_value="new"):
                self.assertEqual(worker.read_push_gate([], "old")["token"], "test-token")
                self.assertIsNone(worker.read_push_gate([], "another"))
                def mark_pushed(_):
                    gate["state"] = "pushed"
                    gate_path.write_text(json.dumps(gate))
                with patch.object(worker.time, "sleep", side_effect=mark_pushed):
                    self.assertTrue(worker.wait_for_push_gate([], "test-token", "new", "topic"))
                gate["state"] = "failed"
                gate_path.write_text(json.dumps(gate))
                self.assertFalse(worker.wait_for_push_gate([], "test-token", "new", "topic"))
            with patch.object(worker, "git_run", return_value=result), patch.object(
                worker, "active_branch", return_value="other"
            ), patch.object(worker, "head_sha", return_value="new"):
                self.assertFalse(worker.wait_for_push_gate([], "test-token", "new", "topic"))

    def test_spellcheck_emits_notice_without_a_keep_or_discard_dialog(self):
        job = {"global_args": [], "paths": ["note.md"], "head": "expected", "requested_at_ms": 1234567890000}
        proposals = {"note.md": (b"original", b"corrected")}
        core = SimpleNamespace(git_config_bool=lambda *args: True, installed_local_model_names=lambda: {"model"}, selected_model=lambda installed: ("model", False))
        with patch.dict(worker.os.environ, {worker.SPELLCHECK_JOB_ENV: json.dumps(job)}), patch.object(
            worker, "head_sha", return_value="expected"
        ), patch.object(worker, "has_unstaged_changes", return_value=False), patch.object(
            worker, "index_is_clean", return_value=True
        ), patch.object(worker, "load_core", return_value=core), patch.object(
            worker, "apply_spellcheck", return_value=(proposals, "model")
        ), patch.object(worker, "proposal_is_untouched", return_value=True), patch.object(
            worker, "write_spellcheck_notice"
        ) as notice, patch.object(worker, "git_run") as git:
            self.assertEqual(worker.run_post_commit_job(), 0)
            notice.assert_called_once_with([], "expected", ["note.md"], "model",
                                           requested_at_ms=1234567890000)
            git.assert_called_once_with([], "rev-parse", "--show-toplevel")

    def test_changed_head_preserves_proposals_without_showing_stale_notice(self):
        job = {"global_args": [], "paths": ["note.md"], "head": "expected"}
        with patch.dict(worker.os.environ, {worker.SPELLCHECK_JOB_ENV: json.dumps(job)}), patch.object(
            worker, "head_sha", side_effect=["expected", "changed"]
        ), patch.object(worker, "has_unstaged_changes", return_value=False), patch.object(
            worker, "index_is_clean", return_value=True
        ), patch.object(worker, "load_core", return_value=SimpleNamespace(git_config_bool=lambda *args: True, installed_local_model_names=lambda: {"model"}, selected_model=lambda installed: ("model", False))
        ), patch.object(worker, "apply_spellcheck", return_value=({"note.md": (b"original", b"corrected")}, "model")), patch.object(
            worker, "write_spellcheck_notice"
        ) as notice:
            self.assertEqual(worker.run_post_commit_job(), 0)
            notice.assert_not_called()

    def test_toggle_off_skips_job_without_loading_model(self):
        job = {"global_args": [], "paths": ["note.md"], "head": "expected"}
        with patch.dict(worker.os.environ, {worker.SPELLCHECK_JOB_ENV: json.dumps(job)}), patch.object(worker, "head_sha", return_value="expected"), patch.object(
            worker, "has_unstaged_changes", return_value=False
        ), patch.object(worker, "index_is_clean", return_value=True), patch.object(
            worker, "load_core", return_value=SimpleNamespace(git_config_bool=lambda *args: False)
        ), patch.object(worker, "apply_spellcheck") as apply:
            worker.run_post_commit_job()
            apply.assert_not_called()


    def test_notice_is_written_only_inside_git_metadata(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            gitdir = root / ".git"
            gitdir.mkdir()
            result = subprocess.CompletedProcess([], 0, stdout=str(gitdir))
            with patch.object(worker, "git_run", return_value=result):
                self.assertTrue(worker.write_spellcheck_notice([], "a" * 40, ["readme.md"], "qwen:3b", "Spellcheck Instinet trading and citations"))
                notice = gitdir / worker.NOTICE_FILE_NAME
                self.assertEqual(json.loads(notice.read_text()), {
                    "version": 1, "head": "a" * 40, "paths": ["readme.md"], "model": "qwen:3b", "title": "Spellcheck Instinet trading and citations",
                })
                self.assertFalse((root / worker.NOTICE_FILE_NAME).exists())
                self.assertTrue(worker.write_spellcheck_notice([], "a" * 40, ["readme.md"], requested_at_ms=1234567890000))
                self.assertEqual(json.loads(notice.read_text())["requestedAtMs"], 1234567890000)

    def test_background_job_records_its_start_time(self):
        with patch.object(worker, "repository_spellcheck_disabled", return_value=False), patch.object(
            worker, "active_branch", return_value="topic"
        ), patch.object(worker.subprocess, "Popen") as popen:
            worker.spawn_post_commit([], ["note.md"], "expected", "/tmp/ai-commit.py")
        job = json.loads(popen.call_args.kwargs["env"][worker.SPELLCHECK_JOB_ENV])
        self.assertEqual(job["head"], "expected")
        self.assertEqual(job["branch"], "topic")
        self.assertIsInstance(job["requested_at_ms"], int)
        self.assertGreater(job["requested_at_ms"], 0)

    def test_notice_write_handles_missing_metadata(self):
        result = subprocess.CompletedProcess([], 1, stdout="")
        with patch.object(worker, "git_run", return_value=result):
            self.assertFalse(worker.write_spellcheck_notice([], "a" * 40, ["readme.md"], "qwen:3b", "Spellcheck Instinet trading and citations"))

    def test_no_notice_after_intervening_edit(self):
        job = {"global_args": [], "paths": ["note.md"], "head": "expected"}
        proposals = {"note.md": (b"before", b"after")}
        with patch.dict(worker.os.environ, {worker.SPELLCHECK_JOB_ENV: json.dumps(job)}), patch.object(
            worker, "head_sha", return_value="expected"
        ), patch.object(worker, "has_unstaged_changes", return_value=False), patch.object(
            worker, "index_is_clean", return_value=True
        ), patch.object(worker, "load_core", return_value=SimpleNamespace(git_config_bool=lambda *args: True, installed_local_model_names=lambda: {"model"}, selected_model=lambda installed: ("model", False))
        ), patch.object(worker, "apply_spellcheck", return_value=(proposals, "model")), patch.object(
            worker, "proposal_is_untouched", return_value=False
        ), patch.object(worker, "write_spellcheck_notice") as notice:
            self.assertEqual(worker.run_post_commit_job(), 0)
            notice.assert_not_called()


if __name__ == '__main__':
    unittest.main()


class PendingTitleSpellcheckTests(unittest.TestCase):
    def test_title_changes_are_allowed_but_file_or_branch_changes_are_not(self):
        import os
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {'GIT_CONFIG_GLOBAL':os.devnull,'GIT_CONFIG_NOSYSTEM':'1'}):
            def git(*args):
                return subprocess.check_output(['/usr/bin/git','-C',directory,'-c','core.hooksPath=/dev/null','-c','user.name=Fixture','-c','user.email=fixture@example.invalid',*args],text=True).strip()
            git('init','-q','-b','main')
            file=Path(directory)/'note.md';file.write_text('A speling issue.\n');git('add','note.md');git('commit','-qm','Original title')
            original=git('rev-parse','HEAD')
            git('commit','--allow-empty','-qm','Updated title')
            current=git('rev-parse','HEAD')
            self.assertEqual(worker.review_head(['-C',directory],original,'main'),current)
            git('switch','-qc','other')
            self.assertEqual(worker.review_head(['-C',directory],original,'main'),'')
            git('switch','-q','main')
            file.write_text('Different content.\n');git('add','note.md');git('commit','-qm','Different files')
            self.assertEqual(worker.review_head(['-C',directory],original,'main'),'')
