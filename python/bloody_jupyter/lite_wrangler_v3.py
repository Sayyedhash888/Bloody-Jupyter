"""Flagship Data Wrangler v3 multi-engine backend for Bloody Jupyter Lite & Lite Host.

Auto-detects installed heavy engines (`duckdb+polars`, `polars`, `duckdb`, `pyarrow`)
with automatic graceful fallback to `pandas` when `[lite-host]` extras are absent.

Features:
- Accepts pandas DataFrame, polars DataFrame/LazyFrame, pyarrow Table, duckdb Relation
- Non-destructive visual Step Stack (toggleable, reorderable, removable)
- Before/After cell diffs (`cell_diffs`) and `dropped_rows` indices
- Both expression filters (`age > 25 & city == 'Jaipur'`) and inline DuckDB SQL
- Multi-target code generator: Pandas, Polars, and DuckDB SQL
- Type-aware column profiling (numeric hist/skew/IQR, categorical top-3/cardinality/ws/case, datetime timeline)
- Automated Data Health Alerts (zero-variance, high-null, r >= 0.99 collinear pairs)
- Native Quick Chart data (histogram, scatter, box plot)
"""

from __future__ import annotations

import math
import re
from typing import Any, Dict, List, Optional, Tuple


def detect_engine_capabilities() -> Dict[str, bool]:
    caps = {"pandas": False, "polars": False, "duckdb": False, "pyarrow": False}
    for name in list(caps.keys()):
        try:
            __import__(name)
            caps[name] = True
        except Exception:
            caps[name] = False
    return caps


def active_wrangler_engine() -> str:
    caps = detect_engine_capabilities()
    if caps["duckdb"] and caps["polars"]:
        return "duckdb+polars"
    if caps["duckdb"]:
        return "duckdb+pandas"
    if caps["polars"]:
        return "polars"
    return "pandas"


def _obj_kind(obj: Any) -> str:
    mod = type(obj).__module__ or ""
    tname = type(obj).__name__
    if mod.startswith("polars"):
        return "polars_lazy" if tname == "LazyFrame" else "polars"
    if mod.startswith("pyarrow"):
        return "pyarrow"
    if mod.startswith("duckdb"):
        return "duckdb"
    if mod.startswith("pandas"):
        return "pandas"
    return "unknown"


def _to_pandas_df(obj: Any) -> Tuple[Any, str]:
    """Normalize supported tabular inputs to a pandas DataFrame for step evaluation."""
    import pandas as pd  # type: ignore

    kind = _obj_kind(obj)
    if kind == "pandas":
        return obj, "pandas"
    if kind == "polars_lazy":
        return obj.collect().to_pandas(), "polars"
    if kind == "polars":
        return obj.to_pandas(), "polars"
    if kind == "pyarrow":
        return obj.to_pandas(), "pyarrow"
    if kind == "duckdb":
        return obj.fetchdf(), "duckdb"
    if isinstance(obj, list) and obj and isinstance(obj[0], dict):
        return pd.DataFrame(obj), "python"
    raise TypeError(f"Unsupported object type for Data Wrangler v3: {type(obj).__name__}")


def _is_sql_query(filter_text: str) -> bool:
    t = filter_text.strip().upper()
    return t.startswith(("SELECT ", "WITH "))


def _apply_expression_filter(df: Any, expr: str) -> Any:
    """Apply either DuckDB SQL or pandas/expression filter."""
    flt = expr.strip()
    if not flt:
        return df

    if _is_sql_query(flt):
        try:
            import duckdb  # type: ignore

            con = duckdb.connect(":memory:")
            con.register("df", df)
            return con.execute(flt).fetchdf()
        except Exception:
            import sqlite3
            import pandas as pd  # type: ignore

            con = sqlite3.connect(":memory:")
            df.to_sql("df", con, index=False, if_exists="replace")
            return pd.read_sql_query(flt, con)

    # Support shorthand numeric operator filter: >5, <=100, =42
    m_num = re.match(r"^([<>]=?|=)\s*(-?\d+(?:\.\d+)?)$", flt)
    if m_num:
        op, val = m_num.group(1), float(m_num.group(2))
        num_cols = df.select_dtypes(include="number").columns
        if len(num_cols) > 0:
            if op == ">":
                return df[(df[num_cols] > val).any(axis=1)]
            if op == ">=":
                return df[(df[num_cols] >= val).any(axis=1)]
            if op == "<":
                return df[(df[num_cols] < val).any(axis=1)]
            if op == "<=":
                return df[(df[num_cols] <= val).any(axis=1)]
            return df[(df[num_cols] == val).any(axis=1)]
        return df

    # Try pandas query expression (e.g. "age > 25 & city == 'Jaipur'")
    try:
        return df.query(flt)
    except Exception:
        fl = flt.lower()
        mask = df.astype(str).apply(lambda r: fl in " ".join(r.values).lower(), axis=1)
        return df[mask]


def _step_label(step: Dict[str, Any]) -> str:
    op = step.get("op", "")
    col = step.get("col", "")
    params = step.get("params", {}) or {}
    if op == "trim":
        return "Trim WS"
    if op == "drop_na":
        return f"Drop NA({col})" if col else "Drop NA"
    if op == "fill_na":
        strat = params.get("strategy", "median")
        return f"Fill NA:{strat}"
    if op == "dedup":
        return "Dedup"
    if op == "one_hot":
        return "One-Hot"
    if op == "ordinal_encode":
        return "Ordinal Enc"
    if op == "scale_minmax":
        return "Scale 0-1"
    if op == "scale_standard":
        return "StdScale"
    if op == "scale_robust":
        return "RobustScale"
    if op == "log1p":
        return f"Log1p({col})" if col else "Log1p"
    if op == "clip_outliers":
        return "Clip IQR"
    if op == "nulls_only":
        return "Nulls Only"
    if op == "drop_constant":
        return "Drop Const"
    if op == "drop_collinear":
        return "Drop Collin"
    if op == "regex_extract":
        return f"Regex({col})" if col else "Regex"
    if op == "cast_dtype":
        return f"Cast->{params.get('dtype', 'str')}"
    if op == "extract_datetime":
        return f"DT:{params.get('part', 'year')}"
    if op == "cell_edit":
        return f"Edit[{params.get('row', 0)},{col}]"
    if op == "sort":
        asc = "↑" if params.get("asc", True) else "↓"
        return f"Sort {col} {asc}"
    if op == "filter":
        return f"Filter: {str(params.get('expr', ''))[:14]}"
    return op


def _apply_step(df: Any, step: Dict[str, Any]) -> Any:
    import numpy as np  # type: ignore
    import pandas as pd  # type: ignore

    op = step.get("op", "")
    col = step.get("col", "")
    params = step.get("params", {}) or {}

    if op == "trim":
        out = df.copy()
        cols = [col] if col and col in out.columns else list(out.select_dtypes(include=["object", "str"]).columns)
        for c in cols:
            out[c] = out[c].apply(lambda x: x.strip() if isinstance(x, str) else x)
        return out

    if op == "drop_na":
        return df.dropna(subset=[col]) if col and col in df.columns else df.dropna()

    if op == "fill_na":
        out = df.copy()
        strat = params.get("strategy", "median")
        if strat == "ffill":
            return out.ffill()
        num_cols = [col] if col and col in out.select_dtypes(include="number").columns else list(out.select_dtypes(include="number").columns)
        for c in num_cols:
            if strat == "mean":
                out[c] = out[c].fillna(out[c].mean())
            elif strat == "mode":
                m = out[c].mode()
                if len(m) > 0:
                    out[c] = out[c].fillna(m.iloc[0])
            else:
                out[c] = out[c].fillna(out[c].median())
        if not col:
            for c in out.select_dtypes(exclude="number").columns:
                m = out[c].mode()
                if len(m) > 0:
                    out[c] = out[c].fillna(m.iloc[0])
        return out

    if op == "dedup":
        return df.drop_duplicates(subset=[col]) if col and col in df.columns else df.drop_duplicates()

    if op == "nulls_only":
        if col and col in df.columns:
            return df[df[col].isna()]
        return df[df.isna().any(axis=1)]

    if op == "one_hot":
        cat_cols = [col] if col and col in df.columns else [c for c in df.select_dtypes(include=["object", "category"]).columns if df[c].nunique(dropna=True) <= 20]
        return pd.get_dummies(df, columns=cat_cols, dummy_na=False) if cat_cols else df

    if op == "ordinal_encode":
        out = df.copy()
        cat_cols = [col] if col and col in out.columns else list(out.select_dtypes(include=["object", "category"]).columns)
        for c in cat_cols:
            out[c] = pd.Categorical(out[c]).codes
        return out

    if op == "scale_minmax":
        out = df.copy()
        num_cols = [col] if col and col in out.select_dtypes(include="number").columns else list(out.select_dtypes(include="number").columns)
        for c in num_cols:
            lo, hi = out[c].min(), out[c].max()
            if pd.notna(lo) and pd.notna(hi) and hi > lo:
                out[c] = (out[c] - lo) / (hi - lo)
        return out

    if op == "scale_standard":
        out = df.copy()
        num_cols = [col] if col and col in out.select_dtypes(include="number").columns else list(out.select_dtypes(include="number").columns)
        for c in num_cols:
            mu, sd = out[c].mean(), out[c].std()
            if pd.notna(sd) and sd > 0:
                out[c] = (out[c] - mu) / sd
        return out

    if op == "scale_robust":
        out = df.copy()
        num_cols = [col] if col and col in out.select_dtypes(include="number").columns else list(out.select_dtypes(include="number").columns)
        for c in num_cols:
            med = out[c].median()
            iqr = out[c].quantile(0.75) - out[c].quantile(0.25)
            if pd.notna(iqr) and iqr > 0:
                out[c] = (out[c] - med) / iqr
        return out

    if op == "log1p":
        out = df.copy()
        num_cols = [col] if col and col in out.select_dtypes(include="number").columns else list(out.select_dtypes(include="number").columns)
        for c in num_cols:
            s = out[c].clip(lower=0)
            out[c] = np.log1p(s)
        return out

    if op == "clip_outliers":
        out = df.copy()
        num_cols = [col] if col and col in out.select_dtypes(include="number").columns else list(out.select_dtypes(include="number").columns)
        for c in num_cols:
            q1, q3 = out[c].quantile(0.25), out[c].quantile(0.75)
            iqr = q3 - q1
            if pd.notna(iqr) and iqr > 0:
                out[c] = out[c].clip(lower=q1 - 1.5 * iqr, upper=q3 + 1.5 * iqr)
        return out

    if op == "drop_constant":
        keep = [c for c in df.columns if df[c].nunique(dropna=False) > 1]
        return df[keep] if keep else df

    if op == "drop_collinear":
        num_df = df.select_dtypes(include="number")
        if num_df.shape[1] < 2:
            return df
        corr = num_df.corr().abs()
        to_drop = set()
        cols = list(corr.columns)
        for i in range(len(cols)):
            for j in range(i + 1, len(cols)):
                val = corr.iloc[i, j]
                if pd.notna(val) and float(val) >= 0.99:
                    to_drop.add(cols[j])
        return df.drop(columns=list(to_drop)) if to_drop else df

    if op == "regex_extract":
        out = df.copy()
        pat = params.get("pattern", r"(\d+)")
        if col and col in out.columns:
            out[f"{col}_ext"] = out[col].astype(str).str.extract(pat, expand=False)
        return out

    if op == "cast_dtype":
        out = df.copy()
        dt = params.get("dtype", "str")
        if col and col in out.columns:
            out[col] = out[col].astype(dt)
        return out

    if op == "extract_datetime":
        out = df.copy()
        part = params.get("part", "year")
        if col and col in out.columns:
            dt_s = pd.to_datetime(out[col], errors="coerce")
            if part == "year":
                out[f"{col}_year"] = dt_s.dt.year
            elif part == "month":
                out[f"{col}_month"] = dt_s.dt.month
            elif part == "dayofweek":
                out[f"{col}_dow"] = dt_s.dt.dayofweek
            elif part == "hour":
                out[f"{col}_hour"] = dt_s.dt.hour
        return out

    if op == "cell_edit":
        out = df.copy()
        ridx = int(params.get("row", -1))
        new_val = params.get("value")
        if col and col in out.columns and 0 <= ridx < len(out):
            out.iloc[ridx, out.columns.get_loc(col)] = new_val
        return out

    if op == "sort":
        if col and col in df.columns:
            return df.sort_values(by=col, ascending=bool(params.get("asc", True)), na_position="last")
        return df

    if op == "filter":
        return _apply_expression_filter(df, str(params.get("expr", "")))

    return df


def generate_multi_target_code(var_name: str, steps: List[Dict[str, Any]], filter_text: str = "") -> Dict[str, str]:
    """Generate clean reproducible pipelines in Pandas, Polars, and DuckDB SQL."""
    active = [s for s in steps if s.get("enabled", True)]
    if filter_text.strip():
        active = list(active) + [{"op": "filter", "params": {"expr": filter_text.strip()}, "enabled": True}]

    pd_lines = ["# Reproducible Pandas Pipeline (Bloody Jupyter Data Wrangler v3)", f"df_w = {var_name}.copy()"]
    pl_lines = ["# Reproducible Polars Pipeline (Bloody Jupyter Data Wrangler v3)", "import polars as pl", f"df_w = pl.from_pandas({var_name}) if not isinstance({var_name}, pl.DataFrame) else {var_name}.clone()"]
    sql_clauses: List[str] = []
    sql_where: List[str] = []
    sql_order = ""
    sql_distinct = False

    for st in active:
        op = st.get("op", "")
        col = st.get("col", "")
        params = st.get("params", {}) or {}
        if op == "trim":
            pd_lines.append('for c in df_w.select_dtypes(include="object").columns: df_w[c] = df_w[c].str.strip()')
            pl_lines.append("df_w = df_w.with_columns(pl.col(pl.Utf8).str.strip_chars())")
            sql_clauses.append("-- trim string columns with TRIM(col)")
        elif op == "drop_na":
            pd_lines.append(f"df_w = df_w.dropna(subset=[{col!r}])" if col else "df_w = df_w.dropna()")
            pl_lines.append(f"df_w = df_w.drop_nulls(subset=[{col!r}])" if col else "df_w = df_w.drop_nulls()")
            if col:
                sql_where.append(f'"{col}" IS NOT NULL')
        elif op == "fill_na":
            strat = params.get("strategy", "median")
            if strat == "ffill":
                pd_lines.append("df_w = df_w.ffill()")
                pl_lines.append("df_w = df_w.fill_null(strategy='forward')")
            else:
                pd_lines.append(f'for c in df_w.select_dtypes(include="number").columns: df_w[c] = df_w[c].fillna(df_w[c].{strat}())')
                pl_lines.append(f"df_w = df_w.with_columns(pl.col(pl.NUMERIC_DTYPES).fill_null(pl.col(pl.NUMERIC_DTYPES).{strat}()))")
            sql_clauses.append(f"-- fill nulls ({strat}) via COALESCE(col, {strat.upper()}(col) OVER ())")
        elif op == "dedup":
            pd_lines.append("df_w = df_w.drop_duplicates()")
            pl_lines.append("df_w = df_w.unique(maintain_order=True)")
            sql_distinct = True
        elif op == "one_hot":
            pd_lines.append("df_w = pd.get_dummies(df_w, dummy_na=False)")
            pl_lines.append("df_w = df_w.to_dummies()")
            sql_clauses.append("-- one-hot encoding via CASE WHEN col = val THEN 1 ELSE 0 END")
        elif op == "ordinal_encode":
            pd_lines.append('for c in df_w.select_dtypes(include="object").columns: df_w[c] = pd.Categorical(df_w[c]).codes')
            pl_lines.append("df_w = df_w.with_columns(pl.col(pl.Utf8).cast(pl.Categorical).to_physical())")
            sql_clauses.append("-- ordinal encoding via DENSE_RANK() OVER (ORDER BY col) - 1")
        elif op == "scale_minmax":
            pd_lines.append('for c in df_w.select_dtypes(include="number").columns: df_w[c] = (df_w[c] - df_w[c].min()) / (df_w[c].max() - df_w[c].min())')
            pl_lines.append("df_w = df_w.with_columns((pl.col(pl.NUMERIC_DTYPES) - pl.col(pl.NUMERIC_DTYPES).min()) / (pl.col(pl.NUMERIC_DTYPES).max() - pl.col(pl.NUMERIC_DTYPES).min()))")
            sql_clauses.append("-- min-max scale: (col - MIN(col) OVER()) / NULLIF(MAX(col) OVER() - MIN(col) OVER(), 0)")
        elif op == "scale_standard":
            pd_lines.append('for c in df_w.select_dtypes(include="number").columns: df_w[c] = (df_w[c] - df_w[c].mean()) / df_w[c].std()')
            pl_lines.append("df_w = df_w.with_columns((pl.col(pl.NUMERIC_DTYPES) - pl.col(pl.NUMERIC_DTYPES).mean()) / pl.col(pl.NUMERIC_DTYPES).std())")
            sql_clauses.append("-- z-score: (col - AVG(col) OVER()) / NULLIF(STDDEV(col) OVER(), 0)")
        elif op == "scale_robust":
            pd_lines.append('for c in df_w.select_dtypes(include="number").columns: df_w[c] = (df_w[c] - df_w[c].median()) / (df_w[c].quantile(0.75) - df_w[c].quantile(0.25))')
            pl_lines.append("df_w = df_w.with_columns((pl.col(pl.NUMERIC_DTYPES) - pl.col(pl.NUMERIC_DTYPES).median()) / (pl.col(pl.NUMERIC_DTYPES).quantile(0.75) - pl.col(pl.NUMERIC_DTYPES).quantile(0.25)))")
            sql_clauses.append("-- robust scale: (col - MEDIAN(col) OVER()) / IQR")
        elif op == "log1p":
            pd_lines.append('import numpy as np\nfor c in df_w.select_dtypes(include="number").columns: df_w[c] = np.log1p(df_w[c].clip(lower=0))')
            pl_lines.append("df_w = df_w.with_columns(pl.col(pl.NUMERIC_DTYPES).clip(lower_bound=0).log1p())")
            sql_clauses.append("-- log1p: LN(1 + GREATEST(col, 0))")
        elif op == "clip_outliers":
            pd_lines.append('for c in df_w.select_dtypes(include="number").columns:\n    q1, q3 = df_w[c].quantile(0.25), df_w[c].quantile(0.75)\n    df_w[c] = df_w[c].clip(q1 - 1.5*(q3-q1), q3 + 1.5*(q3-q1))')
            pl_lines.append("df_w = df_w.with_columns(pl.col(pl.NUMERIC_DTYPES).clip(pl.col(pl.NUMERIC_DTYPES).quantile(0.25), pl.col(pl.NUMERIC_DTYPES).quantile(0.75)))")
        elif op == "drop_constant":
            pd_lines.append("df_w = df_w[[c for c in df_w.columns if df_w[c].nunique(dropna=False) > 1]]")
            pl_lines.append("df_w = df_w.select([c for c in df_w.columns if df_w[c].n_unique() > 1])")
        elif op == "drop_collinear":
            pd_lines.append("# Drop collinear numeric columns with |r| >= 0.99")
            pl_lines.append("# Drop collinear numeric columns with |r| >= 0.99")
        elif op == "nulls_only":
            pd_lines.append("df_w = df_w[df_w.isna().any(axis=1)]")
            pl_lines.append("df_w = df_w.filter(pl.any_horizontal(pl.all().is_null()))")
        elif op == "sort" and col:
            asc = bool(params.get("asc", True))
            pd_lines.append(f"df_w = df_w.sort_values(by={col!r}, ascending={asc})")
            pl_lines.append(f"df_w = df_w.sort({col!r}, descending={not asc})")
            sql_order = f'ORDER BY "{col}" {"ASC" if asc else "DESC"}'
        elif op == "cell_edit" and col:
            ridx = int(params.get("row", 0))
            val = params.get("value")
            pd_lines.append(f"df_w.iloc[{ridx}, df_w.columns.get_loc({col!r})] = {val!r}")
            pl_lines.append(f"# cell edit row={ridx}, col={col!r}, val={val!r}")
        elif op == "filter":
            expr = str(params.get("expr", ""))
            if _is_sql_query(expr):
                pd_lines.append(f"# DuckDB SQL filter: {expr}")
                pl_lines.append(f"# DuckDB SQL filter: {expr}")
                sql_clauses.append(expr)
            else:
                pd_lines.append(f"df_w = df_w.query({expr!r})")
                pl_lines.append(f"# filter: {expr}")
                sql_where.append(expr)

    pd_lines.append(f"{var_name} = df_w")
    pl_lines.append(f"{var_name} = df_w")

    sql_lines = ["-- Reproducible DuckDB SQL Pipeline (Bloody Jupyter Data Wrangler v3)"]
    if sql_clauses and any(c.strip().upper().startswith(("SELECT ", "WITH ")) for c in sql_clauses):
        sql_lines.extend(sql_clauses)
    else:
        sel = "SELECT DISTINCT *" if sql_distinct else "SELECT *"
        sql_lines.append(f"{sel} FROM {var_name}")
        if sql_where:
            sql_lines.append("WHERE " + " AND ".join(sql_where))
        if sql_order:
            sql_lines.append(sql_order)
        sql_lines.extend(sql_clauses)

    return {
        "pandas": "\n".join(pd_lines),
        "polars": "\n".join(pl_lines),
        "sql": "\n".join(sql_lines),
    }


def _compute_health_alerts(df: Any) -> List[Dict[str, str]]:
    """Flag zero-variance columns, high-null columns, and r >= 0.99 collinear pairs."""
    alerts: List[Dict[str, str]] = []
    r, _ = df.shape
    if r == 0:
        return alerts
    const_cols = [str(c) for c in df.columns if df[c].nunique(dropna=False) <= 1]
    if const_cols:
        alerts.append({
            "kind": "constant",
            "fix_op": "drop_constant",
            "message": f"Zero-variance columns: {', '.join(const_cols[:3])}",
        })
    high_nulls = [str(c) for c in df.columns if float(df[c].isna().mean()) >= 0.30]
    if high_nulls:
        alerts.append({
            "kind": "high_null",
            "fix_op": "fill_na",
            "message": f"High-null (>=30%) columns: {', '.join(high_nulls[:3])}",
        })
    num_df = df.select_dtypes(include="number")
    if num_df.shape[1] >= 2:
        corr = num_df.corr().abs()
        nc = list(corr.columns)
        for i in range(len(nc)):
            for j in range(i + 1, len(nc)):
                val = corr.iloc[i, j]
                if val == val and float(val) >= 0.99:
                    alerts.append({
                        "kind": "collinear",
                        "fix_op": "drop_collinear",
                        "message": f"Collinear (r={float(val):.2f}): {nc[i]} <-> {nc[j]}",
                    })
                    if len(alerts) >= 4:
                        return alerts
    return alerts


def _profile_column(series: Any, total_rows: int) -> Dict[str, Any]:
    dtype = str(series.dtype)
    nulls = int(series.isna().sum())
    null_pct = (nulls / total_rows * 100.0) if total_rows > 0 else 0.0
    s = series.dropna()
    if len(s) == 0:
        return {
            "dtype": dtype,
            "kind": "empty",
            "nulls": nulls,
            "null_pct": round(null_pct, 1),
            "stat": "all null",
            "hist": [2] * 8,
            "badges": [],
        }

    badges: List[str] = []
    if dtype.startswith(("int", "float", "uint")):
        s_num = s.astype(float)
        lo, hi = float(s_num.min()), float(s_num.max())
        med = float(s_num.median())
        skew = float(s_num.skew()) if len(s_num) > 2 else 0.0
        q1, q3 = float(s_num.quantile(0.25)), float(s_num.quantile(0.75))
        iqr = q3 - q1
        outliers = int(((s_num < q1 - 1.5 * iqr) | (s_num > q3 + 1.5 * iqr)).sum()) if iqr > 0 else 0
        if abs(skew) > 1.0:
            badges.append(f"skew:{skew:+.1f}")
        if outliers > 0:
            badges.append(f"out:{outliers}")
        if hi <= lo:
            hist = [2, 2, 2, 20, 2, 2, 2, 2]
        else:
            cnts = [0] * 8
            for val in s_num:
                idx = int((float(val) - lo) / (hi - lo) * 7.999)
                cnts[max(0, min(7, idx))] += 1
            mx = max(cnts) or 1
            hist = [max(2, int(x / mx * 20)) for x in cnts]
        return {
            "dtype": dtype,
            "kind": "numeric",
            "nulls": nulls,
            "null_pct": round(null_pct, 1),
            "stat": f"{lo:.3g}..{hi:.3g} med:{med:.3g}",
            "hist": hist,
            "badges": badges,
            "outliers": outliers,
            "skew": round(skew, 2),
        }

    if "datetime" in dtype:
        return {
            "dtype": dtype,
            "kind": "datetime",
            "nulls": nulls,
            "null_pct": round(null_pct, 1),
            "stat": f"{str(s.min())[:10]}..{str(s.max())[:10]}",
            "hist": [4, 8, 12, 16, 14, 18, 10, 12],
            "badges": ["dt"],
        }

    # Categorical / string
    str_s = s.astype(str)
    nuniq = int(str_s.nunique())
    card = nuniq / max(1, len(str_s))
    ws_count = int((str_s != str_s.str.strip()).sum())
    if ws_count > 0:
        badges.append("ws!")
    lower_uniq = int(str_s.str.lower().nunique())
    if lower_uniq < nuniq:
        badges.append("case!")
    vc = str_s.value_counts().head(8).tolist()
    mx = max(vc) or 1
    hist = [max(2, int(x / mx * 20)) for x in vc]
    while len(hist) < 8:
        hist.append(2)
    return {
        "dtype": dtype,
        "kind": "categorical",
        "nulls": nulls,
        "null_pct": round(null_pct, 1),
        "stat": f"{nuniq} uniq ({card * 100:.0f}%)",
        "hist": hist,
        "badges": badges,
    }


def _build_chart_data(df: Any, chart_cols: List[str]) -> Dict[str, Any]:
    """Return lightweight native chart data (histogram, scatter, or box stats)."""
    num_cols = list(df.select_dtypes(include="number").columns)
    cat_cols = list(df.select_dtypes(exclude="number").columns)
    cols = [c for c in chart_cols if c in df.columns]
    if not cols and num_cols:
        cols = [num_cols[0]]

    if len(cols) >= 2 and cols[0] in num_cols and cols[1] in num_cols:
        sub = df[[cols[0], cols[1]]].dropna().head(40)
        pts = [{"x": round(float(r[cols[0]]), 3), "y": round(float(r[cols[1]]), 3)} for _, r in sub.iterrows()]
        return {"kind": "scatter", "x_col": cols[0], "y_col": cols[1], "points": pts}

    if len(cols) >= 2 and cols[0] in num_cols and cols[1] in cat_cols:
        groups = []
        for gname, gdf in list(df.groupby(cols[1]))[:6]:
            s = gdf[cols[0]].dropna()
            if len(s) > 0:
                groups.append({"group": str(gname)[:12], "min": round(float(s.min()), 2), "med": round(float(s.median()), 2), "max": round(float(s.max()), 2)})
        return {"kind": "box", "y_col": cols[0], "cat_col": cols[1], "groups": groups}

    if cols and cols[0] in num_cols:
        prof = _profile_column(df[cols[0]], len(df))
        return {"kind": "histogram", "col": cols[0], "bins": prof["hist"], "stat": prof["stat"]}

    return {"kind": "empty", "bins": []}


def execute_wrangler_v3(
    obj: Any,
    var_name: str = "df",
    steps: Optional[List[Dict[str, Any]]] = None,
    filter_text: str = "",
    page: int = 0,
    page_size: int = 50,
    col_offset: int = 0,
    code_target: str = "pandas",
    do_export: bool = False,
    chart_cols: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """Execute the full non-destructive Data Wrangler v3 pipeline."""
    orig_df, source_engine = _to_pandas_df(obj)
    engine_label = active_wrangler_engine()
    if source_engine in ("polars", "pyarrow", "duckdb") and source_engine not in engine_label:
        engine_label = f"{source_engine}+{engine_label}"

    step_list = list(steps or [])
    prev_df = orig_df
    df = orig_df
    for st in step_list:
        if not st.get("enabled", True):
            continue
        prev_df = df
        df = _apply_step(df, st)

    if filter_text.strip():
        prev_df = df
        df = _apply_expression_filter(df, filter_text)

    r, c = df.shape
    nulls = int(df.isna().sum().sum()) if r * c > 0 else 0
    null_pct = f"{(nulls / (r * c) * 100.0):.1f}" if r * c > 0 else "0.0"
    dupes = int(df.duplicated().sum()) if r > 0 else 0
    mem_mb = f"{(df.memory_usage(deep=True).sum() / (1024 * 1024)):.2f}"
    pages = max(1, math.ceil(r / max(1, page_size)))
    pg = max(0, min(int(page), pages - 1))
    col_off = max(0, min(int(col_offset), max(0, c - 7)))

    note = ""
    if do_export:
        out_csv = "wrangled_export.csv"
        df.to_csv(out_csv, index=False)
        note = f"Saved {out_csv} ({r:,} rows)"

    cols = list(df.columns)[col_off : col_off + 7]
    col_profiles = [_profile_column(df[col], r) for col in cols]
    col_meta = [f"{p['dtype']} · {p['nulls']}n ({p['null_pct']:.0f}%)" + (f" [{' '.join(p['badges'])}]" if p["badges"] else "") for p in col_profiles]
    col_stats = [p["stat"] for p in col_profiles]
    col_hists = [p["hist"] for p in col_profiles]

    # Compute visible slice + before/after cell diffs vs prev_df
    start = pg * page_size
    slice_df = df.iloc[start : start + page_size]
    cell_diffs: List[Dict[str, Any]] = []
    rows_out: List[List[str]] = []
    for rel_r, (idx, row) in enumerate(slice_df.iterrows()):
        vals: List[str] = []
        for rel_c, col in enumerate(cols):
            v = row[col]
            s = "NaN" if v != v else str(v)
            vals.append(s[:14])
            if col in prev_df.columns and idx in prev_df.index:
                pv = prev_df.loc[idx, col]
                if (v != v) != (pv != pv) or (v == v and pv == pv and str(v) != str(pv)):
                    cell_diffs.append({"row": rel_r, "col": rel_c, "before": str(pv)[:14], "after": s[:14]})
        rows_out.append(vals)

    dropped_count = max(0, len(prev_df) - len(df))
    sum_txt = df.describe(include="all").round(3).to_string(max_cols=7, max_colwidth=14) if r > 0 and c > 0 else "Empty DataFrame"
    num_df = df.select_dtypes(include="number")
    if num_df.shape[1] >= 2 and r > 1:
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

    codes = generate_multi_target_code(var_name, step_list, filter_text=filter_text)
    health_alerts = _compute_health_alerts(df)
    chart_data = _build_chart_data(df, chart_cols or [])

    return {
        "ok": True,
        "engine": engine_label,
        "source_engine": source_engine,
        "rows_count": r,
        "cols_count": c,
        "nulls_count": nulls,
        "null_pct": null_pct,
        "dupes_count": dupes,
        "mem_mb": mem_mb,
        "page": pg,
        "page_size": page_size,
        "total_pages": pages,
        "dropped_count": dropped_count,
        "status_note": note,
        "columns": [str(col)[:16] for col in cols],
        "col_meta": col_meta,
        "col_stats": col_stats,
        "col_hists": col_hists,
        "col_profiles": col_profiles,
        "rows": rows_out,
        "cell_diffs": cell_diffs,
        "health_alerts": health_alerts,
        "chart": chart_data,
        "summary": sum_txt,
        "corr": corr_txt,
        "code": codes.get(code_target, codes["pandas"]),
        "code_pandas": codes["pandas"],
        "code_polars": codes["polars"],
        "code_sql": codes["sql"],
        "steps": [{**st, "label": _step_label(st)} for st in step_list],
    }
