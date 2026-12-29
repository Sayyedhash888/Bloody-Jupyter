# Bloody Jupyter (`bloody-jupyter`)

Ultra-lightweight, native desktop Jupyter notebook client written in the **Blood** programming language (`anomalyco/blood`). Speaks the real **Jupyter Wire Protocol (ZeroMQ)** with zero HTTP server, zero `localhost` ports, zero Electron, and a **Zero-Chromium Lite mode**.

- **Repository:** <https://github.com/Sayyedhash888/Bloody-Jupyter>
- **PyPI:** <https://pypi.org/project/bloody-jupyter/>

## Screenshots

### Normal Mode — Pro Data Wrangler (`bloody jupyter`)
Auto-opens on DataFrame outputs with `Grid` / `Stats` / `Corr` / `Code` views, SVG mini-histograms, sortable column headers, full-dataset null counts, `Nulls Only`, `Drop NA`, `Fill NA`, `Dedup`, `Trim`, `One-Hot`, `Scale 0-1`, `NaN` highlighting, click-to-copy cells, and `Export CSV`.

![Normal Mode Pro Data Wrangler](assets/screenshots/normal-data-wrangler.png)

### Lite Mode — Zero-Chromium Pro Data Wrangler (`bloody jupyter lite`)
Native GPU Data Wrangler with exact full-dataset profiling (`20,640 × 10 · 207 nulls · 0 dup · 1.73 MB`), 8-bin mini-histograms, sortable headers, numeric filters (`>5`, `<100`), column & row pagination, and one-click transforms.

![Lite Mode Pro Data Wrangler](assets/screenshots/lite-data-wrangler.png)

### Task Manager Footprint at Idle — `Bloody` vs. `Bloody Lite`
Measured live at idle on Windows: **`Bloody` Normal** (WebView2/Chromium) sits at **`0%` CPU / `47.6 MB`** (`Bloody` host: `1.5 MB`, `WebView2`: `8.6 MB`), while **`Bloody Lite`** (Zero-Chromium Native GPU) sits at **`0%` CPU / `1.9 MB` RAM**!

![Task Manager Idle CPU and RAM Comparison](assets/screenshots/task-manager-ram.png)

## Architecture & Workflows

### 1. System Architecture

```mermaid
flowchart LR
    CLI["bloody CLI (Python)"] -->|"bloody jupyter"| Normal["Bloody (Native Host + System WebView)"]
    CLI -->|"bloody jupyter lite"| Lite["Bloody Lite (Blood Native GPU / pkg/ui)"]

    Normal -->|"ZeroMQ / Pipe RPC"| Kernel["Persistent ipykernel Session"]
    Normal -->|"In-Browser Storage"| LS["localStorage (Themes & BYOK Keys)"]

    Lite -->|"Non-Blocking Spawn"| Worker["Detached pythonw Worker (MPLBACKEND=Agg)"]
    Lite -->|"Persistent Config"| CFG["~/.bloody-jupyter/config.json"]

    Kernel --> DW["Auto-Open Pro Data Wrangler"]
    Worker --> DW
    DW --> Views["Grid / Stats / Corr / Code / Export CSV"]
```

### 2. Lite Non-Blocking Execution Flow

```mermaid
sequenceDiagram
    participant UI as Bloody Lite UI Thread
    participant W as pythonw Worker (CREATE_NO_WINDOW)
    participant FS as Temp Files (.out / .done)

    UI->>W: spawn_bg_python(script, args, seq)
    Note over UI: Returns immediately (UI never freezes)
    W->>W: Set MPLBACKEND=Agg & run cells
    W->>W: Save any Matplotlib figures to temp PNG
    W->>FS: Write result to bloody_job_<seq>.out
    W->>FS: Write exit code to bloody_job_<seq>.done
    loop Every 120ms (PollJob)
        UI->>FS: std.sys.Fs.exists(.done)
    end
    FS-->>UI: .done detected
    UI->>FS: Read .out & cleanup temp files
    Note over UI: Auto-open Data Wrangler if output is DataFrame
```

### 3. Pro Data Wrangler Transform Pipeline

```mermaid
flowchart TD
    DF["Raw DataFrame (cell output)"] --> Trim["Trim Whitespace"]
    Trim --> NA["Drop NA / Fill NA (median + mode)"]
    NA --> Dedup["Dedup Rows"]
    Dedup --> Nulls["Nulls Only Filter"]
    Nulls --> Filter["Text or Numeric Filter (>5, <=100)"]
    Filter --> Sort["Sort Column (ASC / DESC)"]
    Sort --> Grid["Grid View + Mini-Histograms"]
    Sort --> Stats["Stats View (describe)"]
    Sort --> Corr["Corr View (Pearson r)"]
    Sort --> Code["Code View (Pandas pipeline)"]
    Sort --> CSV["Export CSV"]
```

### 4. Idle RAM Footprint Comparison (MB, Windows)

```mermaid
xychart-beta
    title "Idle UI Memory Footprint (Lower is Better)"
    x-axis ["Bloody Lite (GPU)", "Bloody Normal (WebView2)", "Electron / JupyterLab"]
    y-axis "RAM (MB)" 0 --> 600
    bar [20, 231, 450]
```

## Quickstart (End Users)

```bash
# With pip
pip install bloody-jupyter

# Or with uv
uv tool install bloody-jupyter

# Launch Normal (WebView2 / WebKitGTK / WKWebView)
bloody jupyter
bloody jupyter path/to/notebook.ipynb
bloody jupyter --kernel python3 --clean-save

# Launch Lite (Zero-Chromium Native GPU)
bloody jupyter lite
```

Installing `bloody-jupyter` automatically pulls in `ipykernel>=6.20` and `pandas>=2.0` so a clean virtual environment works out of the box with the Data Wrangler, Variable Inspector (`Ctrl+Shift+V`), Command Palette (`Ctrl+Shift+P`), and IPython magics (`%bloody_mem`, `%bloody_wrangle <var>`).

## Normal vs. Lite

Both modes share the same Bloody Jupyter workspace layout, themes (`Modest Light`, `Blood Red`, `Creme & Choc`, `Vibe Coded`), file browser, multi-tab bar, Variables drawer, AI assistant (BYOK), and interactive Data Wrangler.

| Feature | Normal (`bloody jupyter`) | Lite (`bloody jupyter lite`) |
|---|---|---|
| **Renderer** | System WebView (Edge WebView2 / WebKitGTK / WKWebView) | Blood Native GPU (`pkg/ui` — **zero Chromium**) |
| **UI RAM** | `~255–275 MB` idle (Windows WebView2 floor) | **`~5–65 MB` WS idle** (auto Working Set trim, zero Chromium) |
| **Code Editor** | Syntax-highlighted multiline editor, `Tab` autocomplete, Find & Replace (`Ctrl+F`) | Multiline line-by-line editor (`Enter`, `Shift+Enter`, `Ctrl+Enter`, `Alt+Enter`, `Up`/`Down`, `Backspace`), `Tab` autocomplete |
| **Data Wrangler** | **Auto-open** Pro Data Wrangler (`Grid` / `Stats` / `Corr` / `Code`), live Pearson correlation heatmap, `Drop NA`, `Fill NA`, `Dedup`, `Trim`, `One-Hot`, `Scale 0-1`, `NaN` highlight, click-to-copy, `Export CSV` | **Auto-open** Pro Data Wrangler (`Grid` / `Stats` / `Corr` / `Code`), 8-bin mini-histograms, sortable headers, `Drop NA`, `Fill NA`, `Dedup`, `Trim`, `Nulls Only`, `Reset`, numeric filters (`>5`), column & row pagination, `Export CSV` |
| **Kernel Execution** | Persistent `ipykernel` / ZeroMQ session (all variables stay live) | Non-blocking background `pythonw` worker (zero console flash, `Stop` button, auto temp cleanup, `MPLBACKEND=Agg`) |
| **Storage & Files** | `localStorage` preferences & BYOK API keys, full file browser | Persistent `~/.bloody-jupyter/config.json` (theme, AI provider, API key, custom URL/model), file manager (`+F`, `+D`, `C`, `P`, `E`, `Del?` confirm) |
| **Rich HTML/JS Plots** | Full support (Matplotlib PNG lightbox, Plotly, Altair, PyGWalker) | Text / DataFrame / traceback focused |
| **Best For** | Full ML/visualization workflows with interactive HTML/JS plots | Low-RAM laptops, fast notebook inspection, editing, and data wrangling |

## How to Use

- **Open notebooks:** Run `bloody jupyter` (or `bloody jupyter lite`) from your project folder — the left **FILES** sidebar automatically loads all `.ipynb`, `.py`, `.csv`, and `.sql` files and subfolders.
- **Run cells:** Click the `In [ ]:` gutter, press **`Run`** / **`Run All`**, or use **`Shift+Enter`** in Normal mode.
- **Data Wrangler:** Evaluate any Pandas DataFrame expression (e.g., `df`) to inspect the table inline. Use **`Drop NA`**, **`Fill NA`** (numeric median), **`Dedup`**, **`Summary`** (`describe()`), live row filtering, **`Export CSV`**, and **`Prev` / `Next`** pagination.
- **SQL Cells (Normal mode):** Click **`+ SQL`** or switch a cell to `SQL` to query in-memory DataFrames directly with DuckDB or SQLite.
- **Variables Drawer:** Click **`Vars`** (or press **`Ctrl+Shift+V`** in Normal mode) to inspect active variables, types, shapes, and memory footprint.
- **AI Assistant (BYOK):** Click the **AI** icon on the left rail, pick a provider (**OpenAI**, **OpenRouter**, or **Gemini**), paste your API key, and ask questions about your notebook.
- **Themes & Settings:** Open **`Settings`** (`Ctrl+,` in Normal mode, or `S` on the left rail in Lite) to switch between **Modest Light**, **Blood Red**, **Creme & Choc**, **Vibe Coded**, or a custom 5-color theme (Normal mode).
- **Useful Shortcuts (Normal mode):**
  - `Shift+Enter` — Run cell & advance
  - `Ctrl+Shift+P` — Fuzzy Command Palette
  - `Ctrl+Shift+V` — Toggle Variables Inspector
  - `Ctrl+F` — Find & Replace across cells
  - `A` / `B` — Insert cell above / below (Command mode)
  - `Z` / `C` / `X` / `V` — Undo delete / Copy / Cut / Paste cells (Command mode)
  - `F11` — Toggle fullscreen

### System Runtime Dependencies

| OS | Requirements |
|---|---|
| **Windows** | Microsoft Edge WebView2 Runtime (preinstalled on Windows 10/11) and bundled `libzmq`. |
| **macOS** | System WKWebView (built in) and `zeromq` (`brew install zeromq` if not bundled). |
| **Linux** | `libzmq5` and WebKitGTK 4.1 (`sudo apt-get install libzmq5 libwebkit2gtk-4.1-0` on Debian/Ubuntu). |

> **Note:** `bloody jupyter lite` renders directly with Blood's native GPU backend (`pkg/ui`) and does **not** require WebView2, WKWebView, or WebKitGTK.

## Developing Locally

```bash
# Blood checks & VM tests
blood check
blood test --engine vm

# Install companion Python package in editable mode
pip install -e .

# Build a platform-tagged native wheel for your host OS
python scripts/build_wheel.py
```

## Maintainer Release Steps (PyPI Trusted Publishing)

1. Once on [pypi.org](https://pypi.org/manage/account/publishing/), add a **Trusted Publisher** for:
   - Owner: `Sayyedhash888`
   - Repository: `Bloody-Jupyter`
   - Workflow file: `release.yml`
   - Environment name: `pypi`
2. Tag and push a release version:
   ```bash
   git tag v0.3.1
   git push --tags
   ```
3. GitHub Actions (`.github/workflows/release.yml`) will build and smoke-test wheels for `ubuntu-latest` (`x86_64`), `ubuntu-24.04-arm` (`aarch64`), `macos-15` (`arm64`), and `windows-latest` (`x64`), build the source distribution, and publish everything to PyPI automatically.

## License

MIT — see [LICENSE](LICENSE) for details.
