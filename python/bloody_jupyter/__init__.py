"""Bloody Jupyter Python kernel companion helpers & IPython magics (v0.2)."""

from __future__ import annotations

import json
import sys
from typing import Any, Dict, List, Optional

from .wrangler import WRANGLER_MIME, apply_transform, build_wrangler_payload, generate_code_step

__version__ = "0.3.4"


def _estimate_bytes(obj: Any) -> int:
    """Return exact memory footprint in bytes for common data structures."""
    # pandas DataFrame / Series
    if hasattr(obj, "memory_usage"):
        try:
            usage = obj.memory_usage(deep=True)
            if hasattr(usage, "sum"):
                return int(usage.sum())
            return int(usage)
        except Exception:
            pass
    # polars DataFrame / Series
    if hasattr(obj, "estimated_size"):
        try:
            return int(obj.estimated_size())
        except Exception:
            pass
    # numpy ndarray
    if hasattr(obj, "nbytes"):
        try:
            return int(obj.nbytes)
        except Exception:
            pass
    return sys.getsizeof(obj)


def _format_shape(obj: Any) -> str:
    if hasattr(obj, "shape"):
        shape = getattr(obj, "shape")
        if isinstance(shape, tuple):
            return " x ".join(str(d) for d in shape)
        return str(shape)
    if hasattr(obj, "__len__"):
        try:
            return str(len(obj))
        except Exception:
            return "-"
    return "-"


def _is_wrangleable(obj: Any) -> bool:
    mod = type(obj).__module__ or ""
    if mod.startswith(("pandas", "polars")) and (hasattr(obj, "columns") or hasattr(obj, "name")):
        return True
    if mod.startswith("numpy") and hasattr(obj, "ndim") and getattr(obj, "ndim", 0) in (1, 2):
        return True
    return False


def format_bytes(num_bytes: int) -> str:
    if num_bytes >= 1024 * 1024:
        return f"{num_bytes / (1024 * 1024):.2f} MB"
    if num_bytes >= 1024:
        return f"{num_bytes / 1024:.2f} KB"
    return f"{num_bytes} B"


def inspect_vars(namespace: Optional[Dict[str, Any]] = None) -> List[Dict[str, Any]]:
    """Inspect active user variables sorted by exact memory usage descending."""
    if namespace is None:
        try:
            from IPython import get_ipython

            ip = get_ipython()
            namespace = ip.user_ns if ip is not None else {}
        except Exception:
            namespace = {}

    items: List[Dict[str, Any]] = []
    for name, val in namespace.items():
        if name.startswith("_"):
            continue
        if name in ("In", "Out", "get_ipython", "exit", "quit", "open"):
            continue
        if callable(val) or type(val).__name__ == "module":
            continue
        size_bytes = _estimate_bytes(val)
        items.append(
            {
                "name": name,
                "type": type(val).__name__,
                "shape": _format_shape(val),
                "bytes": size_bytes,
                "size_human": format_bytes(size_bytes),
                "wrangleable": _is_wrangleable(val),
            }
        )

    items.sort(key=lambda row: (-row["bytes"], row["name"]))
    return items


def _register_magics() -> None:
    try:
        from IPython.core.display import display
        from IPython.core.magic import line_magic, magics_class, Magics
    except Exception:
        return

    @magics_class
    class BloodyMagics(Magics):
        @line_magic
        def bloody_mem(self, _line: str = "") -> None:
            """Print a compact table of the top 10 memory-consuming user variables."""
            rows = inspect_vars(self.shell.user_ns)[:10]
            if not rows:
                print("No active user variables.")
                return
            header = f"{'Name':<20} {'Type':<16} {'Shape':<14} {'Memory':>10}"
            print(header)
            print("-" * len(header))
            for r in rows:
                print(f"{r['name']:<20} {r['type']:<16} {r['shape']:<14} {r['size_human']:>10}")

        @line_magic
        def bloody_wrangle(self, line: str) -> None:
            """Render the interactive Data Wrangler card for <var_name>."""
            var_name = line.strip()
            if not var_name:
                print("Usage: %bloody_wrangle <var_name>")
                return
            if var_name not in self.shell.user_ns:
                print(f"Variable not found: {var_name}")
                return
            payload = build_wrangler_payload(self.shell.user_ns[var_name], var_name=var_name)
            display({WRANGLER_MIME: payload, "text/plain": json.dumps({"var_name": var_name, "rows": payload["total_rows"]})}, raw=True)

    try:
        from IPython import get_ipython

        ip = get_ipython()
        if ip is not None:
            ip.register_magics(BloodyMagics)
    except Exception:
        pass


_register_magics()

__all__ = [
    "WRANGLER_MIME",
    "apply_transform",
    "build_wrangler_payload",
    "format_bytes",
    "generate_code_step",
    "inspect_vars",
]
