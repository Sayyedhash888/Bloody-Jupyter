"""Code-generating Data Wrangler helpers for Bloody Jupyter v0.2.

Supports Pandas DataFrames, Polars DataFrames, Series, and NumPy arrays with:
- Interactive quick transforms (non-destructive in-memory preview)
- Clean, explicit Python code generation for "Insert Code Cell"
- 10-bin numeric histograms and top-5 categorical frequency summaries
"""

from __future__ import annotations

import math
from typing import Any, Dict, List, Optional, Tuple


WRANGLER_MIME = "application/vnd.bloody.wrangler+json"


def _detect_engine(obj: Any) -> str:
    mod = type(obj).__module__ or ""
    if mod.startswith("polars"):
        return "polars"
    if mod.startswith("pandas"):
        return "pandas"
    if mod.startswith("numpy"):
        return "numpy"
    return "python"


def _is_numeric_values(values: List[Any]) -> bool:
    seen = 0
    for v in values:
        if v is None:
            continue
        if isinstance(v, bool):
            return False
        if isinstance(v, (int, float)):
            if isinstance(v, float) and math.isnan(v):
                continue
            seen += 1
        else:
            return False
    return seen > 0


def compute_numeric_histogram(values: List[Any], bins: int = 10) -> Dict[str, Any]:
    """Compute a lightweight fixed-bin histogram for numeric column values."""
    clean: List[float] = []
    for v in values:
        if v is None or isinstance(v, bool):
            continue
        try:
            f = float(v)
        except (TypeError, ValueError):
            continue
        if math.isfinite(f):
            clean.append(f)

    if not clean:
        return {"kind": "numeric", "bins": [0] * bins, "min": None, "max": None, "total": 0}

    lo = min(clean)
    hi = max(clean)
    counts = [0] * bins

    if hi == lo:
        counts[bins // 2] = len(clean)
    else:
        span = hi - lo
        for f in clean:
            idx = int((f - lo) / span * bins)
            if idx >= bins:
                idx = bins - 1
            if idx < 0:
                idx = 0
            counts[idx] += 1

    return {
        "kind": "numeric",
        "bins": counts,
        "min": round(lo, 4),
        "max": round(hi, 4),
        "total": len(clean),
    }


def compute_categorical_frequencies(values: List[Any], top_n: int = 5) -> Dict[str, Any]:
    """Compute top-N value frequency counts for categorical or string columns."""
    counts: Dict[str, int] = {}
    total = 0
    for v in values:
        if v is None:
            continue
        if isinstance(v, float) and math.isnan(v):
            continue
        key = str(v)
        counts[key] = counts.get(key, 0) + 1
        total += 1

    ranked = sorted(counts.items(), key=lambda item: (-item[1], item[0]))
    top = [{"value": k, "count": c} for k, c in ranked[:top_n]]
    return {
        "kind": "categorical",
        "top": top,
        "unique": len(counts),
        "total": total,
    }


def summarize_column(values: List[Any], name: str, dtype: str = "") -> Dict[str, Any]:
    """Return null count, dtype, and histogram/frequency sparkline metadata."""
    nulls = 0
    for v in values:
        if v is None or (isinstance(v, float) and math.isnan(v)):
            nulls += 1

    if _is_numeric_values(values):
        profile = compute_numeric_histogram(values, bins=10)
    else:
        profile = compute_categorical_frequencies(values, top_n=5)

    return {
        "name": name,
        "dtype": dtype or ("numeric" if profile["kind"] == "numeric" else "object"),
        "nulls": nulls,
        "profile": profile,
    }


def _to_records(obj: Any, max_rows: int = 200) -> Tuple[str, List[str], List[Dict[str, Any]], int]:
    """Convert supported tabular/array objects into (engine, columns, rows, total_rows)."""
    engine = _detect_engine(obj)

    if engine == "pandas":
        if hasattr(obj, "columns"):
            total = int(len(obj))
            head = obj.head(max_rows)
            cols = [str(c) for c in head.columns]
            rows = head.to_dict(orient="records")
            return engine, cols, rows, total
        # pandas Series
        name = str(getattr(obj, "name", None) or "value")
        total = int(len(obj))
        head = obj.head(max_rows)
        rows = [{name: v} for v in head.tolist()]
        return engine, [name], rows, total

    if engine == "polars":
        if hasattr(obj, "columns"):
            total = int(obj.height)
            head = obj.head(max_rows)
            cols = [str(c) for c in head.columns]
            rows = head.to_dicts()
            return engine, cols, rows, total
        name = str(getattr(obj, "name", None) or "value")
        total = int(len(obj))
        head = obj.head(max_rows)
        rows = [{name: v} for v in head.to_list()]
        return engine, [name], rows, total

    if engine == "numpy":
        arr = obj
        total = int(arr.shape[0]) if getattr(arr, "ndim", 0) >= 1 else 1
        if getattr(arr, "ndim", 0) == 2:
            cols = [f"col_{i}" for i in range(arr.shape[1])]
            rows = []
            for r in arr[:max_rows]:
                rows.append({cols[i]: r[i].item() if hasattr(r[i], "item") else r[i] for i in range(len(cols))})
            return engine, cols, rows, total
        flat = arr[:max_rows].tolist() if hasattr(arr, "tolist") else list(arr)
        if not isinstance(flat, list):
            flat = [flat]
        rows = [{"value": v} for v in flat]
        return engine, ["value"], rows, total

    if isinstance(obj, list) and obj and isinstance(obj[0], dict):
        cols = list(obj[0].keys())
        return "python", cols, list(obj[:max_rows]), len(obj)

    if isinstance(obj, dict):
        cols = [str(k) for k in obj.keys()]
        lengths = [len(v) for v in obj.values() if isinstance(v, (list, tuple))]
        total = max(lengths) if lengths else 0
        rows: List[Dict[str, Any]] = []
        for i in range(min(total, max_rows)):
            row: Dict[str, Any] = {}
            for k in cols:
                vals = obj[k]
                row[k] = vals[i] if isinstance(vals, (list, tuple)) and i < len(vals) else None
            rows.append(row)
        return "python", cols, rows, total

    raise TypeError(f"Unsupported object type for Data Wrangler: {type(obj).__name__}")


def _infer_dtype(values: List[Any]) -> str:
    for v in values:
        if v is None:
            continue
        if isinstance(v, bool):
            return "bool"
        if isinstance(v, int):
            return "int64"
        if isinstance(v, float):
            return "float64"
        return "str"
    return "unknown"


def _is_null(v: Any) -> bool:
    if v is None:
        return True
    if isinstance(v, float) and math.isnan(v):
        return True
    return False


def apply_transform(
    rows: List[Dict[str, Any]],
    action: str,
    column: Optional[str] = None,
    op: Optional[str] = None,
    value: Any = None,
    strategy: str = "mean",
    dtype: Optional[str] = None,
    ascending: bool = True,
) -> List[Dict[str, Any]]:
    """Apply a single non-destructive transform to preview rows in memory."""
    out = [dict(r) for r in rows]

    if action == "drop_nulls":
        if column:
            return [r for r in out if not _is_null(r.get(column))]
        return [r for r in out if not any(_is_null(v) for v in r.values())]

    if action == "fill_na":
        if not column:
            return out
        fill_val = value
        if strategy in ("mean", "median"):
            nums = []
            for r in out:
                v = r.get(column)
                if not _is_null(v) and isinstance(v, (int, float)) and not isinstance(v, bool):
                    nums.append(float(v))
            if nums:
                if strategy == "mean":
                    fill_val = sum(nums) / len(nums)
                else:
                    nums.sort()
                    mid = len(nums) // 2
                    fill_val = nums[mid] if len(nums) % 2 == 1 else (nums[mid - 1] + nums[mid]) / 2.0
            else:
                fill_val = 0
        for r in out:
            if _is_null(r.get(column)):
                r[column] = fill_val
        return out

    if action == "filter_rows":
        if not column or not op:
            return out
        filtered: List[Dict[str, Any]] = []
        for r in out:
            v = r.get(column)
            if _is_null(v):
                continue
            keep = False
            try:
                if op == "==":
                    keep = v == value or str(v) == str(value)
                elif op == "!=":
                    keep = v != value and str(v) != str(value)
                elif op == ">":
                    keep = float(v) > float(value)
                elif op == ">=":
                    keep = float(v) >= float(value)
                elif op == "<":
                    keep = float(v) < float(value)
                elif op == "<=":
                    keep = float(v) <= float(value)
                elif op == "contains":
                    keep = str(value) in str(v)
            except (TypeError, ValueError):
                keep = False
            if keep:
                filtered.append(r)
        return filtered

    if action == "cast_dtype":
        if not column or not dtype:
            return out
        for r in out:
            v = r.get(column)
            if _is_null(v):
                continue
            try:
                if dtype in ("int", "int64"):
                    r[column] = int(float(v))
                elif dtype in ("float", "float64"):
                    r[column] = float(v)
                elif dtype in ("str", "string"):
                    r[column] = str(v)
                elif dtype == "bool":
                    r[column] = str(v).lower() in ("true", "1", "yes")
            except (TypeError, ValueError):
                pass
        return out

    if action == "drop_duplicates":
        seen = set()
        deduped: List[Dict[str, Any]] = []
        for r in out:
            if column:
                key = r.get(column)
            else:
                key = tuple(sorted((k, repr(v)) for k, v in r.items()))
            if key not in seen:
                seen.add(key)
                deduped.append(r)
        return deduped

    if action == "sort":
        if not column:
            return out
        nulls = [r for r in out if _is_null(r.get(column))]
        present = [r for r in out if not _is_null(r.get(column))]
        present.sort(key=lambda r: r.get(column), reverse=not ascending)
        return present + nulls

    return out


def generate_code_step(
    var_name: str,
    engine: str,
    action: str,
    column: Optional[str] = None,
    op: Optional[str] = None,
    value: Any = None,
    strategy: str = "mean",
    dtype: Optional[str] = None,
    ascending: bool = True,
) -> str:
    """Generate clean, explicit Pandas or Polars Python code for one transform."""
    is_polars = engine == "polars"
    val_repr = repr(value)

    if action == "drop_nulls":
        if is_polars:
            if column:
                return f"{var_name} = {var_name}.drop_nulls(subset=[{column!r}])"
            return f"{var_name} = {var_name}.drop_nulls()"
        if column:
            return f"{var_name} = {var_name}.dropna(subset=[{column!r}])"
        return f"{var_name} = {var_name}.dropna()"

    if action == "fill_na":
        if not column:
            return f"# Select a column before filling nulls in {var_name}"
        if is_polars:
            if strategy == "mean":
                return (
                    f"{var_name} = {var_name}.with_columns(\n"
                    f"    pl.col({column!r}).fill_null(pl.col({column!r}).mean())\n"
                    f")"
                )
            if strategy == "median":
                return (
                    f"{var_name} = {var_name}.with_columns(\n"
                    f"    pl.col({column!r}).fill_null(pl.col({column!r}).median())\n"
                    f")"
                )
            return (
                f"{var_name} = {var_name}.with_columns(\n"
                f"    pl.col({column!r}).fill_null({val_repr})\n"
                f")"
            )
        if strategy == "mean":
            return f"{var_name}[{column!r}] = {var_name}[{column!r}].fillna({var_name}[{column!r}].mean())"
        if strategy == "median":
            return f"{var_name}[{column!r}] = {var_name}[{column!r}].fillna({var_name}[{column!r}].median())"
        return f"{var_name}[{column!r}] = {var_name}[{column!r}].fillna({val_repr})"

    if action == "filter_rows":
        if not column or not op:
            return f"# Select a column and operator to filter {var_name}"
        if is_polars:
            if op == "contains":
                return f"{var_name} = {var_name}.filter(pl.col({column!r}).cast(pl.Utf8).str.contains({val_repr}))"
            return f"{var_name} = {var_name}.filter(pl.col({column!r}) {op} {val_repr})"
        if op == "contains":
            return f"{var_name} = {var_name}[{var_name}[{column!r}].astype(str).str.contains({val_repr}, na=False)]"
        return f"{var_name} = {var_name}[{var_name}[{column!r}] {op} {val_repr}]"

    if action == "cast_dtype":
        if not column or not dtype:
            return f"# Select a column and target dtype for {var_name}"
        if is_polars:
            pl_map = {"int": "pl.Int64", "int64": "pl.Int64", "float": "pl.Float64", "float64": "pl.Float64", "str": "pl.Utf8", "bool": "pl.Boolean"}
            pl_type = pl_map.get(dtype, "pl.Utf8")
            return f"{var_name} = {var_name}.with_columns(pl.col({column!r}).cast({pl_type}))"
        return f"{var_name}[{column!r}] = {var_name}[{column!r}].astype({dtype!r})"

    if action == "drop_duplicates":
        if is_polars:
            if column:
                return f"{var_name} = {var_name}.unique(subset=[{column!r}], maintain_order=True)"
            return f"{var_name} = {var_name}.unique(maintain_order=True)"
        if column:
            return f"{var_name} = {var_name}.drop_duplicates(subset=[{column!r}])"
        return f"{var_name} = {var_name}.drop_duplicates()"

    if action == "sort":
        if not column:
            return f"# Select a column to sort {var_name}"
        if is_polars:
            desc = "False" if ascending else "True"
            return f"{var_name} = {var_name}.sort({column!r}, descending={desc})"
        return f"{var_name} = {var_name}.sort_values(by={column!r}, ascending={ascending})"

    return f"# Unknown transform: {action}"


def build_wrangler_payload(obj: Any, var_name: str = "df", max_rows: int = 200) -> Dict[str, Any]:
    """Build the JSON payload consumed by the Bloody Jupyter Data Wrangler UI."""
    engine, columns, rows, total_rows = _to_records(obj, max_rows=max_rows)
    col_summaries: List[Dict[str, Any]] = []
    for col in columns:
        col_values = [r.get(col) for r in rows]
        dtype = _infer_dtype(col_values)
        col_summaries.append(summarize_column(col_values, name=col, dtype=dtype))

    return {
        "var_name": var_name,
        "engine": engine,
        "total_rows": total_rows,
        "preview_rows": len(rows),
        "columns": col_summaries,
        "rows": rows,
        "code_steps": [],
    }
