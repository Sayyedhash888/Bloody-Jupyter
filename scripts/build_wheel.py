#!/usr/bin/env python3
"""Build a platform-tagged native wheel for bloody-jupyter.

On Windows, fetches REAL upstream native dependencies (no stub fallbacks):
  1. Official prebuilt Windows x64 `libzmq` (`zeromq` conda-forge win-64 archive)
     -> `native/win-x64/zmq.lib` + `python/bloody_jupyter/bin/libzmq*.dll`
  2. Official `Microsoft.Web.WebView2` NuGet package (headers + WebView2Loader.dll)
     and upstream `webview/webview` v0.12.0 header
     -> compiles `native/win-x64/webview_shim.cpp` into `native/win-x64/webview.lib`
     -> stages `WebView2Loader.dll` into `python/bloody_jupyter/bin/`
"""

from __future__ import annotations

import json
import os
import platform
import shutil
import stat
import subprocess
import sys
import tarfile
import urllib.request
import zipfile
from pathlib import Path
from typing import List, Optional

ROOT = Path(__file__).resolve().parent.parent
BIN_DIR = ROOT / "python" / "bloody_jupyter" / "bin"
DIST_DIR = ROOT / "dist"
WIN_NATIVE_DIR = ROOT / "native" / "win-x64"
UNIX_NATIVE_DIR = ROOT / "native" / "unix"

WEBVIEW_HEADER_URL = "https://raw.githubusercontent.com/webview/webview/0.12.0/core/include/webview/webview.h"
WEBVIEW2_NUGET_INDEX_URL = "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/index.json"
CONDA_FORGE_ZMQ_URL = "https://conda.anaconda.org/conda-forge/win-64/zeromq-4.3.4-h0e60522_1.tar.bz2"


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


def download_file(url: str, dest: Path) -> Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.is_file() and dest.stat().st_size > 0:
        return dest
    print(f"Downloading {url} -> {dest}", flush=True)
    req = urllib.request.Request(url, headers={"User-Agent": "bloody-jupyter-build/0.2"})
    with urllib.request.urlopen(req, timeout=60) as resp, dest.open("wb") as fh:
        shutil.copyfileobj(resp, fh)
    return dest


def _find_cxx_compiler() -> Optional[str]:
    for name in ("cl", "clang++", "g++"):
        found = shutil.which(name)
        if found:
            return found
    return None


def _find_archiver() -> Optional[str]:
    for name in ("lib", "llvm-ar", "ar"):
        found = shutil.which(name)
        if found:
            return found
    return None


def ensure_real_libzmq_windows() -> List[Path]:
    """Ensure real `native/win-x64/zmq.lib` and `libzmq*.dll` exist (never a stub)."""
    zmq_lib = WIN_NATIVE_DIR / "zmq.lib"
    existing_dlls = sorted(WIN_NATIVE_DIR.glob("libzmq*.dll"))
    if zmq_lib.is_file() and existing_dlls:
        return existing_dlls

    # Check common preinstalled locations (vcpkg / conda) before downloading.
    candidates: List[Path] = []
    for env_var in ("VCPKG_INSTALLATION_ROOT", "CONDA_PREFIX"):
        base = os.environ.get(env_var)
        if base:
            candidates.append(Path(base))
            candidates.append(Path(base) / "installed" / "x64-windows")

    for base in candidates:
        found_libs = list((base / "lib").glob("libzmq*.lib")) + list((base / "Library" / "lib").glob("libzmq*.lib"))
        found_dlls = list((base / "bin").glob("libzmq*.dll")) + list((base / "Library" / "bin").glob("libzmq*.dll"))
        if found_libs and found_dlls:
            shutil.copy2(found_libs[0], zmq_lib)
            copied_dlls: List[Path] = []
            for dll in found_dlls:
                target = WIN_NATIVE_DIR / dll.name
                shutil.copy2(dll, target)
                copied_dlls.append(target)
            print(f"Using preinstalled libzmq from {base}", flush=True)
            return copied_dlls

    # Download official prebuilt Windows x64 zeromq archive from conda-forge.
    cache_dir = WIN_NATIVE_DIR / "zeromq"
    cache_dir.mkdir(parents=True, exist_ok=True)
    archive = download_file(CONDA_FORGE_ZMQ_URL, cache_dir / "zeromq-win64.tar.bz2")
    extract_dir = cache_dir / "extracted"
    if not extract_dir.exists():
        extract_dir.mkdir(parents=True, exist_ok=True)
        with tarfile.open(archive, "r:bz2") as tf:
            tf.extractall(extract_dir)

    libs = sorted((extract_dir / "Library" / "lib").glob("libzmq*.lib"))
    dlls = sorted((extract_dir / "Library" / "bin").glob("libzmq*.dll"))
    if not libs or not dlls:
        raise RuntimeError(f"Failed to find libzmq*.lib and libzmq*.dll inside {archive}")

    # Prefer dynamic import library (not static _s.lib) so bloody.exe loads libzmq*.dll.
    import_lib = next((p for p in libs if "-s-" not in p.name and "_s." not in p.name), libs[0])
    shutil.copy2(import_lib, zmq_lib)

    staged: List[Path] = []
    for dll in dlls:
        target = WIN_NATIVE_DIR / dll.name
        shutil.copy2(dll, target)
        staged.append(target)
    # Also copy any companion runtime DLLs (e.g., libsodium.dll) if bundled.
    for extra_dll in sorted((extract_dir / "Library" / "bin").glob("libsodium*.dll")):
        target = WIN_NATIVE_DIR / extra_dll.name
        shutil.copy2(extra_dll, target)
        staged.append(target)

    print(f"Extracted real ZeroMQ: {import_lib.name} -> {zmq_lib}", flush=True)
    return staged


def ensure_real_webview2_windows() -> List[Path]:
    """Download WebView2 NuGet + upstream webview.h and compile real `native/win-x64/webview.lib`."""
    webview_lib = WIN_NATIVE_DIR / "webview.lib"
    webview2_dir = WIN_NATIVE_DIR / "webview2"
    webview_hdr_dir = WIN_NATIVE_DIR / "webview"
    webview_hdr = webview_hdr_dir / "webview" / "webview.h"

    # 1. Fetch upstream webview/webview v0.12.0 header.
    download_file(WEBVIEW_HEADER_URL, webview_hdr)

    # 2. Fetch latest stable Microsoft.Web.WebView2 NuGet package (headers + loader DLL).
    loader_dll = webview2_dir / "build" / "native" / "x64" / "WebView2Loader.dll"
    loader_lib = webview2_dir / "build" / "native" / "x64" / "WebView2Loader.dll.lib"
    if not loader_dll.is_file():
        with urllib.request.urlopen(WEBVIEW2_NUGET_INDEX_URL, timeout=30) as resp:
            versions = json.load(resp)["versions"]
        stable = [v for v in versions if "-" not in v]
        latest = stable[-1]
        nupkg_url = f"https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/{latest}/microsoft.web.webview2.{latest}.nupkg"
        nupkg_path = webview2_dir / f"Microsoft.Web.WebView2.{latest}.nupkg"
        download_file(nupkg_url, nupkg_path)
        with zipfile.ZipFile(nupkg_path, "r") as zf:
            zf.extractall(webview2_dir)

    if not loader_dll.is_file():
        raise RuntimeError(f"WebView2Loader.dll not found under {webview2_dir}")

    # Copy WebView2Loader.dll.lib (if present) so lld-link resolves CreateCoreWebView2EnvironmentWithOptions.
    runtime_dlls: List[Path] = []
    staged_loader = WIN_NATIVE_DIR / "WebView2Loader.dll"
    shutil.copy2(loader_dll, staged_loader)
    runtime_dlls.append(staged_loader)
    if loader_lib.is_file():
        shutil.copy2(loader_lib, WIN_NATIVE_DIR / "WebView2Loader.dll.lib")

    # 3. Compile real webview_shim.cpp -> native/win-x64/webview.lib.
    if not webview_lib.is_file():
        cxx = _find_cxx_compiler()
        ar = _find_archiver()
        if not cxx or not ar:
            raise RuntimeError(
                "No C++ compiler/archiver found on PATH to compile webview_shim.cpp "
                "(expected MSVC cl + lib, or clang++/g++ + ar)."
            )
        src_cpp = WIN_NATIVE_DIR / "webview_shim.cpp"
        obj = WIN_NATIVE_DIR / "webview.obj"
        inc_wv = webview_hdr_dir
        inc_wv2 = webview2_dir / "build" / "native" / "include"

        cxx_name = Path(cxx).stem.lower()
        ar_name = Path(ar).stem.lower()

        if cxx_name == "cl":
            run(
                [
                    cxx,
                    "/nologo",
                    "/std:c++17",
                    "/O2",
                    "/EHsc",
                    "/DUNICODE",
                    "/D_UNICODE",
                    f"/I{inc_wv}",
                    f"/I{inc_wv2}",
                    "/c",
                    str(src_cpp),
                    f"/Fo{obj}",
                ]
            )
        else:
            run(
                [
                    cxx,
                    "-std=c++17",
                    "-O2",
                    "-DUNICODE",
                    "-D_UNICODE",
                    "-DWEBVIEW_STATIC",
                    "-DWEBVIEW_EDGE",
                    f"-I{inc_wv}",
                    f"-I{inc_wv2}",
                    "-c",
                    str(src_cpp),
                    "-o",
                    str(obj),
                ]
            )

        if ar_name == "lib":
            args = [ar, "/nologo", f"/OUT:{webview_lib}", str(obj)]
            if loader_lib.is_file():
                args.append(str(loader_lib))
            run(args)
        else:
            run([ar, "rcs", str(webview_lib), str(obj)])

        if obj.exists():
            obj.unlink()

    return runtime_dlls


def prepare_unix_native_libs() -> None:
    """Download upstream webview.h v0.12.0 and compile real `native/unix/libwebview.a`."""
    UNIX_NATIVE_DIR.mkdir(parents=True, exist_ok=True)
    out_lib = UNIX_NATIVE_DIR / "libwebview.a"
    if out_lib.is_file():
        return

    webview_hdr_dir = UNIX_NATIVE_DIR / "webview"
    webview_hdr = webview_hdr_dir / "webview" / "webview.h"
    download_file(WEBVIEW_HEADER_URL, webview_hdr)

    cxx = _find_cxx_compiler()
    ar = _find_archiver()
    if not cxx or not ar:
        raise RuntimeError("No C++ compiler/archiver found on PATH (expected clang++/g++ + ar).")

    src_cpp = UNIX_NATIVE_DIR / "webview_shim.cpp"
    obj = UNIX_NATIVE_DIR / "webview.o"
    is_macos = platform.system().lower() == "darwin"

    cmd: List[str] = [cxx, "-std=c++17", "-O2", "-DWEBVIEW_STATIC", f"-I{webview_hdr_dir}"]
    if is_macos:
        cmd.extend(["-DWEBVIEW_COCOA", "-x", "objective-c++"])
    else:
        cmd.append("-DWEBVIEW_GTK")
        cflags = subprocess.check_output(
            ["pkg-config", "--cflags", "gtk+-3.0", "webkit2gtk-4.1"],
            text=True,
        ).split()
        cmd.extend(cflags)
    cmd.extend(["-c", str(src_cpp), "-o", str(obj)])
    run(cmd)
    run([ar, "rcs", str(out_lib), str(obj)])
    if obj.exists():
        obj.unlink()
    print(f"Built real Unix webview library: {out_lib}", flush=True)


def prepare_windows_native_libs() -> List[Path]:
    WIN_NATIVE_DIR.mkdir(parents=True, exist_ok=True)
    runtime_dlls: List[Path] = []
    runtime_dlls.extend(ensure_real_libzmq_windows())
    runtime_dlls.extend(ensure_real_webview2_windows())
    return runtime_dlls


def locate_built_binary(is_windows: bool) -> Path:
    exe_name = "bloody.exe" if is_windows else "bloody"
    candidates = [
        ROOT / exe_name,
        ROOT / ("bloody_jupyter.exe" if is_windows else "bloody_jupyter"),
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
    else:
        prepare_unix_native_libs()

    # 1. Compile and link the native Blood binaries in release mode.
    out_bin = ROOT / exe_name
    blood_bin = shutil.which("blood") or "blood"
    run([blood_bin, "build", "bloody_jupyter.main", "--release", "-o", str(out_bin)], env=build_env)

    lite_name = "bloody-lite.exe" if is_windows else "bloody-lite"
    lite_bin = ROOT / lite_name
    pkg_blood = ROOT / "package.blood"
    orig_pkg_blood = pkg_blood.read_text(encoding="utf-8") if is_windows and pkg_blood.is_file() else None
    try:
        if orig_pkg_blood is not None:
            patched = orig_pkg_blood.replace('product: "Bloody"', 'product: "Bloody Lite"').replace('description: "Bloody"', 'description: "Bloody Lite"')
            pkg_blood.write_text(patched, encoding="utf-8")
        run([blood_bin, "build", "bloody_jupyter.native_ui.main", "--release", "-o", str(lite_bin)], env=build_env)
    finally:
        if orig_pkg_blood is not None:
            pkg_blood.write_text(orig_pkg_blood, encoding="utf-8")

    # 2. Stage binaries and runtime DLLs into python/bloody_jupyter/bin/.
    BIN_DIR.mkdir(parents=True, exist_ok=True)
    built = locate_built_binary(is_windows)
    dest = BIN_DIR / exe_name
    shutil.copy2(built, dest)
    if not is_windows:
        mode = dest.stat().st_mode
        dest.chmod(mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH | 0o755)
    print(f"Staged binary: {dest} ({dest.stat().st_size} bytes)", flush=True)

    if lite_bin.is_file():
        lite_dest = BIN_DIR / lite_name
        shutil.copy2(lite_bin, lite_dest)
        if not is_windows:
            lmode = lite_dest.stat().st_mode
            lite_dest.chmod(lmode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH | 0o755)
        print(f"Staged lite:   {lite_dest} ({lite_dest.stat().st_size} bytes)", flush=True)

    for dll in runtime_dlls:
        dll_dest = BIN_DIR / dll.name
        if dll.resolve() != dll_dest.resolve():
            shutil.copy2(dll, dll_dest)
            print(f"Staged DLL:    {dll_dest} ({dll_dest.stat().st_size} bytes)", flush=True)

    # 2a. On Linux, bundle libwgpu_native.so alongside the native binaries so PyPI
    #     wheel installs work without a system-wide wgpu-native installation.
    if platform.system().lower() == "linux":
        wgpu_candidates = [
            Path(os.environ["WGPU_NATIVE_DIR"]) / "libwgpu_native.so"
            if os.environ.get("WGPU_NATIVE_DIR")
            else None,
            Path("/usr/local/lib/libwgpu_native.so"),
            Path("/usr/lib/x86_64-linux-gnu/libwgpu_native.so"),
            Path("/usr/lib/aarch64-linux-gnu/libwgpu_native.so"),
        ]
        for cand in wgpu_candidates:
            if cand is not None and cand.is_file():
                wgpu_dst = BIN_DIR / "libwgpu_native.so"
                shutil.copy2(cand, wgpu_dst)
                print(f"Staged SO:     {wgpu_dst} ({wgpu_dst.stat().st_size} bytes)", flush=True)
                break

    # 2b. Stage UI assets alongside the Python package so `bloody jupyter` finds them from any cwd.
    ui_src = ROOT / "ui"
    ui_dst = ROOT / "python" / "bloody_jupyter" / "ui"
    if ui_src.is_dir():
        if ui_dst.exists():
            shutil.rmtree(ui_dst)
        shutil.copytree(ui_src, ui_dst)
        ico_src = ROOT / "assets" / "bloody-jupyter.ico"
        if ico_src.is_file():
            shutil.copy2(ico_src, ui_dst / "bloody-jupyter.ico")
        print(f"Staged UI:     {ui_dst}", flush=True)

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
