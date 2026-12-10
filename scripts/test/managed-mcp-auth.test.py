"""NFR-SEC-001: authenticate before Python MCP routing and retain ASGI lifecycle/SSE."""
import asyncio
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

source = Path(__file__).resolve().parents[2] / "integrations/acp/mcp-security/orchestra_mcp_auth.py"
spec = importlib.util.spec_from_file_location("orchestra_mcp_auth", source)
auth = importlib.util.module_from_spec(spec)
spec.loader.exec_module(auth)

serena_source = Path(__file__).resolve().parents[2] / "integrations/acp/runtime-tools/launchers/serena.py"
serena_spec = importlib.util.spec_from_file_location("serena_metadata_fixture", serena_source)
serena = importlib.util.module_from_spec(serena_spec)
serena_spec.loader.exec_module(serena)


class MetadataRelocationTest(unittest.TestCase):
    """FR-RUNTIME-005/008: exercise retained metadata with disposable files and library seams."""

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="orchestra-serena-relocation-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        self.home = self.root / "current" / "managed-mcp" / ("a" * 64)
        self.home.mkdir(parents=True)
        self.previous = self.root / "legacy" / "managed-mcp" / ("a" * 64)
        self.namespace = self.home / "project-data"
        self.namespace.mkdir()
        self.template = self.root / "template.yml"
        self.template.write_text(json.dumps({"projects": [], "project_serena_folder_location": "$projectDir/.serena"}), encoding="utf8")
        self.binding = self.namespace / "binding.json"
        self.config = self.home / "serena_config.yml"
        self.data = self.namespace / ("b" * 64) / "data"
        self.data.mkdir(parents=True)
        (self.data / "private-memory.md").write_bytes(b"retained private edit\n")
        (self.data.parent / "seed.json").write_bytes(b'{"original":"unchanged"}\n')
        lock_module = types.ModuleType("filelock")
        class FixtureLock:
            def __init__(self, *args, **kwargs): pass
            def __enter__(self): return self
            def __exit__(self, *args): pass
        lock_module.FileLock = FixtureLock
        lock_module.Timeout = type("FixtureTimeout", (Exception,), {})
        self.enterContext(patch.dict(sys.modules, {"filelock": lock_module}))
        self.enterContext(patch.object(serena, "_yaml_mapping", lambda contents: json.loads(contents)))
        self.enterContext(patch.object(serena, "_yaml_bytes", lambda value: json.dumps(value).encode("utf8")))
        self.enterContext(patch.object(serena.ProjectMetadataStorage, "_project_snapshot", side_effect=AssertionError("relocation must not scan project source")))

    def saved(self, home, location):
        self.binding.write_bytes(serena._json_bytes({"schemaVersion": serena._STORAGE_SCHEMA,
            "homeIdentity": serena._digest(os.path.normcase(str(home)).encode("utf8"))}))
        self.config.write_text(json.dumps({"projects": ["unchanged external project"],
            "custom_setting": {"retain": True}, "project_serena_folder_location": str(location)}), encoding="utf8")

    def tree(self):
        return {str(path.relative_to(self.namespace)): path.read_bytes()
                for path in self.namespace.rglob("*") if path.is_file() and path != self.binding}

    def test_old_home_repairs_only_location_and_binding_and_retains_edits(self):
        self.saved(self.previous, self.previous / "project-data")
        retained = self.tree()
        storage = serena.ProjectMetadataStorage(str(self.home), str(self.previous))
        storage.configure_runtime(None, str(self.template))
        self.assertEqual(self.tree(), retained)
        config = json.loads(self.config.read_bytes())
        self.assertEqual(config["project_serena_folder_location"], str(self.namespace))
        self.assertEqual(config["custom_setting"], {"retain": True})
        self.assertEqual(config["projects"], ["unchanged external project"])
        self.assertEqual(serena._json_read(self.binding)["homeIdentity"], serena._digest(os.path.normcase(str(self.home)).encode("utf8")))
        first = (self.config.read_bytes(), self.binding.read_bytes())
        storage.configure_runtime(None, str(self.template))
        self.assertEqual((self.config.read_bytes(), self.binding.read_bytes()), first)

    def test_both_partial_replacement_orders_resume(self):
        for binding_home, location_home in [(self.previous, self.home), (self.home, self.previous)]:
            with self.subTest(binding_home=str(binding_home)):
                self.saved(binding_home, location_home / "project-data")
                retained = self.tree()
                serena.ProjectMetadataStorage(str(self.home), str(self.previous)).configure_runtime(None, str(self.template))
                self.assertEqual(self.tree(), retained)
                self.assertEqual(json.loads(self.config.read_bytes())["project_serena_folder_location"], str(self.namespace))
                self.assertEqual(serena._json_read(self.binding)["homeIdentity"], serena._digest(os.path.normcase(str(self.home)).encode("utf8")))

    def test_missing_old_folder_without_exact_binding_never_authorizes_repair(self):
        self.saved(self.root / "third", self.previous / "project-data")
        self.assertFalse(self.previous.exists())
        before = (self.config.read_bytes(), self.binding.read_bytes(), self.tree())
        with self.assertRaisesRegex(serena.ProjectMetadataError, "STATE_CONFLICT"):
            serena.ProjectMetadataStorage(str(self.home), str(self.previous)).configure_runtime(None, str(self.template))
        self.assertEqual((self.config.read_bytes(), self.binding.read_bytes(), self.tree()), before)

    def test_third_or_null_location_and_unbound_default_are_rejected(self):
        for location in [str(self.root / "third"), None, "$projectDir/.serena"]:
            with self.subTest(location=location):
                self.saved(self.previous, self.previous / "project-data")
                settings = json.loads(self.config.read_bytes())
                settings["project_serena_folder_location"] = location
                self.config.write_text(json.dumps(settings), encoding="utf8")
                before = (self.config.read_bytes(), self.binding.read_bytes())
                with self.assertRaises(serena.ProjectMetadataError):
                    serena.ProjectMetadataStorage(str(self.home), str(self.previous)).configure_runtime(None, str(self.template))
                self.assertEqual((self.config.read_bytes(), self.binding.read_bytes()), before)

    def test_previous_home_hint_is_required_and_raw_digest_must_match(self):
        self.saved(self.previous, self.previous / "project-data")
        with self.assertRaisesRegex(serena.ProjectMetadataError, "LOCATION_CONFLICT"):
            serena.ProjectMetadataStorage(str(self.home)).configure_runtime(None, str(self.template))
        value = serena._json_read(self.binding)
        value["homeIdentity"] = value["homeIdentity"].upper()
        self.binding.write_bytes(serena._json_bytes(value))
        with self.assertRaisesRegex(serena.ProjectMetadataError, "STATE_CONFLICT"):
            serena.ProjectMetadataStorage(str(self.home), str(self.previous)).configure_runtime(None, str(self.template))

    def test_missing_retained_namespace_and_invalid_hints_are_rejected(self):
        for previous in ["relative", str(self.home), "bad\x00path"]:
            with self.subTest(previous=previous):
                with self.assertRaisesRegex(serena.ProjectMetadataError, "RELOCATION_INVALID"):
                    serena.ProjectMetadataStorage(str(self.home), previous)
        missing_home = self.root / "empty-current"
        missing_home.mkdir()
        (missing_home / "serena_config.yml").write_text(json.dumps({"projects": [],
            "project_serena_folder_location": str(self.previous / "project-data")}), encoding="utf8")
        with self.assertRaisesRegex(serena.ProjectMetadataError, "STATE_CONFLICT"):
            serena.ProjectMetadataStorage(str(missing_home), str(self.previous)).configure_runtime(None, str(self.template))
        self.assertFalse((missing_home / "project-data").exists())


class AuthenticationTest(unittest.IsolatedAsyncioTestCase):
    async def test_exchange_gate_and_lifespan(self):
        dispatched = []
        async def app(scope, receive, send):
            dispatched.append(scope["type"])
            await send({"type": "fixture.first"})
            await send({"type": "fixture.last"})
        token = "a" * 64
        secured = auth.BearerAuthentication(app, token)
        for method in ["GET", "POST", "DELETE", "OPTIONS"]:
            for headers in [[], [(b"authorization", b"Bearer wrong")],
                            [(b"authorization", ("Bearer " + "b" * 64).encode())],
                            [(b"authorization", ("Bearer " + token).encode())] * 2]:
                sent = []
                async def send(message): sent.append(message)
                await secured({"type": "http", "method": method, "headers": headers}, None, send)
                self.assertEqual(sent[0]["status"], 401)
        self.assertEqual(dispatched, [])
        sent = []
        async def send(message): sent.append(message)
        await secured({"type": "http", "headers": [(b"authorization", ("Bearer " + token).encode())]}, None, send)
        await secured({"type": "lifespan"}, None, send)
        self.assertEqual(dispatched, ["http", "lifespan"])
        self.assertEqual([value["type"] for value in sent], ["fixture.first", "fixture.last"] * 2)

    async def test_app_factory_is_wrapped_at_actual_boundary(self):
        captured = []
        class App:
            def add_middleware(self, middleware, **kwargs): captured.append((middleware, kwargs))
        class Server:
            def streamable_http_app(self): return App()
            def sse_app(self): return App()
        auth.install_http_authentication(Server, "a" * 64, ("streamable_http_app", "sse_app"))
        Server().streamable_http_app()
        Server().sse_app()
        self.assertEqual(len(captured), 2)
        self.assertTrue(all(item[0] is auth.BearerAuthentication for item in captured))
        with self.assertRaisesRegex(RuntimeError, "UNSUPPORTED"):
            auth.install_http_authentication(Server, "a" * 64, ("missing_factory",))

    async def test_relaunch_revokes_old_token(self):
        called = []
        async def app(scope, receive, send): called.append(True)
        secured = auth.BearerAuthentication(app, "b" * 64)
        sent = []
        async def send(message): sent.append(message)
        await secured({"type": "http", "headers": [(b"authorization", ("Bearer " + "a" * 64).encode())]}, None, send)
        self.assertEqual(sent[0]["status"], 401)
        self.assertEqual(called, [])

    async def test_launch_token_consumed(self):
        for token in ["", "short", "A" * 64]:
            os.environ["ORCHESTRA_MCP_BEARER_TOKEN"] = token
            with self.assertRaisesRegex(RuntimeError, "AUTHENTICATION_REQUIRED"):
                auth.take_bearer_token()
            self.assertNotIn("ORCHESTRA_MCP_BEARER_TOKEN", os.environ)
        os.environ["ORCHESTRA_MCP_BEARER_TOKEN"] = "a" * 64
        self.assertEqual(auth.take_bearer_token(), "a" * 64)
        self.assertNotIn("ORCHESTRA_MCP_BEARER_TOKEN", os.environ)


if __name__ == "__main__":
    unittest.main()
