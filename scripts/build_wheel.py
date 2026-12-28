#!/usr/bin/env python3
"""Build a platform-tagged native wheel for bloody-jupyter.

On Windows, automatically prepares `native/win-x64/webview.lib` and
`native/win-x64/zmq.lib` (using real `libzmq*.dll` / `WebView2Loader.dll` when
available, or compiling the bundled C shims cleanly otherwise) and stages any
runtime DLLs alongside `bloody.exe` in `python/bloody_jupyter/bin/`.
"""

from __future__ import annotations

import os
import platform
import shutil
import site
import stat
import subprocess
import sys
from pathlib import Path
from typing import List, Optional

ROOT = Path(__file__).resolve().parent.parent
BIN_DIR = ROOT / "python" / "bloody_jupyter" / "bin"
DIST_DIR = ROOT / "dist"
WIN_NATIVE_DIR = ROOT / "native" / "win-x64"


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


def run(cmd: List[str], cwd: Path = ROOT, env: Optional[dict] = None) -> None:
    print(f"+ {' '.join(cmd)}", flush=True)
    subprocess.run(cmd, cwd=str(cwd), env=env, check=True)


def _find_c_compiler() -> Optional[str]:
    for name in ("clang", "gcc", "cl"):
        found = shutil.which(name)
        if found:
            return found
    return None


def _find_archiver() -> Optional[str]:
    for name in ("llvm-ar", "ar", "lib"):
        found = shutil.which(name)
        if found:
            return found
    return None


def _find_windows_libzmq_dll() -> Optional[Path]:
    """Search active Python site-packages and native/win-x64 for a real libzmq*.dll."""
    search_roots: List[Path] = [WIN_NATIVE_DIR]
    for sp in site.getsitepackages():
        sp_path = Path(sp)
        search_roots.append(sp_path / "pyzmq.libs")
        search_roots.append(sp_path / "zmq")
    for root in search_roots:
        if not root.is_dir():
            continue
        for match in sorted(root.glob("libzmq*.dll")):
            return match
    return None


def _build_static_lib(c_source: Path, out_lib: Path, cc: str, ar: str) -> None:
    """Compile a C source file into a static COFF .lib archive."""
    obj = out_lib.with_suffix(".obj")
    cc_name = Path(cc).stem.lower()
    ar_name = Path(ar).stem.lower()

    if cc_name == "cl":
        run([cc, "/nologo", "/O2", "/c", str(c_source), f"/Fo{obj}"])
    else:
        run([cc, "-O2", "-c", str(c_source), "-o", str(obj)])

    if out_lib.exists():
        out_lib.unlink()

    if ar_name == "lib":
        run([ar, "/nologo", f"/OUT:{out_lib}", str(obj)])
    else:
        run([ar, "rcs", str(out_lib), str(obj)])

    if obj.exists():
        obj.unlink()


def prepare_windows_native_libs() -> List[Path]:
    """Ensure native/win-x64 contains webview.lib and zmq.lib; return runtime DLLs to bundle."""
    WIN_NATIVE_DIR.mkdir(parents=True, exist_ok=True)
    runtime_dlls: List[Path] = []

    cc = _find_c_compiler()
    ar = _find_archiver()

    # 1. Resolve webview.lib
    webview_lib = WIN_NATIVE_DIR / "webview.lib"
    webview_shim = WIN_NATIVE_DIR / "webview_shim.c"
    if not webview_lib.is_file():
        if not cc or not ar:
            raise RuntimeError(
                "Missing native/win-x64/webview.lib and no C compiler/archiver found on PATH "
                "(expected clang/gcc + ar or MSVC cl/lib)."
            )
        print("Building native/win-x64/webview.lib from webview_shim.c ...", flush=True)
        _build_static_lib(webview_shim, webview_lib, cc, ar)

    loader_dll = WIN_NATIVE_DIR / "WebView2Loader.dll"
    if loader_dll.is_file():
        runtime_dlls.append(loader_dll)

    # 2. Resolve zmq.lib (+ libzmq*.dll if present)
    zmq_lib = WIN_NATIVE_DIR / "zmq.lib"
    zmq_dll = _find_windows_libzmq_dll()
    if zmq_dll is not None:
        print(f"Found real libzmq DLL: {zmq_dll}", flush=True)
        runtime_dlls.append(zmq_dll)

    if not zmq_lib.is_file():
        zmq_shim = WIN_NATIVE_DIR / "zmq_shim.c"
        if not cc or not ar:
            raise RuntimeError(
                "Missing native/win-x64/zmq.lib and no C compiler/archiver found on PATH."
            )
        print("Building native/win-x64/zmq.lib from zmq_shim.c ...", flush=True)
        _build_static_lib(zmq_shim, zmq_lib, cc, ar)

    return runtime_dlls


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
    runtime_dlls: List[Path] = []
    build_env = os.environ.copy()

    if is_windows:
        runtime_dlls = prepare_windows_native_libs()
        existing_lib = build_env.get("LIB", "")
        native_str = str(WIN_NATIVE_DIR)
        build_env["LIB"] = f"{native_str};{existing_lib}" if existing_lib else native_str

    # 1. Compile and link the native Blood binary in release mode.
    out_bin = ROOT / exe_name
    run(["blood", "build", "bloody_jupyter.main", "--release", "-o", str(out_bin)], env=build_env)

    # 2. Stage binary (and any runtime DLLs) into python/bloody_jupyter/bin/.
    BIN_DIR.mkdir(parents=True, exist_ok=True)
    built = locate_built_binary(is_windows)
    dest = BIN_DIR / exe_name
    shutil.copy2(built, dest)
    if not is_windows:
        mode = dest.stat().st_mode
        dest.chmod(mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH | 0o755)
    print(f"Staged binary: {dest} ({dest.stat().st_size} bytes)", flush=True)

    for dll in runtime_dlls:
        dll_dest = BIN_DIR / dll.name
        if dll.resolve() != dll_dest.resolve():
            shutil.copy2(dll, dll_dest)
            print(f"Staged DLL:    {dll_dest} ({dll_dest.stat().st_size} bytes)", flush=True)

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
