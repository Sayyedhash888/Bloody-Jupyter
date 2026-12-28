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
  const DEFAULT_SETTINGS = { theme: "light", fontSize: "13", lineNumbers: true, tabWidth: 4, custom: { ...DEFAULT_CUSTOM } };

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
    currentSubpath: "",
    vars: [],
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
    saveSettings(state.settings);
  }

  function setKernelStatus(kState, text) {
    const tab = currentTab();
    if (tab && tab.kind === "notebook") tab.kernelState = kState;
    els.kernelDot.className = `bj-dot ${kState}`;
    els.statusDot.className = `bj-dot-sm ${kState}`;
    const label = text || (kState === "busy" ? "Busy" : kState === "dead" ? "Error" : "Idle");
    els.kernelBadge.textContent = `Python 3 (ipykernel) · ${label}`;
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
          state.tabs.splice(idx, 1);
          if (state.activeTab >= state.tabs.length) state.activeTab = state.tabs.length - 1;
          render();
        });
        el.appendChild(x);
      }
      els.tabList.appendChild(el);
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
      if (state.currentSubpath) {
        const up = document.createElement("button");
        up.type = "button";
        up.className = "bj-file-row";
        up.textContent = "..";
        up.addEventListener("click", () => {
          const parts = state.currentSubpath.split("/").filter(Boolean);
          parts.pop();
          refreshFiles(parts.join("/"), false);
        });
        els.sideContent.appendChild(up);
      }
      if (!state.files.length) {
        const p = document.createElement("p");
        p.className = "bj-side-empty";
        p.textContent = "No files in this folder.";
        els.sideContent.appendChild(p);
        return;
      }
      state.files.forEach((f) => {
        const isDir = Boolean(f.is_dir || f.kind === "dir");
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "bj-file-row";
        btn.textContent = isDir ? `${f.name}/` : f.name;
        btn.addEventListener("click", async () => {
          if (isDir) {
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
        els.sideContent.appendChild(btn);
      });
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

    const resp = await rpc("wrangler_page", { var_name: guessVar, page, page_size: pageSize, search, sort_col: sortCol, sort_asc: sortAsc });
    if (resp && resp.ok && resp.result && !resp.result.error && Array.isArray(resp.result.columns)) {
      cell.wrangler = { ...resp.result, search, sort_col: sortCol, sort_asc: sortAsc };
      render();
    } else {
      const msg = (resp && resp.result && resp.result.error) || (resp && resp.error) || "No DataFrame available to inspect.";
      cell.outputs = [...(cell.outputs || []), { output_type: "error", traceback: [msg] }];
      render();
    }
  }

  function renderInlineWrangler(dw, cellIdx) {
    const wrap = document.createElement("div");
    wrap.className = "bj-dw";
    const cols = Array.isArray(dw.columns) ? dw.columns : [];
    const total = Number(dw.total_rows || 0);
    const page = Number(dw.page || 0);
    const pageSize = Number(dw.page_size || 50);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));

    const bar = document.createElement("div");
    bar.className = "bj-dw-bar";

    const left = document.createElement("div");
    left.className = "bj-dw-group";
    left.innerHTML = `<span class="bj-dw-title">${escapeHtml(dw.var_name || "df")}</span><span class="bj-dw-meta">${total.toLocaleString()} × ${cols.length}</span>`;

    const searchIn = document.createElement("input");
    searchIn.type = "text";
    searchIn.className = "bj-dw-input";
    searchIn.placeholder = "Filter rows...";
    searchIn.value = dw.search || "";
    searchIn.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        openInlineWrangler(cellIdx, dw.var_name, { page: 0, pageSize, search: searchIn.value, sortCol: dw.sort_col, sortAsc: dw.sort_asc });
      }
    });

    const right = document.createElement("div");
    right.className = "bj-dw-group";
    const mkBtn = (label, fn) => {
      const b = document.createElement("button");
      b.type = "button"; b.className = "bj-pill-btn"; b.textContent = label;
      b.addEventListener("click", fn);
      return b;
    };
    const insertCode = (line) => {
      const tab = currentTab();
      tab.cells.splice(cellIdx + 1, 0, makeCell("code", line));
      tab.selected = cellIdx + 1;
      tab.dirty = true;
      render();
    };
    right.append(
      searchIn,
      mkBtn("Drop NA", () => insertCode(`${dw.var_name} = ${dw.var_name}.dropna()`)),
      mkBtn("Dedup", () => insertCode(`${dw.var_name} = ${dw.var_name}.drop_duplicates()`)),
      mkBtn("Close", () => { delete currentTab().cells[cellIdx].wrangler; render(); })
    );
    bar.append(left, right);

    const scroll = document.createElement("div");
    scroll.className = "bj-dw-scroll";
    const table = document.createElement("table");
    table.className = "bj-dw-table";
    const thead = document.createElement("thead");
    const htr = document.createElement("tr");
    cols.forEach((c) => {
      const th = document.createElement("th");
      const arrow = dw.sort_col === c.name ? (dw.sort_asc ? " ▲" : " ▼") : "";
      th.innerHTML = `${escapeHtml(c.name)}${arrow}<span class="bj-dw-col-meta">${escapeHtml(c.dtype)} · ${c.nulls || 0} null</span>${buildSparkSvg(c.profile)}`;
      th.addEventListener("click", () => {
        const nextAsc = dw.sort_col === c.name ? !dw.sort_asc : true;
        openInlineWrangler(cellIdx, dw.var_name, { page: 0, pageSize, search: dw.search, sortCol: c.name, sortAsc: nextAsc });
      });
      htr.appendChild(th);
    });
    thead.appendChild(htr);

    const tbody = document.createElement("tbody");
    (dw.rows || []).forEach((r) => {
      const tr = document.createElement("tr");
      cols.forEach((c) => {
        const td = document.createElement("td");
        td.textContent = r[c.name] == null ? "null" : String(r[c.name]);
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
    table.append(thead, tbody);
    scroll.appendChild(table);

    const foot = document.createElement("div");
    foot.className = "bj-dw-foot";
    const info = document.createElement("span");
    info.textContent = `Page ${page + 1} / ${totalPages}`;
    const nav = document.createElement("div");
    nav.className = "bj-dw-group";
    const prev = mkBtn("Prev", () => { if (page > 0) openInlineWrangler(cellIdx, dw.var_name, { page: page - 1, pageSize, search: dw.search, sortCol: dw.sort_col, sortAsc: dw.sort_asc }); });
    const next = mkBtn("Next", () => { if (page + 1 < totalPages) openInlineWrangler(cellIdx, dw.var_name, { page: page + 1, pageSize, search: dw.search, sortCol: dw.sort_col, sortAsc: dw.sort_asc }); });
    nav.append(prev, next);
    foot.append(info, nav);

    wrap.append(bar, scroll, foot);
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
    const table = document.createElement("table");
    table.className = "bj-var-table";
    table.innerHTML = "<thead><tr><th>Name</th><th>Type</th><th>Shape</th><th>Mem</th><th></th></tr></thead>";
    const tbody = document.createElement("tbody");
    state.vars.forEach((v) => {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>${escapeHtml(v.name)}</td><td>${escapeHtml(v.type)}</td><td>${escapeHtml(v.shape)}</td><td>${escapeHtml(v.size_human)}</td>`;
      const td = document.createElement("td");
      if (v.wrangleable) {
        const b = document.createElement("button");
        b.type = "button"; b.className = "bj-pill-btn"; b.textContent = "Grid";
        b.addEventListener("click", () => openInlineWrangler(currentTab().selected, v.name));
        td.appendChild(b);
      }
      tr.appendChild(td);
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    els.varBody.appendChild(table);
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
      const img = document.createElement("img");
      img.className = "bj-out-img";
      img.src = `data:image/png;base64,${data["image/png"]}`;
      el.appendChild(img);
    } else if (data["text/html"]) {
      const wrap = document.createElement("div");
      wrap.className = "bj-out-table-wrap";
      const bar = document.createElement("div");
      bar.className = "bj-out-table-bar";
      bar.innerHTML = "<span>HTML / Table Output</span>";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "bj-pill-btn";
      btn.textContent = "Open in Data Wrangler";
      btn.addEventListener("click", () => openInlineWrangler(cellIdx));
      bar.appendChild(btn);
      const scroll = document.createElement("div");
      scroll.className = "bj-out-table-scroll";
      scroll.innerHTML = Array.isArray(data["text/html"]) ? data["text/html"].join("") : data["text/html"];
      wrap.append(bar, scroll);
      el.appendChild(wrap);
    } else if (data["text/plain"]) {
      const pre = document.createElement("pre");
      pre.className = "bj-out-text";
      pre.textContent = Array.isArray(data["text/plain"]) ? data["text/plain"].join("") : data["text/plain"];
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
      gutter.textContent = cell.cell_type === "markdown" ? "" : `In [${cell.execution_count ?? " "}]:`;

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
        mkAct("Delete", "×", () => { if (tab.cells.length > 1) { tab.cells.splice(idx, 1); tab.selected = Math.min(tab.selected, tab.cells.length - 1); render(); } })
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

        ta.addEventListener("focus", () => { tab.selected = idx; setMode("edit"); els.cellTypeSel.value = cell.cell_type; });
        ta.addEventListener("input", () => { cell.source = ta.value; tab.dirty = true; sync(); renderTabs(); });
        ta.addEventListener("keydown", (ev) => {
          if (ev.key === "Tab") {
            ev.preventDefault();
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
  els.setFontSize.addEventListener("change", () => { state.settings.fontSize = els.setFontSize.value; applySettings(); });
  els.setLineNos.addEventListener("change", () => { state.settings.lineNumbers = els.setLineNos.checked; applySettings(); render(); });
  els.setTabWidth.addEventListener("change", () => { state.settings.tabWidth = Number(els.setTabWidth.value); applySettings(); });

  // Keyboard shortcuts
  window.addEventListener("keydown", (ev) => {
    if (ev.key === "F11") { ev.preventDefault(); rpc("toggle_fullscreen"); return; }
    if ((ev.ctrlKey || ev.metaKey) && ev.key === ",") { ev.preventDefault(); els.settingsBackdrop.hidden = false; return; }
    if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && ev.key.toLowerCase() === "p") { ev.preventDefault(); state.paletteOpen = !state.paletteOpen; els.paletteBackdrop.hidden = !state.paletteOpen; if (state.paletteOpen) { renderPalette(); els.paletteInput.focus(); } return; }
    if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && ev.key.toLowerCase() === "v") { ev.preventDefault(); state.rightOpen = !state.rightOpen; if (state.rightOpen) refreshVars(); renderRightSidebar(); return; }
    if (ev.shiftKey && ev.key === "Enter") { ev.preventDefault(); executeCell(currentTab().selected, true); return; }
    if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") { ev.preventDefault(); executeCell(currentTab().selected, false); return; }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "s") { ev.preventDefault(); const t = currentTab(); t.dirty = false; rpc("save_notebook", { path: t.path || t.title, cells: t.cells, metadata: t.metadata }); renderTabs(); return; }
    if (ev.key === "Escape") { closeMenus(); els.settingsBackdrop.hidden = true; state.paletteOpen = false; els.paletteBackdrop.hidden = true; setMode("command"); if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); return; }
    if (state.mode !== "command") return;
    const t = currentTab();
    if (t.kind !== "notebook") return;
    if (ev.key === "b") { ev.preventDefault(); t.cells.splice(t.selected + 1, 0, makeCell("code")); t.selected++; render(); }
    else if (ev.key === "a") { ev.preventDefault(); t.cells.splice(t.selected, 0, makeCell("code")); render(); }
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
