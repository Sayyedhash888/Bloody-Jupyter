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

    def start(self, cwd: Optional[str] = None) -> None:
        if self.kc is not None:
            return
        from jupyter_client import KernelManager

        self.km = KernelManager(kernel_name=self.kernel_name)
        start_kwargs: Dict[str, Any] = {}
        if cwd and Path(cwd).is_dir():
            start_kwargs["cwd"] = str(Path(cwd).resolve())
        self.km.start_kernel(**start_kwargs)
        self.kc = self.km.client()
        self.kc.start_channels()
        self.kc.wait_for_ready(timeout=20)
        self.started_at = time.monotonic()
        self._cwd = str(Path(cwd).resolve()) if (cwd and Path(cwd).is_dir()) else ""

    def execute_cell(self, code: str, timeout: float = 60.0, cwd: Optional[str] = None) -> Dict[str, Any]:
        """Execute Python code in the kernel and return collected IOPub outputs."""
        self.start(cwd=cwd)
        if cwd and Path(cwd).is_dir():
            resolved = str(Path(cwd).resolve())
            if getattr(self, "_cwd", "") != resolved:
                self._cwd = resolved
                self._sync_cwd(resolved)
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

    def _sync_cwd(self, target_dir: str) -> None:
        """Silently chdir the live kernel to match the active notebook's folder."""
        msg_id = self.kc.execute(f"import os; os.chdir({target_dir!r})", silent=True, store_history=False)
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            try:
                msg = self.kc.get_iopub_msg(timeout=0.3)
            except Exception:
                continue
            if msg.get("parent_header", {}).get("msg_id") == msg_id and msg.get("msg_type") == "status" and msg.get("content", {}).get("execution_state") == "idle":
                break

    def run_sql(self, query: str, cwd: Optional[str] = None) -> Dict[str, Any]:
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
        return self.execute_cell(wrapper, cwd=cwd)

    def _eval_json(self, code: str, timeout: float = 15.0) -> Dict[str, Any]:
        """Run a silent snippet in the live kernel that prints a single JSON object."""
        self.start()
        msg_id = self.kc.execute(code, silent=False, store_history=False)
        deadline = time.monotonic() + timeout
        chunks: List[str] = []
        while time.monotonic() < deadline:
            try:
                msg = self.kc.get_iopub_msg(timeout=0.4)
            except Exception:
                continue
            if msg.get("parent_header", {}).get("msg_id") != msg_id:
                continue
            mtype = msg.get("msg_type")
            content = msg.get("content", {})
            if mtype == "stream" and content.get("name") == "stdout":
                chunks.append(content.get("text", ""))
            elif mtype == "status" and content.get("execution_state") == "idle":
                break
        raw = "".join(chunks).strip()
        if not raw:
            return {}
        last_line = raw.splitlines()[-1]
        return json.loads(last_line)

    def inspect_vars(self) -> Dict[str, Any]:
        """Inspect active user variables inside the live kernel, sorted by memory descending."""
        snippet = (
            "import json as _bj_json, sys as _bj_sys\n"
            "_bj_out = []\n"
            "for _k, _v in list(globals().items()):\n"
            "    if _k.startswith('_') or _k in ('In','Out','get_ipython','exit','quit','open','ip'): continue\n"
            "    _tname = type(_v).__name__\n"
            "    if callable(_v) or _tname in ('module','ZMQInteractiveShell','TerminalInteractiveShell','InteractiveShell'): continue\n"
            "    _mod = type(_v).__module__ or ''\n"
            "    _sz = _bj_sys.getsizeof(_v)\n"
            "    if hasattr(_v, 'memory_usage'):\n"
            "        try:\n"
            "            _u = _v.memory_usage(deep=True)\n"
            "            _sz = int(_u.sum() if hasattr(_u, 'sum') else _u)\n"
            "        except Exception: pass\n"
            "    elif hasattr(_v, 'estimated_size'):\n"
            "        try: _sz = int(_v.estimated_size())\n"
            "        except Exception: pass\n"
            "    elif hasattr(_v, 'nbytes'):\n"
            "        try: _sz = int(_v.nbytes)\n"
            "        except Exception: pass\n"
            "    _sh = ' x '.join(str(d) for d in _v.shape) if hasattr(_v, 'shape') and isinstance(_v.shape, tuple) else (str(len(_v)) if hasattr(_v, '__len__') else '-')\n"
            "    _hr = f'{_sz/(1024*1024):.2f} MB' if _sz >= 1048576 else (f'{_sz/1024:.1f} KB' if _sz >= 1024 else f'{_sz} B')\n"
            "    _wr = _mod.startswith(('pandas','polars')) and (hasattr(_v, 'columns') or hasattr(_v, 'name'))\n"
            "    _bj_out.append({'name': _k, 'type': type(_v).__name__, 'shape': _sh, 'bytes': _sz, 'size_human': _hr, 'wrangleable': bool(_wr)})\n"
            "_bj_out.sort(key=lambda r: (-r['bytes'], r['name']))\n"
            "print(_bj_json.dumps({'vars': _bj_out}))\n"
        )
        data = self._eval_json(snippet)
        return data if isinstance(data, dict) and "vars" in data else {"vars": []}

    def wrangler_page(self, var_name: str = "df", page: int = 0, page_size: int = 50, search: str = "", sort_col: str = "", sort_asc: bool = True, filter_col: str = "", include_summary: bool = False, nulls_only: bool = False) -> Dict[str, Any]:
        """Fetch a paginated PyCharm-style slice + full-dataset nulls/histograms from a live kernel DataFrame."""
        snippet = (
            "import json as _bj_json, math as _bj_math\n"
            f"_bj_name = {var_name!r}\n"
            f"_bj_page = {int(page)}\n"
            f"_bj_ps = {int(page_size)}\n"
            f"_bj_q = {search!r}\n"
            f"_bj_fc = {filter_col!r}\n"
            f"_bj_sc = {sort_col!r}\n"
            f"_bj_asc = {bool(sort_asc)!r}\n"
            f"_bj_sum = {bool(include_summary)!r}\n"
            f"_bj_nulls_only = {bool(nulls_only)!r}\n"
            "_bj_obj = globals().get(_bj_name)\n"
            "if _bj_obj is None:\n"
            "    for _k, _v in list(globals().items()):\n"
            "        if not _k.startswith('_') and hasattr(_v, 'columns') and hasattr(_v, 'head'):\n"
            "            _bj_name, _bj_obj = _k, _v\n"
            "            break\n"
            "if _bj_obj is None:\n"
            "    print(_bj_json.dumps({'error': f'Variable not found: {_bj_name}'}))\n"
            "else:\n"
            "    _bj_mod = type(_bj_obj).__module__ or ''\n"
            "    _bj_eng = 'polars' if _bj_mod.startswith('polars') else 'pandas'\n"
            "    _bj_df = _bj_obj\n"
            "    if _bj_eng == 'pandas':\n"
            "        if _bj_nulls_only:\n"
            "            if _bj_fc and _bj_fc in _bj_df.columns:\n"
            "                _bj_df = _bj_df[_bj_df[_bj_fc].isna()]\n"
            "            else:\n"
            "                _bj_df = _bj_df[_bj_df.isna().any(axis=1)]\n"
            "        if _bj_q:\n"
            "            if _bj_fc and _bj_fc in _bj_df.columns:\n"
            "                _bj_df = _bj_df[_bj_df[_bj_fc].astype(str).str.contains(_bj_q, case=False, na=False)]\n"
            "            else:\n"
            "                _mask = _bj_df.astype(str).apply(lambda col: col.str.contains(_bj_q, case=False, na=False)).any(axis=1)\n"
            "                _bj_df = _bj_df[_mask]\n"
            "        if _bj_sc and _bj_sc in _bj_df.columns:\n"
            "            _bj_df = _bj_df.sort_values(by=_bj_sc, ascending=_bj_asc, na_position='last')\n"
            "        _bj_total = int(len(_bj_df))\n"
            "        _bj_cols = [str(c) for c in _bj_df.columns]\n"
            "        _bj_start = max(0, _bj_page * _bj_ps)\n"
            "        _bj_slice = _bj_df.iloc[_bj_start:_bj_start + _bj_ps]\n"
            "        _bj_rows = [{str(k): (None if (isinstance(v, float) and _bj_math.isnan(v)) else (v.item() if hasattr(v, 'item') else (str(v) if not isinstance(v, (int, float, bool, str, type(None))) else v))) for k, v in r.items()} for r in _bj_slice.to_dict(orient='records')]\n"
            "        _bj_cache = globals().setdefault('_bj_hist_cache', {})\n"
            "        _bj_ckey = (_bj_name, _bj_q, _bj_fc, _bj_total, _bj_sum, _bj_nulls_only)\n"
            "        _bj_profiles = _bj_cache.get(_bj_ckey)\n"
            "        if _bj_profiles is None:\n"
            "            _bj_sample = _bj_df.head(500)\n"
            "            _bj_profiles = []\n"
            "            for _c in _bj_cols:\n"
            "                _s = _bj_sample[_c]\n"
            "                _nulls = int(_bj_df[_c].isna().sum())\n"
            "                _dt = str(_s.dtype)\n"
            "                _stats = None\n"
            "                if _s.dtype.kind in 'iuf':\n"
            "                    _vals = [float(x) for x in _s.dropna().tolist() if _bj_math.isfinite(float(x))]\n"
            "                    if _vals:\n"
            "                        _lo, _hi = min(_vals), max(_vals)\n"
            "                        _bins = [0]*10\n"
            "                        if _hi == _lo: _bins[5] = len(_vals)\n"
            "                        else:\n"
            "                            for _x in _vals:\n"
            "                                _idx = min(9, max(0, int((_x - _lo)/(_hi - _lo)*10)))\n"
            "                                _bins[_idx] += 1\n"
            "                        _prof = {'kind':'numeric','bins':_bins,'min':round(_lo,3),'max':round(_hi,3)}\n"
            "                        if _bj_sum:\n"
            "                            _full = _bj_df[_c].dropna()\n"
            "                            _stats = {'min':round(float(_full.min()),2),'mean':round(float(_full.mean()),2),'median':round(float(_full.median()),2),'std':round(float(_full.std()),2) if len(_full)>1 else 0,'max':round(float(_full.max()),2)}\n"
            "                    else:\n"
            "                        _prof = {'kind':'numeric','bins':[0]*10}\n"
            "                else:\n"
            "                    _vc = _s.dropna().astype(str).value_counts().head(5)\n"
            "                    _prof = {'kind':'categorical','top':[{'value':str(k),'count':int(v)} for k,v in _vc.items()]}\n"
            "                _bj_profiles.append({'name':_c,'dtype':_dt,'nulls':_nulls,'profile':_prof,'stats':_stats})\n"
            "            _bj_cache[_bj_ckey] = _bj_profiles\n"
            "        print(_bj_json.dumps({'var_name':_bj_name,'engine':_bj_eng,'total_rows':_bj_total,'page':_bj_page,'page_size':_bj_ps,'columns':_bj_profiles,'rows':_bj_rows}))\n"
            "    else:\n"
            "        print(_bj_json.dumps({'error': 'Use pandas DataFrame for inline preview'}))\n"
        )
        return self._eval_json(snippet, timeout=20.0)

    def complete_code(self, code: str, cursor_pos: int, timeout: float = 5.0) -> Dict[str, Any]:
        """Request real kernel autocompletions via ipykernel `complete_request`."""
        self.start()
        msg_id = self.kc.complete(code, cursor_pos)
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                msg = self.kc.get_shell_msg(timeout=0.3)
            except Exception:
                continue
            if msg.get("parent_header", {}).get("msg_id") == msg_id:
                c = msg.get("content", {})
                return {
                    "matches": c.get("matches", []),
                    "cursor_start": c.get("cursor_start", cursor_pos),
                    "cursor_end": c.get("cursor_end", cursor_pos),
                }
        return {"matches": [], "cursor_start": cursor_pos, "cursor_end": cursor_pos}

    def list_kernels(self) -> Dict[str, Any]:
        """Return installed Jupyter kernelspecs."""
        from jupyter_client.kernelspec import find_kernel_specs

        specs = find_kernel_specs()
        items = [{"name": k, "path": v} for k, v in sorted(specs.items())]
        return {"active": self.kernel_name, "kernels": items}

    def switch_kernel(self, kernel_name: str) -> Dict[str, Any]:
        """Shutdown the active kernel and start a new one for `kernel_name`."""
        if not kernel_name:
            return {"status": "error", "error": "Missing kernel name"}
        self.shutdown()
        self.kernel_name = kernel_name
        self.execution_count = 0
        self.start(cwd=getattr(self, "_cwd", None) or None)
        return {"status": "ok", "kernel": kernel_name}

    def export_csv(self, var_name: str = "df", path: str = "", search: str = "", filter_col: str = "") -> Dict[str, Any]:
        """Export the (optionally filtered) DataFrame to CSV."""
        if not path:
            base = os.environ.get("BLOODY_JUPYTER_CWD") or os.getcwd()
            path = str(Path(base) / f"{var_name}_export.csv")
        snippet = (
            "import json as _bj_json\n"
            f"_bj_df = globals().get({var_name!r})\n"
            f"_bj_q = {search!r}\n"
            f"_bj_fc = {filter_col!r}\n"
            f"_bj_path = {path!r}\n"
            "if _bj_df is None:\n"
            "    print(_bj_json.dumps({'ok': False, 'error': 'Variable not found'}))\n"
            "else:\n"
            "    if _bj_q:\n"
            "        if _bj_fc and _bj_fc in _bj_df.columns:\n"
            "            _bj_df = _bj_df[_bj_df[_bj_fc].astype(str).str.contains(_bj_q, case=False, na=False)]\n"
            "        else:\n"
            "            _mask = _bj_df.astype(str).apply(lambda col: col.str.contains(_bj_q, case=False, na=False)).any(axis=1)\n"
            "            _bj_df = _bj_df[_mask]\n"
            "    _bj_df.to_csv(_bj_path, index=False)\n"
            "    print(_bj_json.dumps({'ok': True, 'path': _bj_path, 'rows': int(len(_bj_df))}))\n"
        )
        return self._eval_json(snippet, timeout=20.0)

    def clear_cache(self) -> Dict[str, Any]:
        """Release cached DataFrame histograms inside the live kernel and bridge to free RAM."""
        import gc

        res: Dict[str, Any] = {"ok": True}
        if self.kc is not None:
            res = self._eval_json(
                "import json as _bj_json, gc as _bj_gc\n"
                "globals().pop('_bj_hist_cache', None)\n"
                "_bj_gc.collect()\n"
                "print(_bj_json.dumps({'ok': True}))\n",
                timeout=5.0,
            )
        gc.collect()
        return res

    def trim_memory(self) -> Dict[str, Any]:
        """Force garbage collection in both the live kernel and the bridge process."""
        return self.clear_cache()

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


def load_notebook_dict(path: Path) -> Dict[str, Any]:
    """Parse an nbformat v4 .ipynb file into structured cells for the UI."""
    raw = json.loads(path.read_text(encoding="utf-8", errors="replace"))
    cells_out: List[Dict[str, Any]] = []
    for i, c in enumerate(raw.get("cells", [])):
        src = c.get("source", "")
        if isinstance(src, list):
            src_str = "".join(src)
        else:
            src_str = str(src)
        ctype = c.get("cell_type", "code")
        cells_out.append({
            "id": c.get("id") or f"cell-{i}",
            "cell_type": ctype,
            "source": src_str,
            "execution_count": c.get("execution_count"),
            "outputs": c.get("outputs", []) if isinstance(c.get("outputs"), list) else [],
            "metadata": c.get("metadata", {}) if isinstance(c.get("metadata"), dict) else {},
            "editing": ctype != "markdown",
            "duration_ms": None,
        })
    if not cells_out:
        cells_out.append({
            "id": "cell-0",
            "cell_type": "code",
            "source": "",
            "execution_count": None,
            "outputs": [],
            "metadata": {},
            "editing": True,
            "duration_ms": None,
        })
    return {
        "path": str(path),
        "title": path.name,
        "nbformat": raw.get("nbformat", 4),
        "nbformat_minor": raw.get("nbformat_minor", 5),
        "metadata": raw.get("metadata", {}),
        "cells": cells_out,
    }


def save_notebook_dict(path: Path, cells: List[Dict[str, Any]], metadata: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Write structured UI cells back to disk as valid nbformat v4 .ipynb JSON."""
    nb_cells: List[Dict[str, Any]] = []
    for c in cells:
        src = str(c.get("source", ""))
        lines = src.splitlines(keepends=True) if src else []
        ctype = c.get("cell_type", "code")
        rec: Dict[str, Any] = {
            "cell_type": ctype,
            "id": c.get("id") or "cell-0",
            "metadata": c.get("metadata", {}),
            "source": lines,
        }
        if ctype == "code" or ctype == "sql":
            rec["execution_count"] = c.get("execution_count") if isinstance(c.get("execution_count"), int) else None
            rec["outputs"] = c.get("outputs", [])
        nb_cells.append(rec)

    nb = {
        "cells": nb_cells,
        "metadata": metadata or {"kernelspec": {"name": "python3", "display_name": "Python 3", "language": "python"}},
        "nbformat": 4,
        "nbformat_minor": 5,
    }
    path.write_text(json.dumps(nb, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    return {"status": "saved", "path": str(path), "cell_count": len(nb_cells)}


def fetch_ai_models(provider: str, api_key: str = "", base_url: str = "") -> Dict[str, Any]:
    """Fetch live model IDs from OpenAI, OpenRouter, Gemini, Ollama, or custom endpoints."""
    import urllib.request

    if provider in ("openai", "openrouter", "gemini") and not api_key:
        return {"ok": False, "models": [], "error": "Enter API key to auto-fetch models."}

    urls = {
        "openai": "https://api.openai.com/v1/models",
        "openrouter": "https://openrouter.ai/api/v1/models",
        "gemini": "https://generativelanguage.googleapis.com/v1beta/openai/models",
        "ollama": "http://localhost:11434/api/tags",
    }
    if provider == "custom":
        base = (base_url or "").rstrip("/")
        if not base:
            return {"ok": False, "models": [], "error": "Enter Base URL for custom provider."}
        url = base if base.endswith("/models") else f"{base}/models"
    else:
        url = urls.get(provider, urls["openai"])

    headers = {"Accept": "application/json", "User-Agent": "bloody-jupyter/0.2.2"}
    if api_key and provider != "ollama":
        headers["Authorization"] = f"Bearer {api_key}"

    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        if provider == "ollama":
            models = [m.get("name", "") for m in data.get("models", []) if m.get("name")]
        else:
            models = [m.get("id", "") for m in data.get("data", []) if m.get("id")]
            # Clean leading "models/" prefix returned by Gemini OpenAI-compat endpoint if present.
            if provider == "gemini":
                models = [m.replace("models/", "", 1) if m.startswith("models/") else m for m in models]
        models = sorted(set(models))
        return {"ok": True, "models": models}
    except Exception as exc:
        return {"ok": False, "models": [], "error": str(exc)}


def call_byok_ai(provider: str, model: str, api_key: str, base_url: str, prompt: str, context: str = "") -> Dict[str, Any]:
    """Call a user-supplied OpenAI-compatible AI endpoint (BYOK, zero extra dependencies)."""
    import urllib.request

    if not api_key and provider != "ollama":
        return {"ok": False, "error": "Set your API key in Settings -> AI (BYOK) first."}

    endpoints = {
        "openai": "https://api.openai.com/v1/chat/completions",
        "openrouter": "https://openrouter.ai/api/v1/chat/completions",
        "gemini": "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
        "ollama": "http://localhost:11434/v1/chat/completions",
    }
    url = (base_url.strip() if base_url else "") or endpoints.get(provider, endpoints["openai"])
    user_msg = f"{prompt}\n\nActive cell code:\n```python\n{context}\n```" if context.strip() else prompt
    body = json.dumps({
        "model": model or "gpt-4o-mini",
        "messages": [
            {"role": "system", "content": "You are a concise data science coding assistant inside Bloody Jupyter. Return clean, explicit Python code when asked."},
            {"role": "user", "content": user_msg},
        ],
    }).encode("utf-8")

    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=45) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        text = data["choices"][0]["message"]["content"]
        return {"ok": True, "reply": text}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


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
                result = bridge.execute_cell(req.get("code", ""), cwd=req.get("cwd"))
            elif method == "run_sql":
                result = bridge.run_sql(req.get("query", ""), cwd=req.get("cwd"))
            elif method == "inspect_vars":
                result = bridge.inspect_vars()
            elif method == "wrangler_page":
                result = bridge.wrangler_page(
                    var_name=req.get("var_name", "df"),
                    page=int(req.get("page", 0) or 0),
                    page_size=int(req.get("page_size", 50) or 50),
                    search=req.get("search", ""),
                    sort_col=req.get("sort_col", ""),
                    sort_asc=bool(req.get("sort_asc", True)),
                    filter_col=req.get("filter_col", ""),
                    include_summary=bool(req.get("include_summary", False)),
                    nulls_only=bool(req.get("nulls_only", False)),
                )
            elif method == "complete_code":
                result = bridge.complete_code(req.get("code", ""), int(req.get("cursor_pos", 0) or 0))
            elif method == "list_kernels":
                result = bridge.list_kernels()
            elif method == "switch_kernel":
                result = bridge.switch_kernel(req.get("kernel_name", ""))
            elif method == "export_csv":
                result = bridge.export_csv(
                    var_name=req.get("var_name", "df"),
                    path=req.get("path", ""),
                    search=req.get("search", ""),
                    filter_col=req.get("filter_col", ""),
                )
            elif method == "ai_list_models":
                result = fetch_ai_models(
                    provider=req.get("provider", "openai"),
                    api_key=req.get("api_key", ""),
                    base_url=req.get("base_url", ""),
                )
            elif method == "ai_chat":
                result = call_byok_ai(
                    provider=req.get("provider", "openai"),
                    model=req.get("model", ""),
                    api_key=req.get("api_key", ""),
                    base_url=req.get("base_url", ""),
                    prompt=req.get("prompt", ""),
                    context=req.get("context", ""),
                )
            elif method == "clear_cache":
                result = bridge.clear_cache()
            elif method == "trim_memory":
                result = bridge.trim_memory()
            elif method == "interrupt_kernel":
                bridge.interrupt()
                result = {"status": "ok"}
            elif method == "restart_kernel":
                bridge.restart()
                result = {"status": "ok"}
            elif method == "list_files":
                result = list_workspace_files(req.get("root"), req.get("subpath", ""))
            elif method == "load_notebook":
                p = Path(req.get("path", "") or os.environ.get("BLOODY_JUPYTER_OPEN_FILE", ""))
                result = load_notebook_dict(p)
            elif method == "save_notebook":
                p = Path(req.get("path", ""))
                result = save_notebook_dict(p, req.get("cells", []), req.get("metadata"))
            elif method == "open_file":
                p = Path(req.get("path", "") or os.environ.get("BLOODY_JUPYTER_OPEN_FILE", ""))
                if p.suffix.lower() == ".ipynb":
                    result = {"kind": "notebook", **load_notebook_dict(p)}
                else:
                    result = {"kind": "text", "path": str(p), "title": p.name, "content": p.read_text(encoding="utf-8", errors="replace")}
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
