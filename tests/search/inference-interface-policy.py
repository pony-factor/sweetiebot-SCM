"""Guard future local AI consumers from adding private inference transports."""
import importlib.util
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location(
    "inference_interface_policy", ROOT / "scripts/ci/check-inference-interface.py")
policy = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(policy)


class InferenceInterfacePolicyTests(unittest.TestCase):
    def test_repository_uses_the_shared_inference_clients(self):
        self.assertEqual(policy.check_repository(ROOT), [])

    def test_rejects_direct_javascript_local_inference(self):
        source = """
        const endpoint = config.get('ollamaUrl');
        const response = await fetch(new URL('/api/generate', endpoint));
        """
        self.assertTrue(policy.has_direct_local_inference_transport(source))

    def test_rejects_direct_python_local_inference(self):
        source = '''
        request = urllib.request.Request(OLLAMA_URL + "/api/chat", data=body)
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.load(response)
        '''
        self.assertTrue(policy.has_direct_local_inference_transport(source))

    def test_rejects_dynamic_local_endpoint_transport(self):
        source = """
        const endpoint = settings.ollamaUrl;
        const response = await fetch(endpoint + operation);
        """
        self.assertTrue(policy.has_direct_local_inference_transport(source))

    def test_rejects_direct_coreml_runner_access(self):
        source = "from coreml_backend import worker_for\nworker_for(command)"
        self.assertTrue(policy.has_direct_local_inference_transport(source))

    def test_does_not_flag_backend_dependency_manifest(self):
        source = 'DEPENDENCIES = ("ai_commit", "coreml_backend")'
        self.assertFalse(policy.has_direct_local_inference_transport(source))

    def test_rejects_direct_ollama_sdk_access(self):
        source = "import ollama\nollama.chat(model='local', messages=messages)"
        self.assertTrue(policy.has_direct_local_inference_transport(source))

    def test_allows_shared_javascript_clients(self):
        sources = (
            "const { requestJson } = require('../search/ollama');\n"
            "await requestJson(url, '/api/chat', payload);",
            "const inferenceIpc = require('./inference-ipc');\n"
            "await inferenceIpc.request('/api/chat', payload);",
        )
        for source in sources:
            with self.subTest(source=source):
                self.assertFalse(policy.has_direct_local_inference_transport(source))

    def test_allows_shared_python_client(self):
        source = "from inference_ipc import request\nrequest('/api/chat', payload)"
        self.assertFalse(policy.has_direct_local_inference_transport(source))

    def test_does_not_confuse_shared_ollama_calls_with_separate_github_fetches(self):
        source = """
        const result = await requestJson(ollamaUrl, '/api/generate', payload);










        const response = await fetch('https://api.github.com/user/repos');
        """
        self.assertFalse(policy.has_direct_local_inference_transport(source))

    def test_rejects_transport_near_a_dynamic_inference_endpoint(self):
        source = """
        const path = '/api/generate';
        const url = new URL(path, endpoint);
        const response = await fetch(url);
        """
        self.assertTrue(policy.has_direct_local_inference_transport(source))

    def test_does_not_flag_unrelated_remote_http(self):
        source = "await fetch('https://api.github.com/repos/pony-factor/sweetiebot-SCM')"
        self.assertFalse(policy.has_direct_local_inference_transport(source))

    def test_does_not_flag_unrelated_settings_fetch_near_a_separate_default(self):
        source = """
        const response = await fetch('https://api.github.com/user/repos');











        ollamaUrl: cfg.get('ollamaUrl', 'http://127.0.0.1:11434')
        """
        self.assertFalse(policy.has_direct_local_inference_transport(source))

    def test_legacy_exceptions_are_documented(self):
        self.assertTrue(policy.LEGACY_DIRECT_TRANSPORTS)
        self.assertTrue(all(path and reason.strip()
                            for path, reason in policy.LEGACY_DIRECT_TRANSPORTS.items()))


if __name__ == "__main__":
    unittest.main(verbosity=2)
