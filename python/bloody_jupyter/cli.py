"""CLI launcher for Bloody Jupyter Normal & Lite modes (v0.3.3).

Symmetrical dual-backend command matrix:
  bloody jupyter [file.ipynb]
  bloody jupyter host [--port <u16>] [--bind <ip>] [--token <str>]
  bloody jupyter cloud [user@host | ip:port] [--token <str>] [--direct]
  bloody jupyter lite [file.ipynb]
  bloody jupyter lite host [--port <u16>] [--bind <ip>] [--token <str>]
  bloody jupyter lite cloud [user@host | ip:port] [--token <str>] [--direct]
"""

from __future__ import annotations

import os
import platform
import stat
import subprocess
import sys
from pathlib import Path
from typing import List, Optional, Tuple

from .bjrp import (
    BJRP_DEFAULT_BIND,
    BJRP_DEFAULT_PORT,
    BJRPHost,
    SshTunnel,
    parse_target,
    save_host_entry,
)

VERSION = "0.3.6"


def _binary_name(lite: bool = False) -> str:
    stem = "bloody-lite" if lite else "bloody"
    return f"{stem}.exe" if platform.system().lower() == "windows" else stem


def locate_binary(lite: bool = False) -> Path:
    """Return the path to the bundled native `bloody` or `bloody-lite` executable."""
    return Path(__file__).resolve().parent / "bin" / _binary_name(lite=lite)


def _check_linux_glibc_compat(min_major: int = 2, min_minor: int = 34) -> None:
    """Warn clearly if the host Linux GLIBC is older than the prebuilt binary expects."""
    if not sys.platform.startswith("linux"):
        return
    try:
        raw = os.confstr("CS_GNU_LIBC_VERSION")
        if not raw or not raw.startswith("glibc "):
            return
        ver = raw.split()[1].split(".")
        major, minor = int(ver[0]), int(ver[1])
        if (major, minor) < (min_major, min_minor):
            sys.stderr.write(
                f"bloody-jupyter: warning: host glibc {major}.{minor} is older than "
                f"{min_major}.{min_minor}; the prebuilt Linux binary may fail to load.\n"
                "  Use `bloody jupyter lite host` / `cloud` or build from source on this host.\n"
            )
    except Exception:
        pass


def _ensure_executable(path: Path) -> None:
    if platform.system().lower() == "windows":
        return
    try:
        current = path.stat().st_mode
        desired = current | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH | 0o755
        if current != desired:
            os.chmod(path, desired)
    except OSError:
        pass


def _parse_host_flags(rest: List[str]) -> Tuple[str, int, Optional[str]]:
    bind_ip = BJRP_DEFAULT_BIND
    port = BJRP_DEFAULT_PORT
    token: Optional[str] = None
    i = 0
    while i < len(rest):
        tok = rest[i]
        if tok == "--bind" and i + 1 < len(rest):
            bind_ip = rest[i + 1]
            i += 2
        elif tok == "--port" and i + 1 < len(rest):
            port = int(rest[i + 1])
            i += 2
        elif tok == "--token" and i + 1 < len(rest):
            token = rest[i + 1]
            i += 2
        else:
            i += 1
    return bind_ip, port, token


def _parse_cloud_flags(rest: List[str]) -> Tuple[str, Optional[str], bool]:
    target = ""
    token: Optional[str] = None
    direct = False
    i = 0
    while i < len(rest):
        tok = rest[i]
        if tok == "--direct":
            direct = True
            i += 1
        elif tok == "--token" and i + 1 < len(rest):
            token = rest[i + 1]
            i += 2
        elif not tok.startswith("-") and not target:
            target = tok
            i += 1
        else:
            i += 1
    return target, token, direct


def main(argv: Optional[List[str]] = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)

    if "--version" in args or "-V" in args:
        sys.stdout.write(f"bloody-jupyter {VERSION}\n")
        return 0

    is_lite = len(args) >= 2 and args[0] == "jupyter" and args[1] == "lite"
    sub_args = args[2:] if is_lite else (args[1:] if (args and args[0] == "jupyter") else args)

    # 1. Headless VM host mode (`host` / `lite host`)
    if sub_args and sub_args[0] == "host":
        bind_ip, port, token = _parse_host_flags(sub_args[1:])
        host = BJRPHost(
            bind_ip=bind_ip,
            port=port,
            token=token,
            workspace_root=os.getcwd(),
            lite_mode=is_lite,
        )
        host.serve_forever(print_banner=True)
        return 0

    # 2. Remote cloud client mode (`cloud` / `lite cloud`)
    tunnel: Optional[SshTunnel] = None
    cloud_env: dict[str, str] = {}
    if sub_args and sub_args[0] == "cloud":
        target, token, direct = _parse_cloud_flags(sub_args[1:])
        if not target:
            cloud_env["BLOODY_JUPYTER_CLOUD_MODAL"] = "1"
        else:
            host_or_ssh, port, is_ssh = parse_target(target, BJRP_DEFAULT_PORT)
            save_host_entry(target, token=token or "", direct=direct)
            if is_ssh and not direct:
                tunnel = SshTunnel(host_or_ssh, remote_port=port)
                local_host, local_port = tunnel.start()
                cloud_env["BLOODY_JUPYTER_REMOTE_HOST"] = local_host
                cloud_env["BLOODY_JUPYTER_REMOTE_PORT"] = str(local_port)
                cloud_env["BLOODY_JUPYTER_REMOTE_TARGET"] = target
            else:
                if direct:
                    sys.stderr.write(
                        "WARNING: --direct sends UNENCRYPTED TCP traffic (including tokens, code, and outputs).\n"
                        "         Use SSH tunneling (omit --direct with user@host) for remote connections.\n"
                    )
                cloud_env["BLOODY_JUPYTER_REMOTE_HOST"] = host_or_ssh
                cloud_env["BLOODY_JUPYTER_REMOTE_PORT"] = str(port)
                cloud_env["BLOODY_JUPYTER_REMOTE_TARGET"] = target
            if token:
                cloud_env["BLOODY_JUPYTER_REMOTE_TOKEN"] = token
        args = ["jupyter"]
    elif is_lite:
        args = ["jupyter", *args[2:]]

    binary_path = locate_binary(lite=is_lite)
    os_name = platform.system()
    arch = platform.machine()

    if not binary_path.is_file():
        label = "bloody-lite" if is_lite else "bloody"
        sys.stderr.write(
            f"bloody-jupyter: bundled native `{label}` binary not found.\n"
            f"  Expected: {binary_path}\n"
            f"  Host:     {os_name} ({arch})\n"
            f"  Python:   {sys.version.split()[0]}\n\n"
            "If you installed from a source checkout, build and stage the binary with:\n"
            "  python scripts/build_wheel.py\n"
            "Or install a prebuilt platform wheel from PyPI:\n"
            "  pip install --upgrade --only-binary=:all: bloody-jupyter\n"
        )
        if tunnel is not None:
            tunnel.stop()
        return 1

    _ensure_executable(binary_path)
    _check_linux_glibc_compat()

    env = os.environ.copy()
    env.update(cloud_env)
    env.setdefault("BLOODY_JUPYTER_CWD", os.getcwd())
    env.setdefault("BLOODY_JUPYTER_PYTHON", sys.executable)
    env.setdefault("BLOODY_JUPYTER_VERSION", VERSION)

    # Ensure bundled libwgpu_native.so (if present alongside the binary) is discoverable on Linux.
    if sys.platform.startswith("linux") and (binary_path.parent / "libwgpu_native.so").is_file():
        bin_dir_str = str(binary_path.parent)
        existing_ld = env.get("LD_LIBRARY_PATH", "")
        env["LD_LIBRARY_PATH"] = f"{bin_dir_str}:{existing_ld}" if existing_ld else bin_dir_str

    # Trim Edge WebView2 Chromium overhead on Windows while keeping full HTML/JS plot support.
    if platform.system().lower() == "windows" and not is_lite:
        env.setdefault(
            "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
            " ".join([
                "--js-flags=--max-old-space-size=64",
                "--renderer-process-limit=1",
                "--process-per-site",
                "--disable-extensions",
                "--disable-background-networking",
                "--disable-sync",
                "--disable-component-update",
                "--disable-breakpad",
                "--disable-crash-reporter",
                "--disable-domain-reliability",
                "--disable-client-side-phishing-detection",
                "--disable-speech-api",
                "--mute-audio",
                "--metrics-recording-only",
                "--no-default-browser-check",
                "--no-first-run",
                "--disable-features=msSmartScreenProtection,msImplicitSignin,msWebOOUI,msPdfOOUI,Translate,MediaRouter,OptimizationHints,AutofillServerCommunication,BackForwardCache,Prerender2,InterestFeedContentSuggestions",
            ]),
        )
    ui_dir = Path(__file__).resolve().parent / "ui"
    if ui_dir.is_dir():
        env.setdefault("BLOODY_JUPYTER_UI_DIR", str(ui_dir))
        ico = ui_dir / "bloody-jupyter.ico"
        if ico.is_file():
            env.setdefault("BLOODY_JUPYTER_ICON_PATH", str(ico))

    # If the user passed a file argument (`bloody jupyter path/to/file.ipynb`), expose it to the bridge.
    for arg in args:
        if arg == "jupyter" or arg.startswith("-"):
            continue
        candidate = Path(arg)
        if candidate.exists() or arg.lower().endswith((".ipynb", ".py", ".sql")):
            env["BLOODY_JUPYTER_OPEN_FILE"] = str(candidate.resolve())
            break

    try:
        # On POSIX without an active SSH tunnel to clean up, replace the Python
        # launcher process directly with the native binary (saves ~17 MB RAM).
        if os.name == "posix" and tunnel is None:
            os.execve(str(binary_path), [str(binary_path), *args], env)
        return subprocess.call([str(binary_path), *args], env=env)
    except OSError as exc:
        sys.stderr.write(
            "bloody-jupyter: failed to execute bundled native binary.\n"
            f"  Binary: {binary_path}\n"
            f"  Host:   {os_name} ({arch})\n"
            f"  Error:  {exc}\n\n"
            "This binary may not match your OS/architecture or a shared library\n"
            "(such as libzmq or WebKitGTK on Linux) may be missing.\n"
            "See README.md for platform runtime requirements.\n"
        )
        return 126
    finally:
        if tunnel is not None:
            tunnel.stop()


if __name__ == "__main__":
    raise SystemExit(main())
