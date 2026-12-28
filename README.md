# Bloody Jupyter (`bloody-jupyter`)

Ultra-lightweight, native desktop Jupyter notebook client written in the **Blood** programming language (`anomalyco/blood`). Speaks the real **Jupyter Wire Protocol (ZeroMQ)** with zero HTTP server, zero `localhost` ports, and zero Electron/Chromium wrapper.

- Repository: <https://github.com/Sayyedhash888/Bloody-Jupyter>

## Quickstart (End Users)

```bash
# With pip
pip install bloody-jupyter

# Or with uv
uv tool install bloody-jupyter

# Launch a notebook
bloody jupyter path/to/notebook.ipynb
bloody jupyter --kernel python3 --clean-save
```

Installing `bloody-jupyter` automatically pulls in `ipykernel>=6.20` and `pandas>=2.0` so a clean virtual environment works out of the box with the Data Wrangler, Variable Inspector (`Ctrl+Shift+V`), Command Palette (`Ctrl+Shift+P`), and IPython magics (`%bloody_mem`, `%bloody_wrangle <var>`).

### System Runtime Dependencies

| OS | Requirements |
|---|---|
| **Windows** | Microsoft Edge WebView2 Runtime (preinstalled on Windows 10/11) and bundled `libzmq`. |
| **macOS** | System WKWebView (built in) and `zeromq` (`brew install zeromq` if not bundled). |
| **Linux** | `libzmq5` and WebKitGTK 4.1 (`sudo apt-get install libzmq5 libwebkit2gtk-4.1-0` on Debian/Ubuntu). |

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
   git tag v0.2.0
   git push --tags
   ```
3. GitHub Actions (`.github/workflows/release.yml`) will build and smoke-test wheels for `ubuntu-latest` (`x86_64`), `ubuntu-24.04-arm` (`aarch64`), `macos-15` (`arm64`), and `windows-latest` (`x64`), build the source distribution, and publish everything to PyPI automatically.
