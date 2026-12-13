"""Exercise the versioned wire contract with a standard JSON Schema validator."""

import json
from pathlib import Path
import subprocess
import unittest

from jsonschema import Draft202012Validator


SCHEMA = json.loads((Path(__file__).resolve().parents[1] / "inference" / "request-schema.json").read_text(encoding="utf-8"))
VALIDATOR = Draft202012Validator(SCHEMA)
STRUCTURED_FORMAT = {
    "type": "object",
    "properties": {"subject": {"type": "string"}},
    "required": ["subject"],
    "additionalProperties": False,
}


def request(operation="/api/generate", payload=None, **fields):
    return {
        "version": 1, "requestId": "a" * 32, "source": "commit",
        "priority": "interactive", "operation": operation, "backend": "auto",
        "timeoutMs": 45000,
        "payload": {"model": "qwen2.5-coder:7b", "prompt": "example"} if payload is None else payload,
        **fields,
    }


class InferenceRequestSchemaTests(unittest.TestCase):
    def test_schema_is_valid(self):
        Draft202012Validator.check_schema(SCHEMA)

    def test_existing_operation_shapes(self):
        examples = [
            request(payload={"model": "model", "prompt": "héllo", "options": {"num_ctx": 4096}, "stream": False}),
            request(payload={"model": "model", "prompt": "example", "format": "json"}),
            request(payload={"model": "model", "prompt": "example", "format": STRUCTURED_FORMAT}),
            request(payload={"model": "model", "keep_alive": 0}),
            request("/api/chat", {"model": "vision", "messages": [{"role": "user", "content": "describe", "images": ["aW1hZ2U="]}], "format": STRUCTURED_FORMAT}, source="privacy"),
            request("/api/chat", {"model": "model", "messages": []}),
            request("/api/chat", {"model": "inkwell:0.1.0", "messages": [{"role": "user", "content": "Review changed Markdown"}]}, source="inkwell", priority="background"),
            request("/api/embed", {"model": "embedding", "input": ["one", "two"], "truncate": True}, source="search", priority="background"),
            request("/api/embed", {"model": "embedding", "input": "one"}),
            request("/api/embeddings", {"model": "embedding", "prompt": "one"}),
            request("/api/tags", {}, source="picker"),
            request("/api/ps", {}, source="search"),
            request("/api/show", {"model": "model"}, source="settings"),
            request("/api/pull", {"model": "model", "stream": True}, source="settings", priority="background", timeoutMs=3600000),
            request(backend="coreml"),
        ]
        for example in examples:
            with self.subTest(operation=example["operation"], source=example["source"]):
                VALIDATOR.validate(json.loads(json.dumps(example, allow_nan=False)))

    def test_model_identifier_contract(self):
        for model in ("model", "qwen2.5-coder:7b", "namespace/model:tag", "a" * 256):
            with self.subTest(model=model):
                VALIDATOR.validate(request(payload={"model": model}))
        for model in ("", " ", "model name", "model\n", "a" * 257, "模型", None, 42):
            with self.subTest(model=model):
                self.assertFalse(VALIDATOR.is_valid(request(payload={"model": model})))

    def test_all_priority_classes(self):
        for priority in ("interactive", "normal", "background"):
            with self.subTest(priority=priority):
                VALIDATOR.validate(request(priority=priority))

    def test_invalid_envelopes(self):
        invalid = [
            request(version=2), request(requestId="a" * 32 + "\n"), request(requestId="A" * 32),
            request(priority="urgent"), request(source="arbitrary"), request(backend="remote"),
            request(operation="/api/delete"), request(timeoutMs=0), request(timeoutMs=True),
            request(timeoutMs=1.5), request(timeoutMs=2147483648), request(url="http://example.invalid"),
            request(payload=[]), request(payload={"model": " "}), request(payload={"prompt": "one"}),
            request(payload={"model": "model", "stream": "false"}),
            request(payload={"model": "model", "prompt": "example", "format": True}),
            request(payload={"model": "model", "prompt": "example", "format": "xml"}),
            request(payload={"model": "model", "prompt": "example", "format": []}),
            request(payload={"model": "model", "options": []}),
        ]
        for field in SCHEMA["required"]:
            missing = request()
            del missing[field]
            invalid.append(missing)
        for example in invalid:
            with self.subTest(example=example):
                self.assertFalse(VALIDATOR.is_valid(example))

    def test_invalid_operation_payloads(self):
        invalid = [
            request(payload={"model": "model", "prompt": 1}),
            request("/api/chat", {"model": "model", "messages": "not an array"}),
            request("/api/chat", {"model": "model", "messages": [{"content": "missing role"}]}),
            request("/api/chat", {"model": "model", "messages": [{"role": "user", "images": [1]}]}),
            request("/api/embed", {"model": "model"}),
            request("/api/embed", {"model": "model", "input": []}),
            request("/api/embed", {"model": "model", "input": [1]}),
            request("/api/embeddings", {"model": "model"}),
            request("/api/show", {}), request("/api/pull", {}),
            request("/api/tags", {"model": "model"}), request("/api/ps", {"extra": True}),
        ]
        for example in invalid:
            with self.subTest(example=example):
                self.assertFalse(VALIDATOR.is_valid(example))

    def test_javascript_wire_round_trip(self):
        wire = subprocess.check_output(["node", "-e", """
const request = {
  version: 1, requestId: 'b'.repeat(32), source: 'search',
  priority: 'normal', operation: '/api/chat', backend: 'ollama',
  timeoutMs: 120000, payload: { model: 'model', stream: false,
    messages: [{ role: 'user', content: '你好' }], options: { num_ctx: 4096 },
    format: { type: 'object', properties: { subject: { type: 'string' } },
      required: ['subject'], additionalProperties: false } }
};
process.stdout.write(JSON.stringify(request));
"""], text=True, encoding="utf-8")
        example = json.loads(wire)
        VALIDATOR.validate(example)
        self.assertEqual(example["priority"], "normal")
        self.assertEqual(example["payload"]["messages"][0]["content"], "你好")
        self.assertEqual(example["payload"]["options"]["num_ctx"], 4096)
        self.assertEqual(example["payload"]["format"], STRUCTURED_FORMAT)


if __name__ == "__main__":
    unittest.main(verbosity=2)
