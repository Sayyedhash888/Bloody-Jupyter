# Bloody Jupyter (`bloody-jupyter`)

> **Status:** Early-stage **Alpha** (`v0.3.3`). Expect rough edges while the dual-backend architecture and remote protocol mature.

A lightweight desktop Jupyter notebook client built as a **hybrid of Blood (`anomalyco/blood`), Python, and native OS rendering**:
- **Normal Mode (`bloody jupyter`)** — Native Blood desktop host + system WebView (Edge WebView2 / WebKitGTK / WKWebView) + persistent ZeroMQ `ipykernel` session. **No Jupyter HTTP server** (ZeroMQ binds local IPC/TCP kernel sockets as required by the Jupyter Wire Protocol).
- **Lite Mode (`bloody jupyter lite`)** — Zero-Chromium native GPU client (`pkg/ui`) backed by a Python worker for low-RAM inspection, editing, and tabular data wrangling.
- **Remote Hosting (`BJRP v1`)** — Headless `host` / `lite host` server and `cloud` / `lite cloud` client with automatic SSH tunneling (`ssh -N -L`).

- **Repository:** <https://github.com/Sayyedhash888/Bloody-Jupyter>
- **PyPI:** <https://pypi.org/project/bloody-jupyter/>

## Screenshots

### Normal Mode — Pro Data Workbench (`bloody jupyter`)
Opens `.csv`, `.tsv`, `.parquet`, `.xlsx`, `.json` files directly into a dedicated Data File Tab (and auto-opens on DataFrame outputs) with **`Grid`**, **`Transpose`**, **`Stats`**, **`Corr`**, **`Charts`** (full-dataset interactive SVG Scatter, Histogram+KDE, Box Plot, Bar, Line, 2D Hexbin with `OLS R²` & hue legend), **`Compare`** (dual `Baseline` / `Target` dropdowns, `⇄ Swap`, KPI delta strip, Schema Diff, overlaid histograms, Row & Cell Diffs), and **`Code`** (`Insert & Run Below`).

![Normal Mode Pro Data Wrangler](assets/screenshots/normal-data-wrangler-v033.png)

#### Stats Card Grid, Correlation Heatmap & Full-Dataset Charts Studio
![Normal Mode Stats](assets/screenshots/normal-stats.png)
![Normal Mode Correlation Heatmap](assets/screenshots/normal-corr.png)
![Normal Mode Charts Studio](assets/screenshots/normal-charts.png)

### Lite Mode — Zero-Chromium Native GPU (`bloody jupyter lite`)
Native GPU Data Wrangler with full-dataset profiling (`20,640 × 10 · 207 nulls · 0 dup · 1.73 MB`), 8-bin mini-histograms, sortable headers, numeric/SQL filters, `Drop NA`, `Fill NA`, `Dedup`, `Trim`, `One-Hot`, `Scale 0-1`, `Nulls Only`, `Insert Code`, and row/column pagination.

![Lite Mode Pro Data Wrangler](assets/screenshots/lite-data-wrangler-v033.png)
![Lite Mode Correlation Pairs](assets/screenshots/lite-corr.png)

### Measured Idle Footprint — Windows Task Manager (`v0.3.3`)
Captured live on Windows 11 Task Manager (**Processes** tab, Working Set) with both windows open and idle (no cells executing, no active notebook kernel load):
- **`Bloody` Normal (`Bloody (2)` group):** **`0%` CPU**, **`47.6 MB`** total UI group Working Set (expanded visible rows show `Bloody` host at `1.5 MB` and `WebView2` main process at `8.6 MB`; the remaining ~`37.5 MB` consists of WebView2 utility/GPU helper child processes grouped under the parent total by Windows Task Manager).
- **`Bloody Lite` (`Bloody`):** **`0%` CPU**, **`1.9 MB`** UI Working Set (after Windows `EmptyWorkingSet` trim on startup; active data loading/execution increases RAM based on your Python worker and dataset size).

![Task Manager Idle CPU and RAM Comparison](assets/screenshots/task-manager-ram.png)

> **Methodology & Scope:** These are single-machine Windows 11 Task Manager snapshots of the **idle UI process group only**—they do **not** include an active `ipykernel` Python process loading large datasets. Under **working load** (multiple WebView2 tabs, large DataFrames, or interactive plots), Normal mode typically uses `~255–275 MB` for the UI process tree, while Lite typically uses `~5–65 MB` for its UI process. Because memory accounting differs across browsers and operating systems, no unverified third-party comparison numbers are included here.

## Memory Footprint Summary (Own Measured Ranges, Windows 11)

```mermaid
xychart-beta
    title "Bloody Normal vs. Bloody Lite — Measured UI Working Set (MB, Windows 11)"
    x-axis ["Lite (Idle, trimmed)", "Normal (Idle, grouped)", "Lite (Working UI, max)", "Normal (Working UI, typical)"]
    y-axis "Working Set (MB)" 0 --> 300
    bar [2, 48, 65, 275]
```

*Values shown are rounded from single-machine Windows Task Manager observations (UI processes only; Python kernel/worker memory depends on your imports and DataFrames).*

## Architecture & Workflows

### 1. Dual-Backend Architecture

```mermaid
flowchart LR
    CLI["bloody CLI (Python)"] -->|"bloody jupyter"| Normal["Normal Mode (Blood Host + System WebView)"]
    CLI -->|"bloody jupyter lite"| Lite["Lite Mode (Blood Native GPU / pkg/ui)"]
    CLI -->|"host / lite host"| Host["Headless BJRP v1 TCP Daemon"]
    CLI -->|"cloud / lite cloud"| Tunnel["SSH Tunnel (ssh -N -L) / Direct TCP"]

    Normal -->|"ZeroMQ (local IPC/TCP)"| Kernel["Persistent ipykernel Session (pandas)"]
    Lite -->|"Local IPC (Named Pipe / Unix Socket)"| Worker["Python Worker (lite_worker.py)"]
    Tunnel -->|"BJRP v1 (8-byte frame)"| Host
    Host -->|"Optional [lite-host] extra"| V3["Data Wrangler v3 (duckdb+polars / pandas fallback)"]

    Kernel --> DW1["Normal Data Workbench"]
    Worker --> DW2["Lite Data Wrangler"]
```

### 2. Lite Non-Blocking Worker Flow

```mermaid
sequenceDiagram
    participant UI as Bloody Lite UI Thread (pkg/ui)
    participant W as pythonw Worker (lite_worker.py)
    participant IPC as Named Pipe / Unix Socket

    UI->>W: Send cell / Wrangler request
    Note over UI: Sleeps at 0% CPU when idle (adaptive guard)
    W->>W: Execute in persistent namespace (MPLBACKEND=Agg)
    W->>IPC: Return stdout, result, DataFrame slice, PNG path
    IPC-->>UI: Wake UI & render output
    Note over UI: Auto-open Data Wrangler on DataFrame output
```

### 3. Data Wrangler Transform Pipeline

```mermaid
flowchart TD
    DF["DataFrame / Tabular File (.csv, .tsv, .parquet, .xlsx, .json)"] --> Health["Data Health Alerts (high-null, constant, collinear)"]
    Health --> Steps["Non-Destructive Pipeline Steps Bar"]
    Steps --> Ops["Trim / Drop NA / Fill NA / Dedup / One-Hot / Ordinal / Scale 0-1 / StdScale / Log1p / Derive Col / Cell Edit"]
    Ops --> Views["Grid / Transpose / Stats / Corr / Charts (OLS R², KDE, Box, Hexbin) / Compare (dual dropdowns)"]
    Ops --> Code["Code Tab (Pandas / Polars / DuckDB SQL) -> Insert & Run Below"]
```

### 4. Bloody Normal vs. Lite vs. Vanilla JupyterLab

| Feature | Vanilla JupyterLab (Browser) | Bloody Normal (`bloody jupyter`) | Bloody Lite (`bloody jupyter lite`) |
|---|---|---|---|
| **Transport / Server** | Local Tornado **HTTP server** + WebSocket bridge | **No HTTP server** (direct ZeroMQ to `ipykernel`) | **No HTTP server** (local Named Pipe / Unix socket worker) |
| **UI Runtime** | Browser tab (Chrome / Edge / Firefox) | Native host + System WebView (WebView2 / WebKitGTK / WKWebView) | Blood Native GPU (`pkg/ui` — **zero Chromium**) |
| **Idle UI RAM (Windows 11)** | Varies by browser & open extensions *(not benchmarked here)* | **`47.6 MB`** grouped UI Working Set *(screenshot above)* | **`1.9 MB`** trimmed UI Working Set *(screenshot above)* |
| **Working UI RAM (typical)** | Varies by browser, tabs, & open widgets *(not benchmarked here)* | `~255–275 MB` UI process tree | **`~5–65 MB`** UI process |
| **Built-in Data Wrangler** | Requires extensions (e.g. Data Wrangler / dtale) | **Built in** (`Grid`, `Transpose`, `Stats`, `Corr`, `Charts`, `Compare`, `Code`) | **Built in** (`Grid`, `Stats`, `Corr`, `Code`, transforms) |
| **Full Kernel Semantics** | **Full** (`ipykernel`, ipywidgets, debugger, JS outputs) | **Real `ipykernel`:** persistent state, `%magics`, executable `<script>` / `application/javascript` outputs, `comm_open`/`comm_msg`/`comm_close` basic `ipywidgets` bridge, and `debug_inspect` line-trace RPC | **Lightweight GPU:** persistent pipe/socket worker (`lite_worker.py`), `%%sql` cells, `Debug` line-trace inspector, `0%` idle CPU *(no JS ipywidgets)* |
| **Remote VM Hosting** | Jupyter Server over HTTP/HTTPS + SSH port forward | `bloody jupyter host` / `cloud` (`BJRP v1` + auto SSH tunnel) | `bloody jupyter lite host` / `cloud` (`BJRP v1` + optional `[lite-host]`) |

### 5. Normal Mode vs. Lite Mode

| Feature | Normal (`bloody jupyter`) | Lite (`bloody jupyter lite`) |
|---|---|---|
| **Renderer** | System WebView (Edge WebView2 / WebKitGTK / WKWebView) | Blood Native GPU (`pkg/ui` — zero Chromium) |
| **Idle UI RAM (Windows 11, Task Manager)** | `47.6 MB` grouped (`Bloody` host `1.5 MB` + WebView2 children) | **`1.9 MB`** (trimmed Working Set) |
| **Working UI RAM (typical active use)** | `~255–275 MB` | **`~5–65 MB`** |
| **Idle CPU (Windows 11)** | `0%` | `0%` (adaptive event-driven sleep guard) |
| **Kernel Semantics** | **Full persistent `ipykernel` / ZeroMQ session** (state, imports, `%magics`, rich MIME outputs) | Lightweight Python worker (`lite_worker.py` persistent pipe/socket daemon; fallback temp-file jobs) |
| **Data Tab & Wrangler** | Direct tabular open (`.csv`, `.tsv`, `.parquet`, `.xlsx`, `.json`), `Grid`, `Transpose`, `Stats`, `Corr`, full-dataset `Charts`, dual-dropdown `Compare`, `Cols` pin/hide, inline cell edit, `+ Derive Col`, Pipeline Steps Bar, `Code` (`Insert & Run Below`) | Direct `[T]` tabular open, `Grid` (sticky `#`, `NULL` pills, clickable cell copy), `Stats`, `Corr`, `Code` (`Insert Code`), `Drop NA`, `Fill NA`, `Dedup`, `Trim`, `One-Hot`, `Scale 0-1`, `Nulls Only`, pagination |
| **Rich HTML / JS Outputs** | Matplotlib PNG lightbox, executable `<script>` / `application/javascript` outputs (Plotly/Altair/PyGWalker), and two-way basic `ipywidgets` comm bridge (`Slider`, `Checkbox`, `Dropdown`, `Text`) | Text / DataFrame / traceback / plot lightbox metadata |
| **Remote Mode** | `host` / `cloud` (`BJRP v1`) | `lite host` / `lite cloud` (`BJRP v1`, optional `[lite-host]` extra) |
| **Known Limitations** | Requires system WebView runtime (WebView2 / WebKitGTK / WKWebView) | **Not a full Jupyter replacement:** no interactive JS ipywidgets, no step-through debugger, no embedded HTML/JS plotting libraries |

## Quickstart

```bash
# Base install (lean dependencies: ipykernel>=6.20, pandas>=2.0)
pip install bloody-jupyter

# Optional extras for `bloody jupyter lite host` (polars, duckdb, pyarrow)
pip install "bloody-jupyter[lite-host]"

# Normal Mode (full ipykernel + WebView workbench)
bloody jupyter
bloody jupyter path/to/notebook.ipynb
bloody jupyter path/to/data.csv

# Lite Mode (Zero-Chromium Native GPU)
bloody jupyter lite

# Remote VM Hosting (BJRP v1)
bloody jupyter lite host --bind 127.0.0.1 --port 8942
bloody jupyter lite cloud user@vm-host --token bj_<token>
```

## Security & Privacy

Please review these details before using Bloody Jupyter with sensitive credentials or remote hosts:

- **AI Assistant (BYOK) Keys:** API keys you enter are stored in **plaintext** in WebView `localStorage` (Normal mode) or `~/.bloody-jupyter/config.json` (Lite mode). Treat these files as sensitive, use scoped/low-quota keys, or point to a local endpoint such as Ollama.
- **Data Sent to AI Providers:** Notebook/cell text leaves your machine **only** when you explicitly submit a prompt in the AI Assistant panel, and is sent directly to the provider URL you configured.
- **Remote Hosting (`BJRP v1`):**
  - Default bind address is `127.0.0.1:8942` (loopback only).
  - Sessions require a random `bj_<32-hex>` token verified in constant time (`std.crypto.ct_eq` / `hmac.compare_digest`).
  - File operations are scoped to the host workspace root and reject path-traversal escapes (`..`, absolute paths).
  - **Traffic over `--direct` TCP is unencrypted.** Always prefer the default automatic **SSH tunnel** (`bloody jupyter [lite] cloud user@host --token bj_...`) for remote machines.

## System Runtime Dependencies

| OS | Requirements |
|---|---|
| **Windows** | Microsoft Edge WebView2 Runtime (preinstalled on Windows 10/11) and bundled `libzmq`. |
| **macOS** | System WKWebView (built in) and `zeromq` (`brew install zeromq` if not bundled). |
| **Linux** | `libzmq5` and WebKitGTK 4.1 (`sudo apt-get install libzmq5 libwebkit2gtk-4.1-0` on Debian/Ubuntu). |

> **Note:** `bloody jupyter lite` renders directly with Blood's native GPU backend (`pkg/ui`) and does **not** require WebView2, WKWebView, or WebKitGTK.

## Developing Locally

```bash
# Static check & Blood VM tests
blood check
blood test --engine vm

# Python unit & integration tests
python -m unittest discover -s tests -v

# Editable install (base vs. optional lite-host extras)
pip install -e .
pip install -e ".[lite-host]"

# Build platform-tagged native wheel
python scripts/build_wheel.py
```

## Maintainer Release Steps (PyPI Trusted Publishing)

1. Configure a Trusted Publisher on [pypi.org](https://pypi.org/manage/account/publishing/) for `Sayyedhash888/Bloody-Jupyter`, workflow `release.yml`, environment `pypi`.
2. Tag and push a release:
   ```bash
   git tag v0.3.3
   git push --tags
   ```
3. GitHub Actions (`.github/workflows/release.yml`) builds and smoke-tests wheels for `ubuntu-latest` (`x86_64`), `ubuntu-24.04-arm` (`aarch64`), `macos-15` (`arm64`), and `windows-latest` (`x64`), builds the source distribution, and publishes to PyPI.

## License

MIT — see [LICENSE](LICENSE) for full text.
