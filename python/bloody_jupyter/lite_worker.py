"""Persistent local Python worker daemon for `bloody jupyter lite` (v0.3.3).

Communicates over:
  - Windows: Win32 Named Pipe (`\\\\.\\pipe\\bloody_lite_<pid>_<tab>`)
  - POSIX:   Unix domain socket (`/tmp/bloody_lite_<pid>_<tab>.sock`)

Preserves variables, imports, and DataFrames across cell executions, supports
`%%sql` / SQL cells via duckdb or sqlite3, Pro Data Wrangler (including
One-Hot and Scale 0-1), live variable inspection, Matplotlib PNG capture,
and clean interrupt without destroying session state.
"""

from __future__ import annotations

import ast
import contextlib
import ctypes
import gc
import io
import json
import math
import os
import re
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple


PIPE_BUFFER_SIZE = 1024 * 1024


def pipe_address(owner_pid: int, tab_id: int) -> str:
    """Return the platform IPC endpoint name for a Lite tab worker."""
    if os.name == "nt":
        return rf"\\.\pipe\bloody_lite_{owner_pid}_{tab_id}"
    return os.path.join(tempfile.gettempdir(), f"bloody_lite_{owner_pid}_{tab_id}.sock")


def _format_bytes(num_bytes: int) -> str:
    if num_bytes >= 1048576:
        return f"{num_bytes / 1048576:.2f} MB"
    if num_bytes >= 1024:
        return f"{num_bytes / 1024:.1f} KB"
    return f"{num_bytes} B"


def _fmt_value(v: Any) -> str:
    if hasattr(v, "shape") and hasattr(v, "columns") and hasattr(v, "head"):
        rows, cols = v.shape
        nulls = int(v.isna().sum().sum()) if hasattr(v, "isna") else 0
        hdr = f"[DataFrame] {rows:,} rows x {cols} cols | {nulls} nulls"
        dtypes = " | ".join(f"{c}:{str(v[c].dtype)}" for c in list(v.columns)[:8])
        body = v.head(12).to_string(max_cols=8, max_colwidth=18)
        return hdr + "\n" + dtypes + "\n" + ("-" * 64) + "\n" + body
    return repr(v)


def run_wrangler_on_df(
    df_obj: Any,
    var_name: str,
    filter_text: str = "",
    page: int = 0,
    flags: str = "",
) -> Dict[str, Any]:
    """Evaluate Pro Data Wrangler transforms on a live DataFrame object."""
    if not (hasattr(df_obj, "shape") and hasattr(df_obj, "columns") and hasattr(df_obj, "iloc")):
        return {
            "ok": False,
            "error": f"Not a DataFrame ({type(df_obj).__name__})",
            "code": "",
        }

    fparts = flags.split("|") if flags else []
    drop_na = fparts[0] == "1" if len(fparts) > 0 else False
    fill_na = fparts[1] == "1" if len(fparts) > 1 else False
    dedup = fparts[2] == "1" if len(fparts) > 2 else False
    do_exp = fparts[3] == "1" if len(fparts) > 3 else False
    trim_ws = fparts[4] == "1" if len(fparts) > 4 else False
    nulls_only = fparts[5] == "1" if len(fparts) > 5 else False
    sort_col = fparts[6] if len(fparts) > 6 else ""
    sort_asc = (fparts[7] == "1") if len(fparts) > 7 else True
    col_off = int(fparts[8]) if len(fparts) > 8 and fparts[8].isdigit() else 0
    one_hot = fparts[9] == "1" if len(fparts) > 9 else False
    scale_01 = fparts[10] == "1" if len(fparts) > 10 else False

    df = df_obj
    code_lines = [
        "# Reproducible Data Wrangler Pipeline (Bloody Jupyter v0.3.3)",
        f"df_w = {var_name}.copy()",
    ]

    if trim_ws:
        df = df.copy()
        for col in df.select_dtypes(include="object").columns:
            df[col] = df[col].apply(lambda x: x.strip() if isinstance(x, str) else x)
        code_lines.append('for c in df_w.select_dtypes(include="object").columns:')
        code_lines.append("    df_w[c] = df_w[c].str.strip()")

    if drop_na:
        df = df.dropna()
        code_lines.append("df_w = df_w.dropna()")

    if fill_na:
        df = df.copy()
        for col in df.select_dtypes(include="number").columns:
            df[col] = df[col].fillna(df[col].median())
        for col in df.select_dtypes(exclude="number").columns:
            m = df[col].mode()
            if len(m) > 0:
                df[col] = df[col].fillna(m.iloc[0])
        code_lines.append('for c in df_w.select_dtypes(include="number").columns:')
        code_lines.append("    df_w[c] = df_w[c].fillna(df_w[c].median())")
        code_lines.append('for c in df_w.select_dtypes(exclude="number").columns:')
        code_lines.append("    m = df_w[c].mode()")
        code_lines.append("    if len(m) > 0: df_w[c] = df_w[c].fillna(m.iloc[0])")

    if dedup:
        df = df.drop_duplicates()
        code_lines.append("df_w = df_w.drop_duplicates()")

    if nulls_only:
        df = df[df.isna().any(axis=1)]
        code_lines.append("df_w = df_w[df_w.isna().any(axis=1)]")

    if one_hot:
        import pandas as pd  # type: ignore

        cat_cols = [c for c in df.select_dtypes(include=["object", "category"]).columns if df[c].nunique(dropna=True) <= 20]
        if cat_cols:
            df = pd.get_dummies(df, columns=cat_cols, dummy_na=False)
            code_lines.append(f"df_w = pd.get_dummies(df_w, columns={cat_cols!r}, dummy_na=False)")

    if scale_01:
        df = df.copy()
        num_cols = list(df.select_dtypes(include="number").columns)
        for col in num_cols:
            lo = df[col].min()
            hi = df[col].max()
            if pd_not_na(lo) and pd_not_na(hi) and hi > lo:
                df[col] = (df[col] - lo) / (hi - lo)
        if num_cols:
            code_lines.append(f"for c in {num_cols!r}:")
            code_lines.append("    _lo, _hi = df_w[c].min(), df_w[c].max()")
            code_lines.append("    if _hi > _lo: df_w[c] = (df_w[c] - _lo) / (_hi - _lo)")

    flt = filter_text.strip()
    if flt:
        m_num = re.match(r"^([<>]=?|=)\s*(-?\d+(?:\.\d+)?)$", flt)
        if m_num:
            op, val = m_num.group(1), float(m_num.group(2))
            num_cols = df.select_dtypes(include="number").columns
            if len(num_cols) > 0:
                if op == ">":
                    df = df[(df[num_cols] > val).any(axis=1)]
                elif op == ">=":
                    df = df[(df[num_cols] >= val).any(axis=1)]
                elif op == "<":
                    df = df[(df[num_cols] < val).any(axis=1)]
                elif op == "<=":
                    df = df[(df[num_cols] <= val).any(axis=1)]
                else:
                    df = df[(df[num_cols] == val).any(axis=1)]
            code_lines.append(f"# Numeric filter: {flt}")
        else:
            fl = flt.lower()
            mask = df.astype(str).apply(lambda r: fl in " ".join(r.values).lower(), axis=1)
            df = df[mask]
            code_lines.append(
                f"df_w = df_w[df_w.astype(str).apply(lambda r: {flt!r}.lower() in ' '.join(r.values).lower(), axis=1)]"
            )

    if sort_col and sort_col in df.columns:
        df = df.sort_values(by=sort_col, ascending=sort_asc, na_position="last")
        code_lines.append(f"df_w = df_w.sort_values(by={sort_col!r}, ascending={sort_asc})")

    r, c = df.shape
    nulls = int(df.isna().sum().sum())
    null_pct = f"{(nulls / (r * c) * 100.0):.1f}" if r * c > 0 else "0.0"
    dupes = int(df.duplicated().sum()) if r > 0 else 0
    mem_mb = f"{(df.memory_usage(deep=True).sum() / (1024 * 1024)):.2f}"
    pages = max(1, math.ceil(r / 15))
    pg = max(0, min(int(page), pages - 1))
    col_off = max(0, min(col_off, max(0, c - 7)))

    note = ""
    cache_p = os.path.join(tempfile.gettempdir(), "bloody_wr_cache.csv")
    df.to_csv(cache_p, index=False)
    if do_exp:
        out_csv = "wrangled_export.csv"
        df.to_csv(out_csv, index=False)
        note = f"Saved {out_csv} ({r:,} rows)"
        code_lines.append('df_w.to_csv("wrangled_export.csv", index=False)')

    cols = list(df.columns)[col_off : col_off + 7]
    col_meta = [
        f"{str(df[col].dtype)} · {int(df[col].isna().sum())}n ({(df[col].isna().mean() * 100):.0f}%)"
        if r > 0
        else str(df[col].dtype)
        for col in cols
    ]
    stats: List[str] = []
    hists: List[List[int]] = []
    for col in cols:
        s = df[col].dropna()
        if len(s) == 0:
            stats.append("all null")
            hists.append([2] * 8)
        elif str(df[col].dtype).startswith(("int", "float", "uint", "bool")):
            s_num = s.astype(float)
            lo, hi = float(s_num.min()), float(s_num.max())
            stats.append(f"{lo:.3g}..{hi:.3g}")
            if hi <= lo:
                hists.append([2, 2, 2, 20, 2, 2, 2, 2])
            else:
                cnts = [0] * 8
                for val in s_num:
                    idx = int((float(val) - lo) / (hi - lo) * 7.999)
                    cnts[max(0, min(7, idx))] += 1
                mx = max(cnts) or 1
                hists.append([max(2, int(x / mx * 20)) for x in cnts])
        else:
            stats.append(f"{s.nunique()} uniq")
            vc = s.astype(str).value_counts().head(8).tolist()
            mx = max(vc) or 1
            vals = [max(2, int(x / mx * 20)) for x in vc]
            while len(vals) < 8:
                vals.append(2)
            hists.append(vals)

    slice_df = df.iloc[pg * 15 : (pg + 1) * 15]
    rows_out: List[List[str]] = []
    for _, row in slice_df.iterrows():
        vals = []
        for col in cols:
            v = row[col]
            s = "NaN" if v != v else str(v)
            vals.append(s[:14])
        rows_out.append(vals)

    sum_txt = df.describe(include="all").round(3).to_string(max_cols=7, max_colwidth=14)
    num_df = df.select_dtypes(include="number")
    if num_df.shape[1] >= 2:
        corr = num_df.corr()
        pairs = []
        nc = list(corr.columns)
        for i in range(len(nc)):
            for j in range(i + 1, len(nc)):
                val = corr.iloc[i, j]
                if val == val:
                    pairs.append((abs(val), val, nc[i], nc[j]))
        pairs.sort(reverse=True)
        clines = ["Top Correlated Column Pairs (Pearson r):", "-" * 50]
        for _, rv, a, b in pairs[:14]:
            clines.append(f"{a:<18} <-> {b:<18}  r = {rv:+.3f}")
        corr_txt = "\n".join(clines)
    else:
        corr_txt = "Need at least 2 numeric columns for correlation."

    code_txt = "\n".join(code_lines)
    return {
        "ok": True,
        "cache_path": cache_p,
        "rows_count": r,
        "cols_count": c,
        "nulls_count": nulls,
        "null_pct": null_pct,
        "dupes_count": dupes,
        "mem_mb": mem_mb,
        "page": pg,
        "total_pages": pages,
        "status_note": note,
        "columns": [str(col)[:16] for col in cols],
        "col_meta": col_meta,
        "col_stats": stats,
        "col_hists": hists,
        "rows": rows_out,
        "summary": sum_txt,
        "corr": corr_txt,
        "code": code_txt,
    }


def pd_not_na(v: Any) -> bool:
    try:
        return v == v and v is not None
    except Exception:
        return False


def format_wrangler_legacy_text(res: Dict[str, Any]) -> str:
    """Format Wrangler dict into the line-tagged text expected by `apply_wrangler_output`."""
    if not res.get("ok"):
        err = res.get("error", "Unknown wrangler error")
        return f"<<<META>>>0|0|0|0|1|{err}|0|0.0|0.0"
    lines = [
        f"<<<CACHE>>>{res['cache_path']}",
        f"<<<META>>>{res['rows_count']}|{res['cols_count']}|{res['nulls_count']}|{res['page']}|{res['total_pages']}|{res['status_note']}|{res['dupes_count']}|{res['mem_mb']}|{res['null_pct']}",
        "<<<COLS>>>" + "<<<SEP>>>".join(res["columns"]),
        "<<<CMETA>>>" + "<<<SEP>>>".join(res["col_meta"]),
        "<<<CSTAT>>>" + "<<<SEP>>>".join(res["col_stats"]),
        "<<<CHIST>>>" + "<<<SEP>>>".join(",".join(str(b) for b in h) for h in res["col_hists"]),
    ]
    for r in res["rows"]:
        lines.append("<<<ROW>>>" + "<<<SEP>>>".join(r))
    lines.append("<<<SUM>>>" + res["summary"].replace("\n", "<<<NL>>>"))
    lines.append("<<<CORR>>>" + res["corr"].replace("\n", "<<<NL>>>"))
    lines.append("<<<CODE>>>" + res["code"].replace("\n", "<<<NL>>>"))
    return "\n".join(lines)


class _CallbackWriter(io.TextIOBase):
    """Text stream wrapper that buffers output and forwards chunks to a callback."""

    def __init__(self, stream_name: str, callback: Callable[[str, str], None]) -> None:
        self._stream_name = stream_name
        self._callback = callback
        self._buf = io.StringIO()

    def write(self, s: str) -> int:
        if not s:
            return 0
        self._buf.write(s)
        try:
            self._callback(self._stream_name, s)
        except Exception:
            pass
        return len(s)

    def flush(self) -> None:
        self._buf.flush()

    def getvalue(self) -> str:
        return self._buf.getvalue()


def _trim_process_memory() -> None:
    """Release freed Python/NumPy/Pandas heap pages back to the OS on Linux."""
    if not sys.platform.startswith("linux"):
        return
    try:
        gc.collect()
        libc = ctypes.CDLL("libc.so.6")
        if hasattr(libc, "malloc_trim"):
            libc.malloc_trim(0)
    except Exception:
        pass


class PersistentSession:
    """Holds a persistent Python namespace per notebook tab."""

    def __init__(self, cwd: Optional[str] = None) -> None:
        self.ns: Dict[str, Any] = {"__name__": "__main__"}
        self.exec_count = 0
        self.cwd = cwd or os.getcwd()
        self.fig_seq = 0
        self._lock = threading.Lock()
        self._exec_state_lock = threading.Lock()
        self._exec_thread_id: Optional[int] = None
        self._mpl_plt = self._init_matplotlib()

    def interrupt(self) -> bool:
        """Raise KeyboardInterrupt inside the currently executing thread, if any."""
        with self._exec_state_lock:
            tid = self._exec_thread_id
        if tid is None:
            return False
        res = ctypes.pythonapi.PyThreadState_SetAsyncExc(
            ctypes.c_ulong(tid),
            ctypes.py_object(KeyboardInterrupt),
        )
        if res == 0:
            return False
        if res > 1:
            # Should never happen for a single thread id; clear the exception.
            ctypes.pythonapi.PyThreadState_SetAsyncExc(ctypes.c_ulong(tid), None)
            return False
        return True

    @staticmethod
    def _init_matplotlib() -> Any:
        os.environ.setdefault("MPLBACKEND", "Agg")
        try:
            import matplotlib  # type: ignore

            matplotlib.use("Agg", force=True)
            import matplotlib.pyplot as plt  # type: ignore

            plt.show = lambda *a, **k: None
            return plt
        except Exception:
            return None

    def _run_sql(self, query: str) -> str:
        import sqlite3

        try:
            import duckdb  # type: ignore

            con = duckdb.connect(":memory:")
            for k, v in list(self.ns.items()):
                if not k.startswith("_") and hasattr(v, "columns") and hasattr(v, "head"):
                    try:
                        con.register(k, v)
                    except Exception:
                        pass
            df = con.execute(query).fetchdf()
            self.ns["_last_sql_df"] = df
            return _fmt_value(df)
        except Exception:
            con = sqlite3.connect(":memory:")
            for k, v in list(self.ns.items()):
                if not k.startswith("_") and hasattr(v, "to_sql"):
                    try:
                        v.to_sql(k, con, index=False, if_exists="replace")
                    except Exception:
                        pass
            import pandas as pd  # type: ignore

            df = pd.read_sql_query(query, con)
            self.ns["_last_sql_df"] = df
            return _fmt_value(df)

    def _flush_figures(self) -> List[str]:
        png_paths: List[str] = []
        if self._mpl_plt is None:
            return png_paths
        for fn in list(self._mpl_plt.get_fignums()):
            self.fig_seq += 1
            fp = os.path.join(tempfile.gettempdir(), f"bloody_lite_fig_{os.getpid()}_{self.fig_seq}.png")
            try:
                self._mpl_plt.figure(fn).savefig(fp, dpi=110, bbox_inches="tight")
                png_paths.append(fp)
            except Exception:
                pass
            try:
                self._mpl_plt.close(fn)
            except Exception:
                pass
        return png_paths

    def execute(
        self,
        code: str,
        cell_type: str = "code",
        cwd: Optional[str] = None,
        on_stream: Optional[Callable[[str, str], None]] = None,
    ) -> Dict[str, Any]:
        t0 = time.perf_counter()
        with self._lock:
            stdout_buf: Optional[io.TextIOBase] = None
            stderr_buf: Optional[io.TextIOBase] = None
            err = ""
            res_txt = ""
            pngs: List[str] = []
            with self._exec_state_lock:
                self._exec_thread_id = threading.get_ident()
            try:
                if cwd and os.path.isdir(cwd):
                    self.cwd = os.path.abspath(cwd)
                    try:
                        os.chdir(self.cwd)
                    except OSError:
                        pass
                self.exec_count += 1
                if on_stream is not None:
                    stdout_buf = _CallbackWriter("stdout", on_stream)
                    stderr_buf = _CallbackWriter("stderr", on_stream)
                else:
                    stdout_buf = io.StringIO()
                    stderr_buf = stdout_buf

                stripped = code.strip()
                if cell_type == "sql" or stripped.startswith("%%sql"):
                    query = stripped
                    if query.startswith("%%sql"):
                        query = query[len("%%sql") :].strip()
                    try:
                        with contextlib.redirect_stdout(stdout_buf), contextlib.redirect_stderr(stderr_buf):
                            res_txt = self._run_sql(query)
                    except KeyboardInterrupt:
                        err = "KeyboardInterrupt: Execution interrupted (session state preserved)."
                    except Exception:
                        err = traceback.format_exc()
                else:
                    try:
                        tree = ast.parse(code, mode="exec")
                        with contextlib.redirect_stdout(stdout_buf), contextlib.redirect_stderr(stderr_buf):
                            if tree.body and isinstance(tree.body[-1], ast.Expr):
                                last = tree.body.pop()
                                if tree.body:
                                    exec(compile(tree, "<cell>", "exec"), self.ns)
                                val = eval(compile(ast.Expression(last.value), "<cell>", "eval"), self.ns)
                                if val is not None:
                                    res_txt = _fmt_value(val)
                            else:
                                exec(compile(tree, "<cell>", "exec"), self.ns)
                    except KeyboardInterrupt:
                        err = "KeyboardInterrupt: Execution interrupted (session state preserved)."
                    except Exception:
                        err = traceback.format_exc()
                    pngs = self._flush_figures()
            except KeyboardInterrupt:
                err = "KeyboardInterrupt: Execution interrupted (session state preserved)."
            finally:
                with self._exec_state_lock:
                    self._exec_thread_id = None
                _trim_process_memory()

            stdout = stdout_buf.getvalue() if stdout_buf is not None else ""
            captured_stderr = (
                stderr_buf.getvalue()
                if stderr_buf is not None and stderr_buf is not stdout_buf
                else ""
            )
            if err:
                stderr_out = (captured_stderr + ("\n" if captured_stderr else "") + err)
            else:
                stderr_out = captured_stderr
            duration_ms = int((time.perf_counter() - t0) * 1000)
            parts = [p for p in (stdout.strip(), res_txt.strip()) if p]
            for fp in pngs:
                parts.append(f"[Figure PNG: {fp}]")
            combined = stderr_out.strip() if err else "\n".join(parts)
            return {
                "ok": not bool(err),
                "is_error": bool(err),
                "interrupted": err.startswith("KeyboardInterrupt:"),
                "execution_count": self.exec_count,
                "duration_ms": duration_ms,
                "stdout": stdout,
                "stderr": stderr_out,
                "result": res_txt,
                "png_paths": pngs,
                "output": combined,
            }

    def inspect_vars(self) -> List[Dict[str, Any]]:
        out: List[Dict[str, Any]] = []
        for k, v in list(self.ns.items()):
            if k.startswith("_") or callable(v):
                continue
            tname = type(v).__name__
            if tname in ("module", "function", "type", "builtin_function_or_method"):
                continue
            sz = sys.getsizeof(v)
            if hasattr(v, "memory_usage"):
                try:
                    u = v.memory_usage(deep=True)
                    sz = int(u.sum() if hasattr(u, "sum") else u)
                except Exception:
                    pass
            elif hasattr(v, "nbytes"):
                try:
                    sz = int(v.nbytes)
                except Exception:
                    pass
            if hasattr(v, "shape") and isinstance(v.shape, tuple):
                shp = "x".join(str(d) for d in v.shape)
            elif hasattr(v, "__len__") and not isinstance(v, (str, bytes)):
                try:
                    shp = str(len(v))
                except Exception:
                    shp = "-"
            else:
                shp = "-"
            out.append(
                {
                    "name": k,
                    "type": tname,
                    "shape": shp,
                    "bytes": sz,
                    "size_human": _format_bytes(sz),
                }
            )
        out.sort(key=lambda r: (-r["bytes"], r["name"]))
        return out

    def format_vars_text(self) -> str:
        rows = self.inspect_vars()
        if not rows:
            return "No user variables."
        return "\n".join(f"{r['name']:<14} {r['type']:<10} {r['shape']:<8} {r['size_human']}" for r in rows[:25])

    def wrangle(self, expr: str, filter_text: str = "", page: int = 0, flags: str = "") -> Dict[str, Any]:
        with self._lock:
            target = expr.strip() or "df"
            try:
                obj = eval(target, self.ns)
            except Exception as exc:
                return {"ok": False, "error": f"{type(exc).__name__}: {exc}", "code": ""}
            return run_wrangler_on_df(obj, var_name=target, filter_text=filter_text, page=page, flags=flags)

    def reset(self) -> None:
        with self._lock:
            self.ns = {"__name__": "__main__"}
            self.exec_count = 0


def _handle_request(session: PersistentSession, req: Dict[str, Any]) -> Dict[str, Any]:
    op = req.get("op", "")
    if op == "ping":
        return {"ok": True, "pid": os.getpid(), "exec_count": session.exec_count}
    if op == "exec":
        return session.execute(req.get("code", ""), cell_type=req.get("cell_type", "code"), cwd=req.get("cwd"))
    if op == "vars":
        rows = session.inspect_vars()
        return {"ok": True, "vars": rows, "text": session.format_vars_text()}
    if op == "wrangle":
        res = session.wrangle(
            req.get("expr", "df"),
            filter_text=req.get("filter", ""),
            page=int(req.get("page", 0) or 0),
            flags=req.get("flags", ""),
        )
        res["legacy_text"] = format_wrangler_legacy_text(res)
        return res
    if op == "wrangle_v3":
        from .lite_wrangler_v3 import execute_wrangler_v3

        target = str(req.get("expr", req.get("var_name", "df"))).strip() or "df"
        try:
            obj = eval(target, session.ns)
        except Exception as exc:
            return {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
        return execute_wrangler_v3(
            obj,
            var_name=target,
            steps=req.get("steps", []),
            filter_text=req.get("filter", ""),
            page=int(req.get("page", 0) or 0),
            page_size=int(req.get("page_size", 50) or 50),
            col_offset=int(req.get("col_offset", 0) or 0),
            code_target=req.get("code_target", "pandas"),
            do_export=bool(req.get("do_export", False)),
            chart_cols=req.get("chart_cols"),
        )
    if op == "reset":
        session.reset()
        return {"ok": True}
    if op == "shutdown":
        return {"ok": True, "bye": True}
    return {"ok": False, "error": f"Unknown op: {op}"}


def _serve_win32_pipe(pipe_name: str, session: PersistentSession) -> int:
    k32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
    PIPE_ACCESS_DUPLEX = 0x00000003
    PIPE_TYPE_BYTE = 0x00000000
    PIPE_READMODE_BYTE = 0x00000000
    PIPE_WAIT = 0x00000000
    INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value

    while True:
        hpipe = k32.CreateNamedPipeW(
            pipe_name,
            PIPE_ACCESS_DUPLEX,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
            1,
            PIPE_BUFFER_SIZE,
            PIPE_BUFFER_SIZE,
            0,
            None,
        )
        if hpipe == INVALID_HANDLE_VALUE or not hpipe:
            time.sleep(0.05)
            continue
        try:
            connected = k32.ConnectNamedPipe(hpipe, None)
            if not connected and k32.GetLastError() != 535:  # ERROR_PIPE_CONNECTED
                continue
            chunks: List[bytes] = []
            buf = ctypes.create_string_buffer(65536)
            read_n = ctypes.c_ulong(0)
            while True:
                ok = k32.ReadFile(hpipe, buf, len(buf), ctypes.byref(read_n), None)
                if not ok or read_n.value == 0:
                    break
                data = buf.raw[: read_n.value]
                chunks.append(data)
                if b"\n" in data:
                    break
            raw = b"".join(chunks).split(b"\n", 1)[0].decode("utf-8", errors="replace").strip()
            if not raw:
                continue
            try:
                req = json.loads(raw)
            except Exception as exc:
                resp = {"ok": False, "error": f"Bad JSON: {exc}"}
            else:
                resp = _handle_request(session, req)
            payload = (json.dumps(resp) + "\n").encode("utf-8")
            written = ctypes.c_ulong(0)
            k32.WriteFile(hpipe, payload, len(payload), ctypes.byref(written), None)
            k32.FlushFileBuffers(hpipe)
            if resp.get("bye"):
                break
        finally:
            try:
                k32.DisconnectNamedPipe(hpipe)
            except Exception:
                pass
            k32.CloseHandle(hpipe)
    return 0


def _serve_unix_socket(sock_path: str, session: PersistentSession) -> int:
    try:
        os.unlink(sock_path)
    except OSError:
        pass
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(sock_path)
    srv.listen(4)
    try:
        while True:
            conn, _ = srv.accept()
            with conn:
                chunks: List[bytes] = []
                while True:
                    data = conn.recv(65536)
                    if not data:
                        break
                    chunks.append(data)
                    if b"\n" in data:
                        break
                raw = b"".join(chunks).split(b"\n", 1)[0].decode("utf-8", errors="replace").strip()
                if not raw:
                    continue
                req = json.loads(raw)
                resp = _handle_request(session, req)
                conn.sendall((json.dumps(resp) + "\n").encode("utf-8"))
                if resp.get("bye"):
                    break
    finally:
        srv.close()
        try:
            os.unlink(sock_path)
        except OSError:
            pass
    return 0


def send_pipe_request(addr: str, req: Dict[str, Any], timeout: float = 120.0) -> Dict[str, Any]:
    """Send a single JSON-line request to the persistent Lite worker pipe/socket."""
    payload = (json.dumps(req) + "\n").encode("utf-8")
    if os.name == "nt":
        deadline = time.monotonic() + timeout
        last_err: Optional[Exception] = None
        while time.monotonic() < deadline:
            try:
                with open(addr, "r+b", buffering=0) as fp:
                    fp.write(payload)
                    fp.flush()
                    line = fp.readline()
                    if not line:
                        raise IOError("Empty response from worker pipe")
                    return json.loads(line.decode("utf-8", errors="replace"))
            except OSError as exc:
                last_err = exc
                time.sleep(0.02)
        raise TimeoutError(f"Timed out connecting to worker pipe {addr}: {last_err}")

    deadline = time.monotonic() + timeout
    last_err = None
    while time.monotonic() < deadline:
        try:
            cli = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            cli.settimeout(timeout)
            cli.connect(addr)
            with cli:
                cli.sendall(payload)
                chunks: List[bytes] = []
                while True:
                    d = cli.recv(65536)
                    if not d:
                        break
                    chunks.append(d)
                    if b"\n" in d:
                        break
                return json.loads(b"".join(chunks).decode("utf-8", errors="replace"))
        except OSError as exc:
            last_err = exc
            time.sleep(0.02)
    raise TimeoutError(f"Timed out connecting to worker socket {addr}: {last_err}")


def ensure_worker_running(owner_pid: int, tab_id: int) -> str:
    """Ensure the persistent daemon for `(owner_pid, tab_id)` is listening."""
    addr = pipe_address(owner_pid, tab_id)
    try:
        resp = send_pipe_request(addr, {"op": "ping"}, timeout=0.25)
        if resp.get("ok"):
            return addr
    except Exception:
        pass

    py_exe = sys.executable
    kwargs: Dict[str, Any] = {
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
    }
    if os.name == "nt":
        pw = os.path.join(os.path.dirname(py_exe), "pythonw.exe")
        if os.path.isfile(pw):
            py_exe = pw
        kwargs["creationflags"] = 0x08000000 | 0x00000200  # CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
    else:
        kwargs["start_new_session"] = True

    subprocess.Popen(
        [py_exe, "-m", "bloody_jupyter.lite_worker", "--serve", "--pid", str(owner_pid), "--tab", str(tab_id)],
        **kwargs,
    )
    # Wait briefly for pipe/socket to come up
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        try:
            resp = send_pipe_request(addr, {"op": "ping"}, timeout=0.3)
            if resp.get("ok"):
                return addr
        except Exception:
            time.sleep(0.04)
    return addr


def interrupt_worker(pid: int) -> bool:
    """Send CTRL_BREAK_EVENT (Windows) or SIGINT (POSIX) to interrupt a cell without killing state."""
    try:
        if os.name == "nt":
            os.kill(pid, signal.CTRL_BREAK_EVENT)
        else:
            os.kill(pid, signal.SIGINT)
        return True
    except Exception:
        return False


def main(argv: Optional[List[str]] = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if "--serve" in args:
        owner_pid = os.getppid()
        tab_id = 0
        if "--pid" in args:
            owner_pid = int(args[args.index("--pid") + 1])
        if "--tab" in args:
            tab_id = int(args[args.index("--tab") + 1])
        addr = pipe_address(owner_pid, tab_id)
        session = PersistentSession()
        if os.name == "nt":
            return _serve_win32_pipe(addr, session)
        return _serve_unix_socket(addr, session)

    if "--send" in args:
        owner_pid = int(args[args.index("--pid") + 1]) if "--pid" in args else os.getppid()
        tab_id = int(args[args.index("--tab") + 1]) if "--tab" in args else 0
        raw_req = sys.stdin.read()
        req = json.loads(raw_req) if raw_req.strip() else {"op": "ping"}
        addr = ensure_worker_running(owner_pid, tab_id)
        resp = send_pipe_request(addr, req)
        sys.stdout.write(json.dumps(resp))
        sys.stdout.flush()
        return 0

    sys.stderr.write("Usage: python -m bloody_jupyter.lite_worker [--serve|--send] --pid <pid> --tab <tab>\n")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
