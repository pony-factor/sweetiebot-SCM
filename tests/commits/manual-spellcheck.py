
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

import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
from contextlib import ExitStack, contextmanager
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location(
    "scm_toolkit_ai_commit", Path(__file__).parents[2] / "scripts/commits/ai.py"
)
ai_commit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ai_commit)


class ManualSpellcheckTests(unittest.TestCase):
    def test_safe_grammar_correction_requires_high_similarity_and_preserves_tokens(self):
        original = "🐞 Fix button are brokn"
        self.assertEqual(
            ai_commit.safe_spellcheck_correction(
                original, '{"subject":"🐞 Fix the buttons are broken"}', style="grammar"),
            "🐞 Fix the buttons are broken",
        )
        self.assertEqual(
            ai_commit.safe_spellcheck_correction(
                original, '{"subject":"🐞 Fix the buttons are broken"}'),
            original,
        )
        for before, after in [
            ("Fix API 2", "Fix API 3"),
            ("Fix Instinet name", "Fix Instinett name"),
            ("Fix `--debug` in path", "Fix `--release` in path"),
            ("Fix typo 🐞", "Fix typo 🐛"),
        ]:
            self.assertEqual(
                ai_commit.safe_spellcheck_correction(
                    before, json.dumps({"subject": after}), style="grammar", vocabulary=["Instinet"]),
                before,
            )

    def test_draft_spellchecking_includes_custom_preferences_and_preserves_terms(self):
        def config(key, default=""):
            return {
                "sweetiebot.draft-spellcheck-style": "grammar",
                "sweetiebot.draft-spellcheck-vocabulary": "Instinet\nSoroban",
                "sweetiebot.draft-spellcheck-guidance": "Prefer consistent capitalization.",
            }.get(key, default)
        with patch.object(ai_commit, "git_config_string", side_effect=config), patch.object(
            ai_commit, "manual_spellcheck_enabled", return_value=True
        ), patch.object(
            ai_commit, "installed_local_model_names", return_value={"spell:test"}
        ), patch.object(
            ai_commit, "configured_spellcheck_model", return_value="spell:test"
        ), patch.object(
            ai_commit, "spellcheck_json",
            return_value={"response": '{"subject":"Fix Instinett phrasing"}'},
        ) as request:
            self.assertEqual(ai_commit.spellcheck_subject("Fix Instinet phrasing"), "Fix Instinet phrasing")
            prompt = request.call_args.args[1]["prompt"]
            self.assertIn("Prefer consistent capitalization.", prompt)
            self.assertIn("Instinet\nSoroban", prompt)
            self.assertIn("grammatical", prompt)

    def test_spellcheck_thinking_detects_named_boolean_and_unsupported_levels(self):
        ai_commit.spellcheck_thinking_capabilities.cache_clear()
        def fake_show(_path, payload, timeout=None):
            if payload["model"] == "named:test":
                return {"thinking": {"values": ["low", "medium", "high"], "default": "medium"}}
            if payload["model"] == "boolean:test":
                return {"thinking": {"values": [False, True], "default": False}}
            return {"thinking": {"values": [False]}}
        with patch.object(ai_commit, "git_config_string",
                          return_value="high"), patch.object(
            ai_commit, "spellcheck_json", side_effect=fake_show
        ) as show:
            self.assertEqual(ai_commit.spellcheck_thinking_options("named:test"), {"think": "high"})
            self.assertEqual(ai_commit.spellcheck_thinking_options("boolean:test"), {"think": True})
            self.assertEqual(ai_commit.spellcheck_thinking_options("unsupported:test"), {})
            self.assertEqual(show.call_count, 3)
            self.assertEqual(ai_commit.spellcheck_thinking_options("named:test"), {"think": "high"})
            self.assertEqual(show.call_count, 3)
        with patch.object(ai_commit, "git_config_string", return_value="default"), patch.object(
            ai_commit, "spellcheck_json"
        ) as request:
            self.assertEqual(ai_commit.spellcheck_thinking_options("new:test"), {})
            request.assert_not_called()
        ai_commit.spellcheck_thinking_capabilities.cache_clear()

    def test_draft_high_thinking_increases_budget_without_bypassing_safety(self):
        requests = []
        def generate(endpoint, payload, timeout=None):
            requests.append((endpoint, payload, timeout))
            if endpoint == "/api/show":
                return {"thinking": {"values": ["low", "medium", "high"]}}
            return {"response": '{"subject":"Fix spelling"}'}
        ai_commit.spellcheck_thinking_capabilities.cache_clear()
        with patch.object(ai_commit, "git_config_string", side_effect=lambda key, default="": (
            "high" if key == "sweetiebot.spellcheck-thinking-effort" else default
        )), patch.object(ai_commit, "manual_spellcheck_enabled", return_value=True), patch.object(
            ai_commit, "installed_local_model_names", return_value={"thinking:test"}
        ), patch.object(ai_commit, "configured_spellcheck_model", return_value="thinking:test"), patch.object(
            ai_commit, "spellcheck_json", side_effect=generate
        ):
            self.assertEqual(ai_commit.spellcheck_subject("Fxi spelling"), "Fix spelling")
        self.assertEqual(requests[0][0], "/api/show")
        self.assertEqual(requests[1][1]["think"], "high")
        self.assertGreaterEqual(requests[1][1]["options"]["num_predict"], 2048)
        self.assertEqual(requests[1][2], 120)
        ai_commit.spellcheck_thinking_capabilities.cache_clear()

    def test_reviewed_spellcheck_title_uses_the_normal_commit_generation_pipeline(self):
        import io
        argv = ["ai-commit.py", "--spellcheck-generate-message",
                json.dumps({"paths": ["notes/report.md"]})]
        def staged(*args):
            if "--stat" in args:
                return "notes/report.md | 2 + -"
            if "--unified=2" in args:
                return "--- a/notes/report.md\n+++ b/notes/report.md\n-old\n+new"
            return ""
        with patch.object(sys, "argv", argv), patch.object(
            sys, "stdout", io.StringIO()
        ) as output, patch.object(
            ai_commit, "git_output", side_effect=staged
        ) as read, patch.object(
            ai_commit, "staged_file_context", return_value="context"
        ), patch.object(
            ai_commit, "should_add_default_branch_description", return_value=True
        ), patch.object(
            ai_commit, "generate_message", autospec=True, return_value=("🖊️ Fix trading citations", "Correct typos in the citations.")
        ) as generate:
            ai_commit.main()
        self.assertEqual(json.loads(output.getvalue()), {
            "title": "🖊️ Fix trading citations", "description": "Correct typos in the citations."
        })
        generate.assert_called_once_with(
            "notes/report.md | 2 + -",
            "--- a/notes/report.md\n+++ b/notes/report.md\n-old\n+new",
            ["notes/report.md"], include_description=True, file_context_override="context")
        self.assertTrue(all("notes/report.md" in call.args for call in read.call_args_list))

    def test_reviewed_spellcheck_emoji_toggle_formats_only_after_normal_generation(self):
        import io
        argv = ["ai-commit.py", "--spellcheck-generate-message",
                json.dumps({"paths": ["notes/report.md"]})]
        for enabled, expected in (
            (True, "🖊️ Fix Markdown typos"),
            (False, "Fix Markdown typos"),
        ):
            with self.subTest(enabled=enabled), patch.object(
                sys, "argv", argv
            ), patch.object(
                sys, "stdout", io.StringIO()
            ) as output, patch.object(
                ai_commit, "git_output", side_effect=["report.md | 2 +-", "-typo\n+fixed"]
            ), patch.object(
                ai_commit, "staged_file_context", return_value=""
            ), patch.object(
                ai_commit, "should_add_default_branch_description", return_value=False
            ), patch.object(
                ai_commit, "git_config_bool", return_value=enabled
            ) as setting, patch.object(
                ai_commit, "generate_message",
                return_value=("🖊️ Fix Markdown typos", "Full normal-generation description.")
            ) as generator:
                ai_commit.main()
            self.assertEqual(json.loads(output.getvalue()), {
                "title": expected,
                "description": "Full normal-generation description.",
            })
            generator.assert_called_once()
            setting.assert_called_once_with("sweetiebot.spellcheck-changes-emoji", True)

    def test_reviewed_spellcheck_emoji_removal_only_changes_leading_emoji(self):
        import io
        argv = ["ai-commit.py", "--spellcheck-generate-message",
                json.dumps({"paths": ["notes/report.md"]})]
        cases = (
            ("🧪 Add test coverage", "Add test coverage"),
            ("🐞 🧪 Fix typo", "Fix typo"),
            ("Fix 🐞 icon", "Fix 🐞 icon"),
            ("Fix title", "Fix title"),
        )
        for generated, expected in cases:
            with self.subTest(generated=generated), patch.object(
                sys, "argv", argv
            ), patch.object(
                sys, "stdout", io.StringIO()
            ) as output, patch.object(
                ai_commit, "git_output", side_effect=["report.md | 2 +-", "-typo\n+fixed"]
            ), patch.object(
                ai_commit, "staged_file_context", return_value=""
            ), patch.object(
                ai_commit, "should_add_default_branch_description", return_value=False
            ), patch.object(
                ai_commit, "git_config_bool", return_value=False
            ) as setting, patch.object(
                ai_commit, "generate_message", return_value=(generated, "Normal description.")
            ) as generator:
                ai_commit.main()
            self.assertEqual(json.loads(output.getvalue()), {
                "title": expected, "description": "Normal description.",
            })
            generator.assert_called_once()
            setting.assert_called_once_with("sweetiebot.spellcheck-changes-emoji", True)

    def test_reviewed_spellcheck_emoji_removal_rejects_empty_title(self):
        import io
        argv = ["ai-commit.py", "--spellcheck-generate-message",
                json.dumps({"paths": ["notes/report.md"]})]
        with patch.object(
            sys, "argv", argv
        ), patch.object(
            sys, "stderr", io.StringIO()
        ) as errors, patch.object(
            ai_commit, "git_output", side_effect=["report.md | 2 +-", "-typo\n+fixed"]
        ), patch.object(
            ai_commit, "staged_file_context", return_value=""
        ), patch.object(
            ai_commit, "should_add_default_branch_description", return_value=False
        ), patch.object(
            ai_commit, "git_config_bool", return_value=False
        ), patch.object(
            ai_commit, "generate_message", return_value=("🐞 🧪", "Normal description.")
        ):
            with self.assertRaises(SystemExit):
                ai_commit.main()
        self.assertIn("Generated title contains no words after its emoji", errors.getvalue())

    def test_reviewed_spellcheck_title_rejects_unsafe_paths_before_git(self):
        import io
        for path in ["../outside.md", "/absolute.md", "other.bin", "bad\x00.md"]:
            with self.subTest(path=path), patch.object(
                sys, "argv", ["ai-commit.py", "--spellcheck-generate-message",
                              json.dumps({"paths": [path]})]
            ), patch.object(
                sys, "stderr", io.StringIO()
            ), patch.object(ai_commit, "git_output") as git:
                with self.assertRaises(SystemExit):
                    ai_commit.main()
                git.assert_not_called()

    def test_professional_emoji_adds_one_suitable_prefix(self):
        with patch.object(ai_commit, "choose_bug_emoji", return_value="🐛"):
            self.assertEqual(ai_commit.add_professional_emoji("Fix commit title"), "🐛 Fix commit title")
        self.assertEqual(ai_commit.add_professional_emoji("Update button layout"), "🖌️ Update button layout")
        self.assertEqual(ai_commit.add_professional_emoji("Add tests"), "🧪 Add tests")
        self.assertEqual(ai_commit.add_professional_emoji(""), "")

    def test_professional_emoji_preserves_existing_user_choice_and_whitespace(self):
        self.assertEqual(ai_commit.add_professional_emoji("🐞 Fix spelling"), "🐞 Fix spelling")
        self.assertEqual(ai_commit.add_professional_emoji("Fix ✅ checkmarks"), "Fix ✅ checkmarks")
        with patch.object(ai_commit, "choose_bug_emoji", return_value="🐛"):
            self.assertEqual(ai_commit.add_professional_emoji("  Fix spelling"), "🐛   Fix spelling")

    def test_cli_emoji_only_never_invokes_spellcheck_or_git(self):
        import io
        with patch.object(sys, "argv", ["ai-commit.py", "--professional-emoji"]), patch.object(
            sys, "stdin", io.StringIO("Fix typo")
        ), patch.object(sys, "stdout", io.StringIO()) as output, patch.object(
            ai_commit, "spellcheck_subject"
        ) as spellcheck, patch.object(ai_commit.os, "execv") as git, patch.object(
            ai_commit, "choose_bug_emoji", return_value="🐛"
        ):
            ai_commit.main()
        self.assertEqual(json.loads(output.getvalue()), {"subject": "🐛 Fix typo"})
        spellcheck.assert_not_called()
        git.assert_not_called()

    def test_cli_spellcheck_and_emoji_share_one_correction(self):
        import io
        with patch.object(sys, "argv", ["ai-commit.py", "--spellcheck-subject", "--professional-emoji"]), patch.object(
            sys, "stdin", io.StringIO("Fxi typo")
        ), patch.object(sys, "stdout", io.StringIO()) as output, patch.object(
            ai_commit, "spellcheck_subject", return_value="Fix typo"
        ) as spellcheck, patch.object(
            ai_commit, "choose_bug_emoji", return_value="🐛"
        ):
            ai_commit.main()
        self.assertEqual(json.loads(output.getvalue()), {"subject": "🐛 Fix typo"})
        spellcheck.assert_called_once_with("Fxi typo")

    @patch.object(ai_commit, "spellcheck_subject", return_value="Fix spelling")
    def test_only_subject_line_is_rewritten(self, _spellcheck):
        message = "Fxi spelling\n\nKeep this body exactly."
        self.assertEqual(
            ai_commit.spellcheck_manual_message(message),
            "Fix spelling\n\nKeep this body exactly.",
        )

    @patch.object(ai_commit, "spellcheck_subject", return_value="Fix spelling")
    def test_message_argument_is_rewritten_in_place(self, _spellcheck):
        args, found = ai_commit.spellcheck_manual_message_args(
            ["--quiet", "--message=Fxi spelling"]
        )
        self.assertTrue(found)
        self.assertEqual(args, ["--quiet", "--message=Fix spelling"])

    @patch.object(ai_commit, "manual_spellcheck_enabled", return_value=False)
    @patch.object(ai_commit, "installed_local_model_names")
    def test_disabled_preview_never_queries_models(self, models, _enabled):
        self.assertEqual(ai_commit.spellcheck_subject("Fxi spelling"), "Fxi spelling")
        models.assert_not_called()

    @patch.object(ai_commit, "manual_spellcheck_enabled", return_value=False)
    @patch.object(ai_commit, "installed_local_model_names", return_value={"spell:test"})
    @patch.object(ai_commit, "configured_spellcheck_model", return_value="spell:test")
    @patch.object(ai_commit, "spellcheck_json", return_value={"response": '{"subject":"Fix spelling"}'})
    def test_explicit_preview_works_with_automatic_spellcheck_disabled(self, request, *_):
        self.assertEqual(ai_commit.spellcheck_subject("Fxi spelling", manual=True), "Fix spelling")
        request.assert_called_once()

    @patch.object(ai_commit, "manual_spellcheck_enabled", return_value=True)
    @patch.object(ai_commit, "installed_local_model_names", return_value=set())
    @patch.object(ai_commit, "configured_spellcheck_model", return_value="spell:test")
    def test_missing_model_preserves_manual_subject(
        self, _configured, _models, _enabled
    ):
        self.assertEqual(ai_commit.spellcheck_subject("Fxi spelling"), "Fxi spelling")

    @patch.object(ai_commit, "manual_spellcheck_enabled", return_value=True)
    @patch.object(ai_commit, "installed_local_model_names", return_value={"spell:test"})
    @patch.object(ai_commit, "configured_spellcheck_model", return_value="spell:test")
    @patch.object(
        ai_commit,
        "spellcheck_json",
        return_value={"response": '{"subject":"Fix spelling"}'},
    )
    def test_dedicated_spellcheck_model_correction_is_used(
        self, request, _configured, _models, _enabled
    ):
        self.assertEqual(ai_commit.spellcheck_subject("Fxi spelling"), "Fix spelling")
        self.assertEqual(request.call_args.args[1]["model"], "spell:test")

    def test_rejects_malformed_or_unrelated_spellcheck_output(self):
        subject = "🐜 Fxi commit titel"
        for response in [
            "json",
            '{"subject":"🐜 Change random words"}',
            '{"subject":"🐜 Fix commit title","extra":true}',
            '["🐜 Fix commit title"]',
            '{"subject":"🐜 Fix commit title\nmore"}',
        ]:
            with self.subTest(response=response):
                self.assertEqual(
                    ai_commit.safe_spellcheck_correction(subject, response),
                    subject,
                )

    def test_accepts_close_structured_spelling_correction(self):
        self.assertEqual(
            ai_commit.safe_spellcheck_correction(
                "🐜 Fxi commit titel",
                '{"subject":"🐜 Fix commit title"}',
            ),
            "🐜 Fix commit title",
        )

    def test_spellcheck_request_uses_json_schema(self):
        response = {"response": '{"subject":"Fix spelling"}'}
        with patch.object(ai_commit, "manual_spellcheck_enabled", return_value=True), patch.object(
            ai_commit, "installed_local_model_names", return_value={"spell:test"}
        ), patch.object(
            ai_commit, "configured_spellcheck_model", return_value="spell:test"
        ), patch.object(ai_commit, "spellcheck_json", return_value=response) as request:
            self.assertEqual(ai_commit.spellcheck_subject("Fxi spelling"), "Fix spelling")
        payload = request.call_args.args[1]
        self.assertEqual(payload["model"], "spell:test")
        self.assertEqual(payload["format"]["required"], ["subject"])
        self.assertFalse(payload["format"]["additionalProperties"])

    def test_draft_spellcheck_uses_shared_manager_for_inventory_metadata_and_generation(self):
        calls = []

        def request(operation, payload, timeout):
            calls.append((operation, payload, timeout))
            return {"models": [{"name": "spell:test"}]}

        with patch.object(ai_commit.inference_ipc, "request_manager", side_effect=request), patch.object(
            ai_commit, "configured_ollama_endpoint", return_value=ai_commit.OLLAMA_BASE
        ), patch.object(
            ai_commit.ollama_scheduler, "workload_priority", return_value="interactive"
        ):
            inventory = ai_commit.spellcheck_json("/api/tags", timeout=3)
            metadata = ai_commit.spellcheck_json("/api/show", {"model": "spell:test"}, timeout=5)
            generated = ai_commit.spellcheck_json("/api/generate", {
                "model": "spell:test", "prompt": "Fix the typo", "stream": False,
            }, timeout=45)

        self.assertEqual(inventory["models"][0]["name"], "spell:test")
        self.assertEqual(metadata["models"][0]["name"], "spell:test")
        self.assertEqual(generated["models"][0]["name"], "spell:test")
        self.assertEqual([item[0] for item in calls], ["inference.request"] * 3)
        self.assertEqual([item[1]["endpoint"] for item in calls],
                         ["/api/tags", "/api/show", "/api/generate"])
        self.assertEqual([item[1]["backend"] for item in calls], ["ollama"] * 3)
        self.assertEqual([item[1]["priority"] for item in calls], ["interactive"] * 3)
        self.assertEqual([item[2] for item in calls], [23, 10, 50])

    def test_spellcheck_inventory_can_use_shared_manager_without_changing_commit_discovery(self):
        response = {"models": [{"name": "spell:latest"}, {"name": "other:small"}]}
        with patch.object(ai_commit, "spellcheck_json", return_value=response) as request:
            self.assertEqual(
                ai_commit.installed_local_model_names(shared_manager=True),
                {"spell", "spell:latest", "other:small"},
            )
        request.assert_called_once_with("/api/tags", timeout=3)

    def test_coreml_spellcheck_uses_shared_manager_and_preserves_backend_settings(self):
        calls = []

        def request(operation, payload, timeout):
            calls.append((operation, payload, timeout))
            return {"response": '{"subject":"Fix spelling"}'}

        with patch.object(ai_commit, "coreml_backend_enabled", return_value=True), patch.object(
            ai_commit, "configured_models", return_value=("spell:test", "fallback:test")
        ), patch.object(
            ai_commit, "coreml_command", return_value="/local/coreml-worker"
        ), patch.object(
            ai_commit.inference_ipc, "request_manager", side_effect=request
        ), patch.object(
            ai_commit.ollama_scheduler, "workload_priority", return_value="background"
        ):
            result = ai_commit.spellcheck_json("/api/generate", {
                "model": "spell:test", "prompt": "Fix the typo", "stream": False,
            }, timeout=5)

        self.assertEqual(result["response"], '{"subject":"Fix spelling"}')
        self.assertEqual(calls[0][0], "inference.request")
        self.assertEqual(calls[0][1]["backend"], "coreml")
        self.assertEqual(calls[0][1]["coreml_command"], "/local/coreml-worker")
        self.assertEqual(calls[0][1]["coreml_models"], ["spell:test", "fallback:test"])
        self.assertEqual(calls[0][1]["priority"], "background")
        self.assertEqual(calls[0][2], 10)


class FilenameSpellcheckTests(unittest.TestCase):
    def test_safe_filename_correction_preserves_word_and_extension_shape(self):
        self.assertEqual(
            ai_commit.safe_filename_correction(
                "finra-droppn.wd", '{"filename":"finra-dropping.wd"}'),
            "finra-dropping.wd",
        )
        self.assertEqual(
            ai_commit.safe_filename_correction(
                "résumé-errror.md", '{"filename":"résumé-error.md"}'),
            "résumé-error.md",
        )

    def test_safe_filename_correction_rejects_structure_and_untrusted_output(self):
        original = "finra-droppn.wd"
        for response in (
            "not json",
            '{"filename":"finra-dropping.md"}',
            '{"filename":"../../escape.wd"}',
            '{"filename":"finra/dropping.wd"}',
            '{"filename":"finra_dropping.wd"}',
            '{"filename":"finra-dropping-2.wd"}',
            '{"filename":"finra-droppn.wd"}',
            '{"filename":".finra-dropping.wd"}',
            '{"filename":"finra-dropping.wd","extra":true}',
            '["finra-dropping.wd"]',
        ):
            with self.subTest(response=response):
                self.assertIsNone(ai_commit.safe_filename_correction(original, response))

    def test_filename_generation_uses_shared_manager_and_strict_schema(self):
        response = {"response": '{"filename":"finra-dropping.wd"}'}
        with patch.object(
            ai_commit, "configured_spellcheck_model", return_value="spell:test"
        ), patch.object(ai_commit, "spellcheck_json", return_value=response) as request:
            self.assertEqual(ai_commit.spellcheck_filename("finra-droppn.wd"), "finra-dropping.wd")
        request.assert_called_once()
        self.assertEqual(request.call_args.args[0], "/api/generate")
        payload = request.call_args.args[1]
        self.assertEqual(payload["model"], "spell:test")
        self.assertFalse(payload["stream"])
        self.assertEqual(payload["format"]["required"], ["filename"])
        self.assertFalse(payload["format"]["additionalProperties"])
        self.assertEqual(payload["options"], {"temperature": 0, "num_predict": 100})
        self.assertEqual(request.call_args.kwargs["timeout"], 60)

    def test_hidden_or_nonword_filenames_skip_inference(self):
        with patch.object(ai_commit, "spellcheck_json") as request:
            self.assertIsNone(ai_commit.spellcheck_filename(".env"))
            self.assertIsNone(ai_commit.spellcheck_filename("123"))
        request.assert_not_called()

    def test_filename_cli_uses_manager_and_emits_only_structured_result(self):
        import io
        request = json.dumps({"filename": "finra-droppn.wd"})
        with patch.object(
            sys, "argv", ["ai-commit.py", "--spellcheck-filename"]
        ), patch.object(sys, "stdin", io.StringIO(request)), patch.object(
            sys, "stdout", io.StringIO()
        ) as output, patch.object(
            ai_commit, "spellcheck_filename", return_value="finra-dropping.wd"
        ) as manager:
            ai_commit.main()
        self.assertEqual(json.loads(output.getvalue()), {"filename": "finra-dropping.wd"})
        manager.assert_called_once_with("finra-droppn.wd")

    def test_filename_cli_rejects_unsafe_input_before_manager(self):
        import io
        for filename in (
            "../outside.wd",
            "folder/outside.wd",
            r"folder\outside.wd",
            "bad\x00.wd",
            "x" * 256,
            None,
        ):
            with self.subTest(filename=filename), patch.object(
                sys, "argv", ["ai-commit.py", "--spellcheck-filename"]
            ), patch.object(
                sys, "stdin", io.StringIO(json.dumps({"filename": filename}))
            ), patch.object(sys, "stderr", io.StringIO()), patch.object(
                ai_commit, "spellcheck_filename"
            ) as manager:
                with self.assertRaises(SystemExit):
                    ai_commit.main()
                manager.assert_not_called()

if __name__ == "__main__":
    unittest.main()
