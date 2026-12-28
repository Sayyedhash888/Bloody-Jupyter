"""Subprocess Jupyter execution bridge for Bloody Jupyter.

Provides a reliable `jupyter_client` / ZeroMQ fallback so cell execution,
SQL queries (via duckdb or sqlite3 over in-memory DataFrames), variable
inspection, file browsing, and notebook save/load never hang at `[*]`.
"""

from __future__ import annotations

import json
import os
import sys
import time
import traceback
from pathlib import Path
from typing import Any, Dict, List, Optional


class KernelBridge:
    """Manages a persistent `jupyter_client.KernelManager` session over ZMQ."""

    def __init__(self, kernel_name: str = "python3") -> None:
        self.kernel_name = kernel_name
        self.km: Any = None
        self.kc: Any = None
        self.execution_count: int = 0
        self.started_at: float = 0.0

    def start(self) -> None:
        if self.kc is not None:
            return
        from jupyter_client import KernelManager

        self.km = KernelManager(kernel_name=self.kernel_name)
        self.km.start_kernel()
        self.kc = self.km.client()
        self.kc.start_channels()
        self.kc.wait_for_ready(timeout=20)
        self.started_at = time.monotonic()

    def execute_cell(self, code: str, timeout: float = 60.0) -> Dict[str, Any]:
        """Execute Python code in the kernel and return collected IOPub outputs."""
        self.start()
        t0 = time.perf_counter()
        outputs: List[Dict[str, Any]] = []
        status = "ok"

        msg_id = self.kc.execute(code)
        deadline = time.monotonic() + timeout

        while time.monotonic() < deadline:
            try:
                msg = self.kc.get_iopub_msg(timeout=0.5)
            except Exception:
                continue

            if msg.get("parent_header", {}).get("msg_id") != msg_id:
                continue

            mtype = msg.get("msg_type")
            content = msg.get("content", {})

            if mtype == "stream":
                outputs.append(
                    {
                        "output_type": "stream",
                        "name": content.get("name", "stdout"),
                        "text": content.get("text", ""),
                    }
                )
            elif mtype in ("execute_result", "display_data"):
                outputs.append(
                    {
                        "output_type": mtype,
                        "data": content.get("data", {}),
                        "metadata": content.get("metadata", {}),
                        "execution_count": content.get("execution_count"),
                    }
                )
            elif mtype == "error":
                status = "error"
                outputs.append(
                    {
                        "output_type": "error",
                        "ename": content.get("ename", "Error"),
                        "evalue": content.get("evalue", ""),
                        "traceback": content.get("traceback", []),
                    }
                )
            elif mtype == "status" and content.get("execution_state") == "idle":
                break

        self.execution_count += 1
        duration_ms = int((time.perf_counter() - t0) * 1000)
        return {
            "status": status,
            "execution_count": self.execution_count,
            "duration_ms": duration_ms,
            "outputs": outputs,
        }

    def run_sql(self, query: str) -> Dict[str, Any]:
        """Run SQL inside the active kernel using duckdb or sqlite3 over in-memory DataFrames."""
        wrapper = (
            "def __bj_run_sql(query):\n"
            "    import html, sqlite3\n"
            "    ns = globals()\n"
            "    try:\n"
            "        import duckdb\n"
            "        con = duckdb.connect(':memory:')\n"
            "        for _k, _v in list(ns.items()):\n"
            "            if not _k.startswith('_') and hasattr(_v, 'columns') and hasattr(_v, 'head'):\n"
            "                try: con.register(_k, _v)\n"
            "                except Exception: pass\n"
            "        df = con.execute(query).fetchdf()\n"
            "        return df\n"
            "    except Exception:\n"
            "        con = sqlite3.connect(':memory:')\n"
            "        for _k, _v in list(ns.items()):\n"
            "            if not _k.startswith('_') and hasattr(_v, 'to_sql'):\n"
            "                try: _v.to_sql(_k, con, index=False, if_exists='replace')\n"
            "                except Exception: pass\n"
            "        import pandas as pd\n"
            "        return pd.read_sql_query(query, con)\n"
            f"__bj_run_sql({query!r})\n"
        )
        return self.execute_cell(wrapper)

    def interrupt(self) -> None:
        if self.km is not None:
            self.km.interrupt_kernel()

    def restart(self) -> None:
        if self.km is not None:
            self.km.restart_kernel(now=True)
            self.kc.wait_for_ready(timeout=20)
            self.execution_count = 0

    def shutdown(self) -> None:
        if self.kc is not None:
            try:
                self.kc.stop_channels()
            except Exception:
                pass
            self.kc = None
        if self.km is not None:
            try:
                self.km.shutdown_kernel(now=True)
            except Exception:
                pass
            self.km = None


def list_workspace_files(root: Optional[str] = None, subpath: str = "") -> Dict[str, Any]:
    """List workspace directories first, then files, supporting subfolder navigation."""
    base_str = root if (root and root != ".") else (os.environ.get("BLOODY_JUPYTER_CWD") or os.getcwd())
    base = Path(base_str).resolve()
    target = (base / subpath).resolve() if subpath else base
    if not target.is_dir():
        return {"root": str(base), "current": str(target), "subpath": "", "files": []}

    allowed = {".ipynb", ".py", ".csv", ".parquet", ".sql", ".md", ".json", ".txt"}
    dirs: List[Dict[str, Any]] = []
    files: List[Dict[str, Any]] = []

    for entry in target.iterdir():
        if entry.name.startswith(".") or entry.name == "__pycache__":
            continue
        try:
            rel = str(entry.relative_to(base)).replace("\\", "/")
        except ValueError:
            rel = entry.name
        if entry.is_dir():
            dirs.append({
                "name": entry.name,
                "path": str(entry),
                "rel": rel,
                "kind": "dir",
                "is_dir": True,
                "size": 0,
                "ext": "",
            })
        elif entry.suffix.lower() in allowed:
            files.append({
                "name": entry.name,
                "path": str(entry),
                "rel": rel,
                "kind": "file",
                "is_dir": False,
                "size": entry.stat().st_size,
                "ext": entry.suffix.lower(),
            })

    dirs.sort(key=lambda d: d["name"].lower())
    files.sort(key=lambda f: f["name"].lower())
    try:
        cur_sub = "" if target == base else str(target.relative_to(base)).replace("\\", "/")
    except ValueError:
        cur_sub = ""
    return {
        "root": str(base),
        "current": str(target),
        "subpath": cur_sub,
        "files": dirs + files,
    }


def handle_rpc_loop() -> int:
    """JSON-lines RPC loop used when Blood delegates execution to the Python bridge."""
    bridge = KernelBridge()
    for raw_line in sys.stdin:
        raw_line = raw_line.strip()
        if not raw_line:
            continue
        req: Dict[str, Any] = {}
        try:
            req = json.loads(raw_line)
            method = req.get("type", "")
            req_id = req.get("id")
            if method == "execute_cell":
                result = bridge.execute_cell(req.get("code", ""))
            elif method == "run_sql":
                result = bridge.run_sql(req.get("query", ""))
            elif method == "interrupt_kernel":
                bridge.interrupt()
                result = {"status": "ok"}
            elif method == "restart_kernel":
                bridge.restart()
                result = {"status": "ok"}
            elif method == "list_files":
                result = list_workspace_files(req.get("root"), req.get("subpath", ""))
            elif method == "open_file":
                p = Path(req.get("path", "") or os.environ.get("BLOODY_JUPYTER_OPEN_FILE", ""))
                result = {"path": str(p), "content": p.read_text(encoding="utf-8", errors="replace")}
            elif method == "shutdown":
                bridge.shutdown()
                sys.stdout.write(json.dumps({"id": req_id, "ok": True, "result": {"status": "bye"}}) + "\n")
                sys.stdout.flush()
                return 0
            else:
                result = {"status": "unsupported", "method": method}
            sys.stdout.write(json.dumps({"id": req_id, "ok": True, "result": result}) + "\n")
            sys.stdout.flush()
        except Exception as exc:
            sys.stdout.write(
                json.dumps(
                    {
                        "id": req.get("id"),
                        "ok": False,
                        "error": str(exc),
                        "traceback": traceback.format_exc(),
                    }
                )
                + "\n"
            )
            sys.stdout.flush()
    bridge.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(handle_rpc_loop())
