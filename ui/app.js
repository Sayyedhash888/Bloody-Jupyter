// Bloody Jupyter — JupyterLab IDE Workbench Controller
// Supports real async RPC execution via webview_bind (`execute_cell`, `run_sql`,
// `interrupt_kernel`, `restart_kernel`, `list_files`, `open_file`, `inspect_vars`,
// `toggle_fullscreen`) with zero-hanging status transitions.

(() => {
  "use strict";

  // Hide duplicate in-menu minimize/maximize buttons on Windows (native titlebar already provides them).
  if (/Windows/i.test(navigator.userAgent || "")) {
    document.documentElement.setAttribute("data-os", "windows");
  }

  const SETTINGS_KEY = "bloody-jupyter-settings";
  const DEFAULT_CUSTOM = {
    canvas: "#121216",
    chrome: "#1A1A20",
    surface: "#202028",
    ink: "#F4F4F5",
    accent: "#3B82F6"
  };
  const DEFAULT_SETTINGS = {
    theme: "light",
    fontSize: "13",
    lineNumbers: true,
    tabWidth: 4,
    autoSave: true,
    custom: { ...DEFAULT_CUSTOM },
    ai: { provider: "openai", model: "gpt-4o-mini", baseUrl: "", apiKey: "" }
  };

  function loadSettings() {
    try {
      return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}") };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  function saveSettings(s) {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch {}
  }

  function makeCell(cellType = "code", source = "") {
    return {
      id: `cell-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      cell_type: cellType,
      source,
      execution_count: null,
      duration_ms: null,
      editing: cellType !== "markdown",
      outputs: []
    };
  }

  function makeNotebookTab(title, cellType = "code") {
    return {
      kind: "notebook",
      id: `tab-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      title,
      kernel: "Python 3 (ipykernel)",
      kernelState: "idle",
      selected: 0,
      dirty: false,
      cells: [makeCell(cellType, "")]
    };
  }

  const state = {
    settings: loadSettings(),
    mode: "command",
    leftTab: "files",
    leftOpen: true,
    rightOpen: false,
    files: [],
    fileQuery: "",
    currentSubpath: "",
    vars: [],
    undoStack: [],
    cellClipboard: null,
    findOpen: false,
    findHits: [],
    findIdx: 0,
    aiLog: [],
    tabs: [makeNotebookTab("untitled.ipynb")],
    activeTab: 0,
    openMenu: null,
    paletteOpen: false,
    paletteIndex: 0,
    paletteMatches: []
  };

  function currentTab() {
    return state.tabs[state.activeTab] || state.tabs[0];
  }

  const els = {
    dropdown: document.getElementById("bj-menu-dropdown"),
    leftSidebar: document.getElementById("bj-left-sidebar"),
    sideTitle: document.getElementById("bj-side-title"),
    sideContent: document.getElementById("bj-side-content"),
    tabList: document.getElementById("bj-tab-list"),
    toolbar: document.getElementById("bj-nb-toolbar"),
    docPane: document.getElementById("bj-doc-pane"),
    cellTypeSel: document.getElementById("bj-cell-type-select"),
    kernelDot: document.getElementById("bj-kernel-dot"),
    kernelBadge: document.getElementById("bj-kernel-badge"),
    varsBtn: document.getElementById("bj-btn-vars"),
    rightSidebar: document.getElementById("bj-var-drawer"),
    varBody: document.getElementById("bj-var-body"),
    modeLabel: document.getElementById("bj-mode-label"),
    statusDot: document.getElementById("bj-status-dot"),
    statusMsg: document.getElementById("bj-status-msg"),
    cellCount: document.getElementById("bj-cell-count"),
    quickTheme: document.getElementById("bj-quick-theme"),
    settingsBackdrop: document.getElementById("bj-settings-backdrop"),
    setTheme: document.getElementById("bj-set-theme"),
    setFontSize: document.getElementById("bj-set-fontsize"),
    setLineNos: document.getElementById("bj-set-linenos"),
    setTabWidth: document.getElementById("bj-set-tabwidth"),
    customWrap: document.getElementById("bj-custom-colors"),
    colCanvas: document.getElementById("bj-col-canvas"),
    colChrome: document.getElementById("bj-col-chrome"),
    colSurface: document.getElementById("bj-col-surface"),
    colInk: document.getElementById("bj-col-ink"),
    colAccent: document.getElementById("bj-col-accent"),
    setAutoSave: document.getElementById("bj-set-autosave"),
    setAiProvider: document.getElementById("bj-set-ai-provider"),
    setAiModel: document.getElementById("bj-set-ai-model"),
    setAiUrl: document.getElementById("bj-set-ai-url"),
    setAiUrlRow: document.getElementById("bj-ai-url-row"),
    setAiKeyRow: document.getElementById("bj-ai-key-row"),
    setAiKey: document.getElementById("bj-set-ai-key"),
    aiFetchBtn: document.getElementById("bj-ai-fetch-models"),
    aiModelStatus: document.getElementById("bj-ai-model-status"),
    findBar: document.getElementById("bj-find-bar"),
    findInput: document.getElementById("bj-find-input"),
    replaceInput: document.getElementById("bj-replace-input"),
    findCount: document.getElementById("bj-find-count"),
    kernelMenu: document.getElementById("bj-kernel-menu"),
    lightbox: document.getElementById("bj-lightbox"),
    lbImg: document.getElementById("bj-lb-img"),
    lbSave: document.getElementById("bj-lb-save"),
    completeMenu: document.getElementById("bj-complete-menu"),
    paletteBackdrop: document.getElementById("bj-palette-backdrop"),
    paletteInput: document.getElementById("bj-palette-input"),
    paletteList: document.getElementById("bj-palette-list")
  };

  // Call native webview_bind handler (specific binding first, then bloody_ipc fallback).
  async function rpc(method, payload = {}) {
    const req = JSON.stringify({ type: method, ...payload });
    const fn = typeof window[method] === "function" ? window[method] : window.bloody_ipc;
    if (typeof fn !== "function") {
      return { ok: false, error: `No native RPC binding available for '${method}'.` };
    }
    try {
      const raw = await fn(req);
      if (typeof raw === "string") return JSON.parse(raw);
      return raw && typeof raw === "object" ? raw : { ok: true, result: raw };
    } catch (err) {
      return { ok: false, error: String(err && err.message ? err.message : err) };
    }
  }

  function stripAnsi(text) {
    return String(text || "").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
  }

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // Syntax highlighters (Python & SQL)
  const PY_KW = new Set(["and","as","assert","async","await","break","class","continue","def","del","elif","else","except","False","finally","for","from","global","if","import","in","is","lambda","None","nonlocal","not","or","pass","raise","return","True","try","while","with","yield"]);
  const PY_BI = new Set(["abs","all","any","bool","dict","enumerate","filter","float","int","len","list","map","max","min","print","range","round","set","sorted","str","sum","tuple","type","zip"]);
  const SQL_KW = new Set(["SELECT","FROM","WHERE","JOIN","INNER","LEFT","RIGHT","OUTER","FULL","ON","GROUP","BY","ORDER","LIMIT","OFFSET","HAVING","AS","AND","OR","NOT","IN","IS","NULL","DISTINCT","COUNT","SUM","AVG","MIN","MAX","CREATE","TABLE","INSERT","INTO","VALUES","UPDATE","SET","DELETE","DROP","UNION","ALL","CASE","WHEN","THEN","ELSE","END","DESC","ASC"]);

  const PY_RE = /(#.*$)|("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_][A-Za-z0-9_]*\b)/gm;
  const SQL_RE = /(--.*$)|('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_][A-Za-z0-9_]*\b)/gm;

  function highlight(code, mode) {
    const text = String(code || "");
    if (!text) return "\n";
    const re = mode === "sql" ? SQL_RE : PY_RE;
    let out = "";
    let last = 0;
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) out += escapeHtml(text.slice(last, m.index));
      const tok = m[0];
      if (m[1]) out += `<span class="tok-com">${escapeHtml(tok)}</span>`;
      else if (m[2]) out += `<span class="tok-str">${escapeHtml(tok)}</span>`;
      else if (m[3]) out += `<span class="tok-num">${escapeHtml(tok)}</span>`;
      else if (m[4]) {
        if (mode === "sql" && SQL_KW.has(tok.toUpperCase())) out += `<span class="tok-sql">${escapeHtml(tok)}</span>`;
        else if (mode !== "sql" && PY_KW.has(tok)) out += `<span class="tok-kw">${escapeHtml(tok)}</span>`;
        else if (mode !== "sql" && PY_BI.has(tok)) out += `<span class="tok-bi">${escapeHtml(tok)}</span>`;
        else out += escapeHtml(tok);
      }
      last = m.index + tok.length;
    }
    if (last < text.length) out += escapeHtml(text.slice(last));
    if (text.endsWith("\n")) out += " ";
    return out;
  }

  function renderMarkdown(md) {
    const raw = String(md || "").trim();
    if (!raw) return '<em style="color:var(--ink-faint)">Double-click to edit Markdown...</em>';
    return raw.split(/\n{2,}/).map((block) => {
      const esc = escapeHtml(block)
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
        .replace(/\*([^*]+)\*/g, "<em>$1</em>");
      if (/^###\s+/.test(block)) return `<h3>${esc.replace(/^###\s+/, "")}</h3>`;
      if (/^##\s+/.test(block)) return `<h2>${esc.replace(/^##\s+/, "")}</h2>`;
      if (/^#\s+/.test(block)) return `<h1>${esc.replace(/^#\s+/, "")}</h1>`;
      return `<p>${esc.replace(/\n/g, "<br/>")}</p>`;
    }).join("");
  }

  function applySettings() {
    const rootStyle = document.documentElement.style;
    document.documentElement.setAttribute("data-theme", state.settings.theme);
    rootStyle.setProperty("--editor-font-size", `${state.settings.fontSize}px`);
    const c = { ...DEFAULT_CUSTOM, ...(state.settings.custom || {}) };
    state.settings.custom = c;
    if (state.settings.theme === "custom") {
      rootStyle.setProperty("--bg-canvas", c.canvas);
      rootStyle.setProperty("--bg-chrome", c.chrome);
      rootStyle.setProperty("--bg-surface", c.surface);
      rootStyle.setProperty("--ink", c.ink);
      rootStyle.setProperty("--accent", c.accent);
      rootStyle.setProperty("--accent-ink", "#FFFFFF");
    } else {
      ["--bg-canvas", "--bg-chrome", "--bg-surface", "--ink", "--accent", "--accent-ink"].forEach((k) => rootStyle.removeProperty(k));
    }
    const labels = { light: "Modest Light", "blood-red": "Blood Red", chocolate: "Chocolate", dark: "Vibe Coded", custom: "Custom" };
    els.quickTheme.textContent = labels[state.settings.theme] || "Modest Light";
    els.setTheme.value = state.settings.theme;
    els.setFontSize.value = String(state.settings.fontSize);
    els.setLineNos.checked = Boolean(state.settings.lineNumbers);
    els.setTabWidth.value = String(state.settings.tabWidth);
    els.customWrap.hidden = state.settings.theme !== "custom";
    els.colCanvas.value = c.canvas;
    els.colChrome.value = c.chrome;
    els.colSurface.value = c.surface;
    els.colInk.value = c.ink;
    els.colAccent.value = c.accent;
    const ai = { provider: "openai", model: "gpt-4o-mini", baseUrl: "", apiKey: "", ...(state.settings.ai || {}) };
    state.settings.ai = ai;
    if (els.setAutoSave) els.setAutoSave.checked = state.settings.autoSave !== false;
    if (els.setAiProvider) els.setAiProvider.value = ai.provider;
    if (els.setAiUrlRow) els.setAiUrlRow.hidden = ai.provider !== "custom";
    if (els.setAiKeyRow) els.setAiKeyRow.hidden = ai.provider === "ollama";
    if (els.setAiUrl) els.setAiUrl.value = ai.baseUrl;
    if (els.setAiKey) els.setAiKey.value = ai.apiKey;
    if (els.setAiModel && ai.model && !els.setAiModel.options.length) {
      const o = document.createElement("option");
      o.value = ai.model; o.textContent = ai.model;
      els.setAiModel.appendChild(o);
    }
    if (els.setAiModel && ai.model) els.setAiModel.value = ai.model;
    saveSettings(state.settings);
  }

  function setKernelStatus(kState, text) {
    const tab = currentTab();
    if (tab && tab.kind === "notebook") tab.kernelState = kState;
    els.kernelDot.className = `bj-dot ${kState}`;
    els.statusDot.className = `bj-dot-sm ${kState}`;
    const label = text || (kState === "busy" ? "Busy" : kState === "dead" ? "Error" : "Idle");
    els.kernelBadge.textContent = `Python 3 · ${label}`;
    els.statusMsg.textContent = `Python 3 | ${label}`;
  }

  function setMode(mode) {
    state.mode = mode;
    els.modeLabel.textContent = mode === "edit" ? "Edit" : "Command";
    els.modeLabel.className = `bj-mode-badge ${mode}`;
  }

  // Real cell execution (Python or SQL) with guaranteed transition out of `[*]`.
  async function executeCell(index, advance = false) {
    const tab = currentTab();
    if (!tab || tab.kind !== "notebook") return;
    const cell = tab.cells[index];
    if (!cell) return;
    tab.selected = index;

    if (cell.cell_type === "markdown") {
      cell.editing = false;
      setMode("command");
      if (advance && index + 1 < tab.cells.length) tab.selected = index + 1;
      render();
      return;
    }

    cell.outputs = [];
    delete cell.wrangler;
    cell.execution_count = "*";
    cell.duration_ms = null;
    setKernelStatus("busy", "Busy");
    render();

    const nbDir = tab.path ? tab.path.replace(/[\\/][^\\/]+$/, "") : "";
    const resp = cell.cell_type === "sql"
      ? await rpc("run_sql", { query: cell.source, cwd: nbDir })
      : await rpc("execute_cell", { code: cell.source, cwd: nbDir });

    if (resp && resp.ok && resp.result) {
      const res = resp.result;
      cell.execution_count = res.execution_count ?? (typeof cell.execution_count === "number" ? cell.execution_count + 1 : 1);
      cell.duration_ms = typeof res.duration_ms === "number" ? res.duration_ms : null;
      cell.outputs = Array.isArray(res.outputs) ? res.outputs : [];
      setKernelStatus("idle", "Idle");
      if (state.rightOpen) refreshVars();
    } else {
      cell.execution_count = "!";
      cell.outputs = [{
        output_type: "error",
        ename: "ExecutionError",
        evalue: (resp && resp.error) || "Kernel did not return a response.",
        traceback: [(resp && resp.error) || "Kernel did not return a response."]
      }];
      setKernelStatus("idle", "Idle");
    }

    if (advance) {
      if (index + 1 < tab.cells.length) tab.selected = index + 1;
      else tab.cells.push(makeCell("code", ""));
    }
    render();
  }

  async function runAllCells() {
    const tab = currentTab();
    if (!tab || tab.kind !== "notebook") return;
    for (let i = 0; i < tab.cells.length; i++) {
      await executeCell(i, false);
    }
  }

  async function refreshFiles(subpath = state.currentSubpath, retry = true) {
    const resp = await rpc("list_files", { subpath });
    if (resp && resp.ok && resp.result && Array.isArray(resp.result.files)) {
      state.files = resp.result.files;
      state.currentSubpath = resp.result.subpath || "";
      renderLeftSidebar();
    } else if (retry) {
      setTimeout(() => refreshFiles(subpath, false), 300);
    } else {
      state.files = [];
      renderLeftSidebar();
    }
  }

  async function refreshVars() {
    const resp = await rpc("inspect_vars", {});
    state.vars = (resp && resp.ok && resp.result && Array.isArray(resp.result.vars)) ? resp.result.vars : [];
    renderRightSidebar();
  }

  function openLauncherTab() {
    state.tabs.push({ kind: "launcher", id: `launch-${Date.now()}`, title: "Launcher" });
    state.activeTab = state.tabs.length - 1;
    render();
  }

  function renderTabs() {
    els.tabList.innerHTML = "";
    state.tabs.forEach((tab, idx) => {
      const el = document.createElement("div");
      el.className = "bj-tab" + (idx === state.activeTab ? " active" : "");
      el.setAttribute("role", "tab");
      el.addEventListener("click", () => { state.activeTab = idx; render(); });
      const title = document.createElement("span");
      title.textContent = tab.title;
      el.appendChild(title);
      if (tab.dirty) {
        const dot = document.createElement("span");
        dot.className = "bj-tab-dirty";
        el.appendChild(dot);
      }
      if (state.tabs.length > 1) {
        const x = document.createElement("button");
        x.type = "button";
        x.className = "bj-tab-close";
        x.textContent = "×";
        x.addEventListener("click", (ev) => {
          ev.stopPropagation();
          if (tab.dirty && !window.confirm(`Close "${tab.title}" without saving?`)) return;
          state.tabs.splice(idx, 1);
          if (state.activeTab >= state.tabs.length) state.activeTab = state.tabs.length - 1;
          rpc("clear_cache", {});
          render();
        });
        el.appendChild(x);
      }
      els.tabList.appendChild(el);
    });
  }

  function fileIconSvg(f) {
    if (f.is_dir || f.kind === "dir") return '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M2 3.5h4.5l1.3 1.5H14v8H2z"/></svg>';
    const ext = (f.ext || "").toLowerCase();
    if (ext === ".ipynb") return '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="3" y="2" width="10" height="12" rx="1.2"/><path d="M5.5 6h5M5.5 9h3.5"/></svg>';
    if (ext === ".csv" || ext === ".tsv" || ext === ".parquet" || ext === ".xlsx" || ext === ".xls" || ext === ".json") return '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2.5" y="3" width="11" height="10" rx="1"/><path d="M2.5 6.5h11M6.5 6.5V13"/></svg>';
    if (ext === ".sql") return '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4"><ellipse cx="8" cy="4.2" rx="4.5" ry="1.6"/><path d="M3.5 4.2v7.6c0 .9 2 1.6 4.5 1.6s4.5-.7 4.5-1.6V4.2"/></svg>';
    return '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M4 2.5h5.5L12.5 5.5v8h-8.5z"/></svg>';
  }

  function renderFileEntries(listEl) {
    listEl.innerHTML = "";
    if (state.currentSubpath) {
      const up = document.createElement("button");
      up.type = "button";
      up.className = "bj-file-row";
      up.innerHTML = '<span class="bj-file-ico">↩</span><span class="bj-file-name">..</span>';
      up.addEventListener("click", () => {
        const parts = state.currentSubpath.split("/").filter(Boolean);
        parts.pop();
        state.fileQuery = "";
        refreshFiles(parts.join("/"), false);
      });
      listEl.appendChild(up);
    }
    const q = (state.fileQuery || "").trim().toLowerCase();
    const visible = state.files.filter((f) => !q || f.name.toLowerCase().includes(q));
    if (!visible.length) {
      const p = document.createElement("p");
      p.className = "bj-side-empty";
      p.textContent = q ? "No matching files." : "No files in this folder.";
      listEl.appendChild(p);
      return;
    }
    visible.forEach((f) => {
      const isDir = Boolean(f.is_dir || f.kind === "dir");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "bj-file-row";
      btn.innerHTML = `<span class="bj-file-ico">${fileIconSvg(f)}</span><span class="bj-file-name">${escapeHtml(isDir ? f.name + "/" : f.name)}</span>`;
      btn.title = f.name;
      btn.addEventListener("click", async () => {
        if (isDir) {
          state.fileQuery = "";
          refreshFiles(f.rel || (state.currentSubpath ? `${state.currentSubpath}/${f.name}` : f.name), false);
        } else {
          const resp = await rpc("open_file", { path: f.path });
          if (resp && resp.ok && resp.result && resp.result.kind === "dataframe") {
            const vname = resp.result.var_name || "df";
            const nb = makeNotebookTab(f.name, "code");
            nb.path = f.path;
            nb.isDataTab = true;
            nb.dataVar = vname;
            nb.cells[0].source = vname;
            state.tabs.push(nb);
            state.activeTab = state.tabs.length - 1;
            render();
            await openInlineWrangler(0, vname, { includeSummary: true, viewMode: "grid" });
            return;
          }
          const nb = makeNotebookTab(f.name, f.ext === ".sql" ? "sql" : "code");
          nb.path = f.path;
          if (resp && resp.ok && resp.result) {
            if (resp.result.kind === "notebook" && Array.isArray(resp.result.cells)) {
              nb.cells = resp.result.cells.map((c) => ({
                id: c.id || `cell-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
                cell_type: c.cell_type || "code",
                source: typeof c.source === "string" ? c.source : Array.isArray(c.source) ? c.source.join("") : "",
                execution_count: c.execution_count ?? null,
                duration_ms: null,
                editing: c.cell_type !== "markdown",
                outputs: Array.isArray(c.outputs) ? c.outputs : [],
                metadata: c.metadata || {}
              }));
              nb.metadata = resp.result.metadata || {};
              nb.selected = 0;
            } else if (typeof resp.result.content === "string") {
              const MAX_TEXT_PREVIEW = 200000;
              if (resp.result.content.length > MAX_TEXT_PREVIEW) {
                nb.cells[0].source = resp.result.content.slice(0, MAX_TEXT_PREVIEW) + `\n\n# ... truncated (${resp.result.content.length} bytes total)`;
              } else {
                nb.cells[0].source = resp.result.content;
              }
            }
          }
          state.tabs.push(nb);
          state.activeTab = state.tabs.length - 1;
          render();
        }
      });
      listEl.appendChild(btn);
    });
  }

  function renderLeftSidebar() {
    els.leftSidebar.hidden = !state.leftOpen;
    document.querySelectorAll(".bj-rail-btn").forEach((b) => {
      b.classList.toggle("active", state.leftOpen && b.dataset.side === state.leftTab);
    });
    if (!state.leftOpen) return;

    els.sideContent.innerHTML = "";
    if (state.leftTab === "files") {
      els.sideTitle.textContent = state.currentSubpath ? state.currentSubpath.toUpperCase() : "FILES";
      const searchIn = document.createElement("input");
      searchIn.type = "text";
      searchIn.className = "bj-side-search";
      searchIn.placeholder = "Filter files...";
      searchIn.value = state.fileQuery || "";
      const listEl = document.createElement("div");
      searchIn.addEventListener("input", () => {
        state.fileQuery = searchIn.value;
        renderFileEntries(listEl);
      });
      els.sideContent.append(searchIn, listEl);
      renderFileEntries(listEl);
    } else if (state.leftTab === "kernels") {
      els.sideTitle.textContent = "KERNELS";
      const card = document.createElement("div");
      card.className = "bj-side-card";
      card.innerHTML = `<strong>Python 3 (ipykernel)</strong><div style="color:var(--ink-muted);margin-top:4px">Status: ${escapeHtml(currentTab().kernelState || "idle")}</div>`;
      const actions = document.createElement("div");
      actions.className = "bj-side-card-actions";
      const rBtn = document.createElement("button");
      rBtn.type = "button"; rBtn.className = "bj-pill-btn"; rBtn.textContent = "Restart";
      rBtn.addEventListener("click", () => rpc("restart_kernel"));
      const sBtn = document.createElement("button");
      sBtn.type = "button"; sBtn.className = "bj-pill-btn"; sBtn.textContent = "Interrupt";
      sBtn.addEventListener("click", () => rpc("interrupt_kernel"));
      actions.append(rBtn, sBtn);
      card.appendChild(actions);
      els.sideContent.appendChild(card);
    } else if (state.leftTab === "ai") {
      els.sideTitle.textContent = "AI (BYOK)";
      const wrap = document.createElement("div");
      wrap.className = "bj-ai-wrap";
      const log = document.createElement("div");
      log.className = "bj-ai-log";
      if (!state.aiLog.length) {
        log.innerHTML = '<p class="bj-side-empty">Ask anything about your notebook or active cell. Configure your API key in Settings → AI (BYOK).</p>';
      } else {
        state.aiLog.forEach((m) => {
          const d = document.createElement("div");
          d.className = "bj-ai-msg " + m.role;
          d.textContent = m.text;
          if (m.role === "assistant") {
            const match = /```(?:python)?\n([\s\S]*?)```/.exec(m.text);
            if (match) {
              const ins = document.createElement("button");
              ins.type = "button"; ins.className = "bj-pill-btn"; ins.style.marginTop = "6px"; ins.textContent = "Insert Code Cell";
              ins.addEventListener("click", () => {
                const t = currentTab();
                if (t && t.kind === "notebook") {
                  t.cells.splice(t.selected + 1, 0, makeCell("code", match[1].trim()));
                  t.selected++; t.dirty = true; render();
                }
              });
              d.appendChild(document.createElement("br"));
              d.appendChild(ins);
            }
          }
          log.appendChild(d);
        });
      }
      const promptIn = document.createElement("textarea");
      promptIn.className = "bj-ai-input";
      promptIn.placeholder = "Ask AI to write or explain code...";
      const row = document.createElement("div");
      row.className = "bj-ai-row";
      const ctxLbl = document.createElement("label");
      const ctxChk = document.createElement("input");
      ctxChk.type = "checkbox"; ctxChk.checked = true;
      ctxLbl.append(ctxChk, " Include active cell");
      const sendBtn = document.createElement("button");
      sendBtn.type = "button"; sendBtn.className = "bj-tb-btn primary"; sendBtn.textContent = "Send";
      sendBtn.addEventListener("click", async () => {
        const prompt = promptIn.value.trim();
        if (!prompt) return;
        const t = currentTab();
        const ctx = (ctxChk.checked && t && t.kind === "notebook" && t.cells[t.selected]) ? t.cells[t.selected].source : "";
        state.aiLog.push({ role: "user", text: prompt });
        promptIn.value = "";
        renderLeftSidebar();
        const ai = state.settings.ai || {};
        const resp = await rpc("ai_chat", { provider: ai.provider, model: ai.model, api_key: ai.apiKey, base_url: ai.baseUrl, prompt, context: ctx });
        const reply = (resp && resp.ok && resp.result && resp.result.reply) || (resp && resp.result && resp.result.error) || (resp && resp.error) || "No response.";
        state.aiLog.push({ role: "assistant", text: reply });
        renderLeftSidebar();
      });
      row.append(ctxLbl, sendBtn);
      wrap.append(log, promptIn, row);
      els.sideContent.appendChild(wrap);
    } else {
      els.sideTitle.textContent = "OUTLINE";
      const tab = currentTab();
      const headings = [];
      if (tab && tab.kind === "notebook") {
        tab.cells.forEach((c, idx) => {
          if (c.cell_type === "markdown") {
            String(c.source || "").split("\n").forEach((line) => {
              const m = /^(#{1,3})\s+(.+)/.exec(line);
              if (m) headings.push({ level: m[1].length, text: m[2], idx });
            });
          }
        });
      }
      if (!headings.length) {
        els.sideContent.innerHTML = '<p class="bj-side-empty">No Markdown headings yet.</p>';
        return;
      }
      headings.forEach((h) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "bj-outline-row";
        b.style.paddingLeft = `${(h.level - 1) * 10 + 8}px`;
        b.textContent = h.text;
        b.addEventListener("click", () => { tab.selected = h.idx; render(); });
        els.sideContent.appendChild(b);
      });
    }
  }

  function buildSparkSvg(profile) {
    const w = 78;
    const h = 18;
    if (!profile) return "";
    if (profile.kind === "numeric" && Array.isArray(profile.bins)) {
      const maxVal = Math.max(1, ...profile.bins);
      const bw = Math.floor(w / profile.bins.length);
      const bars = profile.bins.map((c, i) => {
        const bh = Math.max(1, Math.round((c / maxVal) * (h - 2)));
        return `<rect x="${i * bw}" y="${h - bh}" width="${Math.max(1, bw - 1)}" height="${bh}" fill="currentColor" opacity="${c === 0 ? 0.16 : 0.78}"/>`;
      }).join("");
      return `<svg class="bj-dw-spark" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true">${bars}</svg>`;
    }
    if (profile.kind === "categorical" && Array.isArray(profile.top) && profile.top.length > 0) {
      const maxVal = Math.max(1, ...profile.top.map((t) => t.count));
      const bw = Math.floor(w / Math.max(profile.top.length, 1));
      const bars = profile.top.map((t, i) => {
        const bh = Math.max(2, Math.round((t.count / maxVal) * (h - 2)));
        return `<rect x="${i * bw}" y="${h - bh}" width="${Math.max(2, bw - 2)}" height="${bh}" fill="currentColor" opacity="0.65"><title>${escapeHtml(t.value)}: ${t.count}</title></rect>`;
      }).join("");
      return `<svg class="bj-dw-spark" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true">${bars}</svg>`;
    }
    return "";
  }

  async function openInlineWrangler(cellIdx, varName = "", opts = {}) {
    const tab = currentTab();
    if (!tab || tab.kind !== "notebook") return;
    const cell = tab.cells[cellIdx];
    if (!cell) return;
    const guessVar = varName || (/^[A-Za-z_][A-Za-z0-9_]*$/.test((cell.source || "").trim()) ? cell.source.trim() : "df");
    const page = opts.page || 0;
    const pageSize = opts.pageSize || 50;
    const search = opts.search || "";
    const sortCol = opts.sortCol || "";
    const sortAsc = opts.sortAsc !== false;

    const filterCol = opts.filterCol || "";
    const includeSummary = Boolean(opts.includeSummary);
    const nullsOnly = opts.nullsOnly !== undefined ? Boolean(opts.nullsOnly) : Boolean(cell.wrangler && cell.wrangler.nulls_only);
    const viewMode = opts.viewMode || (cell.wrangler && cell.wrangler.view_mode) || "grid";
    const resp = await rpc("wrangler_page", { var_name: guessVar, page, page_size: pageSize, search, filter_col: filterCol, sort_col: sortCol, sort_asc: sortAsc, include_summary: includeSummary, nulls_only: nullsOnly });
    if (resp && resp.ok && resp.result && !resp.result.error && Array.isArray(resp.result.columns)) {
      cell.wrangler = { ...resp.result, search, filter_col: filterCol, sort_col: sortCol, sort_asc: sortAsc, include_summary: includeSummary, nulls_only: nullsOnly, view_mode: viewMode };
      render();
    } else if (!opts.silent) {
      const msg = (resp && resp.result && resp.result.error) || (resp && resp.error) || "No DataFrame available to inspect.";
      cell.outputs = [...(cell.outputs || []), { output_type: "error", traceback: [msg] }];
      render();
    }
  }

  function computeLiveCorr(cols, rows) {
    const numCols = cols.filter((c) => /int|float|uint|double/i.test(String(c.dtype || ""))).map((c) => c.name);
    if (numCols.length < 2 || rows.length < 2) return null;
    const vals = {};
    const means = {};
    numCols.forEach((n) => {
      const arr = rows.map((r) => {
        const v = Number(r[n]);
        return Number.isFinite(v) ? v : NaN;
      });
      vals[n] = arr;
      const valid = arr.filter(Number.isFinite);
      means[n] = valid.length ? valid.reduce((a, b) => a + b, 0) / valid.length : NaN;
    });
    const pearson = (a, b) => {
      const va = vals[a], vb = vals[b], ma = means[a], mb = means[b];
      let num = 0, da = 0, db = 0, cnt = 0;
      for (let i = 0; i < va.length; i++) {
        if (!Number.isFinite(va[i]) || !Number.isFinite(vb[i])) continue;
        const xa = va[i] - ma, xb = vb[i] - mb;
        num += xa * xb; da += xa * xa; db += xb * xb; cnt++;
      }
      if (cnt < 2 || da === 0 || db === 0) return NaN;
      return num / Math.sqrt(da * db);
    };
    const pairs = [];
    const matrix = {};
    numCols.forEach((a) => {
      matrix[a] = {};
      numCols.forEach((b) => {
        const r = a === b ? 1 : pearson(a, b);
        matrix[a][b] = r;
        if (a < b && Number.isFinite(r)) pairs.push({ a, b, r, abs: Math.abs(r) });
      });
    });
    pairs.sort((x, y) => y.abs - x.abs);
    return { numCols, matrix, pairs };
  }

  function renderInlineWrangler(dw, cellIdx) {
    const wrap = document.createElement("div");
    wrap.className = "bj-dw";
    const cols = Array.isArray(dw.columns) ? dw.columns : [];
    const rows = Array.isArray(dw.rows) ? dw.rows : [];
    const total = Number(dw.total_rows || 0);
    const page = Number(dw.page || 0);
    const pageSize = Number(dw.page_size || 50);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const viewMode = dw.view_mode || "grid";
    const totalNulls = cols.reduce((acc, c) => acc + Number(c.nulls || 0), 0);
    const totalCells = Math.max(1, total * cols.length);
    const nullPct = ((totalNulls / totalCells) * 100).toFixed(1);
    const vn = dw.var_name || "df";

    const bar = document.createElement("div");
    bar.className = "bj-dw-bar";

    const left = document.createElement("div");
    left.className = "bj-dw-group";
    left.innerHTML = `<span class="bj-dw-title">${escapeHtml(vn)}</span><span class="bj-dw-meta">${total.toLocaleString()} × ${cols.length} · ${totalNulls.toLocaleString()} nulls (${nullPct}%)</span>`;

    const mkBtn = (label, fn, active = false) => {
      const b = document.createElement("button");
      b.type = "button"; b.className = "bj-pill-btn" + (active ? " bj-dw-active" : ""); b.textContent = label;
      b.addEventListener("click", fn);
      return b;
    };
    const setView = (mode) => {
      if (mode === "stats" && !dw.include_summary) {
        openInlineWrangler(cellIdx, vn, { page, pageSize, search: dw.search, filterCol: dw.filter_col, sortCol: dw.sort_col, sortAsc: dw.sort_asc, includeSummary: true }).then(() => {
          const cur = currentTab().cells[cellIdx];
          if (cur && cur.wrangler) { cur.wrangler.view_mode = "stats"; render(); }
        });
        return;
      }
      dw.view_mode = mode;
      render();
    };
    const topRight = document.createElement("div");
    topRight.className = "bj-dw-group";
    const copyAs = (fmt) => {
      const visCols = cols.filter((c) => !dw.hidden_cols || !dw.hidden_cols.includes(c.name));
      const targetRows = rows;
      let out = "";
      if (fmt === "csv") {
        out = [visCols.map((c) => c.name).join(","), ...targetRows.map((r) => visCols.map((c) => JSON.stringify(r[c.name] ?? "")).join(","))].join("\n");
      } else if (fmt === "md") {
        out = ["| " + visCols.map((c) => c.name).join(" | ") + " |", "| " + visCols.map(() => "---").join(" | ") + " |", ...targetRows.map((r) => "| " + visCols.map((c) => String(r[c.name] ?? "NULL")).join(" | ") + " |")].join("\n");
      } else if (fmt === "json") {
        out = JSON.stringify(targetRows, null, 2);
      } else {
        out = JSON.stringify(targetRows);
      }
      if (navigator.clipboard) navigator.clipboard.writeText(out);
      els.statusMsg.textContent = `Copied ${targetRows.length} rows as ${fmt.toUpperCase()}`;
    };
    topRight.append(
      mkBtn("Grid", () => setView("grid"), viewMode === "grid"),
      mkBtn("Transpose", () => { dw.transposed = !dw.transposed; dw.view_mode = "grid"; render(); }, Boolean(dw.transposed && viewMode === "grid")),
      mkBtn("Stats", () => setView("stats"), viewMode === "stats"),
      mkBtn("Corr", () => setView("corr"), viewMode === "corr"),
      mkBtn("Charts", () => setView("charts"), viewMode === "charts"),
      mkBtn("Compare", () => setView("compare"), viewMode === "compare"),
      mkBtn("Code", () => setView("code"), viewMode === "code"),
      mkBtn("Cols", () => { dw.cols_drawer_open = !dw.cols_drawer_open; render(); }, Boolean(dw.cols_drawer_open)),
      mkBtn("Export CSV", async () => {
        const r = await rpc("export_csv", { var_name: vn, search: dw.search, filter_col: dw.filter_col });
        if (r && r.ok && r.result && r.result.ok) els.statusMsg.textContent = `Exported ${r.result.rows} rows -> ${r.result.path}`;
      }),
      mkBtn("Close", () => {
        const cur = currentTab().cells[cellIdx];
        if (cur) { cur.wranglerDismissed = true; delete cur.wrangler; delete cur._wranglerLoading; }
        render();
      })
    );
    bar.append(left, topRight);

    // Transform & Filter Bar
    const tbar = document.createElement("div");
    tbar.className = "bj-dw-bar bj-dw-subbar";

    const colSel = document.createElement("select");
    colSel.className = "bj-dw-select";
    const allOpt = document.createElement("option");
    allOpt.value = ""; allOpt.textContent = "All cols";
    colSel.appendChild(allOpt);
    cols.forEach((c) => {
      const o = document.createElement("option");
      o.value = c.name; o.textContent = c.name;
      if (dw.filter_col === c.name) o.selected = true;
      colSel.appendChild(o);
    });

    const searchIn = document.createElement("input");
    searchIn.type = "text";
    searchIn.className = "bj-dw-input";
    searchIn.placeholder = "Filter rows (Enter)...";
    searchIn.value = dw.search || "";
    searchIn.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        openInlineWrangler(cellIdx, vn, { page: 0, pageSize, search: searchIn.value, filterCol: colSel.value, sortCol: dw.sort_col, sortAsc: dw.sort_asc, includeSummary: dw.include_summary });
      }
    });

    if (!Array.isArray(dw.steps)) dw.steps = [];
    if (!Array.isArray(dw.hidden_cols)) dw.hidden_cols = [];
    if (!Array.isArray(dw.pinned_cols)) dw.pinned_cols = [];
    const addStep = (label, codeLine, op, col = "") => {
      dw.steps.push({ id: `${Date.now()}-${Math.random()}`, label, code: codeLine, op, col, enabled: true });
      render();
    };
    const buildPipelineCode = () => {
      const lines = [`# Reproducible Data Wrangler pipeline for ${vn}`, `df_w = ${vn}.copy()`];
      if (dw.search) {
        if (dw.filter_col) {
          lines.push(`df_w = df_w[df_w[${JSON.stringify(dw.filter_col)}].astype(str).str.contains(${JSON.stringify(dw.search)}, case=False, na=False)]`);
        } else {
          lines.push(`df_w = df_w[df_w.astype(str).apply(lambda r: ${JSON.stringify(dw.search.toLowerCase())} in " ".join(r.values).lower(), axis=1)]`);
        }
      }
      if (dw.sort_col) {
        lines.push(`df_w = df_w.sort_values(by=${JSON.stringify(dw.sort_col)}, ascending=${dw.sort_asc ? "True" : "False"})`);
      }
      dw.steps.filter((s) => s.enabled).forEach((s) => lines.push(s.code));
      lines.push(`${vn} = df_w`);
      return lines.join("\n");
    };
    const insertCode = (line, autoRun = false) => {
      const tab = currentTab();
      const nc = makeCell("code", line);
      tab.cells.splice(cellIdx + 1, 0, nc);
      tab.selected = cellIdx + 1;
      tab.dirty = true;
      render();
      if (autoRun && typeof runCell === "function") runCell(cellIdx + 1);
    };
    const tLeft = document.createElement("div");
    tLeft.className = "bj-dw-group";
    tLeft.append(
      colSel,
      searchIn,
      mkBtn("Apply", () => openInlineWrangler(cellIdx, vn, { page: 0, pageSize, search: searchIn.value, filterCol: colSel.value, sortCol: dw.sort_col, sortAsc: dw.sort_asc, includeSummary: dw.include_summary })),
      mkBtn(dw.nulls_only ? "Nulls Only*" : "Nulls Only", () => openInlineWrangler(cellIdx, vn, { page: 0, pageSize, search: searchIn.value, filterCol: colSel.value, sortCol: dw.sort_col, sortAsc: dw.sort_asc, includeSummary: dw.include_summary, nullsOnly: !dw.nulls_only }), Boolean(dw.nulls_only)),
      mkBtn("Reset", () => { dw.steps = []; dw.transposed = false; openInlineWrangler(cellIdx, vn, { page: 0, pageSize, search: "", filterCol: "", sortCol: "", sortAsc: true, includeSummary: dw.include_summary, nullsOnly: false }); })
    );
    const tRight = document.createElement("div");
    tRight.className = "bj-dw-group";
    tRight.append(
      mkBtn("Trim", () => {
        const c = colSel.value;
        addStep(c ? `Trim(${c})` : "Trim WS", c ? `df_w[${JSON.stringify(c)}] = df_w[${JSON.stringify(c)}].astype(str).str.strip()` : `for _c in df_w.select_dtypes(include="object").columns:\n    df_w[_c] = df_w[_c].astype(str).str.strip()`, "trim", c);
      }),
      mkBtn("Drop NA", () => {
        const c = colSel.value;
        addStep(c ? `Drop NA(${c})` : "Drop NA", c ? `df_w = df_w.dropna(subset=[${JSON.stringify(c)}])` : `df_w = df_w.dropna()`, "drop_na", c);
      }),
      mkBtn("Fill NA", () => {
        const c = colSel.value;
        addStep(c ? `Fill NA(${c})` : "Fill NA (med)", c ? `df_w[${JSON.stringify(c)}] = df_w[${JSON.stringify(c)}].fillna(df_w[${JSON.stringify(c)}].median())` : `df_w = df_w.fillna(df_w.median(numeric_only=True))`, "fill_na", c);
      }),
      mkBtn("Dedup", () => {
        const c = colSel.value;
        addStep(c ? `Dedup(${c})` : "Dedup", c ? `df_w = df_w.drop_duplicates(subset=[${JSON.stringify(c)}])` : `df_w = df_w.drop_duplicates()`, "dedup", c);
      }),
      mkBtn("One-Hot", () => {
        const c = colSel.value;
        addStep(c ? `One-Hot(${c})` : "One-Hot", c ? `df_w = pd.get_dummies(df_w, columns=[${JSON.stringify(c)}], dtype=int)` : `df_w = pd.get_dummies(df_w, dtype=int)`, "one_hot", c);
      }),
      mkBtn("Ordinal", () => {
        const c = colSel.value;
        addStep(c ? `Ordinal(${c})` : "Ordinal", c ? `df_w[${JSON.stringify(c)}] = pd.Categorical(df_w[${JSON.stringify(c)}]).codes` : `for _c in df_w.select_dtypes(include="object").columns: df_w[_c] = pd.Categorical(df_w[_c]).codes`, "ordinal", c);
      }),
      mkBtn("Scale 0-1", () => {
        const c = colSel.value;
        addStep(c ? `Scale 0-1(${c})` : "Scale 0-1", c ? `df_w[${JSON.stringify(c)}] = (df_w[${JSON.stringify(c)}] - df_w[${JSON.stringify(c)}].min()) / (df_w[${JSON.stringify(c)}].max() - df_w[${JSON.stringify(c)}].min())` : `_num = df_w.select_dtypes(include="number").columns\ndf_w[_num] = (df_w[_num] - df_w[_num].min()) / (df_w[_num].max() - df_w[_num].min())`, "scale_01", c);
      }),
      mkBtn("StdScale", () => {
        const c = colSel.value;
        addStep(c ? `StdScale(${c})` : "StdScale", c ? `df_w[${JSON.stringify(c)}] = (df_w[${JSON.stringify(c)}] - df_w[${JSON.stringify(c)}].mean()) / df_w[${JSON.stringify(c)}].std()` : `_num = df_w.select_dtypes(include="number").columns\ndf_w[_num] = (df_w[_num] - df_w[_num].mean()) / df_w[_num].std()`, "std_scale", c);
      }),
      mkBtn("Log1p", () => {
        const c = colSel.value;
        addStep(c ? `Log1p(${c})` : "Log1p", c ? `import numpy as np; df_w[${JSON.stringify(c)}] = np.log1p(df_w[${JSON.stringify(c)}].clip(lower=0))` : `import numpy as np; _num = df_w.select_dtypes(include="number").columns; df_w[_num] = np.log1p(df_w[_num].clip(lower=0))`, "log1p", c);
      }),
      mkBtn("+ Derive Col", () => { dw.derive_open = !dw.derive_open; render(); }, Boolean(dw.derive_open))
    );
    tbar.append(tLeft, tRight);

    const body = document.createElement("div");
    body.className = "bj-dw-scroll";

    if (viewMode === "stats") {
      const grid = document.createElement("div");
      grid.className = "bj-dw-stats-grid";
      cols.forEach((c) => {
        const card = document.createElement("div");
        card.className = "bj-dw-stat-card";
        const np = total > 0 ? ((Number(c.nulls || 0) / total) * 100).toFixed(1) : "0.0";
        const st = c.stats || {};
        card.innerHTML = `<div class="bj-dw-sc-hdr"><strong>${escapeHtml(c.name)}</strong><span class="bj-dw-col-meta">${escapeHtml(c.dtype)}</span></div>`
          + `<div class="bj-dw-col-meta">${Number(c.nulls || 0)} nulls (${np}%)</div>`
          + (st.mean !== undefined ? `<div class="bj-dw-stats">min: ${st.min} · max: ${st.max}<br/>mean: ${st.mean} · med: ${st.median}<br/>std: ${st.std}</div>` : `<div class="bj-dw-stats">Categorical / non-numeric</div>`)
          + buildSparkSvg(c.profile);
        grid.appendChild(card);
      });
      body.appendChild(grid);
    } else if (viewMode === "corr") {
      const res = computeLiveCorr(cols, rows);
      if (!res) {
        body.innerHTML = `<div class="bj-dw-empty">Need at least 2 numeric columns and 2 rows to compute Pearson correlation.</div>`;
      } else {
        const box = document.createElement("div");
        box.className = "bj-dw-corr-wrap";
        const tbl = document.createElement("table");
        tbl.className = "bj-dw-table";
        const th = document.createElement("thead");
        const htr = document.createElement("tr");
        htr.innerHTML = `<th></th>` + res.numCols.map((n) => `<th>${escapeHtml(n)}</th>`).join("");
        th.appendChild(htr);
        const tb = document.createElement("tbody");
        res.numCols.forEach((a) => {
          const tr = document.createElement("tr");
          let html = `<td><strong>${escapeHtml(a)}</strong></td>`;
          res.numCols.forEach((b) => {
            const r = res.matrix[a][b];
            const alpha = Number.isFinite(r) ? Math.min(0.65, Math.abs(r) * 0.65).toFixed(2) : 0;
            const bg = Number.isFinite(r) ? (r >= 0 ? `rgba(37,99,235,${alpha})` : `rgba(220,38,38,${alpha})`) : "transparent";
            html += `<td style="background:${bg};text-align:right">${Number.isFinite(r) ? r.toFixed(2) : "—"}</td>`;
          });
          tr.innerHTML = html;
          tb.appendChild(tr);
        });
        tbl.append(th, tb);
        const plist = document.createElement("div");
        plist.className = "bj-dw-pairs";
        plist.innerHTML = `<strong>Top Pairs (current page sample of ${rows.length} rows):</strong> `
          + res.pairs.slice(0, 6).map((p) => `${escapeHtml(p.a)} ↔ ${escapeHtml(p.b)} (<code>${p.r >= 0 ? "+" : ""}${p.r.toFixed(2)}</code>)`).join(" · ");
        box.append(tbl, plist);
        body.appendChild(box);
      }
    } else if (viewMode === "charts") {
      const chWrap = document.createElement("div");
      chWrap.className = "bj-dw-code-wrap";
      const fmtTick = (v) => {
        if (!Number.isFinite(v)) return "";
        const a = Math.abs(v);
        if (a >= 1e6) return (v / 1e6).toFixed(1) + "M";
        if (a >= 1e3) return (v / 1e3).toFixed(1) + "k";
        if (a >= 10) return v.toFixed(0);
        return v.toFixed(2);
      };
      const palette = ["#2563eb", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6", "#06b6d4", "#ec4899", "#84cc16"];
      const numCols = cols.filter((c) => /^(int|float|uint|double)/.test(String(c.dtype || "").toLowerCase()));
      const cType = dw.chart_type || "scatter";
      const xCol = dw.chart_x || (numCols[0] ? numCols[0].name : (cols[0] ? cols[0].name : ""));
      const yCol = dw.chart_y || (numCols[1] ? numCols[1].name : xCol);
      const hueCol = dw.chart_hue || "";
      const logX = Boolean(dw.chart_log_x);
      const logY = Boolean(dw.chart_log_y);
      const showTrend = dw.chart_trend !== false;
      if (!dw.chart_hidden_cats) dw.chart_hidden_cats = [];

      const fetchChart = () => {
        dw.chart_loading = true;
        render();
        rpc("chart_data", { var_name: vn, chart_type: cType, x_col: xCol, y_col: yCol, hue_col: hueCol, log_x: logX, log_y: logY, trendline: showTrend, max_points: 5000 })
          .then((r) => { dw.chart_data = (r && r.ok && r.result) ? r.result : null; dw.chart_loading = false; render(); })
          .catch(() => { dw.chart_loading = false; render(); });
      };
      const chartKey = `${cType}|${xCol}|${yCol}|${hueCol}|${logX}|${logY}|${showTrend}`;
      if (dw.chart_key !== chartKey && !dw.chart_loading) {
        dw.chart_key = chartKey;
        fetchChart();
      }

      const chBar = document.createElement("div");
      chBar.className = "bj-dw-group";
      const tSel = document.createElement("select"); tSel.className = "bj-dw-select";
      [["scatter", "Scatter"], ["hist", "Histogram + KDE"], ["box", "Box Plot"], ["bar", "Bar (Mean/Count)"], ["line", "Line"], ["hexbin", "2D Density / Hexbin"]].forEach(([v, l]) => {
        const o = document.createElement("option"); o.value = v; o.textContent = l; if (v === cType) o.selected = true; tSel.appendChild(o);
      });
      tSel.addEventListener("change", () => { dw.chart_type = tSel.value; dw.chart_key = ""; render(); });
      const mkColSel = (val, allowEmpty, emptyLbl, onCh) => {
        const s = document.createElement("select"); s.className = "bj-dw-select";
        if (allowEmpty) { const eo = document.createElement("option"); eo.value = ""; eo.textContent = emptyLbl; s.appendChild(eo); }
        cols.forEach((c) => { const o = document.createElement("option"); o.value = c.name; o.textContent = c.name; if (c.name === val) o.selected = true; s.appendChild(o); });
        s.addEventListener("change", () => { onCh(s.value); dw.chart_key = ""; render(); });
        return s;
      };
      const mkChk = (lbl, checked, onCh) => {
        const l = document.createElement("label"); l.className = "bj-dw-chk";
        const i = document.createElement("input"); i.type = "checkbox"; i.checked = checked;
        i.addEventListener("change", () => { onCh(i.checked); dw.chart_key = ""; render(); });
        l.append(i, document.createTextNode(" " + lbl));
        return l;
      };
      const snsCode = cType === "scatter"
        ? `import seaborn as sns, matplotlib.pyplot as plt\nsns.scatterplot(data=${vn}, x=${JSON.stringify(xCol)}, y=${JSON.stringify(yCol)}${hueCol ? `, hue=${JSON.stringify(hueCol)}` : ""}, alpha=0.6, s=22)${logX ? "\nplt.xscale('log')" : ""}${logY ? "\nplt.yscale('log')" : ""}\nplt.show()`
        : cType === "hist"
          ? `import seaborn as sns, matplotlib.pyplot as plt\nsns.histplot(data=${vn}, x=${JSON.stringify(xCol)}, kde=True, bins=24)${logX ? "\nplt.xscale('log')" : ""}\nplt.show()`
          : cType === "box"
            ? `import seaborn as sns, matplotlib.pyplot as plt\nsns.boxplot(data=${vn}${hueCol ? `, x=${JSON.stringify(hueCol)}` : ""}, y=${JSON.stringify(yCol)})\nplt.show()`
            : cType === "bar"
              ? `import seaborn as sns, matplotlib.pyplot as plt\nsns.barplot(data=${vn}, x=${JSON.stringify(xCol)}${yCol !== xCol ? `, y=${JSON.stringify(yCol)}` : ""})\nplt.show()`
              : `import seaborn as sns, matplotlib.pyplot as plt\nsns.lineplot(data=${vn}, y=${JSON.stringify(xCol)})\nplt.show()`;

      chBar.append(
        tSel,
        mkColSel(xCol, false, "", (v) => { dw.chart_x = v; }),
        (cType === "scatter" || cType === "box" || cType === "bar" || cType === "hexbin") ? mkColSel(yCol, false, "", (v) => { dw.chart_y = v; }) : document.createTextNode(""),
        mkColSel(hueCol, true, "Hue: None", (v) => { dw.chart_hue = v; dw.chart_hidden_cats = []; }),
        mkChk("OLS R²", showTrend, (v) => { dw.chart_trend = v; }),
        mkChk("Log X", logX, (v) => { dw.chart_log_x = v; }),
        mkChk("Log Y", logY, (v) => { dw.chart_log_y = v; }),
        mkBtn("Copy Seaborn Code", () => { if (navigator.clipboard) navigator.clipboard.writeText(snsCode); els.statusMsg.textContent = "Copied Seaborn/Matplotlib code"; })
      );

      const stage = document.createElement("div");
      stage.className = "bj-chart-stage";
      const cd = dw.chart_data;
      if (dw.chart_loading || !cd) {
        stage.innerHTML = `<div class="bj-dw-empty">Computing full-dataset chart across ${total.toLocaleString()} rows...</div>`;
      } else {
        const W = 740, H = 310, ml = 58, mr = 24, mt = 24, mb = 44;
        const pw = W - ml - mr, ph = H - mt - mb;
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
        svg.setAttribute("class", "bj-chart-svg");
        const tip = document.createElement("div");
        tip.className = "bj-chart-tip";
        tip.hidden = true;
        const showTip = (ev, html) => {
          tip.innerHTML = html; tip.hidden = false;
          const r = stage.getBoundingClientRect();
          tip.style.left = Math.min(r.width - 180, Math.max(8, ev.clientX - r.left + 12)) + "px";
          tip.style.top = Math.max(8, ev.clientY - r.top - 36) + "px";
        };
        const hideTip = () => { tip.hidden = true; };

        const addAxes = (x0, x1, y0, y1, xl, yl) => {
          let g = `<rect x="${ml}" y="${mt}" width="${pw}" height="${ph}" fill="var(--bg-surface)" stroke="var(--border)"/>`;
          for (let i = 0; i <= 4; i++) {
            const yy = mt + (i / 4) * ph;
            const yv = y1 - (i / 4) * (y1 - y0);
            g += `<line x1="${ml}" y1="${yy.toFixed(1)}" x2="${ml + pw}" y2="${yy.toFixed(1)}" stroke="var(--border)" stroke-dasharray="3,3"/>`;
            g += `<text x="${ml - 7}" y="${(yy + 4).toFixed(1)}" text-anchor="end" font-size="10" fill="var(--ink-muted)">${fmtTick(yv)}</text>`;
            const xx = ml + (i / 4) * pw;
            const xv = x0 + (i / 4) * (x1 - x0);
            g += `<line x1="${xx.toFixed(1)}" y1="${mt}" x2="${xx.toFixed(1)}" y2="${mt + ph}" stroke="var(--border)" stroke-dasharray="3,3"/>`;
            g += `<text x="${xx.toFixed(1)}" y="${mt + ph + 15}" text-anchor="middle" font-size="10" fill="var(--ink-muted)">${fmtTick(xv)}</text>`;
          }
          g += `<text x="${ml + pw / 2}" y="${H - 8}" text-anchor="middle" font-size="11" font-weight="600" fill="var(--ink)">${escapeHtml(xl)}</text>`;
          g += `<text x="15" y="${mt + ph / 2}" text-anchor="middle" font-size="11" font-weight="600" fill="var(--ink)" transform="rotate(-90 15 ${mt + ph / 2})">${escapeHtml(yl)}</text>`;
          return g;
        };

        if (cType === "scatter" && Array.isArray(cd.points) && cd.points.length) {
          const cats = cd.categories || [];
          const visPts = cd.points.filter((p) => !p[2] || !dw.chart_hidden_cats.includes(p[2]));
          const xs = visPts.map((p) => p[0]), ys = visPts.map((p) => p[1]);
          const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
          const sx = (v) => ml + ((v - x0) / Math.max(1e-9, x1 - x0)) * pw;
          const sy = (v) => mt + ph - ((v - y0) / Math.max(1e-9, y1 - y0)) * ph;
          let inner = addAxes(x0, x1, y0, y1, `${cd.x_col}${logX ? " (log10)" : ""}`, `${cd.y_col}${logY ? " (log10)" : ""}`);
          visPts.forEach((p, idx) => {
            const ci = cats.length ? Math.max(0, cats.indexOf(p[2])) : 0;
            const col = palette[ci % palette.length];
            inner += `<circle class="bj-pt" data-i="${idx}" cx="${sx(p[0]).toFixed(1)}" cy="${sy(p[1]).toFixed(1)}" r="2.7" fill="${col}" opacity="0.62"/>`;
          });
          if (showTrend && cd.trend) {
            const ty0 = cd.trend.slope * x0 + cd.trend.intercept;
            const ty1 = cd.trend.slope * x1 + cd.trend.intercept;
            inner += `<line x1="${sx(x0).toFixed(1)}" y1="${sy(ty0).toFixed(1)}" x2="${sx(x1).toFixed(1)}" y2="${sy(ty1).toFixed(1)}" stroke="#ef4444" stroke-width="2" stroke-dasharray="5,3"/>`;
            inner += `<rect x="${ml + pw - 96}" y="${mt + 8}" width="88" height="22" rx="4" fill="rgba(17,24,39,0.82)"/><text x="${ml + pw - 52}" y="${mt + 23}" text-anchor="middle" font-size="11" font-weight="600" fill="#fff">R² = ${cd.trend.r2}</text>`;
          }
          svg.innerHTML = inner;
          svg.addEventListener("mousemove", (ev) => {
            const t = ev.target;
            if (t && t.classList && t.classList.contains("bj-pt")) {
              const p = visPts[Number(t.dataset.i)];
              showTip(ev, `<strong>Row #${escapeHtml(p[3])}</strong><br/>${escapeHtml(cd.x_col)}: ${fmtTick(p[0])}<br/>${escapeHtml(cd.y_col)}: ${fmtTick(p[1])}${p[2] ? `<br/>${escapeHtml(cd.hue_col)}: ${escapeHtml(p[2])}` : ""}`);
            } else hideTip();
          });
          svg.addEventListener("mouseleave", hideTip);
          if (cats.length) {
            const leg = document.createElement("div"); leg.className = "bj-chart-legend";
            cats.forEach((cat, i) => {
              const hidden = dw.chart_hidden_cats.includes(cat);
              const chip = document.createElement("button"); chip.type = "button";
              chip.className = "bj-leg-chip" + (hidden ? " off" : "");
              chip.innerHTML = `<span class="bj-leg-dot" style="background:${palette[i % palette.length]}"></span>${escapeHtml(cat)}`;
              chip.addEventListener("click", () => {
                dw.chart_hidden_cats = hidden ? dw.chart_hidden_cats.filter((c) => c !== cat) : [...dw.chart_hidden_cats, cat];
                render();
              });
              leg.appendChild(chip);
            });
            chWrap.append(chBar, leg, stage);
            stage.append(svg, tip);
            body.appendChild(chWrap);
            chWrap._done = true;
          }
        } else if (cType === "hist" && Array.isArray(cd.bins)) {
          const edges = cd.edges || [0, 1];
          const x0 = edges[0], x1 = edges[edges.length - 1], y1 = Math.max(1, ...cd.bins);
          let inner = addAxes(x0, x1, 0, y1, `${cd.x_col}${logX ? " (log10)" : ""}`, "Count");
          const bw = pw / Math.max(1, cd.bins.length);
          cd.bins.forEach((v, i) => {
            const bh = (v / y1) * ph;
            inner += `<rect class="bj-bar" data-i="${i}" x="${(ml + i * bw + 1).toFixed(1)}" y="${(mt + ph - bh).toFixed(1)}" width="${Math.max(2, bw - 2).toFixed(1)}" height="${bh.toFixed(1)}" rx="2" fill="var(--accent)" opacity="0.72"/>`;
          });
          if (Array.isArray(cd.kde) && cd.kde.length) {
            const d = cd.kde.map(([kx, ky], i) => `${i === 0 ? "M" : "L"}${(ml + ((kx - x0) / Math.max(1e-9, x1 - x0)) * pw).toFixed(1)},${(mt + ph - (ky / y1) * ph).toFixed(1)}`).join(" ");
            inner += `<path d="${d}" fill="none" stroke="#ef4444" stroke-width="2.2"/>`;
          }
          svg.innerHTML = inner;
          svg.addEventListener("mousemove", (ev) => {
            const t = ev.target;
            if (t && t.classList && t.classList.contains("bj-bar")) {
              const i = Number(t.dataset.i);
              showTip(ev, `<strong>Bin ${i + 1}</strong><br/>${fmtTick(edges[i])} – ${fmtTick(edges[i + 1])}<br/>Count: ${cd.bins[i].toLocaleString()}`);
            } else hideTip();
          });
          svg.addEventListener("mouseleave", hideTip);
        } else if (cType === "box" && Array.isArray(cd.groups) && cd.groups.length) {
          const y0 = Math.min(...cd.groups.map((g) => g.min)), y1 = Math.max(...cd.groups.map((g) => g.max));
          const sy = (v) => mt + ph - ((v - y0) / Math.max(1e-9, y1 - y0)) * ph;
          let inner = addAxes(0, cd.groups.length, y0, y1, cd.hue_col || "Group", cd.y_col);
          const gw = pw / cd.groups.length;
          cd.groups.forEach((g, i) => {
            const cx = ml + i * gw + gw / 2, hw = Math.min(28, gw * 0.34);
            const col = palette[i % palette.length];
            inner += `<line x1="${cx}" y1="${sy(g.min).toFixed(1)}" x2="${cx}" y2="${sy(g.max).toFixed(1)}" stroke="${col}" stroke-width="1.5"/>`;
            inner += `<rect class="bj-box" data-i="${i}" x="${(cx - hw).toFixed(1)}" y="${sy(g.q3).toFixed(1)}" width="${(hw * 2).toFixed(1)}" height="${Math.max(2, sy(g.q1) - sy(g.q3)).toFixed(1)}" fill="${col}" fill-opacity="0.32" stroke="${col}" stroke-width="1.8" rx="2"/>`;
            inner += `<line x1="${(cx - hw).toFixed(1)}" y1="${sy(g.med).toFixed(1)}" x2="${(cx + hw).toFixed(1)}" y2="${sy(g.med).toFixed(1)}" stroke="${col}" stroke-width="2.4"/>`;
            inner += `<text x="${cx}" y="${mt + ph + 15}" text-anchor="middle" font-size="9.5" fill="var(--ink-muted)">${escapeHtml(g.label)}</text>`;
          });
          svg.innerHTML = inner;
          svg.addEventListener("mousemove", (ev) => {
            const t = ev.target;
            if (t && t.classList && t.classList.contains("bj-box")) {
              const g = cd.groups[Number(t.dataset.i)];
              showTip(ev, `<strong>${escapeHtml(g.label)}</strong> (n=${g.n})<br/>min:${g.min} · Q1:${g.q1}<br/>med:${g.med} · Q3:${g.q3}<br/>max:${g.max} · out:${g.outliers}`);
            } else hideTip();
          });
          svg.addEventListener("mouseleave", hideTip);
        } else if (cType === "hexbin" && Array.isArray(cd.grid)) {
          const xe = cd.x_edges, ye = cd.y_edges, mx = Math.max(1, cd.max_count);
          let inner = addAxes(xe[0], xe[xe.length - 1], ye[0], ye[ye.length - 1], cd.x_col, cd.y_col);
          const cw = pw / cd.grid.length, ch = ph / cd.grid[0].length;
          cd.grid.forEach((row, i) => row.forEach((cnt, j) => {
            if (cnt > 0) {
              const op = Math.min(0.95, 0.14 + (cnt / mx) * 0.85).toFixed(2);
              inner += `<rect x="${(ml + i * cw).toFixed(1)}" y="${(mt + ph - (j + 1) * ch).toFixed(1)}" width="${cw.toFixed(1)}" height="${ch.toFixed(1)}" fill="#2563eb" opacity="${op}"><title>Count: ${cnt}</title></rect>`;
            }
          }));
          svg.innerHTML = inner;
        } else if (cType === "bar" && Array.isArray(cd.bars)) {
          const y1 = Math.max(1, ...cd.bars.map((b) => b.val));
          let inner = addAxes(0, cd.bars.length, 0, y1, cd.x_col, cd.y_col || "Count");
          const bw = pw / Math.max(1, cd.bars.length);
          cd.bars.forEach((b, i) => {
            const bh = (b.val / y1) * ph;
            inner += `<rect x="${(ml + i * bw + 3).toFixed(1)}" y="${(mt + ph - bh).toFixed(1)}" width="${Math.max(4, bw - 6).toFixed(1)}" height="${bh.toFixed(1)}" rx="2" fill="var(--accent)" opacity="0.82"><title>${escapeHtml(b.label)}: ${b.val}</title></rect>`;
          });
          svg.innerHTML = inner;
        } else if (cType === "line" && Array.isArray(cd.series) && cd.series.length) {
          const ys = cd.series.map((p) => p[1]);
          const y0 = Math.min(...ys), y1 = Math.max(...ys);
          let inner = addAxes(0, cd.sampled_from || ys.length, y0, y1, "Row Index", cd.x_col);
          const d = cd.series.map(([rx, ry], i) => `${i === 0 ? "M" : "L"}${(ml + (i / Math.max(1, cd.series.length - 1)) * pw).toFixed(1)},${(mt + ph - ((ry - y0) / Math.max(1e-9, y1 - y0)) * ph).toFixed(1)}`).join(" ");
          inner += `<path d="${d}" fill="none" stroke="var(--accent)" stroke-width="2"/>`;
          svg.innerHTML = inner;
        }
        if (!chWrap._done) {
          const footBar = document.createElement("div");
          footBar.className = "bj-dw-group";
          const sampTxt = cd.sampled_from ? `Full-dataset: ${cd.sampled_from.toLocaleString()} valid rows` : `${total.toLocaleString()} rows`;
          const dlSvg = mkBtn("Download SVG", () => {
            const blob = new Blob([svg.outerHTML], { type: "image/svg+xml" });
            const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = `${vn}_${cType}.svg`; a.click();
          });
          footBar.append(Object.assign(document.createElement("span"), { className: "bj-dw-col-meta", textContent: sampTxt }), dlSvg);
          stage.append(svg, tip);
          chWrap.append(chBar, stage, footBar);
          body.appendChild(chWrap);
        }
      }
      if (!body.contains(chWrap)) { chWrap.append(chBar, stage); body.appendChild(chWrap); }
    } else if (viewMode === "compare") {
      const cmpWrap = document.createElement("div");
      cmpWrap.className = "bj-dw-code-wrap";
      const cmpBase = dw.cmp_base || vn;
      const cmpTarget = dw.cmp_target || "__staged__";
      const cmpSub = dw.cmp_sub || "schema";
      const cmpColA = dw.cmp_col || "";
      const cmpColB = dw.cmp_col_b || "";
      const stagedCode = dw.steps.filter((s) => s.enabled).map((s) => s.code).join("\n");
      const cmpKey = `${cmpBase}|${cmpTarget}|${stagedCode}|${cmpColA}|${cmpColB}`;
      if (dw.cmp_key !== cmpKey && !dw.cmp_loading) {
        dw.cmp_key = cmpKey;
        dw.cmp_loading = true;
        rpc("compare_data", { base_var: cmpBase, target_var: cmpTarget, staged_code: stagedCode, col_name: cmpColA, col_b: cmpColB })
          .then((r) => { dw.cmp_data = (r && r.ok && r.result) ? r.result : null; dw.cmp_loading = false; render(); })
          .catch(() => { dw.cmp_loading = false; render(); });
      }
      const ctrl = document.createElement("div");
      ctrl.className = "bj-dw-group";
      const mkDsSelect = (selectedVal, onChange) => {
        const s = document.createElement("select"); s.className = "bj-dw-select";
        const rawOpt = document.createElement("option"); rawOpt.value = vn; rawOpt.textContent = `${vn} (raw)`;
        if (selectedVal === vn) rawOpt.selected = true;
        const stOpt = document.createElement("option"); stOpt.value = "__staged__"; stOpt.textContent = `${vn} (staged pipeline)`;
        if (selectedVal === "__staged__") stOpt.selected = true;
        s.append(rawOpt, stOpt);
        ((dw.cmp_data && dw.cmp_data.df_vars) || []).forEach((v) => {
          if (v !== vn) {
            const o = document.createElement("option"); o.value = v; o.textContent = v;
            if (v === selectedVal) o.selected = true;
            s.appendChild(o);
          }
        });
        s.addEventListener("change", () => { onChange(s.value); dw.cmp_key = ""; render(); });
        return s;
      };
      const baseSel = mkDsSelect(cmpBase, (v) => { dw.cmp_base = v; });
      const tgtSel = mkDsSelect(cmpTarget, (v) => { dw.cmp_target = v; });
      const swapBtn = mkBtn("⇄ Swap", () => {
        const oldB = cmpBase;
        dw.cmp_base = cmpTarget;
        dw.cmp_target = oldB;
        dw.cmp_key = "";
        render();
      });
      ctrl.append(
        Object.assign(document.createElement("span"), { className: "bj-dw-col-meta", textContent: "Baseline:" }),
        baseSel,
        swapBtn,
        Object.assign(document.createElement("span"), { className: "bj-dw-col-meta", textContent: "Target:" }),
        tgtSel,
        mkBtn("Schema & Stats Diff", () => { dw.cmp_sub = "schema"; render(); }, cmpSub === "schema"),
        mkBtn("Distribution Overlay", () => { dw.cmp_sub = "dist"; render(); }, cmpSub === "dist"),
        mkBtn("Row & Cell Diffs", () => { dw.cmp_sub = "rows"; render(); }, cmpSub === "rows")
      );
      cmpWrap.appendChild(ctrl);

      const d = dw.cmp_data;
      if (dw.cmp_loading || !d) {
        cmpWrap.appendChild(Object.assign(document.createElement("div"), { className: "bj-dw-empty", textContent: "Computing side-by-side dataset diff..." }));
      } else {
        const bk = d.base_kpi, tk = d.tgt_kpi;
        const deltaBadge = (a, b, unit = "") => {
          const df = Number((b - a).toFixed(2));
          if (df === 0) return `<span class="bj-delta same">no change</span>`;
          const cls = df > 0 ? "pos" : "neg";
          return `<span class="bj-delta ${cls}">${df > 0 ? "+" : ""}${df}${unit}</span>`;
        };
        const kpi = document.createElement("div"); kpi.className = "bj-kpi-strip";
        kpi.innerHTML = `<div class="bj-kpi-card"><div class="bj-kpi-lbl">Rows</div><div class="bj-kpi-val">${bk.rows.toLocaleString()} → ${tk.rows.toLocaleString()}</div>${deltaBadge(bk.rows, tk.rows)}</div>`
          + `<div class="bj-kpi-card"><div class="bj-kpi-lbl">Columns</div><div class="bj-kpi-val">${bk.cols} → ${tk.cols}</div>${deltaBadge(bk.cols, tk.cols)}</div>`
          + `<div class="bj-kpi-card"><div class="bj-kpi-lbl">Total Nulls</div><div class="bj-kpi-val">${bk.nulls.toLocaleString()} → ${tk.nulls.toLocaleString()}</div>${deltaBadge(bk.nulls, tk.nulls)}</div>`
          + `<div class="bj-kpi-card"><div class="bj-kpi-lbl">Memory</div><div class="bj-kpi-val">${bk.mem_mb} MB → ${tk.mem_mb} MB</div>${deltaBadge(bk.mem_mb, tk.mem_mb, " MB")}</div>`;
        cmpWrap.appendChild(kpi);

        if (cmpSub === "dist" && d.overlay) {
          const ov = d.overlay;
          const colBar = document.createElement("div"); colBar.className = "bj-dw-group";
          const colSelA = document.createElement("select"); colSelA.className = "bj-dw-select";
          (d.num_cols_b || d.num_cols || []).forEach((cn) => { const o = document.createElement("option"); o.value = cn; o.textContent = cn; if (cn === ov.col) o.selected = true; colSelA.appendChild(o); });
          colSelA.addEventListener("change", () => { dw.cmp_col = colSelA.value; dw.cmp_key = ""; render(); });
          const colSelB = document.createElement("select"); colSelB.className = "bj-dw-select";
          (d.num_cols_t || d.num_cols || []).forEach((cn) => { const o = document.createElement("option"); o.value = cn; o.textContent = cn; if (cn === ov.col_b) o.selected = true; colSelB.appendChild(o); });
          colSelB.addEventListener("change", () => { dw.cmp_col_b = colSelB.value; dw.cmp_key = ""; render(); });
          colBar.append(
            Object.assign(document.createElement("span"), { className: "bj-dw-col-meta", textContent: "Col A (Baseline):" }),
            colSelA,
            Object.assign(document.createElement("span"), { className: "bj-dw-col-meta", textContent: "vs Col B (Target):" }),
            colSelB
          );
          const leg = document.createElement("div"); leg.className = "bj-chart-legend";
          leg.innerHTML = `<span class="bj-leg-chip"><span class="bj-leg-dot" style="background:rgba(37,99,235,0.85)"></span>Baseline: ${escapeHtml(ov.col)}</span>`
            + `<span class="bj-leg-chip"><span class="bj-leg-dot" style="background:rgba(16,185,129,0.85)"></span>Target: ${escapeHtml(ov.col_b || ov.col)}</span>`;
          cmpWrap.append(colBar, leg);

          const W = 740, H = 260, ml = 54, mr = 20, mt = 18, mb = 40;
          const pw = W - ml - mr, ph = H - mt - mb;
          const mx = Math.max(1, ...ov.base_bins, ...ov.tgt_bins);
          const edges = ov.edges || [0, 1];
          const e0 = edges[0], e1 = edges[edges.length - 1];
          const fmtTick = (v) => { const a = Math.abs(v); return a >= 1e6 ? (v / 1e6).toFixed(1) + "M" : a >= 1e3 ? (v / 1e3).toFixed(1) + "k" : a >= 10 ? v.toFixed(0) : v.toFixed(2); };
          let grid = `<rect x="${ml}" y="${mt}" width="${pw}" height="${ph}" fill="var(--bg-surface)" stroke="var(--border)"/>`;
          for (let i = 0; i <= 4; i++) {
            const yy = mt + (i / 4) * ph, yv = mx * (1 - i / 4);
            grid += `<line x1="${ml}" y1="${yy.toFixed(1)}" x2="${ml + pw}" y2="${yy.toFixed(1)}" stroke="var(--border)" stroke-dasharray="3,3"/>`;
            grid += `<text x="${ml - 7}" y="${(yy + 4).toFixed(1)}" text-anchor="end" font-size="10" fill="var(--ink-muted)">${fmtTick(yv)}</text>`;
            const xx = ml + (i / 4) * pw, xv = e0 + (i / 4) * (e1 - e0);
            grid += `<line x1="${xx.toFixed(1)}" y1="${mt}" x2="${xx.toFixed(1)}" y2="${mt + ph}" stroke="var(--border)" stroke-dasharray="3,3"/>`;
            grid += `<text x="${xx.toFixed(1)}" y="${mt + ph + 15}" text-anchor="middle" font-size="10" fill="var(--ink-muted)">${fmtTick(xv)}</text>`;
          }
          const bw = pw / ov.base_bins.length;
          const bars = ov.base_bins.map((b, i) => {
            const t = ov.tgt_bins[i];
            const bh = (b / mx) * ph, th = (t / mx) * ph;
            return `<rect x="${(ml + i * bw + 1).toFixed(1)}" y="${(mt + ph - bh).toFixed(1)}" width="${Math.max(2, bw - 2).toFixed(1)}" height="${bh.toFixed(1)}" fill="rgba(37,99,235,0.45)"><title>Base [${fmtTick(edges[i])}–${fmtTick(edges[i + 1])}]: ${b}</title></rect>`
              + `<rect x="${(ml + i * bw + 1).toFixed(1)}" y="${(mt + ph - th).toFixed(1)}" width="${Math.max(2, bw - 2).toFixed(1)}" height="${th.toFixed(1)}" fill="rgba(16,185,129,0.45)"><title>Target [${fmtTick(edges[i])}–${fmtTick(edges[i + 1])}]: ${t}</title></rect>`;
          }).join("");
          const box = document.createElement("div");
          box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" class="bj-chart-svg">${grid}${bars}<text x="${ml + pw / 2}" y="${H - 6}" text-anchor="middle" font-size="11" font-weight="600" fill="var(--ink)">${escapeHtml(ov.col)} vs ${escapeHtml(ov.col_b || ov.col)}</text><text x="14" y="${mt + ph / 2}" text-anchor="middle" font-size="11" font-weight="600" fill="var(--ink)" transform="rotate(-90 14 ${mt + ph / 2})">Count</text></svg>`;
          cmpWrap.appendChild(box);
        } else if (cmpSub === "rows") {
          const rbox = document.createElement("div");
          if (!d.row_diffs || !d.row_diffs.length) {
            rbox.innerHTML = `<div class="bj-dw-empty">No row/cell differences in sample (apply a Wrangler step to see live inline diffs).</div>`;
          } else {
            rbox.innerHTML = `<table class="bj-dw-table"><thead><tr><th>Row</th><th>Status</th><th>Changes (old → new)</th></tr></thead><tbody>`
              + d.row_diffs.map((rd) => `<tr class="${rd.kind === "dropped" ? "bj-row-dropped" : ""}"><td>${escapeHtml(rd.row)}</td><td>${escapeHtml(rd.kind)}</td><td>${rd.changes.map((c) => `<strong>${escapeHtml(c.col)}</strong>: <span class="bj-diff-old">${escapeHtml(c.before)}</span> → <span class="bj-diff-new">${escapeHtml(c.after)}</span>`).join(" · ") || "—"}</td></tr>`).join("")
              + `</tbody></table>`;
          }
          cmpWrap.appendChild(rbox);
        } else {
          const stbl = document.createElement("table");
          stbl.className = "bj-dw-table";
          stbl.innerHTML = `<thead><tr><th>Column</th><th>Status</th><th>Dtype</th><th>Null %</th><th>Mean (Base → Tgt)</th><th>Std</th></tr></thead><tbody>`
            + d.schema.map((sc) => `<tr><td><strong>${escapeHtml(sc.name)}</strong></td><td><span class="bj-delta ${sc.status === "added" ? "pos" : sc.status === "removed" ? "neg" : "same"}">${sc.status}</span></td><td>${escapeHtml(sc.base_dtype)} → ${escapeHtml(sc.tgt_dtype)}</td><td>${sc.base_null_pct ?? "—"}% → ${sc.tgt_null_pct ?? "—"}%</td><td>${sc.base_mean ?? "—"} → ${sc.tgt_mean ?? "—"}</td><td>${sc.base_std ?? "—"} → ${sc.tgt_std ?? "—"}</td></tr>`).join("")
            + `</tbody>`;
          cmpWrap.appendChild(stbl);
        }
      }
      body.appendChild(cmpWrap);
    } else if (viewMode === "code") {
      const codeStr = buildPipelineCode();
      const cwrap = document.createElement("div");
      cwrap.className = "bj-dw-code-wrap";
      const pre = document.createElement("pre");
      pre.className = "bj-dw-code";
      pre.textContent = codeStr;
      const acts = document.createElement("div");
      acts.className = "bj-dw-group";
      acts.append(
        mkBtn("Insert & Run Below", () => insertCode(codeStr, true), true),
        mkBtn("Insert as Cell", () => insertCode(codeStr, false)),
        mkBtn("Copy Code", () => { if (navigator.clipboard) navigator.clipboard.writeText(codeStr); els.statusMsg.textContent = "Copied Pandas pipeline code"; })
      );
      cwrap.append(pre, acts);
      body.appendChild(cwrap);
    } else {
      const table = document.createElement("table");
      table.className = "bj-dw-table";
      if (dw.transposed) {
        const thead = document.createElement("thead");
        const htr = document.createElement("tr");
        htr.innerHTML = `<th class="bj-dw-idx">Column</th><th>Type</th>` + rows.slice(0, 8).map((_, ri) => `<th>Row ${page * pageSize + ri + 1}</th>`).join("");
        thead.appendChild(htr);
        const tbody = document.createElement("tbody");
        cols.forEach((c) => {
          const tr = document.createElement("tr");
          tr.innerHTML = `<td class="bj-dw-idx"><strong>${escapeHtml(c.name)}</strong></td><td>${escapeHtml(c.dtype)}</td>` + rows.slice(0, 8).map((r) => `<td>${r[c.name] == null ? '<span class="bj-dw-null-pill">NULL</span>' : escapeHtml(String(r[c.name]))}</td>`).join("");
          tbody.appendChild(tr);
        });
        table.append(thead, tbody);
        body.appendChild(table);
      } else {
      const visCols = [...cols.filter((c) => dw.pinned_cols.includes(c.name) && !dw.hidden_cols.includes(c.name)), ...cols.filter((c) => !dw.pinned_cols.includes(c.name) && !dw.hidden_cols.includes(c.name))];
      const thead = document.createElement("thead");
      const htr = document.createElement("tr");
      const idxTh = document.createElement("th");
      idxTh.className = "bj-dw-idx";
      idxTh.textContent = "#";
      htr.appendChild(idxTh);
      visCols.forEach((c) => {
        const th = document.createElement("th");
        const arrow = dw.sort_col === c.name ? (dw.sort_asc ? " ▲" : " ▼") : "";
        const pinMark = dw.pinned_cols.includes(c.name) ? " 📌" : "";
        const np = total > 0 ? ((Number(c.nulls || 0) / total) * 100).toFixed(0) : "0";
        const dtLow = String(c.dtype || "").toLowerCase();
        const dtKind = /^(int|float|uint|double)/.test(dtLow) ? "num" : /date|time/.test(dtLow) ? "date" : "str";
        const dtLabel = dtKind === "num" ? "num" : dtKind === "date" ? "date" : "str";
        th.title = `${c.name} (${c.dtype}) — Click to sort`;
        th.innerHTML = `<span class="bj-dw-col-title">${escapeHtml(c.name)}${pinMark}${arrow}</span><span class="bj-dw-dtype-badge bj-dw-dt-${dtKind}">${dtLabel}</span><span class="bj-dw-col-meta">${c.nulls || 0} null (${np}%)</span>${buildSparkSvg(c.profile)}`;
        th.addEventListener("click", () => {
          const nextAsc = dw.sort_col === c.name ? !dw.sort_asc : true;
          openInlineWrangler(cellIdx, vn, { page: 0, pageSize, search: dw.search, filterCol: dw.filter_col, sortCol: c.name, sortAsc: nextAsc, includeSummary: dw.include_summary, viewMode: "grid" });
        });
        htr.appendChild(th);
      });
      thead.appendChild(htr);

      const tbody = document.createElement("tbody");
      rows.forEach((r, ri) => {
        const tr = document.createElement("tr");
        const itd = document.createElement("td");
        itd.className = "bj-dw-idx";
        itd.textContent = String(page * pageSize + ri + 1);
        tr.appendChild(itd);
        visCols.forEach((c) => {
          const td = document.createElement("td");
          const raw = r[c.name];
          const isNull = raw == null || raw === "NaN" || raw === "nan" || raw === "";
          const dtLow = String(c.dtype || "").toLowerCase();
          const isNum = /^(int|float|uint|double)/.test(dtLow);
          if (isNum) td.classList.add("bj-dw-num");
          if (isNull) {
            td.classList.add("bj-dw-null");
            td.innerHTML = '<span class="bj-dw-null-pill">NULL</span>';
          } else {
            td.textContent = isNum && typeof raw === "number" && !Number.isInteger(raw) ? raw.toFixed(4).replace(/\.?0+$/, "") : String(raw);
            td.title = `${String(raw)} (double-click to edit)`;
            td.addEventListener("click", (ev) => {
              if (ev.shiftKey && dw._selCol === c.name) {
                const vals = rows.map((rr) => rr[c.name]).filter((v) => v != null && v !== "");
                const nums = vals.map(Number).filter((n) => Number.isFinite(n));
                const stats = nums.length ? `Count:${vals.length} · Sum:${nums.reduce((a, b) => a + b, 0).toFixed(2)} · Mean:${(nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(2)} · Min:${Math.min(...nums)} · Max:${Math.max(...nums)}` : `Count:${vals.length} · Distinct:${new Set(vals).size}`;
                els.statusMsg.textContent = `${c.name} → ${stats}`;
                return;
              }
              dw._selCol = c.name;
              table.querySelectorAll(".bj-dw-selected").forEach((el) => el.classList.remove("bj-dw-selected"));
              td.classList.add("bj-dw-selected");
              if (navigator.clipboard) navigator.clipboard.writeText(String(raw));
              els.statusMsg.textContent = `R${page * pageSize + ri + 1} · ${c.name} = ${String(raw).slice(0, 60)} (copied)`;
            });
            td.addEventListener("dblclick", () => {
              const inp = document.createElement("input");
              inp.type = "text"; inp.value = String(raw); inp.className = "bj-dw-input"; inp.style.width = "100%";
              td.textContent = ""; td.appendChild(inp); inp.focus();
              const commit = () => {
                const nv = inp.value;
                if (nv !== String(raw)) {
                  r[c.name] = isNum && !Number.isNaN(Number(nv)) ? Number(nv) : nv;
                  const pyVal = isNum && !Number.isNaN(Number(nv)) ? nv : JSON.stringify(nv);
                  addStep(`Edit[${page * pageSize + ri},${c.name}]`, `df_w.loc[${page * pageSize + ri}, ${JSON.stringify(c.name)}] = ${pyVal}`, "cell_edit", c.name);
                } else { render(); }
              };
              inp.addEventListener("keydown", (e) => { if (e.key === "Enter") commit(); if (e.key === "Escape") render(); });
              inp.addEventListener("blur", commit);
            });
          }
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
      table.append(thead, tbody);
      body.appendChild(table);
      }
    }

    const foot = document.createElement("div");
    foot.className = "bj-dw-foot";
    const startRow = total === 0 ? 0 : page * pageSize + 1;
    const endRow = Math.min(total, (page + 1) * pageSize);
    const info = document.createElement("span");
    info.textContent = `Showing ${startRow.toLocaleString()}–${endRow.toLocaleString()} of ${total.toLocaleString()} · Page ${page + 1} / ${totalPages}`;
    const nav = document.createElement("div");
    nav.className = "bj-dw-group";
    const psSel = document.createElement("select");
    psSel.className = "bj-dw-select";
    [25, 50, 100].forEach((sz) => {
      const o = document.createElement("option");
      o.value = String(sz); o.textContent = `${sz}/pg`;
      if (sz === pageSize) o.selected = true;
      psSel.appendChild(o);
    });
    psSel.addEventListener("change", () => openInlineWrangler(cellIdx, vn, { page: 0, pageSize: Number(psSel.value), search: dw.search, filterCol: dw.filter_col, sortCol: dw.sort_col, sortAsc: dw.sort_asc, includeSummary: dw.include_summary }));
    const prev = mkBtn("Prev", () => { if (page > 0) openInlineWrangler(cellIdx, vn, { page: page - 1, pageSize, search: dw.search, filterCol: dw.filter_col, sortCol: dw.sort_col, sortAsc: dw.sort_asc, includeSummary: dw.include_summary }); });
    const next = mkBtn("Next", () => { if (page + 1 < totalPages) openInlineWrangler(cellIdx, vn, { page: page + 1, pageSize, search: dw.search, filterCol: dw.filter_col, sortCol: dw.sort_col, sortAsc: dw.sort_asc, includeSummary: dw.include_summary }); });
    nav.append(mkBtn("Copy CSV", () => copyAs("csv")), mkBtn("Copy MD", () => copyAs("md")), mkBtn("Copy JSON", () => copyAs("json")), psSel, prev, next);
    foot.append(info, nav);

    wrap.append(bar, tbar);

    // Automated Data Health & ML Readiness Alert Strip
    if (!dw.health_dismissed && total > 0) {
      const highNullCols = cols.filter((c) => Number(c.nulls || 0) / total > 0.05);
      if (highNullCols.length > 0) {
        const strip = document.createElement("div");
        strip.className = "bj-dw-bar bj-dw-health";
        strip.innerHTML = `<span><strong>Health Alert:</strong> ${highNullCols.map((c) => `${escapeHtml(c.name)} (${((c.nulls / total) * 100).toFixed(1)}% null)`).slice(0, 3).join(", ")}</span>`;
        const hBtns = document.createElement("div");
        hBtns.className = "bj-dw-group";
        hBtns.append(
          mkBtn("Fix: Fill Median", () => addStep("Fill NA (med)", `df_w = df_w.fillna(df_w.median(numeric_only=True))`, "fill_na")),
          mkBtn("×", () => { dw.health_dismissed = true; render(); })
        );
        strip.appendChild(hBtns);
        wrap.appendChild(strip);
      }
    }

    // Pipeline Steps Bar
    if (dw.steps.length > 0) {
      const sbar = document.createElement("div");
      sbar.className = "bj-dw-bar bj-dw-steps";
      sbar.innerHTML = `<span class="bj-dw-col-meta"><strong>Pipeline:</strong></span>`;
      const sgrp = document.createElement("div");
      sgrp.className = "bj-dw-group";
      dw.steps.forEach((st, idx) => {
        const pill = document.createElement("span");
        pill.className = "bj-step-pill" + (st.enabled ? " on" : "");
        pill.innerHTML = `${idx + 1}. ${escapeHtml(st.label)} ${st.enabled ? "✓" : "○"}`;
        pill.style.cursor = "pointer";
        pill.addEventListener("click", () => { st.enabled = !st.enabled; render(); });
        const rm = mkBtn("×", () => { dw.steps.splice(idx, 1); render(); });
        sgrp.append(pill, rm);
      });
      sbar.appendChild(sgrp);
      wrap.appendChild(sbar);
    }

    // Column Manager Drawer
    if (dw.cols_drawer_open) {
      const cd = document.createElement("div");
      cd.className = "bj-dw-bar bj-dw-steps";
      const grp = document.createElement("div");
      grp.className = "bj-dw-group";
      cols.forEach((c) => {
        const hidden = dw.hidden_cols.includes(c.name);
        const pinned = dw.pinned_cols.includes(c.name);
        grp.append(
          mkBtn(`${hidden ? "○" : "✓"} ${c.name}`, () => {
            dw.hidden_cols = hidden ? dw.hidden_cols.filter((x) => x !== c.name) : [...dw.hidden_cols, c.name];
            render();
          }, !hidden),
          mkBtn("Pin", () => {
            dw.pinned_cols = pinned ? dw.pinned_cols.filter((x) => x !== c.name) : [...dw.pinned_cols, c.name];
            render();
          }, pinned)
        );
      });
      cd.appendChild(grp);
      wrap.appendChild(cd);
    }

    // Derive Column by Example ("FlashFill")
    if (dw.derive_open) {
      const db = document.createElement("div");
      db.className = "bj-dw-bar bj-dw-steps";
      const nameIn = document.createElement("input"); nameIn.className = "bj-dw-input"; nameIn.placeholder = "New column name...";
      const srcSel = document.createElement("select"); srcSel.className = "bj-dw-select";
      cols.forEach((c) => { const o = document.createElement("option"); o.value = c.name; o.textContent = `from: ${c.name}`; srcSel.appendChild(o); });
      const opSel = document.createElement("select"); opSel.className = "bj-dw-select";
      [["lower", "lowercase"], ["upper", "UPPERCASE"], ["strip", "trim"], ["len", "length"], ["year", "extract year"]].forEach(([v, l]) => {
        const o = document.createElement("option"); o.value = v; o.textContent = l; opSel.appendChild(o);
      });
      db.append(
        nameIn, srcSel, opSel,
        mkBtn("Add Derived Step", () => {
          const nn = nameIn.value.trim() || `${srcSel.value}_${opSel.value}`;
          const sc = srcSel.value;
          const expr = opSel.value === "lower" ? `df_w[${JSON.stringify(sc)}].astype(str).str.lower()`
            : opSel.value === "upper" ? `df_w[${JSON.stringify(sc)}].astype(str).str.upper()`
              : opSel.value === "strip" ? `df_w[${JSON.stringify(sc)}].astype(str).str.strip()`
                : opSel.value === "len" ? `df_w[${JSON.stringify(sc)}].astype(str).str.len()`
                  : `df_w[${JSON.stringify(sc)}].astype(str).str.extract(r'(\\d{4})')[0]`;
          addStep(`Derive:${nn}`, `df_w[${JSON.stringify(nn)}] = ${expr}`, "derive", nn);
          dw.derive_open = false;
        }, true),
        mkBtn("Cancel", () => { dw.derive_open = false; render(); })
      );
      wrap.appendChild(db);
    }

    wrap.append(body, foot);
    return wrap;
  }

  function renderRightSidebar() {
    els.rightSidebar.hidden = !state.rightOpen;
    els.varsBtn.setAttribute("aria-pressed", String(state.rightOpen));
    if (!state.rightOpen) return;
    els.varBody.innerHTML = "";
    if (!state.vars.length) {
      els.varBody.innerHTML = '<p class="bj-side-empty">No active user variables.</p>';
      return;
    }
    state.vars.forEach((v) => {
      const card = document.createElement("div");
      card.className = "bj-var-card";
      const top = document.createElement("div");
      top.className = "bj-var-top";
      top.innerHTML = `<span class="bj-var-name" title="${escapeHtml(v.name)}">${escapeHtml(v.name)}</span><span class="bj-var-type">${escapeHtml(v.type)}</span>`;
      const bot = document.createElement("div");
      bot.className = "bj-var-bot";
      bot.innerHTML = `<span class="bj-var-meta">${escapeHtml(v.shape)} · ${escapeHtml(v.size_human)}</span>`;
      if (v.wrangleable) {
        const b = document.createElement("button");
        b.type = "button"; b.className = "bj-pill-btn"; b.textContent = "Grid";
        b.addEventListener("click", () => openInlineWrangler(currentTab().selected, v.name));
        bot.appendChild(b);
      }
      card.append(top, bot);
      els.varBody.appendChild(card);
    });
  }

  const _bjWidgets = new Map();

  function hydrateScripts(container) {
    // Safety guard: executing arbitrary <script> tags from persisted text/html
    // outputs directly inside the host WebView2 DOM can cause runaway memory
    // growth and freeze the IDE (observed ~1.5 GB in 4s with Pygwalker outputs).
    // Keep as a no-op until rendered inside an isolated sandboxed iframe.
    void container;
  }

  function renderWidgetView(modelId) {
    const st = _bjWidgets.get(modelId) || {};
    const wrap = document.createElement("div");
    wrap.className = "bj-dw-group";
    wrap.style.padding = "6px 8px";
    const desc = document.createElement("span");
    desc.textContent = st.description || "";
    desc.style.fontWeight = "600";
    if (desc.textContent) wrap.appendChild(desc);

    const modelName = String(st._model_name || "");
    if (modelName.includes("Slider")) {
      const inp = document.createElement("input");
      inp.type = "range";
      inp.min = st.min ?? 0; inp.max = st.max ?? 100; inp.step = st.step ?? 1;
      inp.value = st.value ?? 0;
      const valLbl = document.createElement("span");
      valLbl.textContent = String(inp.value);
      inp.addEventListener("input", () => {
        valLbl.textContent = inp.value;
        const v = modelName.includes("Float") ? Number(inp.value) : Math.round(Number(inp.value));
        st.value = v;
        rpc("widget_update", { comm_id: modelId, state: { value: v } });
      });
      wrap.append(inp, valLbl);
    } else if (modelName.includes("Checkbox")) {
      const inp = document.createElement("input");
      inp.type = "checkbox"; inp.checked = Boolean(st.value);
      inp.addEventListener("change", () => {
        st.value = inp.checked;
        rpc("widget_update", { comm_id: modelId, state: { value: inp.checked } });
      });
      wrap.appendChild(inp);
    } else if (modelName.includes("Dropdown") && Array.isArray(st._options_labels)) {
      const sel = document.createElement("select"); sel.className = "bj-dw-select";
      st._options_labels.forEach((lbl, idx) => {
        const o = document.createElement("option"); o.value = String(idx); o.textContent = lbl;
        if (st.index === idx) o.selected = true;
        sel.appendChild(o);
      });
      sel.addEventListener("change", () => {
        const idx = Number(sel.value); st.index = idx;
        rpc("widget_update", { comm_id: modelId, state: { index: idx } });
      });
      wrap.appendChild(sel);
    } else if (modelName.includes("Text")) {
      const inp = document.createElement("input"); inp.type = "text"; inp.className = "bj-dw-input";
      inp.value = st.value || "";
      inp.addEventListener("change", () => {
        st.value = inp.value;
        rpc("widget_update", { comm_id: modelId, state: { value: inp.value } });
      });
      wrap.appendChild(inp);
    } else {
      const span = document.createElement("span");
      span.textContent = st.value != null ? String(st.value) : `[Widget ${modelName || modelId.slice(0, 8)}]`;
      wrap.appendChild(span);
    }
    return wrap;
  }

  function renderOutput(out, cellIdx) {
    const el = document.createElement("div");
    if (out.output_type === "widget_comm") {
      if (out.action === "open" && out.comm_id) {
        _bjWidgets.set(out.comm_id, Object.assign({}, _bjWidgets.get(out.comm_id), out.state || {}));
      } else if (out.action === "update" && out.comm_id) {
        _bjWidgets.set(out.comm_id, Object.assign({}, _bjWidgets.get(out.comm_id), out.state || {}));
      } else if (out.action === "close" && out.comm_id) {
        _bjWidgets.delete(out.comm_id);
      }
      return el;
    }
    if (out.output_type === "stream") {
      const pre = document.createElement("pre");
      pre.className = "bj-out-text";
      pre.textContent = out.text || "";
      el.appendChild(pre);
      return el;
    }
    if (out.output_type === "error") {
      const pre = document.createElement("pre");
      pre.className = "bj-out-err";
      const rawTb = Array.isArray(out.traceback) ? out.traceback.join("\n") : (out.evalue || "Error");
      pre.textContent = stripAnsi(rawTb);
      el.appendChild(pre);
      return el;
    }
    const data = out.data || {};
    if (data["image/png"]) {
      const src = `data:image/png;base64,${data["image/png"]}`;
      const img = document.createElement("img");
      img.className = "bj-out-img";
      img.src = src;
      img.title = "Click to zoom & save PNG";
      img.addEventListener("click", () => {
        els.lbImg.src = src;
        els.lightbox.hidden = false;
      });
      el.appendChild(img);
    } else if (data["application/vnd.jupyter.widget-view+json"]) {
      const wv = data["application/vnd.jupyter.widget-view+json"];
      el.appendChild(renderWidgetView(wv.model_id));
    } else if (data["application/javascript"]) {
      const jsStr = Array.isArray(data["application/javascript"]) ? data["application/javascript"].join("") : String(data["application/javascript"]);
      const holder = document.createElement("div");
      const s = document.createElement("script");
      s.textContent = jsStr;
      holder.appendChild(s);
      el.appendChild(holder);
      setTimeout(() => hydrateScripts(holder), 0);
    } else if (data["text/html"]) {
      const tab = currentTab();
      const cell = tab && tab.cells[cellIdx];
      const htmlStr = Array.isArray(data["text/html"]) ? data["text/html"].join("") : String(data["text/html"]);
      const isDfVar = cell && /^[A-Za-z_][A-Za-z0-9_]*$/.test((cell.source || "").trim());
      if (cell && !cell.wrangler && !cell.wranglerDismissed && !cell._wranglerLoading && (isDfVar || /dataframe|ifr-pyg|<table/i.test(htmlStr))) {
        cell._wranglerLoading = true;
        setTimeout(() => {
          openInlineWrangler(cellIdx, "", { silent: true }).finally(() => { if (cell) delete cell._wranglerLoading; });
        }, 0);
      }
      const wrap = document.createElement("div");
      wrap.className = "bj-out-table-wrap";
      const bar = document.createElement("div");
      bar.className = "bj-out-table-bar";
      bar.innerHTML = "<span>HTML / Interactive Output</span>";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "bj-pill-btn";
      btn.textContent = "Open in Data Wrangler";
      btn.addEventListener("click", () => {
        const cur = currentTab().cells[cellIdx];
        if (cur) delete cur.wranglerDismissed;
        openInlineWrangler(cellIdx);
      });
      bar.appendChild(btn);
      const scroll = document.createElement("div");
      scroll.className = "bj-out-table-scroll";
      scroll.innerHTML = htmlStr;
      setTimeout(() => hydrateScripts(scroll), 0);
      wrap.append(bar, scroll);
      el.appendChild(wrap);
    } else if (data["text/plain"]) {
      const plainStr = Array.isArray(data["text/plain"]) ? data["text/plain"].join("") : String(data["text/plain"]);
      const tab = currentTab();
      const cell = tab && tab.cells[cellIdx];
      const isDfVar = cell && /^[A-Za-z_][A-Za-z0-9_]*$/.test((cell.source || "").trim());
      if (cell && !cell.wrangler && !cell.wranglerDismissed && !cell._wranglerLoading && isDfVar && /\[\d+\s+rows\s+x\s+\d+\s+columns\]|\.{3}\s+\.{3}/.test(plainStr)) {
        cell._wranglerLoading = true;
        setTimeout(() => {
          openInlineWrangler(cellIdx, "", { silent: true }).finally(() => { if (cell) delete cell._wranglerLoading; });
        }, 0);
      }
      const pre = document.createElement("pre");
      pre.className = "bj-out-text";
      pre.textContent = plainStr;
      el.appendChild(pre);
    }
    return el;
  }

  function render() {
    applySettings();
    renderTabs();
    renderLeftSidebar();
    renderRightSidebar();

    const tab = currentTab();
    const fullTitle = `Bloody Jupyter — ${tab.title}`;
    document.title = fullTitle;
    rpc("set_title", { title: fullTitle });
    els.docPane.innerHTML = "";

    if (tab.kind === "launcher") {
      els.toolbar.hidden = true;
      const box = document.createElement("div");
      box.className = "bj-launcher";
      box.innerHTML = "<h2>Launcher</h2>";
      const grid = document.createElement("div");
      grid.className = "bj-launcher-grid";
      const mkCard = (title, desc, onClick) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "bj-launch-card";
        b.innerHTML = `<strong>${escapeHtml(title)}</strong><span>${escapeHtml(desc)}</span>`;
        b.addEventListener("click", onClick);
        return b;
      };
      grid.append(
        mkCard("Python 3 Notebook", "Start a new ipykernel notebook", () => {
          state.tabs[state.activeTab] = makeNotebookTab(`notebook-${state.tabs.length}.ipynb`, "code");
          render();
        }),
        mkCard("SQL Query Sheet", "Query DataFrames with duckdb / sqlite3", () => {
          state.tabs[state.activeTab] = makeNotebookTab(`query-${state.tabs.length}.sql`, "sql");
          render();
        }),
        mkCard("Open File", "Browse workspace files in sidebar", () => {
          state.leftOpen = true;
          state.leftTab = "files";
          refreshFiles();
        })
      );
      box.appendChild(grid);
      els.docPane.appendChild(box);
      return;
    }

    els.toolbar.hidden = false;
    const activeCell = tab.cells[tab.selected];
    if (activeCell) els.cellTypeSel.value = activeCell.cell_type;
    els.cellCount.textContent = `Cell ${tab.selected + 1} / ${tab.cells.length} · Ln 1`;

    const list = document.createElement("div");
    list.className = "bj-cell-list";

    tab.cells.forEach((cell, idx) => {
      const row = document.createElement("section");
      row.className = "bj-cell" + (idx === tab.selected ? " selected" : "");
      row.addEventListener("mousedown", () => { tab.selected = idx; });

      const gutter = document.createElement("div");
      gutter.className = "bj-gutter";
      if (cell.cell_type !== "markdown") {
        const lbl = document.createElement("span");
        lbl.textContent = `In [${cell.execution_count ?? " "}]:`;
        const play = document.createElement("button");
        play.type = "button";
        play.className = "bj-gutter-play";
        play.title = "Run cell (Shift+Enter)";
        play.innerHTML = '<svg viewBox="0 0 16 16" width="9" height="9" fill="currentColor" aria-hidden="true"><path d="M5 3.5l7 4.5-7 4.5V3.5z"/></svg>';
        play.addEventListener("click", (ev) => { ev.stopPropagation(); executeCell(idx, false); });
        gutter.append(lbl, play);
      }

      const main = document.createElement("div");
      main.className = "bj-cell-main";

      const head = document.createElement("div");
      head.className = "bj-cell-head";
      head.innerHTML = `<span>${cell.cell_type.toUpperCase()}</span>`;
      const acts = document.createElement("div");
      acts.className = "bj-cell-actions";
      const mkAct = (title, label, fn) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "bj-icon-xs";
        b.title = title;
        b.textContent = label;
        b.addEventListener("click", (ev) => { ev.stopPropagation(); fn(); });
        return b;
      };
      acts.append(
        mkAct("Move Up", "↑", () => { if (idx > 0) { const [x] = tab.cells.splice(idx, 1); tab.cells.splice(idx - 1, 0, x); tab.selected = idx - 1; render(); } }),
        mkAct("Move Down", "↓", () => { if (idx + 1 < tab.cells.length) { const [x] = tab.cells.splice(idx, 1); tab.cells.splice(idx + 1, 0, x); tab.selected = idx + 1; render(); } }),
        mkAct("Duplicate", "+", () => { tab.cells.splice(idx + 1, 0, makeCell(cell.cell_type, cell.source)); tab.selected = idx + 1; render(); }),
        mkAct("Delete", "×", () => {
          if (tab.cells.length > 1) {
            const [removed] = tab.cells.splice(idx, 1);
            state.undoStack.push({ tabId: tab.id, index: idx, cell: removed });
            tab.selected = Math.min(tab.selected, tab.cells.length - 1);
            tab.dirty = true;
            render();
          }
        })
      );
      head.appendChild(acts);
      main.appendChild(head);

      if (cell.cell_type === "markdown" && !cell.editing) {
        const md = document.createElement("div");
        md.className = "bj-md-view";
        md.innerHTML = renderMarkdown(cell.source);
        md.addEventListener("dblclick", () => { cell.editing = true; render(); });
        main.appendChild(md);
      } else {
        const wrap = document.createElement("div");
        wrap.className = "bj-code-wrap" + (state.settings.lineNumbers ? "" : " no-linenos");
        const lns = document.createElement("div");
        lns.className = "bj-linenos";
        lns.hidden = !state.settings.lineNumbers;
        const stack = document.createElement("div");
        stack.className = "bj-code-stack";
        const hl = document.createElement("pre");
        hl.className = "bj-code-hl";
        const ta = document.createElement("textarea");
        ta.className = "bj-code-in";
        ta.value = cell.source || "";
        ta.spellcheck = false;

        const sync = () => {
          const n = Math.max(1, ta.value.split("\n").length);
          lns.textContent = Array.from({ length: n }, (_, i) => i + 1).join("\n");
          hl.innerHTML = highlight(ta.value, cell.cell_type);
        };
        sync();

        const updateCursor = () => {
          const before = ta.value.slice(0, ta.selectionStart || 0).split("\n");
          const ln = before.length;
          const col = before[before.length - 1].length + 1;
          els.cellCount.textContent = `Cell ${idx + 1} / ${tab.cells.length} · Ln ${ln}, Col ${col}`;
        };
        ta.addEventListener("focus", () => { tab.selected = idx; setMode("edit"); els.cellTypeSel.value = cell.cell_type; updateCursor(); });
        ta.addEventListener("click", updateCursor);
        ta.addEventListener("keyup", updateCursor);
        ta.addEventListener("input", () => { cell.source = ta.value; tab.dirty = true; sync(); renderTabs(); updateCursor(); });
        let completeMatches = [];
        let completeStart = 0;
        let completeEnd = 0;
        let completeIdx = 0;
        const hideComplete = () => { els.completeMenu.hidden = true; completeMatches = []; };
        const acceptComplete = (val) => {
          ta.value = ta.value.slice(0, completeStart) + val + ta.value.slice(completeEnd);
          ta.selectionStart = ta.selectionEnd = completeStart + val.length;
          cell.source = ta.value;
          tab.dirty = true;
          sync();
          hideComplete();
        };
        const renderComplete = () => {
          els.completeMenu.innerHTML = "";
          completeMatches.slice(0, 20).forEach((m, i) => {
            const li = document.createElement("li");
            li.className = "bj-complete-item" + (i === completeIdx ? " active" : "");
            li.textContent = m;
            li.addEventListener("mousedown", (e) => { e.preventDefault(); acceptComplete(m); });
            els.completeMenu.appendChild(li);
          });
          const rect = ta.getBoundingClientRect();
          els.completeMenu.style.left = `${Math.min(rect.left + 12, window.innerWidth - 260)}px`;
          els.completeMenu.style.top = `${Math.min(rect.bottom + 2, window.innerHeight - 230)}px`;
          els.completeMenu.hidden = false;
        };
        ta.addEventListener("blur", () => setTimeout(hideComplete, 120));
        ta.addEventListener("keydown", async (ev) => {
          if (!els.completeMenu.hidden) {
            if (ev.key === "ArrowDown") { ev.preventDefault(); completeIdx = Math.min(completeMatches.length - 1, completeIdx + 1); renderComplete(); return; }
            if (ev.key === "ArrowUp") { ev.preventDefault(); completeIdx = Math.max(0, completeIdx - 1); renderComplete(); return; }
            if (ev.key === "Enter" || ev.key === "Tab") { ev.preventDefault(); acceptComplete(completeMatches[completeIdx]); return; }
            if (ev.key === "Escape") { ev.preventDefault(); hideComplete(); return; }
          }
          if (ev.key === "Tab") {
            ev.preventDefault();
            const pos = ta.selectionStart || 0;
            const before = ta.value.slice(0, pos);
            if (cell.cell_type === "code" && /[A-Za-z0-9_.\u0080-\uffff]$/.test(before)) {
              const resp = await rpc("complete_code", { code: ta.value, cursor_pos: pos });
              const ms = (resp && resp.ok && resp.result && Array.isArray(resp.result.matches)) ? resp.result.matches : [];
              if (ms.length === 1) {
                completeStart = resp.result.cursor_start;
                completeEnd = resp.result.cursor_end;
                acceptComplete(ms[0]);
                return;
              }
              if (ms.length > 1) {
                completeMatches = ms;
                completeStart = resp.result.cursor_start;
                completeEnd = resp.result.cursor_end;
                completeIdx = 0;
                renderComplete();
                return;
              }
            }
            const spaces = " ".repeat(Number(state.settings.tabWidth) || 4);
            const s = ta.selectionStart;
            const e = ta.selectionEnd;
            ta.value = ta.value.slice(0, s) + spaces + ta.value.slice(e);
            ta.selectionStart = ta.selectionEnd = s + spaces.length;
            cell.source = ta.value;
            sync();
          }
        });
        stack.append(hl, ta);
        wrap.append(lns, stack);
        main.appendChild(wrap);
      }

      if (cell.wrangler || (cell.outputs && cell.outputs.length > 0) || typeof cell.duration_ms === "number") {
        const outs = document.createElement("div");
        outs.className = "bj-outputs";
        if (cell.wrangler) {
          outs.appendChild(renderInlineWrangler(cell.wrangler, idx));
        } else {
          (cell.outputs || []).forEach((o) => outs.appendChild(renderOutput(o, idx)));
        }
        if (typeof cell.duration_ms === "number") {
          const meta = document.createElement("div");
          meta.className = "bj-out-meta";
          meta.textContent = `${cell.duration_ms} ms`;
          outs.appendChild(meta);
        }
        main.appendChild(outs);
      }

      row.append(gutter, main);
      list.appendChild(row);
    });

    els.docPane.appendChild(list);
  }

  // Menus
  const MENUS = {
    file: [
      { label: "New Python Notebook", run: () => { state.tabs.push(makeNotebookTab(`notebook-${state.tabs.length + 1}.ipynb`)); state.activeTab = state.tabs.length - 1; render(); } },
      { label: "New SQL Query Sheet", run: () => { state.tabs.push(makeNotebookTab(`query-${state.tabs.length + 1}.sql`, "sql")); state.activeTab = state.tabs.length - 1; render(); } },
      { label: "Save Notebook", key: "Ctrl+S", run: () => { const t = currentTab(); t.dirty = false; rpc("save_notebook", { path: t.path || t.title, cells: t.cells, metadata: t.metadata }); renderTabs(); } }
    ],
    edit: [
      { label: "Insert Code Cell Below", key: "B", run: () => { const t = currentTab(); if (t.kind === "notebook") { t.cells.splice(t.selected + 1, 0, makeCell("code")); t.selected++; render(); } } },
      { label: "Insert Markdown Cell Below", run: () => { const t = currentTab(); if (t.kind === "notebook") { t.cells.splice(t.selected + 1, 0, makeCell("markdown")); t.selected++; render(); } } },
      { label: "Insert SQL Cell Below", run: () => { const t = currentTab(); if (t.kind === "notebook") { t.cells.splice(t.selected + 1, 0, makeCell("sql")); t.selected++; render(); } } }
    ],
    view: [
      { label: "Toggle Left Sidebar", run: () => { state.leftOpen = !state.leftOpen; renderLeftSidebar(); } },
      { label: "Toggle Variables Drawer", key: "Ctrl+Shift+V", run: () => { state.rightOpen = !state.rightOpen; if (state.rightOpen) refreshVars(); renderRightSidebar(); } },
      { label: "Toggle Fullscreen", key: "F11", run: () => rpc("toggle_fullscreen") }
    ],
    run: [
      { label: "Run Selected Cell", key: "Shift+Enter", run: () => executeCell(currentTab().selected, true) },
      { label: "Run All Cells", run: () => runAllCells() }
    ],
    kernel: [
      { label: "Interrupt Kernel", run: () => rpc("interrupt_kernel") },
      { label: "Restart Kernel", run: () => rpc("restart_kernel") }
    ],
    settings: [
      { label: "Open Settings", key: "Ctrl+,", run: () => { els.settingsBackdrop.hidden = false; } },
      { label: "Theme: Modest Light", run: () => { state.settings.theme = "light"; applySettings(); } },
      { label: "Theme: Blood Red", run: () => { state.settings.theme = "blood-red"; applySettings(); } },
      { label: "Theme: Crème Alabaster & Chocolate", run: () => { state.settings.theme = "chocolate"; applySettings(); } },
      { label: "Theme: Vibe Coded", run: () => { state.settings.theme = "dark"; applySettings(); } },
      { label: "Theme: Custom (5 Colors)", run: () => { state.settings.theme = "custom"; applySettings(); els.settingsBackdrop.hidden = false; } }
    ],
    help: [
      { label: "Command Palette", key: "Ctrl+Shift+P", run: () => { state.paletteOpen = true; els.paletteBackdrop.hidden = false; renderPalette(); els.paletteInput.focus(); } }
    ]
  };

  function closeMenus() {
    state.openMenu = null;
    els.dropdown.hidden = true;
    document.querySelectorAll(".bj-menu-trigger").forEach((b) => b.classList.remove("open"));
  }

  document.querySelectorAll(".bj-menu-trigger").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const key = btn.dataset.menu;
      if (state.openMenu === key) { closeMenus(); return; }
      state.openMenu = key;
      document.querySelectorAll(".bj-menu-trigger").forEach((b) => b.classList.toggle("open", b === btn));
      els.dropdown.style.left = `${btn.offsetLeft}px`;
      els.dropdown.innerHTML = "";
      (MENUS[key] || []).forEach((item) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "bj-menu-item";
        b.innerHTML = `<span>${escapeHtml(item.label)}</span><span class="bj-menu-key">${escapeHtml(item.key || "")}</span>`;
        b.addEventListener("click", () => { closeMenus(); item.run(); });
        els.dropdown.appendChild(b);
      });
      els.dropdown.hidden = false;
    });
  });

  document.addEventListener("click", () => closeMenus());

  // Command palette
  const PALETTE_CMDS = [
    ...MENUS.file, ...MENUS.edit, ...MENUS.view, ...MENUS.run, ...MENUS.kernel, ...MENUS.settings
  ];

  function renderPalette() {
    const q = els.paletteInput.value.trim().toLowerCase();
    state.paletteMatches = PALETTE_CMDS.filter((c) => !q || c.label.toLowerCase().includes(q));
    if (state.paletteIndex >= state.paletteMatches.length) state.paletteIndex = 0;
    els.paletteList.innerHTML = "";
    state.paletteMatches.forEach((c, idx) => {
      const li = document.createElement("li");
      li.className = "bj-palette-item" + (idx === state.paletteIndex ? " active" : "");
      li.innerHTML = `<span>${escapeHtml(c.label)}</span><span class="bj-palette-key">${escapeHtml(c.key || "")}</span>`;
      li.addEventListener("click", () => { state.paletteOpen = false; els.paletteBackdrop.hidden = true; c.run(); });
      els.paletteList.appendChild(li);
    });
  }

  // Controls
  document.querySelectorAll(".bj-rail-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const side = btn.dataset.side;
      if (state.leftOpen && state.leftTab === side) state.leftOpen = false;
      else { state.leftOpen = true; state.leftTab = side; if (side === "files" && !state.files.length) refreshFiles(); }
      renderLeftSidebar();
    });
  });
  document.getElementById("bj-side-refresh").addEventListener("click", () => refreshFiles());
  document.getElementById("bj-side-new").addEventListener("click", () => { state.tabs.push(makeNotebookTab(`notebook-${state.tabs.length + 1}.ipynb`)); state.activeTab = state.tabs.length - 1; render(); });
  document.getElementById("bj-tab-new").addEventListener("click", () => openLauncherTab());
  document.getElementById("bj-btn-save").addEventListener("click", () => { const t = currentTab(); t.dirty = false; rpc("save_notebook", { path: t.path || t.title, cells: t.cells, metadata: t.metadata }); renderTabs(); });
  document.getElementById("bj-btn-add").addEventListener("click", () => { const t = currentTab(); if (t.kind === "notebook") { t.cells.splice(t.selected + 1, 0, makeCell("code")); t.selected++; render(); } });
  document.getElementById("bj-btn-add-md").addEventListener("click", () => { const t = currentTab(); if (t.kind === "notebook") { t.cells.splice(t.selected + 1, 0, makeCell("markdown")); t.selected++; render(); } });
  document.getElementById("bj-btn-add-sql").addEventListener("click", () => { const t = currentTab(); if (t.kind === "notebook") { t.cells.splice(t.selected + 1, 0, makeCell("sql")); t.selected++; render(); } });
  document.getElementById("bj-btn-run").addEventListener("click", () => executeCell(currentTab().selected, true));
  document.getElementById("bj-btn-interrupt").addEventListener("click", () => rpc("interrupt_kernel"));
  document.getElementById("bj-btn-restart").addEventListener("click", () => rpc("restart_kernel"));
  document.getElementById("bj-btn-run-all").addEventListener("click", () => runAllCells());
  document.getElementById("bj-btn-vars").addEventListener("click", () => { state.rightOpen = !state.rightOpen; if (state.rightOpen) refreshVars(); renderRightSidebar(); });
  document.getElementById("bj-vars-refresh").addEventListener("click", () => refreshVars());
  document.getElementById("bj-vars-close").addEventListener("click", () => { state.rightOpen = false; renderRightSidebar(); });
  document.getElementById("bj-btn-minimize").addEventListener("click", () => rpc("minimize_window"));
  document.getElementById("bj-btn-maximize").addEventListener("click", () => rpc("toggle_maximize"));
  document.getElementById("bj-btn-fullscreen").addEventListener("click", () => rpc("toggle_fullscreen"));
  document.getElementById("bj-btn-settings").addEventListener("click", () => { els.settingsBackdrop.hidden = false; });
  document.getElementById("bj-settings-close").addEventListener("click", () => { els.settingsBackdrop.hidden = true; });
  els.settingsBackdrop.addEventListener("click", (ev) => { if (ev.target === els.settingsBackdrop) els.settingsBackdrop.hidden = true; });
  els.paletteBackdrop.addEventListener("click", (ev) => { if (ev.target === els.paletteBackdrop) { state.paletteOpen = false; els.paletteBackdrop.hidden = true; } });
  els.paletteInput.addEventListener("input", () => { state.paletteIndex = 0; renderPalette(); });
  els.cellTypeSel.addEventListener("change", () => {
    const t = currentTab();
    if (t.kind === "notebook" && t.cells[t.selected]) {
      t.cells[t.selected].cell_type = els.cellTypeSel.value;
      t.cells[t.selected].editing = els.cellTypeSel.value !== "markdown";
      render();
    }
  });
  els.quickTheme.addEventListener("click", () => {
    const order = ["light", "blood-red", "chocolate", "dark", "custom"];
    state.settings.theme = order[(order.indexOf(state.settings.theme) + 1) % order.length];
    applySettings();
  });
  els.setTheme.addEventListener("change", () => { state.settings.theme = els.setTheme.value; applySettings(); });
  [
    [els.colCanvas, "canvas"],
    [els.colChrome, "chrome"],
    [els.colSurface, "surface"],
    [els.colInk, "ink"],
    [els.colAccent, "accent"]
  ].forEach(([input, key]) => {
    input.addEventListener("input", () => {
      state.settings.theme = "custom";
      state.settings.custom[key] = input.value;
      applySettings();
    });
  });
  const colReset = document.getElementById("bj-col-reset");
  if (colReset) colReset.addEventListener("click", () => { state.settings.custom = { ...DEFAULT_CUSTOM }; applySettings(); });
  const colCopy = document.getElementById("bj-col-copy");
  if (colCopy) colCopy.addEventListener("click", () => {
    const json = JSON.stringify(state.settings.custom, null, 2);
    if (navigator.clipboard) navigator.clipboard.writeText(json).catch(() => {});
    colCopy.textContent = "Copied";
    setTimeout(() => { colCopy.textContent = "Copy JSON"; }, 1200);
  });
  els.setFontSize.addEventListener("change", () => { state.settings.fontSize = els.setFontSize.value; applySettings(); });
  els.setLineNos.addEventListener("change", () => { state.settings.lineNumbers = els.setLineNos.checked; applySettings(); render(); });
  els.setTabWidth.addEventListener("change", () => { state.settings.tabWidth = Number(els.setTabWidth.value); applySettings(); });
  if (els.setAutoSave) els.setAutoSave.addEventListener("change", () => { state.settings.autoSave = els.setAutoSave.checked; applySettings(); });
  let aiFetchTimer = null;
  async function autoFetchAiModels() {
    const ai = state.settings.ai || {};
    if (ai.provider !== "ollama" && ai.provider !== "custom" && !ai.apiKey) {
      els.aiModelStatus.textContent = "Paste API key to auto-fetch models";
      return;
    }
    els.aiModelStatus.textContent = "Fetching models...";
    const resp = await rpc("ai_list_models", { provider: ai.provider, api_key: ai.apiKey, base_url: ai.baseUrl });
    const models = (resp && resp.ok && resp.result && Array.isArray(resp.result.models)) ? resp.result.models : [];
    if (models.length) {
      els.setAiModel.innerHTML = "";
      models.forEach((m) => {
        const o = document.createElement("option");
        o.value = m; o.textContent = m;
        els.setAiModel.appendChild(o);
      });
      if (ai.model && models.includes(ai.model)) {
        els.setAiModel.value = ai.model;
      } else {
        state.settings.ai.model = models[0];
        els.setAiModel.value = models[0];
        saveSettings(state.settings);
      }
      els.aiModelStatus.textContent = `${models.length} models loaded`;
    } else {
      els.aiModelStatus.textContent = (resp && resp.result && resp.result.error) || (resp && resp.error) || "No models found";
    }
  }
  function scheduleAiModelFetch() {
    clearTimeout(aiFetchTimer);
    aiFetchTimer = setTimeout(autoFetchAiModels, 450);
  }
  if (els.setAiProvider) {
    els.setAiProvider.addEventListener("change", () => {
      state.settings.ai.provider = els.setAiProvider.value;
      els.setAiModel.innerHTML = "";
      applySettings();
      scheduleAiModelFetch();
    });
  }
  if (els.setAiModel) {
    els.setAiModel.addEventListener("change", () => { state.settings.ai.model = els.setAiModel.value; saveSettings(state.settings); });
  }
  if (els.setAiUrl) {
    els.setAiUrl.addEventListener("input", () => { state.settings.ai.baseUrl = els.setAiUrl.value; saveSettings(state.settings); scheduleAiModelFetch(); });
  }
  if (els.setAiKey) {
    els.setAiKey.addEventListener("input", () => { state.settings.ai.apiKey = els.setAiKey.value.trim(); saveSettings(state.settings); scheduleAiModelFetch(); });
  }
  if (els.aiFetchBtn) {
    els.aiFetchBtn.addEventListener("click", autoFetchAiModels);
  }

  // Plot Lightbox Save PNG
  document.getElementById("bj-lb-close").addEventListener("click", () => { els.lightbox.hidden = true; });
  els.lightbox.addEventListener("click", (ev) => { if (ev.target === els.lightbox) els.lightbox.hidden = true; });
  els.lbSave.addEventListener("click", () => {
    const a = document.createElement("a");
    a.href = els.lbImg.src;
    a.download = `plot-${Date.now()}.png`;
    a.click();
  });

  // Clickable Kernel Switcher Pill
  document.getElementById("bj-kernel-pill").addEventListener("click", async (ev) => {
    ev.stopPropagation();
    if (!els.kernelMenu.hidden) { els.kernelMenu.hidden = true; return; }
    const rect = ev.currentTarget.getBoundingClientRect();
    els.kernelMenu.style.left = `${Math.max(8, rect.left - 80)}px`;
    els.kernelMenu.style.top = `${rect.bottom + 4}px`;
    els.kernelMenu.innerHTML = '<div class="bj-side-empty">Loading kernels...</div>';
    els.kernelMenu.hidden = false;
    const resp = await rpc("list_kernels", {});
    const kernels = (resp && resp.ok && resp.result && Array.isArray(resp.result.kernels)) ? resp.result.kernels : [];
    const active = (resp && resp.result && resp.result.active) || "";
    els.kernelMenu.innerHTML = "";
    kernels.forEach((k) => {
      const b = document.createElement("button");
      b.type = "button"; b.className = "bj-menu-item";
      b.innerHTML = `<span>${escapeHtml(k.name)}</span><span class="bj-menu-key">${k.name === active ? "Active" : ""}</span>`;
      b.addEventListener("click", async () => {
        els.kernelMenu.hidden = true;
        setKernelStatus("busy", "Switching...");
        await rpc("switch_kernel", { kernel_name: k.name });
        setKernelStatus("idle", "Idle");
      });
      els.kernelMenu.appendChild(b);
    });
  });
  document.addEventListener("click", () => { els.kernelMenu.hidden = true; });

  // Find & Replace (Ctrl+F)
  function updateFindMatches() {
    const q = els.findInput.value;
    const t = currentTab();
    state.findHits = [];
    if (q && t && t.kind === "notebook") {
      t.cells.forEach((c, idx) => {
        if (String(c.source || "").toLowerCase().includes(q.toLowerCase())) state.findHits.push(idx);
      });
    }
    state.findIdx = 0;
    els.findCount.textContent = state.findHits.length ? `1/${state.findHits.length}` : "0/0";
    if (state.findHits.length) {
      t.selected = state.findHits[0];
      render();
    }
  }
  els.findInput.addEventListener("input", updateFindMatches);
  document.getElementById("bj-find-next").addEventListener("click", () => {
    if (!state.findHits.length) return;
    state.findIdx = (state.findIdx + 1) % state.findHits.length;
    currentTab().selected = state.findHits[state.findIdx];
    els.findCount.textContent = `${state.findIdx + 1}/${state.findHits.length}`;
    render();
  });
  document.getElementById("bj-find-prev").addEventListener("click", () => {
    if (!state.findHits.length) return;
    state.findIdx = (state.findIdx - 1 + state.findHits.length) % state.findHits.length;
    currentTab().selected = state.findHits[state.findIdx];
    els.findCount.textContent = `${state.findIdx + 1}/${state.findHits.length}`;
    render();
  });
  document.getElementById("bj-find-replace").addEventListener("click", () => {
    const q = els.findInput.value;
    const rep = els.replaceInput.value;
    const t = currentTab();
    const cell = t && t.cells[t.selected];
    if (q && cell) {
      cell.source = String(cell.source || "").split(q).join(rep);
      t.dirty = true;
      updateFindMatches();
      render();
    }
  });
  document.getElementById("bj-find-close").addEventListener("click", () => { state.findOpen = false; els.findBar.hidden = true; });

  // Background Auto-Save (every 45s)
  setInterval(() => {
    if (state.settings.autoSave === false) return;
    const t = currentTab();
    if (t && t.kind === "notebook" && t.dirty && t.path) {
      t.dirty = false;
      rpc("save_notebook", { path: t.path, cells: t.cells, metadata: t.metadata });
      els.statusMsg.textContent = "Auto-saved";
      renderTabs();
    }
  }, 45000);

  // Keyboard shortcuts
  window.addEventListener("keydown", (ev) => {
    if (ev.key === "F11") { ev.preventDefault(); rpc("toggle_fullscreen"); return; }
    if ((ev.ctrlKey || ev.metaKey) && ev.key === ",") { ev.preventDefault(); els.settingsBackdrop.hidden = false; return; }
    if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && ev.key.toLowerCase() === "p") { ev.preventDefault(); state.paletteOpen = !state.paletteOpen; els.paletteBackdrop.hidden = !state.paletteOpen; if (state.paletteOpen) { renderPalette(); els.paletteInput.focus(); } return; }
    if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && ev.key.toLowerCase() === "v") { ev.preventDefault(); state.rightOpen = !state.rightOpen; if (state.rightOpen) refreshVars(); renderRightSidebar(); return; }
    if (ev.shiftKey && ev.key === "Enter") { ev.preventDefault(); executeCell(currentTab().selected, true); return; }
    if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") { ev.preventDefault(); executeCell(currentTab().selected, false); return; }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "f") { ev.preventDefault(); state.findOpen = true; els.findBar.hidden = false; els.findInput.focus(); return; }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "s") { ev.preventDefault(); const t = currentTab(); t.dirty = false; rpc("save_notebook", { path: t.path || t.title, cells: t.cells, metadata: t.metadata }); renderTabs(); return; }
    if (ev.key === "Escape") { closeMenus(); els.settingsBackdrop.hidden = true; els.lightbox.hidden = true; els.kernelMenu.hidden = true; state.findOpen = false; els.findBar.hidden = true; state.paletteOpen = false; els.paletteBackdrop.hidden = true; setMode("command"); if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); return; }
    if (state.mode !== "command") return;
    const t = currentTab();
    if (t.kind !== "notebook") return;
    if (ev.key === "b") { ev.preventDefault(); t.cells.splice(t.selected + 1, 0, makeCell("code")); t.selected++; render(); }
    else if (ev.key === "a") { ev.preventDefault(); t.cells.splice(t.selected, 0, makeCell("code")); render(); }
    else if (ev.key.toLowerCase() === "z" && state.undoStack.length) {
      ev.preventDefault();
      const last = state.undoStack.pop();
      if (last && last.tabId === t.id) { t.cells.splice(Math.min(last.index, t.cells.length), 0, last.cell); t.selected = Math.min(last.index, t.cells.length - 1); t.dirty = true; render(); }
    } else if (ev.key.toLowerCase() === "c" && t.cells[t.selected]) {
      ev.preventDefault();
      state.cellClipboard = { ...t.cells[t.selected] };
    } else if (ev.key.toLowerCase() === "x" && t.cells.length > 1) {
      ev.preventDefault();
      const [removed] = t.cells.splice(t.selected, 1);
      state.cellClipboard = removed;
      state.undoStack.push({ tabId: t.id, index: t.selected, cell: removed });
      t.selected = Math.min(t.selected, t.cells.length - 1);
      t.dirty = true;
      render();
    } else if (ev.key.toLowerCase() === "v" && state.cellClipboard) {
      ev.preventDefault();
      const copy = makeCell(state.cellClipboard.cell_type, state.cellClipboard.source);
      t.cells.splice(t.selected + 1, 0, copy);
      t.selected++;
      t.dirty = true;
      render();
    }
  });

  // Inbound events from Blood/native host
  window.__bloodyReceive = (evt) => {
    if (!evt || !evt.type) return;
    const tab = currentTab();
    if (evt.type === "load_notebook" && tab.kind === "notebook") {
      tab.title = evt.title || tab.title;
      tab.kernel = evt.kernel || tab.kernel;
      render();
    } else if (evt.type === "kernel_state") {
      setKernelStatus(evt.state || "idle", evt.message);
    } else if (evt.type === "user_css" && typeof evt.css === "string") {
      document.getElementById("bj-user-css").textContent = evt.css;
    }
  };

  render();
  refreshFiles();
})();
