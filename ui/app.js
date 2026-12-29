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
    if (ext === ".csv" || ext === ".parquet") return '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="2.5" y="3" width="11" height="10" rx="1"/><path d="M2.5 6.5h11M6.5 6.5V13"/></svg>';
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
              nb.cells[0].source = resp.result.content;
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
    topRight.append(
      mkBtn("Grid", () => setView("grid"), viewMode === "grid"),
      mkBtn("Stats", () => setView("stats"), viewMode === "stats"),
      mkBtn("Corr", () => setView("corr"), viewMode === "corr"),
      mkBtn("Code", () => setView("code"), viewMode === "code"),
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

    const insertCode = (line) => {
      const tab = currentTab();
      tab.cells.splice(cellIdx + 1, 0, makeCell("code", line));
      tab.selected = cellIdx + 1;
      tab.dirty = true;
      render();
    };
    const tLeft = document.createElement("div");
    tLeft.className = "bj-dw-group";
    tLeft.append(
      colSel,
      searchIn,
      mkBtn("Apply", () => openInlineWrangler(cellIdx, vn, { page: 0, pageSize, search: searchIn.value, filterCol: colSel.value, sortCol: dw.sort_col, sortAsc: dw.sort_asc, includeSummary: dw.include_summary })),
      mkBtn(dw.nulls_only ? "Nulls Only*" : "Nulls Only", () => openInlineWrangler(cellIdx, vn, { page: 0, pageSize, search: searchIn.value, filterCol: colSel.value, sortCol: dw.sort_col, sortAsc: dw.sort_asc, includeSummary: dw.include_summary, nullsOnly: !dw.nulls_only }), Boolean(dw.nulls_only)),
      mkBtn("Reset", () => openInlineWrangler(cellIdx, vn, { page: 0, pageSize, search: "", filterCol: "", sortCol: "", sortAsc: true, includeSummary: dw.include_summary, nullsOnly: false }))
    );
    const tRight = document.createElement("div");
    tRight.className = "bj-dw-group";
    tRight.append(
      mkBtn("Drop NA", () => insertCode(colSel.value ? `${vn} = ${vn}.dropna(subset=[${JSON.stringify(colSel.value)}])` : `${vn} = ${vn}.dropna()`)),
      mkBtn("Fill NA", () => {
        const c = colSel.value;
        insertCode(c ? `${vn}[${JSON.stringify(c)}] = ${vn}[${JSON.stringify(c)}].fillna(${vn}[${JSON.stringify(c)}].median())` : `${vn} = ${vn}.fillna(${vn}.median(numeric_only=True))`);
      }),
      mkBtn("Dedup", () => insertCode(colSel.value ? `${vn} = ${vn}.drop_duplicates(subset=[${JSON.stringify(colSel.value)}])` : `${vn} = ${vn}.drop_duplicates()`)),
      mkBtn("Trim", () => {
        const c = colSel.value;
        insertCode(c ? `${vn}[${JSON.stringify(c)}] = ${vn}[${JSON.stringify(c)}].astype(str).str.strip()` : `for _c in ${vn}.select_dtypes(include="object").columns:\n    ${vn}[_c] = ${vn}[_c].astype(str).str.strip()`);
      }),
      mkBtn("One-Hot", () => {
        const c = colSel.value;
        insertCode(c ? `${vn} = pd.get_dummies(${vn}, columns=[${JSON.stringify(c)}], dtype=int)` : `${vn} = pd.get_dummies(${vn}, dtype=int)`);
      }),
      mkBtn("Scale 0-1", () => {
        const c = colSel.value;
        insertCode(c ? `${vn}[${JSON.stringify(c)}] = (${vn}[${JSON.stringify(c)}] - ${vn}[${JSON.stringify(c)}].min()) / (${vn}[${JSON.stringify(c)}].max() - ${vn}[${JSON.stringify(c)}].min())` : `_num = ${vn}.select_dtypes(include="number").columns\n${vn}[_num] = (${vn}[_num] - ${vn}[_num].min()) / (${vn}[_num].max() - ${vn}[_num].min())`);
      })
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
    } else if (viewMode === "code") {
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
      lines.push(`df_w.head(${pageSize})`);
      const codeStr = lines.join("\n");
      const cwrap = document.createElement("div");
      cwrap.className = "bj-dw-code-wrap";
      const pre = document.createElement("pre");
      pre.className = "bj-dw-code";
      pre.textContent = codeStr;
      const acts = document.createElement("div");
      acts.className = "bj-dw-group";
      acts.append(
        mkBtn("Insert as Cell", () => insertCode(codeStr)),
        mkBtn("Copy Code", () => { if (navigator.clipboard) navigator.clipboard.writeText(codeStr); els.statusMsg.textContent = "Copied Pandas pipeline code"; })
      );
      cwrap.append(pre, acts);
      body.appendChild(cwrap);
    } else {
      const table = document.createElement("table");
      table.className = "bj-dw-table";
      const thead = document.createElement("thead");
      const htr = document.createElement("tr");
      const idxTh = document.createElement("th");
      idxTh.className = "bj-dw-idx";
      idxTh.textContent = "#";
      htr.appendChild(idxTh);
      cols.forEach((c) => {
        const th = document.createElement("th");
        const arrow = dw.sort_col === c.name ? (dw.sort_asc ? " ▲" : " ▼") : "";
        const np = total > 0 ? ((Number(c.nulls || 0) / total) * 100).toFixed(0) : "0";
        th.innerHTML = `${escapeHtml(c.name)}${arrow}<span class="bj-dw-col-meta">${escapeHtml(c.dtype)} · ${c.nulls || 0} null (${np}%)</span>${buildSparkSvg(c.profile)}`;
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
        cols.forEach((c) => {
          const td = document.createElement("td");
          const raw = r[c.name];
          const isNull = raw == null || raw === "NaN" || raw === "nan";
          if (isNull) {
            td.className = "bj-dw-null";
            td.textContent = "NaN";
          } else {
            td.textContent = String(raw);
            td.title = "Click to copy value";
            td.addEventListener("click", () => {
              if (navigator.clipboard) navigator.clipboard.writeText(String(raw));
              els.statusMsg.textContent = `Copied: ${String(raw).slice(0, 40)}`;
            });
          }
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
      table.append(thead, tbody);
      body.appendChild(table);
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
    nav.append(psSel, prev, next);
    foot.append(info, nav);

    wrap.append(bar, tbar, body, foot);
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

  function renderOutput(out, cellIdx) {
    const el = document.createElement("div");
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
      bar.innerHTML = "<span>HTML / Table Output</span>";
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
      scroll.innerHTML = Array.isArray(data["text/html"]) ? data["text/html"].join("") : data["text/html"];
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
