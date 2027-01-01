"""Smoke-test a freshly built ZIP on a disposable GitHub-hosted Windows runner."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import zipfile


def check(condition, message):
    if not condition:
        raise RuntimeError(message)


def verify_spaces(root, version):
    frames = [
        {"id": 1, "method": "initialize", "params": {
            "clientInfo": {"name": "build-check", "version": "1"},
            "capabilities": {}, "protocolVersion": "2025-06-18"}},
        {"method": "notifications/initialized"},
        {"id": 2, "method": "tools/list"},
    ]
    data = "".join(json.dumps({"jsonrpc": "2.0", **f}) + "\n" for f in frames)
    replies = subprocess.run(
        [root / "aliasmode-mcp.exe", "spaces"], cwd=root, input=data,
        encoding="utf-8", stdout=subprocess.PIPE, timeout=30, check=True,
    )
    init, listing = map(json.loads, replies.stdout.splitlines())
    check(init["id"] == 1 and init["result"]["serverInfo"]["version"] == version,
          "MCP initialization failed")
    catalog = json.loads(Path("contracts/spaces-tools.json").read_bytes())
    check(listing["id"] == 2 and listing["result"]["tools"] == catalog and catalog,
          "MCP tools do not match the checked-in contract")
    print(f"Spaces discovery passed for {len(catalog)} tools")


def verify_desktop(root, version, state):
    state.mkdir()
    (state / "config.json").write_text(json.dumps({
        "version": 1, "mode": "local", "localAnalytics": False,
    }), encoding="utf-8")
    descriptor = state / "agent-runtime.json"
    app = subprocess.Popen([root / "aliasmode.exe", "--background"], cwd=root)
    try:
        deadline = time.monotonic() + 90
        while time.monotonic() < deadline:
            check(app.poll() is None, "Desktop exited during startup")
            try:
                info = json.loads(descriptor.read_bytes())
            except (FileNotFoundError, PermissionError, json.JSONDecodeError):
                info = {}
            if info.get("readiness") == "local":
                check(info["desktopPid"] == app.pid and info["sidecarPid"] > 0
                      and info["appVersion"] == version and info["port"] > 0
                      and info["protocol"] == "aliasmode-runtime-v1",
                      "Desktop readiness mismatch")
                print(f"Desktop {version} and sidecar ready in local mode")
                return
            time.sleep(0.5)
        raise RuntimeError("Desktop startup timed out")
    finally:
        if app.poll() is None:
            app.terminate()
            app.wait(timeout=15)


def main(archive):
    check(sys.platform == "win32" and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
          and os.environ.get("GITHUB_ACTIONS") == "true", "Requires a disposable Windows runner")
    state = Path(os.environ["APPDATA"]) / "com.aliasmode.desktop"
    check(not state.exists(), "Refusing to use existing app data")
    hasher = hashlib.sha256()
    with archive.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            hasher.update(chunk)
    digest = hasher.hexdigest()
    check(Path(str(archive) + ".sha256").read_text().strip() == f"{digest}  {archive.name}",
          "Archive checksum mismatch")
    version = json.loads(Path("src-tauri/tauri.conf.json").read_bytes())["version"]
    root = Path(tempfile.mkdtemp(dir=os.environ["RUNNER_TEMP"]))
    with zipfile.ZipFile(archive) as bundle:
        bundle.extractall(root)
    os.environ["ALIASMODE_SESSION_LAUNCH"] = "0"
    helper = subprocess.check_output([root / "aliasmode-mcp.exe", "version"], cwd=root, timeout=30)
    check(json.loads(helper)["result"]["version"] == version, "Sidecar version mismatch")
    verify_spaces(root, version)
    with subprocess.Popen([root / "aliasmode-workbench.exe", "--managed"], cwd=root,
                          stdin=subprocess.PIPE) as workbench:
        time.sleep(1)
        check(workbench.poll() is None, "Workbench exited before input closed")
        try:
            workbench.communicate(timeout=15)
        except subprocess.TimeoutExpired:
            workbench.kill()
            raise
        check(workbench.returncode == 0, "Workbench failed to close on EOF")
    print("Managed workbench start and shutdown passed")
    verify_desktop(root, version, state)


if __name__ == "__main__":
    main(Path(sys.argv[1]))
