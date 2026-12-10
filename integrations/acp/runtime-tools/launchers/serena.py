"""Credential-scrubbing launcher for the release-owned Serena MCP server."""

from __future__ import annotations

import os
import hashlib
import inspect
import io
import json
import shutil
import site
import stat
import sys
import tempfile
from importlib.metadata import version
from pathlib import Path


_ALLOWED_ENVIRONMENT = frozenset(
    {
        "APPDATA",
        "COMSPEC",
        "HOME",
        "LOCALAPPDATA",
        "NO_COLOR",
        "PATH",
        "PATHEXT",
        "PROGRAMDATA",
        "PROGRAMFILES",
        "PROGRAMFILES(X86)",
        "PYTHONDONTWRITEBYTECODE",
        "PYTHONIOENCODING",
        "PYTHONNOUSERSITE",
        "PYTHONUTF8",
        "SERENA_HOME",
        "SERENA_NODE_EXECUTABLE",
        "SERENA_TYPESCRIPT_LANGUAGE_SERVER",
        "SYSTEMDRIVE",
        "SYSTEMROOT",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "WINDIR",
    }
)

def scrub_environment() -> None:
    """Remove provider and Orchestra credentials before upstream code is loaded."""
    retained = {
        name: value
        for name, value in os.environ.items()
        if name.upper() in _ALLOWED_ENVIRONMENT
    }
    os.environ.clear()
    os.environ.update(retained)

def main() -> None:
    """Load the packaged Serena CLI after isolating credentials, the LSP and metadata storage."""
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from orchestra_mcp_auth import take_bearer_token, install_http_authentication
    token = take_bearer_token()
    previous_home = os.environ.pop("ORCHESTRA_SERENA_PREVIOUS_HOME", None)
    scrub_environment()
    os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
    sys.dont_write_bytecode = True
    site_root = Path(__file__).resolve().parents[1] / "serena-site"
    sys.path.insert(0, str(site_root))
    site.addsitedir(str(site_root))
    from mcp.server.fastmcp import FastMCP
    install_http_authentication(FastMCP, token, ("streamable_http_app", "sse_app"))
    configure_bundled_typescript_language_server()
    if len(sys.argv) > 1 and sys.argv[1] == "start-mcp-server":
        install_project_metadata_storage(project_argument(sys.argv[2:]), previous_home)
    from serena.cli import top_level

    top_level()

def configure_bundled_typescript_language_server() -> None:
    """Make Serena use the release-owned TypeScript LSP without installing at runtime."""
    expected_cli = (
        Path(__file__).resolve().parents[1]
        / "serena-language-servers"
        / "TypeScriptLanguageServer"
        / "ts-lsp"
        / "node_modules"
        / "typescript-language-server"
        / "lib"
        / "cli.mjs"
    ).resolve()
    configured_cli = Path(
        os.environ.get("SERENA_TYPESCRIPT_LANGUAGE_SERVER", "")
    ).resolve()
    if configured_cli != expected_cli or not configured_cli.is_file():
        raise RuntimeError("SERENA_BUNDLED_TYPESCRIPT_LANGUAGE_SERVER_INVALID")

    configured_node = Path(os.environ.get("SERENA_NODE_EXECUTABLE", "")).resolve()
    if not configured_node.is_file():
        located_node = shutil.which("node")
        if located_node is None:
            raise RuntimeError("SERENA_BUNDLED_NODE_INVALID")
        configured_node = Path(located_node).resolve()

    from solidlsp.language_servers.typescript_language_server import (
        TypeScriptLanguageServer,
    )

    class BundledDependencyProvider(TypeScriptLanguageServer.DependencyProvider):
        """Replace only LSP dependency resolution; keep upstream language-server behavior."""

        def _get_or_install_core_dependency(self) -> str:
            """Return the verified bundled CLI instead of downloading a language server."""
            return str(configured_cli)

        def _create_launch_command(self, core_path: str) -> list[str]:
            """Use the selected Node executable for the LSP subprocess; this is not MCP transport."""
            return [str(configured_node), core_path, "--stdio"]

    TypeScriptLanguageServer.DependencyProvider = BundledDependencyProvider


class ProjectMetadataError(RuntimeError):
    """A bounded, content-free managed-storage refusal, never source content."""


# Receipts bind private metadata to its canonical checkout and the qualified upstream version.
_STORAGE_SCHEMA = "orchestra.serena-project-storage.v1"
_CONFIG_SOURCE_SHA256 = "8277d32a0f3b6f6760240351129792c8e24bb4631e461789e0b911204f468218"
_MAX_FILE_BYTES = 16 * 1024 * 1024
_MAX_TREE_BYTES = 64 * 1024 * 1024
_MAX_TREE_ENTRIES = 10_000
_MAX_TREE_DEPTH = 16
_MAX_YAML_BYTES = 1024 * 1024

def project_argument(arguments: list[str]) -> str | None:
    """Read the existing upstream flag without changing command/tool arguments."""
    values = []
    for index, argument in enumerate(arguments):
        if argument == "--project":
            if index + 1 >= len(arguments):
                raise ProjectMetadataError("SERENA_PROJECT_METADATA_ARGUMENT_INVALID")
            values.append(arguments[index + 1])
        elif argument.startswith("--project="):
            values.append(argument[len("--project="):])
    if len(values) > 1:
        raise ProjectMetadataError("SERENA_PROJECT_METADATA_ARGUMENT_INVALID")
    return values[0] if values else None

def install_project_metadata_storage(project_root: str | None, previous_home: str | None = None) -> "ProjectMetadataStorage":
    """FR-GIT-001/002: relocate storage, never filter or mediate Serena tools.

    The supported location setting cannot distinguish same-basename roots on
    Windows. This version-fenced adapter changes only the final storage-location
    seam. Full canonical project identities select private SHA-256 directories;
    project activation, configuration, modes, memories and tool APIs stay upstream.
    """
    try:
        from serena.config import serena_config

        resolver = serena_config.SerenaConfig.get_project_serena_folder
        module_path = Path(serena_config.__file__)
        if (
            version("serena-agent") != "1.7.0"
            or hashlib.sha256(module_path.read_bytes()).hexdigest() != _CONFIG_SOURCE_SHA256
            or tuple(inspect.signature(resolver).parameters) != ("self", "project_root")
            or resolver.__module__ != "serena.config.serena_config"
            or resolver.__qualname__ != "SerenaConfig.get_project_serena_folder"
        ):
            raise ProjectMetadataError("SERENA_PROJECT_METADATA_RESOLVER_UNSUPPORTED")
        storage = ProjectMetadataStorage(os.environ.get("SERENA_HOME", ""), previous_home)
        storage.configure_runtime(project_root, serena_config.SERENA_CONFIG_TEMPLATE_FILE)

        def project_folder(config, root):
            """Refuse settings that try to redirect the version-fenced storage resolver."""
            if config.project_serena_folder_location != str(storage.namespace):
                raise ProjectMetadataError("SERENA_PROJECT_METADATA_LOCATION_CONFLICT")
            return str(storage.project_folder(root))

        serena_config.SerenaConfig.get_project_serena_folder = project_folder
        return storage
    except ProjectMetadataError:
        raise
    except Exception:
        raise ProjectMetadataError("SERENA_PROJECT_METADATA_INITIALIZATION_FAILED") from None


class ProjectMetadataStorage:
    """Preserve complete bounded trees; never clean or write a project workspace.

    A first activation seeds every regular file and directory, including custom
    configuration and memory. Repeated activation retains private runtime edits
    and refuses changed source metadata instead of choosing which copy to replace.
    Links, special files, unsupported YAML and unowned/conflicting state fail
    closed. No selected subset, exclusion rule, Git operation or source migration
    is hidden in this storage adapter.
    """

    def __init__(self, home: str, previous_home: str | None = None):
        """Bind metadata to an existing private home; never create or select a project checkout."""
        if not home or not Path(home).is_absolute():
            raise ProjectMetadataError("SERENA_PROJECT_METADATA_HOME_INVALID")
        self.home = _directory(Path(home))
        self.namespace = self.home / "project-data"
        self.config_path = self.home / "serena_config.yml"
        # The supervisor supplies only the native mapping's exact former descendant.
        # Keep its original coordinate for receipt proof; the old folder need not exist.
        if previous_home is not None and (
            not previous_home or len(previous_home) > 4096 or _controls(previous_home)
            or not Path(previous_home).is_absolute() or Path(previous_home) == self.home
        ):
            raise ProjectMetadataError("SERENA_PROJECT_METADATA_RELOCATION_INVALID")
        self.previous_home = Path(previous_home) if previous_home is not None else None

    def configure_runtime(self, project_root: str | None, template_path: str) -> None:
        """Under an exclusive lock, seed admitted metadata before changing private Serena settings."""
        from filelock import FileLock, Timeout

        lock_path = self.home / "orchestra-project-storage.lock"
        if _present(lock_path):
            _regular_bytes(lock_path, _MAX_YAML_BYTES)
        try:
            with FileLock(str(lock_path), timeout=0):
                original = _optional_bytes(self.config_path, _MAX_YAML_BYTES)
                contents = original if original is not None else _regular_bytes(Path(template_path), _MAX_YAML_BYTES)[0]
                settings = _yaml_mapping(contents)
                location = settings.get("project_serena_folder_location", "$projectDir/.serena")
                previous_namespace = str(self.previous_home / "project-data") if self.previous_home is not None else None
                if location not in ("$projectDir/.serena", str(self.namespace)) and (
                    previous_namespace is None or location != previous_namespace
                ):
                    raise ProjectMetadataError("SERENA_PROJECT_METADATA_LOCATION_CONFLICT")
                if not isinstance(settings.get("projects"), list):
                    raise ProjectMetadataError("SERENA_PROJECT_METADATA_CONFIG_INVALID")
                # Validate the admitted initial source before changing runtime
                # configuration. Other registered/activated roots use the same
                # storage seam lazily, without project selection or API changes.
                initial = self._project_snapshot(project_root) if project_root is not None else None
                self._ensure_namespace(existing_location=location)
                if initial is not None and initial["exists"]:
                    self._seed(initial)
                if location != str(self.namespace):
                    settings["project_serena_folder_location"] = str(self.namespace)
                    updated = _yaml_bytes(settings)
                    if _optional_bytes(self.config_path, _MAX_YAML_BYTES) != original:
                        raise ProjectMetadataError("SERENA_PROJECT_METADATA_CONFIG_CHANGED")
                    _atomic_replace(self.config_path, updated)
        except Timeout:
            raise ProjectMetadataError("SERENA_PROJECT_METADATA_BUSY") from None
        except ProjectMetadataError:
            raise
        except Exception:
            raise ProjectMetadataError("SERENA_PROJECT_METADATA_STATE_INVALID") from None

    def project_folder(self, project_root: str | Path) -> Path:
        """Resolve a private project directory, retaining existing runtime edits and rejecting changed seeds."""
        from filelock import FileLock, Timeout

        try:
            snapshot = self._project_snapshot(project_root)
            # Upstream may probe a missing project name before reporting its
            # ordinary activation error. A location lookup must not create it.
            if not snapshot["exists"]:
                return self.namespace / snapshot["identity"] / "data"
            with FileLock(str(self.home / "orchestra-project-storage.lock"), timeout=0):
                self._ensure_namespace(existing_location=str(self.namespace))
                return self._seed(snapshot)
        except Timeout:
            raise ProjectMetadataError("SERENA_PROJECT_METADATA_BUSY") from None
        except ProjectMetadataError:
            raise
        except Exception:
            raise ProjectMetadataError("SERENA_PROJECT_METADATA_STATE_INVALID") from None

    def _project_snapshot(self, value: str | Path) -> dict:
        """Capture bounded .serena metadata under a canonical checkout identity, rejecting path overlap."""
        if not isinstance(value, (str, Path)) or not str(value) or _controls(str(value)):
            raise ProjectMetadataError("SERENA_PROJECT_METADATA_PATH_INVALID")
        candidate = Path(os.path.abspath(value))
        exists = _plain_path(candidate, allow_missing=True)
        project = candidate.resolve(strict=exists)
        if _within(project, self.home) or _within(self.home, project):
            raise ProjectMetadataError("SERENA_PROJECT_METADATA_PATH_OVERLAP")
        identity = _digest(os.path.normcase(str(project)).encode("utf-8"))
        if not exists or not project.is_dir():
            return {"identity": identity, "exists": False}
        source = project / ".serena"
        entries = _snapshot_tree(source) if _present(source) else None
        return {"identity": identity, "exists": True, "source": source,
                "entries": entries, "signature": _tree_signature(entries)}

    def _ensure_namespace(self, existing_location: str) -> None:
        """Create an owned namespace atomically, or verify its existing home-identity receipt."""
        binding = {"schemaVersion": _STORAGE_SCHEMA, "homeIdentity": _digest(os.path.normcase(str(self.home)).encode("utf-8"))}
        if _present(self.namespace):
            _directory(self.namespace)
            binding_path = self.namespace / "binding.json"
            original = _regular_bytes(binding_path, _MAX_YAML_BYTES)[0]
            saved = _json_read(binding_path)
            if saved != binding:
                previous = self.previous_home
                previous_binding = {"schemaVersion": _STORAGE_SCHEMA,
                                    "homeIdentity": _digest(os.path.normcase(str(previous)).encode("utf-8"))}
                # FR-RUNTIME-005/008: an old binding is repairable only with the exact
                # old/current config location. Both partial replacement orders resume.
                if previous is None or saved != previous_binding or existing_location not in (
                    str(previous / "project-data"), str(self.namespace)
                ):
                    raise ProjectMetadataError("SERENA_PROJECT_METADATA_STATE_CONFLICT")
                if _regular_bytes(binding_path, _MAX_YAML_BYTES)[0] != original:
                    raise ProjectMetadataError("SERENA_PROJECT_METADATA_STATE_CONFLICT")
                _atomic_replace(binding_path, _json_bytes(binding))
            return
        if existing_location == str(self.namespace) or (
            self.previous_home is not None and existing_location == str(self.previous_home / "project-data")
        ):
            raise ProjectMetadataError("SERENA_PROJECT_METADATA_STATE_CONFLICT")
        temporary = Path(tempfile.mkdtemp(prefix=".project-storage-", dir=self.home))
        try:
            _write_new(temporary / "binding.json", _json_bytes(binding))
            temporary.rename(self.namespace)
        finally:
            _remove_temporary(self.home, temporary)

    def _seed(self, snapshot: dict) -> Path:
        """Publish an intact metadata copy only if its source stayed unchanged; never overwrite private edits."""
        target = self.namespace / snapshot["identity"]
        data = target / "data"
        receipt = {"schemaVersion": _STORAGE_SCHEMA, "projectIdentity": snapshot["identity"],
                   "sourceSignature": snapshot["signature"]}
        if _present(target):
            _directory(target)
            previous = _json_read(target / "seed.json")
            if previous.get("schemaVersion") != _STORAGE_SCHEMA or previous.get("projectIdentity") != snapshot["identity"]:
                raise ProjectMetadataError("SERENA_PROJECT_METADATA_STATE_CONFLICT")
            if previous.get("sourceSignature") != snapshot["signature"]:
                raise ProjectMetadataError("SERENA_PROJECT_METADATA_SOURCE_CHANGED")
            # Upstream owns mutable private data and may be completing an
            # asynchronous config save. Do not rescan it as an immutable seed;
            # validate our directory/receipt boundary, and never overwrite it.
            _directory(data)
            return data
        temporary = Path(tempfile.mkdtemp(prefix=".project-seed-", dir=self.namespace))
        try:
            (temporary / "data").mkdir()
            for entry in snapshot["entries"] or []:
                destination = temporary / "data" / entry["path"]
                if entry["kind"] == "directory":
                    destination.mkdir()
                else:
                    _write_new(destination, entry["bytes"])
                    os.chmod(destination, entry["mode"])
                    os.utime(destination, ns=(entry["atime"], entry["mtime"]))
            after = _snapshot_tree(snapshot["source"]) if _present(snapshot["source"]) else None
            if _tree_signature(after) != snapshot["signature"]:
                raise ProjectMetadataError("SERENA_PROJECT_METADATA_SOURCE_CHANGED")
            _write_new(temporary / "seed.json", _json_bytes(receipt))
            temporary.rename(target)
            return data
        finally:
            _remove_temporary(self.namespace, temporary)

def _snapshot_tree(root: Path) -> list[dict]:
    """Read a bounded metadata tree with stable paths, preserving empty directories and file modes."""
    _directory(root)
    entries = []
    total = 0
    spellings = set()

    def visit(directory: Path, depth: int) -> None:
        """Enforce depth, entry, byte and case-collision limits while collecting metadata."""
        nonlocal total
        if depth > _MAX_TREE_DEPTH:
            raise ProjectMetadataError("SERENA_PROJECT_METADATA_LIMIT")
        for child in sorted(directory.iterdir()):
            suffix = child.relative_to(root).as_posix()
            if _controls(suffix) or len(suffix.encode("utf-8")) > 4096 or suffix.casefold() in spellings:
                raise ProjectMetadataError("SERENA_PROJECT_METADATA_PATH_INVALID")
            spellings.add(suffix.casefold())
            _plain_path(child)
            metadata = child.lstat()
            if stat.S_ISDIR(metadata.st_mode):
                entries.append({"path": suffix, "kind": "directory"})
                visit(child, depth + 1)
            elif stat.S_ISREG(metadata.st_mode):
                contents, metadata = _regular_bytes(child, _MAX_FILE_BYTES)
                total += len(contents)
                entries.append({"path": suffix, "kind": "file", "bytes": contents,
                                "mode": stat.S_IMODE(metadata.st_mode), "atime": metadata.st_atime_ns, "mtime": metadata.st_mtime_ns})
                if suffix in ("project.yml", "project.local.yml"):
                    _yaml_mapping(contents)
            else:
                raise ProjectMetadataError("SERENA_PROJECT_METADATA_FILE_INVALID")
            if len(entries) > _MAX_TREE_ENTRIES or total > _MAX_TREE_BYTES:
                raise ProjectMetadataError("SERENA_PROJECT_METADATA_LIMIT")

    visit(root, 0)
    return entries

def _tree_signature(entries: list[dict] | None) -> str:
    """Fingerprint content and modes, excluding access timestamps that reads can change."""
    coordinates = None if entries is None else [
        {"path": entry["path"], "kind": entry["kind"],
         **({"sha256": _digest(entry["bytes"]), "mode": entry["mode"]} if entry["kind"] == "file" else {})}
        for entry in entries
    ]
    return _digest(_json_bytes(coordinates))

def _yaml_mapping(contents: bytes):
    """Parse bounded round-trip YAML while rejecting aliases, tags and unsupported object types."""
    from ruamel.yaml import YAML
    from ruamel.yaml.events import AliasEvent

    if len(contents) > _MAX_YAML_BYTES:
        raise ProjectMetadataError("SERENA_PROJECT_METADATA_LIMIT")
    try:
        text = contents.decode("utf-8")
        parser = YAML(typ="rt")
        parser.preserve_quotes = True
        for event in parser.parse(text):
            if isinstance(event, AliasEvent) or getattr(event, "tag", None) is not None:
                raise ValueError("unsupported YAML reference")
        value = parser.load(text)
        if not isinstance(value, dict):
            raise ValueError("configuration must be a mapping")
        nodes = 0

        def validate(item, depth):
            """Bound the parsed YAML structure and permit only string keys and plain scalar values."""
            nonlocal nodes
            nodes += 1
            if nodes > 10_000 or depth > 32:
                raise ValueError("configuration bound")
            if isinstance(item, dict):
                for key, child in item.items():
                    if not isinstance(key, str):
                        raise ValueError("configuration key")
                    validate(child, depth + 1)
            elif isinstance(item, list):
                for child in item:
                    validate(child, depth + 1)
            elif item is not None and not isinstance(item, (str, bool, int, float)):
                raise ValueError("configuration scalar")

        validate(value, 0)
        return value
    except Exception:
        raise ProjectMetadataError("SERENA_PROJECT_METADATA_CONFIG_INVALID") from None

def _yaml_bytes(value) -> bytes:
    """Serialize round-trip YAML and revalidate it before replacing private settings."""
    from ruamel.yaml import YAML

    stream = io.StringIO()
    YAML(typ="rt").dump(value, stream)
    result = stream.getvalue().encode("utf-8")
    _yaml_mapping(result)
    return result

def _plain_path(path: Path, allow_missing: bool = False) -> bool:
    """Reject links and junctions along the entire path; optionally allow a missing suffix."""
    if not path.is_absolute() or _controls(str(path)):
        raise ProjectMetadataError("SERENA_PROJECT_METADATA_PATH_INVALID")
    cursor = Path(path.anchor)
    for part in path.parts[1:]:
        if part in (".", ".."):
            raise ProjectMetadataError("SERENA_PROJECT_METADATA_PATH_INVALID")
        cursor = cursor / part
        try:
            metadata = cursor.lstat()
        except FileNotFoundError:
            if allow_missing:
                return False
            raise ProjectMetadataError("SERENA_PROJECT_METADATA_PATH_MISSING") from None
        if stat.S_ISLNK(metadata.st_mode) or cursor.is_junction():
            raise ProjectMetadataError("SERENA_PROJECT_METADATA_LINK_FORBIDDEN")
    return True

def _directory(path: Path) -> Path:
    """Require an existing non-linked directory before using it as a storage boundary."""
    _plain_path(path)
    if not stat.S_ISDIR(path.lstat().st_mode):
        raise ProjectMetadataError("SERENA_PROJECT_METADATA_DIRECTORY_INVALID")
    return path.resolve(strict=True)

def _regular_bytes(path: Path, maximum: int) -> tuple[bytes, os.stat_result]:
    """Read a bounded single-link file and reject observed identity or metadata changes during the read."""
    _plain_path(path)
    before = path.lstat()
    if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
        raise ProjectMetadataError("SERENA_PROJECT_METADATA_FILE_INVALID")
    if before.st_size > maximum:
        raise ProjectMetadataError("SERENA_PROJECT_METADATA_LIMIT")
    with path.open("rb") as stream:
        opened = os.fstat(stream.fileno())
        if (before.st_dev, before.st_ino) != (opened.st_dev, opened.st_ino):
            raise ProjectMetadataError("SERENA_PROJECT_METADATA_SOURCE_CHANGED")
        contents = stream.read(maximum + 1)
        after = os.fstat(stream.fileno())
    _plain_path(path)
    if len(contents) > maximum:
        raise ProjectMetadataError("SERENA_PROJECT_METADATA_LIMIT")
    if (opened.st_size, opened.st_mtime_ns, opened.st_nlink) != (after.st_size, after.st_mtime_ns, after.st_nlink):
        raise ProjectMetadataError("SERENA_PROJECT_METADATA_SOURCE_CHANGED")
    return contents, opened

def _present(path: Path) -> bool:
    """Detect an entry without following it, including dangling links that later validation must reject."""
    try:
        path.lstat()
        return True
    except FileNotFoundError:
        return False

def _optional_bytes(path: Path, maximum: int) -> bytes | None:
    """Allow absence but preserve the normal file-integrity checks for existing entries."""
    return _regular_bytes(path, maximum)[0] if _present(path) else None

def _write_new(path: Path, contents: bytes) -> None:
    """Create a receipt or seed file exclusively beneath a validated directory."""
    _directory(path.parent)
    with path.open("xb") as stream:
        stream.write(contents)

def _atomic_replace(path: Path, contents: bytes) -> None:
    """Replace private settings from a same-directory temporary file after checking the old target."""
    _directory(path.parent)
    descriptor, temporary_name = tempfile.mkstemp(prefix=".project-config-", dir=path.parent)
    temporary = Path(temporary_name)
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(contents)
        if _present(path):
            _regular_bytes(path, _MAX_YAML_BYTES)
        temporary.replace(path)
    finally:
        if _present(temporary):
            temporary.unlink()

def _remove_temporary(root: Path, temporary: Path) -> None:
    """Delete only an owned temporary directory directly beneath the supplied private root."""
    if not _present(temporary):
        return
    actual = _directory(temporary)
    if actual.parent != root or not actual.name.startswith((".project-storage-", ".project-seed-")):
        raise ProjectMetadataError("SERENA_PROJECT_METADATA_CLEANUP_INVALID")
    shutil.rmtree(actual)

def _within(root: Path, candidate: Path) -> bool:
    """Include equality when checking whether storage and checkout paths overlap."""
    return candidate == root or root in candidate.parents

def _controls(value: str) -> bool:
    """Reject control characters in filesystem coordinates before using them as identities."""
    return any(ord(character) < 32 or ord(character) == 127 for character in value)

def _digest(contents: bytes) -> str:
    """Hash bytes for private directory identities and integrity receipts."""
    return hashlib.sha256(contents).hexdigest()

def _json_bytes(value) -> bytes:
    """Use stable key order and separators so identical receipts produce identical signatures."""
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")

def _json_read(path: Path) -> dict:
    """Read a bounded receipt object and turn malformed state into a content-free error."""
    try:
        result = json.loads(_regular_bytes(path, _MAX_YAML_BYTES)[0])
        if not isinstance(result, dict):
            raise ValueError("storage receipt")
        return result
    except ProjectMetadataError:
        raise
    except Exception:
        raise ProjectMetadataError("SERENA_PROJECT_METADATA_STATE_INVALID") from None


if __name__ == "__main__":
    try:
        main()
    except ProjectMetadataError as error:
        sys.stderr.write(str(error) + "\n")
        raise SystemExit(78) from None
