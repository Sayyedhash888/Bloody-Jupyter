"""CLI launcher for the bundled native Bloody Jupyter binary."""

from __future__ import annotations

import os
import platform
import stat
import subprocess
import sys
from pathlib import Path
from typing import List, Optional


def _binary_name() -> str:
    return "bloody.exe" if platform.system().lower() == "windows" else "bloody"


def locate_binary() -> Path:
    """Return the path to the bundled native `bloody` executable."""
    return Path(__file__).resolve().parent / "bin" / _binary_name()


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


def main(argv: Optional[List[str]] = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    binary_path = locate_binary()
    os_name = platform.system()
    arch = platform.machine()

    if not binary_path.is_file():
        sys.stderr.write(
            "bloody-jupyter: bundled native binary not found.\n"
            f"  Expected: {binary_path}\n"
            f"  Host:     {os_name} ({arch})\n"
            f"  Python:   {sys.version.split()[0]}\n\n"
            "If you installed from a source checkout, build and stage the binary with:\n"
            "  python scripts/build_wheel.py\n"
            "Or install a prebuilt platform wheel from PyPI:\n"
            "  pip install --upgrade --only-binary=:all: bloody-jupyter\n"
        )
        return 1

    _ensure_executable(binary_path)

    env = os.environ.copy()
    env.setdefault("BLOODY_JUPYTER_CWD", os.getcwd())
    env.setdefault("BLOODY_JUPYTER_PYTHON", sys.executable)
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


if __name__ == "__main__":
    raise SystemExit(main())
