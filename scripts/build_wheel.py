#!/usr/bin/env python3
"""Build a platform-tagged native wheel for bloody-jupyter.

Compiles the Blood binary in release mode, stages it into
`python/bloody_jupyter/bin/`, builds a wheel with `python -m build --wheel`,
and retags the wheel with the exact host platform tag via `wheel tags --remove`.
"""

from __future__ import annotations

import os
import platform
import shutil
import stat
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BIN_DIR = ROOT / "python" / "bloody_jupyter" / "bin"
DIST_DIR = ROOT / "dist"


def detect_platform_tag() -> str:
    """Return the exact PEP 425 platform tag for the current runner."""
    override = os.environ.get("BLOODY_WHEEL_PLATFORM_TAG")
    if override:
        return override

    sys_name = platform.system().lower()
    machine = platform.machine().lower()

    if sys_name == "windows":
        if machine in ("amd64", "x86_64"):
            return "win_amd64"
        if machine in ("arm64", "aarch64"):
            return "win_arm64"
        return "win32"

    if sys_name == "linux":
        if machine in ("aarch64", "arm64"):
            return "manylinux_2_28_aarch64"
        return "manylinux_2_28_x86_64"

    if sys_name == "darwin":
        if machine in ("arm64", "aarch64"):
            return "macosx_15_0_arm64"
        return "macosx_13_0_x86_64"

    raise RuntimeError(f"Unsupported host platform: {sys_name}/{machine}")


def run(cmd: list[str], cwd: Path = ROOT) -> None:
    print(f"+ {' '.join(cmd)}", flush=True)
    subprocess.run(cmd, cwd=str(cwd), check=True)


def locate_built_binary(is_windows: bool) -> Path:
    exe_name = "bloody.exe" if is_windows else "bloody"
    candidates = [
        ROOT / exe_name,
        ROOT / "bloody_jupyter.exe" if is_windows else ROOT / "bloody_jupyter",
        ROOT / "target" / "release" / exe_name,
        ROOT / ".blood" / "bin" / exe_name,
    ]
    for path in candidates:
        if path.is_file():
            return path
    raise FileNotFoundError(
        f"Could not locate compiled binary ({exe_name}). Checked: "
        + ", ".join(str(c) for c in candidates)
    )


def main() -> int:
    is_windows = platform.system().lower() == "windows"
    exe_name = "bloody.exe" if is_windows else "bloody"

    # 1. Compile the native Blood binary in release mode.
    out_bin = ROOT / exe_name
    run(["blood", "build", "bloody_jupyter.main", "--opt", "-o", str(out_bin)])

    # 2. Stage binary into python/bloody_jupyter/bin/.
    BIN_DIR.mkdir(parents=True, exist_ok=True)
    built = locate_built_binary(is_windows)
    dest = BIN_DIR / exe_name
    shutil.copy2(built, dest)
    if not is_windows:
        mode = dest.stat().st_mode
        dest.chmod(mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH | 0o755)
    print(f"Staged binary: {dest} ({dest.stat().st_size} bytes)", flush=True)

    # 3. Clean previous wheels and build a fresh wheel into dist/.
    if DIST_DIR.exists():
        for old_whl in DIST_DIR.glob("*.whl"):
            old_whl.unlink()
    DIST_DIR.mkdir(parents=True, exist_ok=True)
    run([sys.executable, "-m", "build", "--wheel", "--outdir", str(DIST_DIR)])

    # 4. Retag wheel to the exact host platform so PyPI never serves the wrong OS binary.
    platform_tag = detect_platform_tag()
    wheels = sorted(DIST_DIR.glob("*.whl"))
    if not wheels:
        raise RuntimeError("Expected a built .whl file in dist/, found none.")

    for whl in wheels:
        run(
            [
                sys.executable,
                "-m",
                "wheel",
                "tags",
                "--remove",
                "--platform-tag",
                platform_tag,
                str(whl),
            ]
        )

    final_wheels = sorted(DIST_DIR.glob("*.whl"))
    print(f"Built platform-tagged wheel(s) for {platform_tag}:", flush=True)
    for whl in final_wheels:
        print(f"  - {whl}", flush=True)

    if platform.system().lower() == "linux":
        print(
            "Note: On Linux, system WebKitGTK (libwebkit2gtk-4.1-0) and ZeroMQ (libzmq5) "
            "are linked dynamically. See README.md for distro runtime package names.",
            flush=True,
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
