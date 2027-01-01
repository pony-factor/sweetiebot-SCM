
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

import re
import json
import io
import tempfile
import threading
import urllib.error
import urllib.parse
import urllib.request
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import configurator
import install
import branch_names
import toolkit_settings
from pathlib import Path



# Allow direct script execution as well as the CI unittest module runner.
_sb_root = str(_sb_path(__file__).resolve().parents[2])
if _sb_root not in _sb_sys.path:
    _sb_sys.path.insert(0, _sb_root)

from tests.fixtures.configurator_support import form_values


class SettingsPreferencesTests(unittest.TestCase):
    def test_gear_page_covers_every_toolkit_and_extension_setting(self):
        controls = {setting.name: setting.git_key for setting in configurator.SETTINGS}
        # Retired controls retain their compatibility keys for existing installations.
        retired = {
            "workspaceSearchOllamaUrl": "sweetiebot.workspace-search-ollama-url",
            "aiModelPicker": "sweetiebot.ai-model-picker",
        }
        # Identity overrides are still operational, but deliberately Git-only.
        advanced = {
            "codexCoauthorName": "sweetiebot.codex-coauthor-name",
            "codexCoauthorEmail": "sweetiebot.codex-coauthor-email",
        }
        self.assertFalse(set(controls) & (set(retired) | set(advanced)))
        self.assertEqual({**controls, **retired, **advanced}, toolkit_settings.SETTING_KEYS)
        self.assertEqual(set(controls) | set(retired) | set(advanced), set(toolkit_settings.DEFAULT_SETTINGS))
        package = json.loads((Path(__file__).parent.parent.parent / "extension/package.json").read_text())
        properties = set(package["contributes"]["configuration"]["properties"])
        exposed = {
            f"{root}.{key}"
            for group, root in (("workspaceSearch", "sweetiebot.workspaceSearch"), ("vscodeSettings", "sweetiebot"))
            for key in toolkit_settings.VSCODE_SETTINGS[group]
        }
        # Session flags are generated internally; repository push preferences
        # are managed by the SCM checkbox, the repository spellcheck allowance
        # is independent of the global spellcheck checkbox.
        self.assertEqual(properties - exposed, {
            "sweetiebot.repositoryPushPreferences",
            "sweetiebot.postCommitSpellcheck",
            "sweetiebot.startCompactPRSession",
            "sweetiebot.startExpandedMergeSession",
        })
        self.assertFalse(exposed - properties)
        page = configurator.render_form(install.DEFAULT_SETTINGS, [], "Ready", "test-token", "Save")
        for name in controls:
            if name not in {"branchNameDisabledPacks", "kefaniaShowCloseButton"}:
                self.assertIn(f'name="{name}"', page)

    def test_experimental_codex_sidebar_preferences_round_trip(self):
        import workspace_search

        self.assertFalse(toolkit_settings.DEFAULT_SETTINGS["experimentalCodexSidebar"])
        values = form_values()
        self.assertFalse(configurator.extension_settings_payload(
            configurator.parse_submission(values))["vscodeSettings"]["experimentalCodexSidebar"])
        values["experimentalCodexSidebar"] = ["true"]
        parsed = configurator.parse_submission(values)
        payload = configurator.extension_settings_payload(parsed)
        self.assertTrue(payload["vscodeSettings"]["experimentalCodexSidebar"])
        current = dict(install.DEFAULT_SETTINGS)
        configurator.apply_vscode_settings(current, payload)
        self.assertTrue(current["experimentalCodexSidebar"])
        manifest = workspace_search.render_package(current)["contributes"]["configuration"]["properties"]
        self.assertFalse(manifest["sweetiebot.experimentalCodexSidebar"]["default"])
        self.assertEqual(manifest["sweetiebot.experimentalCodexSidebar"]["scope"], "application")
        configurator.apply_vscode_settings(current, {"vscodeSettings": {"experimentalCodexSidebar": False}})
        self.assertFalse(current["experimentalCodexSidebar"])

    def test_standalone_scm_and_history_are_independent_opt_ins(self):
        import workspace_search

        for key, other in (("experimentalStandaloneScm", "experimentalStandaloneHistory"),
                           ("experimentalStandaloneHistory", "experimentalStandaloneScm")):
            self.assertFalse(toolkit_settings.DEFAULT_SETTINGS[key])
            values = form_values()
            values[key] = ["true"]
            payload = configurator.extension_settings_payload(configurator.parse_submission(values))
            self.assertTrue(payload["vscodeSettings"][key])
            self.assertFalse(payload["vscodeSettings"][other])
            current = dict(install.DEFAULT_SETTINGS)
            configurator.apply_vscode_settings(current, payload)
            self.assertTrue(current[key])
            self.assertFalse(current[other])
            manifest = workspace_search.render_package(current)["contributes"]
            prop = manifest["configuration"]["properties"]["sweetiebot." + key]
            self.assertFalse(prop["default"])
            self.assertEqual(prop["scope"], "application")
            self.assertIn("config.sweetiebot.experimentalStandaloneScm",
                          manifest["views"]["sweetiebotStandaloneScm"][0]["when"])
            command = next(c for c in manifest["commands"] if c["command"] == "sweetiebot.openStandaloneHistory")
            self.assertIn("config.sweetiebot.experimentalStandaloneHistory", command["enablement"])
            self.assertNotIn("experimentalStandaloneScm", command["enablement"])
            configurator.apply_vscode_settings(current, {"vscodeSettings": {key: False}})
            self.assertFalse(current[key])

    def test_experimental_codex_shared_server_preferences_round_trip(self):
        import workspace_search

        key = "experimentalCodexSharedServer"
        self.assertFalse(toolkit_settings.DEFAULT_SETTINGS[key])
        values = form_values()
        self.assertFalse(configurator.extension_settings_payload(
            configurator.parse_submission(values))["vscodeSettings"][key])
        values[key] = ["true"]
        parsed = configurator.parse_submission(values)
        payload = configurator.extension_settings_payload(parsed)
        self.assertTrue(payload["vscodeSettings"][key])
        self.assertFalse(payload["vscodeSettings"]["experimentalCodexSidebar"])
        current = dict(install.DEFAULT_SETTINGS)
        configurator.apply_vscode_settings(current, payload)
        self.assertTrue(current[key])
        page = configurator.render_form(current, [], "Ready", "test-token", "Save")
        self.assertIn(f'name="{key}" value="true" checked', page)
        manifest = workspace_search.render_package(current)["contributes"]["configuration"]["properties"]
        self.assertFalse(manifest[f"sweetiebot.{key}"]["default"])
        self.assertEqual(manifest[f"sweetiebot.{key}"]["scope"], "application")
        values.pop(key)
        payload = configurator.extension_settings_payload(configurator.parse_submission(values))
        configurator.apply_vscode_settings(current, payload)
        self.assertFalse(current[key])

    def test_startup_prewarming_preferences_round_trip(self):
        import workspace_search

        self.assertEqual(toolkit_settings.DEFAULT_SETTINGS["prewarmModels"], "")
        values = form_values()
        self.assertEqual(configurator.extension_settings_payload(
            configurator.parse_submission(values))["vscodeSettings"]["prewarmModels"], [])
        values["prewarmModels"] = ["qwen:7b\nlibrary/model:latest\nqwen:7b"]
        parsed = configurator.parse_submission(values)
        self.assertEqual(parsed["prewarmModels"], "qwen:7b\nlibrary/model:latest")
        payload = configurator.extension_settings_payload(parsed)
        self.assertEqual(payload["vscodeSettings"]["prewarmModels"], ["qwen:7b", "library/model:latest"])
        current = dict(install.DEFAULT_SETTINGS)
        configurator.apply_vscode_settings(current, payload)
        self.assertEqual(current["prewarmModels"], parsed["prewarmModels"])
        page = configurator.render_form(current, [], "Offline", "token", "Save")
        self.assertIn('name="prewarmModels"', page)
        self.assertIn("qwen:7b\nlibrary/model:latest", page)
        manifest = workspace_search.render_package(current)["contributes"]["configuration"]["properties"]
        self.assertEqual(manifest["sweetiebot.prewarmModels"]["default"], [])
        self.assertEqual(manifest["sweetiebot.prewarmModels"]["scope"], "application")
        # Unset or explicitly empty global settings must not resurrect the Git mirror.
        configurator.apply_vscode_settings(current, {"vscodeSettings": {"prewarmModels": []}})
        self.assertEqual(current["prewarmModels"], "")

    def test_startup_prewarming_rejects_invalid_or_excessive_models(self):
        for value in ("missing-tag", "https://example.org/model:tag", "model:tag extra",
                      "model:tag\x00", "model:" + "a" * 251, "a:1\nb:2\nc:3\nd:4"):
            with self.subTest(value=value):
                values = form_values()
                values["prewarmModels"] = [value]
                with self.assertRaises(ValueError):
                    configurator.parse_submission(values)
        current = dict(install.DEFAULT_SETTINGS)
        configurator.apply_vscode_settings(current, {"vscodeSettings": {
            "prewarmModels": [None, "invalid", "a:1", "a:1", "b:2", "c:3", "d:4"],
        }})
        self.assertEqual(current["prewarmModels"], "a:1\nb:2\nc:3")

    def test_magic_settings_filter_preserves_native_configuration(self):
        native = "parseSetting(e,t){if(!this.matchesScope(t))return;return {key:e}}"
        changes = install.magic_settings_only_edits(native)
        self.assertEqual(len(changes), 1)
        original, replacement = changes[0]
        patched = native.replace(original, replacement, 1)
        self.assertIn('if(e.startsWith("sweetiebot."))return;', patched)
        self.assertEqual(patched.replace(replacement, original, 1), native)
        self.assertEqual(install.magic_settings_only_edits("unrelated"), [])

    def test_new_magic_settings_round_trip(self):
        values = form_values()
        values.pop("caseOnlyRenameDetection", None)
        values["preparedWorktreesPerRepository"] = ["4"]
        values["preparedWorktreeIdleMinutes"] = ["45"]
        values["mergeAutoFixCiMethod"] = ["codex"]
        values["mergeConflictRunner"] = ["ollama"]
        values["ollamaConflictModel"] = ["gemma4:31b"]
        values["gptWebMode"] = ["instant"]
        values["gptWebThinkingEffort"] = ["standard"]
        payload = configurator.extension_settings_payload(configurator.parse_submission(values))
        self.assertFalse(payload["vscodeSettings"]["caseOnlyRenameDetection"])
        self.assertEqual(payload["vscodeSettings"]["preparedWorktreesPerRepository"], 4)
        self.assertEqual(payload["vscodeSettings"]["preparedWorktreeIdleMinutes"], 45)
        self.assertEqual(payload["vscodeSettings"]["mergeAutoFixCiMethod"], "codex")
        self.assertEqual(payload["vscodeSettings"]["mergeConflictRunner"], "ollama")
        self.assertEqual(payload["vscodeSettings"]["ollamaConflictModel"], "gemma4:31b")
        self.assertEqual(payload["vscodeSettings"]["gptWebThinkingEffort"], "standard")
        self.assertEqual(payload["vscodeSettings"]["gptWebMode"], "instant")

    def test_gpt_web_has_its_own_ai_settings_page(self):
        current = dict(install.DEFAULT_SETTINGS)
        self.assertEqual(current["gptWebThinkingEffort"], "maximum")
        self.assertEqual(current["gptWebMode"], "thinking")
        setting = next(item for item in configurator.SETTINGS if item.name == "gptWebThinkingEffort")
        self.assertEqual(setting.section, "GPT Web")
        page = configurator.render_form(current, [], "Ready", "test-token", "Save")
        ai, web, spellchecker = (page.index(f">{name}</button>") for name in ("AI", "GPT Web", "Spellchecker"))
        self.assertLess(ai, web)
        self.assertLess(web, spellchecker)
        self.assertEqual(page.count('name="gptWebThinkingEffort"'), 1)

    def test_ai_reviewer_has_independent_tab_and_validates_login(self):
        values = form_values()
        self.assertEqual(configurator.parse_submission(values)["aiReviewAccount"], "")
        values["aiReviewAccount"] = ["dedicated-reviewer"]
        parsed = configurator.parse_submission(values)
        self.assertEqual(parsed["aiReviewAccount"], "dedicated-reviewer")
        page = configurator.render_form(parsed, [], "Ready", "test-token", "Save")
        self.assertIn(">AI GitHub Account</button>", page)
        self.assertIn('name="aiReviewAccount"', page)
        self.assertIn('id="ai-review-setup">Set up account</button>', page)
        self.assertIn('id="ai-review-check"', page)
        self.assertIn('id="ai-review-status"', page)
        for invalid in ("someone@example.com", "bad username", "-leading", "a" * 40):
            values["aiReviewAccount"] = [invalid]
            with self.assertRaises(ValueError):
                configurator.parse_submission(values)
        with patch.object(configurator.subprocess, "run", side_effect=[
                SimpleNamespace(stdout="secret-token\n"),
                SimpleNamespace(stdout="dedicated-reviewer\n")]) as run:
            self.assertEqual(configurator.check_ai_reviewer("dedicated-reviewer"),
                             {"login": "dedicated-reviewer"})
            self.assertEqual(run.call_args_list[0].args[0][-1], "dedicated-reviewer")
            self.assertNotIn("GH_TOKEN", run.call_args_list[0].kwargs["env"])
            self.assertEqual(run.call_args_list[1].kwargs["env"]["GH_TOKEN"], "secret-token")

    def test_ai_account_setup_starts_device_login_and_restores_previous_account(self):
        account = "starlight-pony"
        process = unittest.mock.MagicMock()
        process.__enter__.return_value = process
        process.stdout = iter(["! One-time code (ABCD-EFGH) copied to clipboard\n"])
        process.wait.return_value = process.poll.return_value = 0
        events = []
        with patch.object(configurator.shutil, "which", return_value="/test/bin/gh"), \
             patch.object(configurator, "check_ai_reviewer", side_effect=[
                 RuntimeError("Missing login"), {"login": account}]) as check, \
             patch.object(configurator.subprocess, "run", side_effect=[
                 SimpleNamespace(stdout="original-account\n"), SimpleNamespace(stdout=account + "\n"),
                 SimpleNamespace(returncode=0)]) as run, \
             patch.object(configurator.subprocess, "Popen", return_value=process) as popen, \
             patch.object(configurator.webbrowser, "open") as open_browser:
            self.assertEqual(configurator.setup_ai_reviewer(account, events.append), {"login": account})
        self.assertEqual(events, [{"code": "ABCD-EFGH"}])
        self.assertEqual(popen.call_args.args[0], [
            "/test/bin/gh", "auth", "login", "--hostname", "github.com", "--web", "--clipboard"])
        self.assertNotIn("GH_TOKEN", popen.call_args.kwargs["env"])
        open_browser.assert_called_once_with("https://github.com/login/device")
        self.assertEqual(run.call_args.args[0], [
            "/test/bin/gh", "auth", "switch", "--hostname", "github.com", "--user", "original-account"])
        self.assertEqual([call.args for call in check.call_args_list], [(account,), (account,)])

    def test_kefania_chat_publication_is_opt_in_and_warns_before_saving(self):
        values = form_values()
        self.assertFalse(configurator.parse_submission(values)["kefaniaAutoShareCodexChat"])
        values["kefaniaAutoShareCodexChat"] = ["true"]
        parsed = configurator.parse_submission(values)
        self.assertTrue(parsed["kefaniaAutoShareCodexChat"])
        page = configurator.render_form(parsed, [], "Ready", "test-token", "Save")
        self.assertIn('name="kefaniaAutoShareCodexChat" value="true" checked', page)
        self.assertIn("window.confirm('Enable public chat sharing for Kefania?", page)
        self.assertIn("Sweetiebot cannot unpublish or revoke", page)
        payload = configurator.extension_settings_payload(parsed)
        self.assertTrue(payload["vscodeSettings"]["kefaniaAutoShareCodexChat"])
        current = dict(install.DEFAULT_SETTINGS)
        configurator.apply_vscode_settings(current, payload)
        self.assertTrue(current["kefaniaAutoShareCodexChat"])

    def test_kefania_close_after_merge_round_trips(self):
        values = form_values()
        self.assertFalse(configurator.parse_submission(values)["kefaniaCloseAfterMerge"])
        values["kefaniaCloseAfterMerge"] = ["true"]
        parsed = configurator.parse_submission(values)
        self.assertTrue(parsed["kefaniaCloseAfterMerge"])
        page = configurator.render_form(parsed, [], "Ready", "test-token", "Save")
        self.assertIn('name="kefaniaCloseAfterMerge" value="true" checked', page)
        payload = configurator.extension_settings_payload(parsed)
        self.assertTrue(payload["vscodeSettings"]["kefaniaCloseAfterMerge"])
        current = dict(install.DEFAULT_SETTINGS)
        configurator.apply_vscode_settings(current, payload)
        self.assertTrue(current["kefaniaCloseAfterMerge"])

    def test_automatic_workspace_cleanup_round_trips_into_vscode(self):
        values = form_values()
        self.assertTrue(configurator.parse_submission(values)["automaticWorkspaceCleanup"])
        page = configurator.render_form(install.DEFAULT_SETTINGS, [], "Ready", "test-token", "Save")
        self.assertIn('name="automaticWorkspaceCleanup" value="true" checked', page)

        values.pop("automaticWorkspaceCleanup")
        parsed = configurator.parse_submission(values)
        self.assertFalse(parsed["automaticWorkspaceCleanup"])
        payload = configurator.extension_settings_payload(parsed)
        self.assertFalse(payload["vscodeSettings"]["automaticWorkspaceCleanup"])
        current = dict(install.DEFAULT_SETTINGS)
        configurator.apply_vscode_settings(current, payload)
        self.assertFalse(current["automaticWorkspaceCleanup"])

    def test_search_box_placeholder_round_trips_into_vscode(self):
        values = form_values()
        values["workspaceSearchPlaceholder"] = ["SATS"]
        parsed = configurator.parse_submission(values)
        self.assertEqual(parsed["workspaceSearchPlaceholder"], "SATS")
        self.assertEqual(configurator.extension_settings_payload(parsed)["workspaceSearch"]["placeholder"], "SATS")
        values["workspaceSearchPlaceholder"] = [""]
        self.assertEqual(configurator.parse_submission(values)["workspaceSearchPlaceholder"], "")

    def test_notification_position_round_trips_into_vscode(self):
        current = dict(install.DEFAULT_SETTINGS)
        configurator.apply_vscode_settings(current, {
            "workbenchNotificationSettings": {"position": "top-right"},
        })
        self.assertEqual(current["notificationPosition"], "top-right")
        page = configurator.render_form(current, [], "Ready", "test-token", "Save")
        self.assertIn('name="notificationPosition"', page)
        self.assertIn('<option value="top-right" selected>Top-right</option>', page)

        values = form_values()
        values["notificationPosition"] = ["bottom-right"]
        payload = configurator.extension_settings_payload(configurator.parse_submission(values))
        self.assertEqual(payload["workbenchNotificationSettings"]["position"], "bottom-right")

        values["notificationPosition"] = ["center"]
        with self.assertRaises(ValueError):
            configurator.parse_submission(values)

    def test_ludicrous_mode_defaults_off_and_round_trips(self):
        values = form_values()
        self.assertFalse(configurator.parse_submission(values)["ludicrousMode"])
        values["ludicrousMode"] = ["true"]
        parsed = configurator.parse_submission(values)
        payload = configurator.extension_settings_payload(parsed)
        self.assertNotIn("ludicrousMode", payload["vscodeSettings"])
        page = configurator.render_form(parsed, [], "Ready", "test-token", "Save")
        self.assertIn('name="ludicrousMode" value="true" checked', page)
        self.assertIn('Ludicrous mode', page)
        self.assertEqual(toolkit_settings.SETTING_KEYS["ludicrousMode"], "sweetiebot.ludicrous-mode")
        with patch.object(configurator.subprocess, "run", return_value=SimpleNamespace(returncode=0, stdout="", stderr="")) as run:
            configurator.save_settings(parsed)
        self.assertTrue(any(call.args[0][-2:] == ["sweetiebot.ludicrous-mode", "true"] for call in run.call_args_list))
        values.pop("ludicrousMode")
        self.assertFalse(configurator.parse_submission(values)["ludicrousMode"])

    def test_kefania_x_position_round_trips_and_validates(self):
        values = form_values()
        self.assertEqual(configurator.parse_submission(values)["kefaniaCloseButtonPosition"], "left")
        for position in ("left", "middle", "right"):
            values["kefaniaCloseButtonPosition"] = [position]
            parsed = configurator.parse_submission(values)
            self.assertEqual(parsed["kefaniaCloseButtonPosition"], position)
            self.assertTrue(parsed["kefaniaShowCloseButton"])
            payload = configurator.extension_settings_payload(parsed)
            self.assertEqual(payload["vscodeSettings"]["kefaniaCloseButtonPosition"], position)
            current = dict(install.DEFAULT_SETTINGS)
            configurator.apply_vscode_settings(current, payload)
            page = configurator.render_form(current, [], "Ready", "test-token", "Save")
            self.assertIn('<select name="kefaniaCloseButtonPosition">', page)
            self.assertIn(f'<option value="{position}" selected>{position.capitalize()}</option>', page)
            self.assertNotIn('name="kefaniaCloseButtonLeft"', page)
            self.assertNotIn('name="kefaniaShowCloseButton"', page)
        values["kefaniaCloseButtonPosition"] = ["hidden"]
        parsed = configurator.parse_submission(values)
        self.assertFalse(parsed["kefaniaShowCloseButton"])
        self.assertEqual(parsed["kefaniaCloseButtonPosition"], "left")
        payload = configurator.extension_settings_payload(parsed)
        self.assertFalse(payload["vscodeSettings"]["kefaniaShowCloseButton"])
        current = dict(install.DEFAULT_SETTINGS)
        configurator.apply_vscode_settings(current, payload)
        page = configurator.render_form(current, [], "Ready", "test-token", "Save")
        self.assertIn('<option value="hidden" selected>Hidden</option>', page)
        self.assertNotIn('name="kefaniaShowCloseButton"', page)
        with patch.object(configurator.subprocess, "run", return_value=SimpleNamespace(returncode=0, stdout="", stderr="")) as run:
            configurator.save_settings(parsed)
        self.assertTrue(any(call.args[0][-2:] == ["sweetiebot.kefania-show-close-button", "false"] for call in run.call_args_list))
        for invalid in ("", "center", "top", "left\\nright"):
            values["kefaniaCloseButtonPosition"] = [invalid]
            with self.assertRaises(ValueError):
                configurator.parse_submission(values)

    def test_legacy_kefania_close_position_is_preserved_until_saved(self):
        def read_string(key, default, preserve_empty=False):
            if key == "sweetiebot.kefania-close-button-position":
                return None
            return default
        with patch.object(toolkit_settings, "read_git_string", side_effect=read_string), patch.object(toolkit_settings, "read_git_bool", side_effect=lambda key, default: False if key == "sweetiebot.kefania-close-button-left" else default):
            settings = toolkit_settings.load_settings()
        self.assertEqual(settings["kefaniaCloseButtonPosition"], "right")

    def test_pr_auto_publish_preference_round_trips_into_vscode(self):
        values = form_values()
        self.assertTrue(configurator.parse_submission(values)["autoPublishPullRequests"])

        values.pop("autoPublishPullRequests")
        parsed = configurator.parse_submission(values)
        self.assertFalse(parsed["autoPublishPullRequests"])
        payload = configurator.extension_settings_payload(parsed)
        self.assertFalse(payload["vscodeSettings"]["autoPublishPullRequests"])

        current = dict(install.DEFAULT_SETTINGS)
        configurator.apply_vscode_settings(current, payload)
        self.assertFalse(current["autoPublishPullRequests"])
        page = configurator.render_form(current, [], "Ready", "test-token", "Save")
        self.assertIn('name="autoPublishPullRequests"', page)
        self.assertNotIn('name="autoPublishPullRequests" value="true" checked', page)

    def test_cloud_preference_round_trips_into_vscode(self):
        current = dict(install.DEFAULT_SETTINGS)
        configurator.apply_vscode_settings(current, {
            "vscodeSettings": {"autoPublishNewBranches": True},
            "workspaceSearch": {"resultLimit": 35},
            "gitSettings": {"postCommitCommand": "push"},
        })
        self.assertTrue(current["autoPublishNewBranches"])
        page = configurator.render_form(current, [], "Ready", "test-token", "Save")
        self.assertIn('name="autoPublishNewBranches" value="true" checked', page)
        values = form_values()
        values["autoPublishNewBranches"] = ["true"]
        values["workspaceSearchResultLimit"] = ["35"]
        values["postCommitAction"] = ["push"]
        payload = configurator.extension_settings_payload(configurator.parse_submission(values))
        self.assertTrue(payload["vscodeSettings"]["autoPublishNewBranches"])
        self.assertEqual(payload["workspaceSearch"]["resultLimit"], 35)
        self.assertEqual(payload["gitSettings"]["postCommitCommand"], "push")

    def test_passive_settings_payload_cannot_reset_or_enable_checkout_push(self):
        for enabled in (False, True):
            with self.subTest(enabled=enabled):
                form = form_values()
                if enabled:
                    form["postCommitAction"] = ["push"]
                else:
                    form.pop("postCommitAction", None)
                settings = configurator.parse_submission(form)
                self.assertNotIn("gitSettings", configurator.extension_settings_payload(settings, push_changed=False))
                explicit = configurator.extension_settings_payload(settings, push_changed=True)
                self.assertEqual(explicit["gitSettings"], {"postCommitCommand": "push" if enabled else "none"})

    def test_search_preferences_reject_values_outside_runtime_contract(self):
        for key, value in (("workspaceSearchResultLimit", "101"), ("workspaceSearchMaxFiles", "1.5"),
                           ("workspaceSearchMaxFileSizeMB", "nan"), ("workspaceSearchMode", "invalid")):
            with self.subTest(key=key):
                values = form_values()
                values[key] = [value]
                with self.assertRaises(ValueError):
                    configurator.parse_submission(values)

    def test_retired_inference_controls_do_not_write_legacy_preferences(self):
        values = form_values()
        # A stale browser form must not overwrite stored compatibility keys.
        values["workspaceSearchOllamaUrl"] = ["http://localhost:11435"]
        values["aiModelPicker"] = ["true"]
        parsed = configurator.parse_submission(values)
        for name in ("workspaceSearchOllamaUrl", "aiModelPicker"):
            self.assertNotIn(name, parsed)
            self.assertNotIn(name, {setting.name for setting in configurator.SETTINGS})
        payload = configurator.extension_settings_payload(parsed)
        self.assertNotIn("ollamaUrl", payload["workspaceSearch"])
        self.assertEqual(parsed["aiCommitModel"], install.DEFAULT_SETTINGS["aiCommitModel"])
        self.assertIn("embeddingModel", payload["workspaceSearch"])

    def test_manual_spellcheck_preview_defaults_off_and_has_own_model(self):
        values = form_values()
        self.assertFalse(install.DEFAULT_SETTINGS["spellcheckManualCommit"])
        self.assertEqual(install.DEFAULT_SETTINGS["spellcheckModel"], "qwen2.5:3b")
        parsed = configurator.parse_submission(values)
        self.assertFalse(parsed["spellcheckManualCommit"])
        self.assertEqual(parsed["spellcheckModel"], "qwen2.5:3b")
        values["spellcheckManualCommit"] = ["true"]
        self.assertTrue(configurator.parse_submission(values)["spellcheckManualCommit"])

    def test_manual_draft_emoji_toggle_is_independent_of_spellcheck(self):
        values = form_values()
        self.assertFalse(toolkit_settings.DEFAULT_SETTINGS["draftCommitEmoji"])
        self.assertEqual(toolkit_settings.SETTING_KEYS["draftCommitEmoji"], "sweetiebot.draft-commit-emoji")
        self.assertFalse(configurator.parse_submission(values)["draftCommitEmoji"])
        values["draftCommitEmoji"] = ["true"]
        configured = configurator.parse_submission(values)
        self.assertTrue(configured["draftCommitEmoji"])
        self.assertFalse(configured["spellcheckManualCommit"])
        page = configurator.render_form(configured, [], "Ready", "test-token", "Save")
        self.assertIn('name="draftCommitEmoji" value="true" checked', page)

    def test_spellcheck_changes_commit_emoji_setting_is_independent(self):
        values = form_values()
        key = "spellcheckChangesEmoji"
        self.assertTrue(toolkit_settings.DEFAULT_SETTINGS[key])
        self.assertEqual(toolkit_settings.SETTING_KEYS[key], "sweetiebot.spellcheck-changes-emoji")
        self.assertFalse(toolkit_settings.DEFAULT_SETTINGS["draftCommitEmoji"])
        self.assertTrue(configurator.parse_submission(values)[key])
        unchecked = dict(values)
        unchecked.pop(key)
        self.assertFalse(configurator.parse_submission(unchecked)[key])
        values[key] = ["true"]
        rendered = configurator.render_form(configurator.parse_submission(values), [], "Ready", "test-token", "Save")
        self.assertIn('name="spellcheckChangesEmoji" value="true" checked', rendered)
        self.assertIn("<h3>After committing</h3>", rendered)

    def test_spellchecking_suite_defaults_validation_and_grouping(self):
        values = form_values()
        self.assertEqual(toolkit_settings.DEFAULT_SETTINGS["draftSpellcheckAction"], "automatic")
        self.assertEqual(toolkit_settings.DEFAULT_SETTINGS["draftSpellcheckDelaySeconds"], "1.5")
        self.assertEqual(toolkit_settings.DEFAULT_SETTINGS["draftSpellcheckStyle"], "spelling")
        values.update({
            "spellcheckManualCommit": ["true"],
            "draftSpellcheckAction": ["review"],
            "draftSpellcheckDelaySeconds": ["2.5"],
            "draftSpellcheckStyle": ["grammar"],
            "draftSpellcheckVocabulary": ["Instinet\nSoroban"],
            "draftSpellcheckGuidance": ["Keep legal terminology unchanged."],
            "draftCommitEmoji": ["true"],
        })
        parsed = configurator.parse_submission(values)
        for key in ("draftSpellcheckAction", "draftSpellcheckDelaySeconds", "draftSpellcheckStyle",
                    "draftSpellcheckVocabulary", "draftSpellcheckGuidance"):
            self.assertEqual(parsed[key], values[key][0])
        page = configurator.render_form(parsed, [], "Ready", "token", "Save")
        self.assertIn(">Spellchecker</button>", page)
        self.assertNotIn(">Spellcheck Changes</button>", page)
        self.assertIn("<h3>While drafting a commit</h3>", page)
        self.assertIn("<h3>After committing</h3>", page)
        self.assertIn('name="draftSpellcheckAction"', page)
        self.assertIn('name="draftSpellcheckDelaySeconds"', page)
        self.assertIn('name="draftSpellcheckVocabulary"', page)
        self.assertIn('name="draftSpellcheckGuidance"', page)
        self.assertIn('name="draftCommitEmoji" value="true" checked', page)

    def test_spellcheck_thinking_effort_uses_supported_persisted_levels(self):
        self.assertEqual(toolkit_settings.DEFAULT_SETTINGS["spellcheckThinkingEffort"], "default")
        self.assertEqual(toolkit_settings.SETTING_KEYS["spellcheckThinkingEffort"],
                         "sweetiebot.spellcheck-thinking-effort")
        values = form_values()
        self.assertEqual(configurator.parse_submission(values)["spellcheckThinkingEffort"], "default")
        for effort in ("low", "medium", "high"):
            with self.subTest(effort=effort):
                values["spellcheckThinkingEffort"] = [effort]
                configured = configurator.parse_submission(values)
                self.assertEqual(configured["spellcheckThinkingEffort"], effort)
                page = configurator.render_form(configured, [], "Ready", "test-token", "Save")
                self.assertIn('name="spellcheckThinkingEffort"', page)
                self.assertIn(f'<option value="{effort}" selected>', page)
        values["spellcheckThinkingEffort"] = ["maximum"]
        with self.assertRaises(ValueError):
            configurator.parse_submission(values)

    def test_spellchecking_suite_rejects_invalid_inputs(self):
        invalid = (
            ("draftSpellcheckAction", "silent"),
            ("draftSpellcheckStyle", "rewrite"),
            ("draftSpellcheckDelaySeconds", "0.1"),
            ("draftSpellcheckDelaySeconds", "11"),
            ("draftSpellcheckDelaySeconds", "nan"),
            ("draftSpellcheckVocabulary", "word\n" * 101),
            ("draftSpellcheckGuidance", "x" * 2001),
            ("draftSpellcheckVocabulary", "x\x00"),
        )
        for name, value in invalid:
            with self.subTest(name=name, value=value[:30]):
                form = form_values()
                form[name] = [value]
                with self.assertRaises(ValueError):
                    configurator.parse_submission(form)

    def test_custom_emoji_priority_enforcement_defaults_on_and_can_be_disabled(self):
        self.assertTrue(toolkit_settings.DEFAULT_SETTINGS["aiEmojiPriorityRules"])
        self.assertEqual(toolkit_settings.SETTING_KEYS["aiEmojiPriorityRules"], "sweetiebot.ai-emoji-priority-rules")
        values = form_values()
        self.assertTrue(configurator.parse_submission(values)["aiEmojiPriorityRules"])
        values.pop("aiEmojiPriorityRules")
        self.assertFalse(configurator.parse_submission(values)["aiEmojiPriorityRules"])
        page = configurator.render_form(install.DEFAULT_SETTINGS, [], "Ready", "test-token", "Save")
        self.assertIn("Enforce custom emoji priorities", page)
        self.assertIn('name="aiEmojiPriorityRules" value="true" checked', page)

    def test_staged_whitespace_toggle_defaults_on_and_can_be_disabled(self):
        setting = next(setting for setting in configurator.SETTINGS if setting.name == "normalizeStagedWhitespace")
        self.assertEqual(setting.section, "Source control")
        self.assertEqual(setting.label, "Normalize line endings and whitespace")
        self.assertIn("Commit with Codex", setting.description)
        self.assertTrue(toolkit_settings.DEFAULT_SETTINGS["normalizeStagedWhitespace"])
        self.assertEqual(
            toolkit_settings.SETTING_KEYS["normalizeStagedWhitespace"],
            "sweetiebot.normalize-staged-whitespace",
        )
        values = form_values()
        self.assertTrue(configurator.parse_submission(values)["normalizeStagedWhitespace"])
        page = configurator.render_form(install.DEFAULT_SETTINGS, [], "Ready", "test-token", "Save")
        self.assertIn('name="normalizeStagedWhitespace" value="true" checked', page)
        values.pop("normalizeStagedWhitespace")
        self.assertFalse(configurator.parse_submission(values)["normalizeStagedWhitespace"])
        page = configurator.render_form(
            dict(install.DEFAULT_SETTINGS, normalizeStagedWhitespace=False),
            [], "Ready", "test-token", "Save",
        )
        self.assertIn('name="normalizeStagedWhitespace" value="true"', page)
        self.assertNotIn('name="normalizeStagedWhitespace" value="true" checked', page)

    def test_ai_commit_fallback_toggle_defaults_on_and_supports_strict_debugging(self):
        setting = next(setting for setting in configurator.SETTINGS if setting.name == "aiCommitFallback")
        self.assertEqual(setting.section, "AI")
        self.assertTrue(toolkit_settings.DEFAULT_SETTINGS["aiCommitFallback"])
        self.assertEqual(toolkit_settings.SETTING_KEYS["aiCommitFallback"], "sweetiebot.ai-commit-fallback")
        values = form_values()
        self.assertTrue(configurator.parse_submission(values)["aiCommitFallback"])
        page = configurator.render_form(install.DEFAULT_SETTINGS, [], "Ready", "test-token", "Save")
        self.assertIn('name="aiCommitFallback" value="true" checked', page)
        values.pop("aiCommitFallback")
        self.assertFalse(configurator.parse_submission(values)["aiCommitFallback"])

    def test_commit_time_budget_setting_renders_and_validates(self):
        for name, default, maximum, key in (
                ('aiCommitRequestTimeoutSeconds', '45', '900', 'sweetiebot.ai-commit-request-timeout-seconds'),
                ('aiCommitAttempts', '3', '10', 'sweetiebot.ai-commit-attempts')):
            setting = next(s for s in configurator.SETTINGS if s.name == name)
            self.assertEqual(setting.section, 'AI')
            self.assertEqual(toolkit_settings.DEFAULT_SETTINGS[name], default)
            self.assertEqual(toolkit_settings.SETTING_KEYS[name], key)
            values = form_values()
            for value in ('1', default, maximum):
                values[name] = [value]
                parsed = configurator.parse_submission(values)
                self.assertEqual(parsed[name], value)
                page = configurator.render_form(parsed, [], 'Ready', 'test-token', 'Save')
                self.assertIn(f'name="{name}"', page)
                self.assertIn('id="commit-generation-budget"', page)
                self.assertNotIn('name="aiCommitTimeBudgetSeconds"', page)
            for value in ('', '0', '-1', str(int(maximum) + 1), '1.5', 'nan'):
                values[name] = [value]
                with self.subTest(name=name, value=value), self.assertRaises(ValueError):
                    configurator.parse_submission(values)

    def test_rebuild_button_is_not_a_preference_toggle(self):
        page = configurator.render_form(install.DEFAULT_SETTINGS, [], "Ready", "test-token", "Save")
        self.assertIn('id="rebuild-app"', page)
        self.assertIn("pollRebuildStatus", page)
        self.assertNotIn('name="rebuildApp"', page)

    def test_post_commit_spellcheck_toggle_defaults_off_and_saves_on(self):
        values = form_values()
        self.assertFalse(install.DEFAULT_SETTINGS["postCommitSpellcheck"])
        self.assertFalse(configurator.parse_submission(values)["postCommitSpellcheck"])
        values["postCommitSpellcheck"] = ["true"]
        self.assertTrue(configurator.parse_submission(values)["postCommitSpellcheck"])

if __name__ == "__main__":
    unittest.main()
