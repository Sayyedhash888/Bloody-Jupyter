// Bloody Jupyter v0.2 featherweight UI shell
// Preserves v0.1 modal keyboard nav, ANSI & MIME renderers, zero-HTTP IPC.
// Adds: interactive Data Wrangler + SVG mini-histograms, Variable Inspector drawer,
// fuzzy Command Palette, multi-notebook tabs, Git-Clean toggle, duration badges,
// and Run All Above / Below.

(() => {
  "use strict";

  const WRANGLER_MIME = "application/vnd.bloody.wrangler+json";

  function makeTab(title, kernel = "python3", cells = null) {
    return {
      id: `tab-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      title,
      kernel,
      selected: 0,
      dirty: false,
      cleanSave: false,
      kernelState: "idle",
      cells: cells && cells.length > 0
        ? cells
        : [{ id: "cell-0", cell_type: "code", source: "", execution_count: null, duration_ms: null, outputs: [] }]
    };
  }

  const state = {
    mode: "command",
    tabs: [makeTab("untitled.ipynb")],
    activeTab: 0,
    varDrawerOpen: false,
    vars: [],
    paletteOpen: false,
    paletteIndex: 0,
    paletteMatches: []
  };

  function currentTab() {
    return state.tabs[state.activeTab] || state.tabs[0];
  }

  const els = {
    cells: document.getElementById("bj-cells"),
    title: document.getElementById("bj-doc-title"),
    dirty: document.getElementById("bj-dirty-indicator"),
    dot: document.getElementById("bj-kernel-dot"),
    badge: document.getElementById("bj-kernel-badge"),
    mode: document.getElementById("bj-mode-label"),
    status: document.getElementById("bj-status-msg"),
    count: document.getElementById("bj-cell-count"),
    userCss: document.getElementById("bj-user-css"),
    tabList: document.getElementById("bj-tab-list"),
    cleanBtn: document.getElementById("bj-btn-clean-save"),
    varsBtn: document.getElementById("bj-btn-vars"),
    varDrawer: document.getElementById("bj-var-drawer"),
    varBody: document.getElementById("bj-var-body"),
    paletteBackdrop: document.getElementById("bj-palette-backdrop"),
    paletteInput: document.getElementById("bj-palette-input"),
    paletteList: document.getElementById("bj-palette-list")
  };

  function sendToBlood(type, payload) {
    const fn = window.bloody_ipc;
    if (typeof fn === "function") {
      return fn(JSON.stringify({ type, tab: state.activeTab, ...payload }));
    }
    return Promise.resolve(null);
  }

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderAnsi(input) {
    const escaped = escapeHtml(input);
    const parts = escaped.split(/\u001b\[([0-9;]*)m/);
    let out = "";
    let open = 0;
    for (let i = 0; i < parts.length; i++) {
      if (i % 2 === 0) {
        out += parts[i];
      } else {
        const codes = parts[i] ? parts[i].split(";") : ["0"];
        for (const c of codes) {
          if (c === "0" || c === "") {
            out += "</span>".repeat(open);
            open = 0;
          } else if (c === "1") {
            out += '<span class="ansi-bold">';
            open++;
          } else if (c === "2") {
            out += '<span class="ansi-dim">';
            open++;
          } else if (/^3[1-6]$/.test(c)) {
            out += `<span class="ansi-${c}">`;
            open++;
          }
        }
      }
    }
    return out + "</span>".repeat(open);
  }

  // Monochrome inline SVG sparkline / 10-bin histogram for column headers.
  function buildSparklineSvg(profile) {
    const w = 88;
    const h = 22;
    if (!profile) return "";
    if (profile.kind === "numeric" && Array.isArray(profile.bins)) {
      const bins = profile.bins;
      const maxVal = Math.max(1, ...bins);
      const bw = Math.floor(w / bins.length);
      const bars = bins.map((c, i) => {
        const bh = Math.max(1, Math.round((c / maxVal) * (h - 2)));
        return `<rect x="${i * bw}" y="${h - bh}" width="${Math.max(1, bw - 1)}" height="${bh}" fill="currentColor" opacity="${c === 0 ? 0.16 : 0.78}"/>`;
      }).join("");
      return `<svg class="bj-spark" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true">${bars}</svg>`;
    }
    if (profile.kind === "categorical" && Array.isArray(profile.top) && profile.top.length > 0) {
      const top = profile.top;
      const maxVal = Math.max(1, ...top.map((t) => t.count));
      const bw = Math.floor(w / Math.max(top.length, 1));
      const bars = top.map((t, i) => {
        const bh = Math.max(2, Math.round((t.count / maxVal) * (h - 2)));
        return `<rect x="${i * bw}" y="${h - bh}" width="${Math.max(2, bw - 2)}" height="${bh}" fill="currentColor" opacity="0.65"><title>${escapeHtml(t.value)}: ${t.count}</title></rect>`;
      }).join("");
      return `<svg class="bj-spark" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true">${bars}</svg>`;
    }
    return "";
  }

  function applyWranglerTransformLocal(wrangler, action, opts) {
    const col = opts.column;
    const val = opts.value;
    let rows = wrangler.rows.map((r) => ({ ...r }));

    if (action === "drop_nulls") {
      rows = rows.filter((r) => (col ? r[col] != null && r[col] !== "" : Object.values(r).every((v) => v != null && v !== "")));
    } else if (action === "fill_na" && col) {
      let fill = val;
      if (opts.strategy === "mean" || opts.strategy === "median") {
        const nums = rows.map((r) => Number(r[col])).filter((n) => Number.isFinite(n));
        if (nums.length > 0) {
          if (opts.strategy === "mean") {
            fill = Number((nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(4));
          } else {
            nums.sort((a, b) => a - b);
            const m = Math.floor(nums.length / 2);
            fill = nums.length % 2 === 1 ? nums[m] : Number(((nums[m - 1] + nums[m]) / 2).toFixed(4));
          }
        } else {
          fill = 0;
        }
      }
      rows = rows.map((r) => ({ ...r, [col]: r[col] == null || r[col] === "" ? fill : r[col] }));
    } else if (action === "filter_rows" && col) {
      const op = opts.op || "==";
      rows = rows.filter((r) => {
        const v = r[col];
        if (v == null) return false;
        if (op === "==") return String(v) === String(val);
        if (op === "!=") return String(v) !== String(val);
        if (op === ">") return Number(v) > Number(val);
        if (op === ">=") return Number(v) >= Number(val);
        if (op === "<") return Number(v) < Number(val);
        if (op === "<=") return Number(v) <= Number(val);
        if (op === "contains") return String(v).includes(String(val));
        return true;
      });
    } else if (action === "cast_dtype" && col && opts.dtype) {
      rows = rows.map((r) => {
        const v = r[col];
        if (v == null) return r;
        let next = v;
        if (opts.dtype === "int64") next = parseInt(v, 10);
        else if (opts.dtype === "float64") next = parseFloat(v);
        else if (opts.dtype === "str") next = String(v);
        else if (opts.dtype === "bool") next = ["true", "1", "yes"].includes(String(v).toLowerCase());
        return { ...r, [col]: next };
      });
    } else if (action === "drop_duplicates") {
      const seen = new Set();
      rows = rows.filter((r) => {
        const key = col ? String(r[col]) : JSON.stringify(r);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    } else if (action === "sort" && col) {
      const asc = opts.ascending !== false;
      rows.sort((a, b) => {
        if (a[col] == null) return 1;
        if (b[col] == null) return -1;
        if (a[col] < b[col]) return asc ? -1 : 1;
        if (a[col] > b[col]) return asc ? 1 : -1;
        return 0;
      });
    }

    wrangler.rows = rows;
    wrangler.preview_rows = rows.length;
  }

  function generateCodeLine(wrangler, action, opts) {
    const v = wrangler.var_name || "df";
    const col = opts.column || "";
    const isPolars = wrangler.engine === "polars";
    const quotedCol = JSON.stringify(col);
    const quotedVal = isNaN(Number(opts.value)) || opts.value === "" ? JSON.stringify(opts.value) : String(opts.value);

    if (action === "drop_nulls") {
      if (isPolars) return col ? `${v} = ${v}.drop_nulls(subset=[${quotedCol}])` : `${v} = ${v}.drop_nulls()`;
      return col ? `${v} = ${v}.dropna(subset=[${quotedCol}])` : `${v} = ${v}.dropna()`;
    }
    if (action === "fill_na") {
      if (isPolars) {
        if (opts.strategy === "mean") return `${v} = ${v}.with_columns(pl.col(${quotedCol}).fill_null(pl.col(${quotedCol}).mean()))`;
        if (opts.strategy === "median") return `${v} = ${v}.with_columns(pl.col(${quotedCol}).fill_null(pl.col(${quotedCol}).median()))`;
        return `${v} = ${v}.with_columns(pl.col(${quotedCol}).fill_null(${quotedVal}))`;
      }
      if (opts.strategy === "mean") return `${v}[${quotedCol}] = ${v}[${quotedCol}].fillna(${v}[${quotedCol}].mean())`;
      if (opts.strategy === "median") return `${v}[${quotedCol}] = ${v}[${quotedCol}].fillna(${v}[${quotedCol}].median())`;
      return `${v}[${quotedCol}] = ${v}[${quotedCol}].fillna(${quotedVal})`;
    }
    if (action === "filter_rows") {
      const op = opts.op || "==";
      if (isPolars) {
        if (op === "contains") return `${v} = ${v}.filter(pl.col(${quotedCol}).cast(pl.Utf8).str.contains(${quotedVal}))`;
        return `${v} = ${v}.filter(pl.col(${quotedCol}) ${op} ${quotedVal})`;
      }
      if (op === "contains") return `${v} = ${v}[${v}[${quotedCol}].astype(str).str.contains(${quotedVal}, na=False)]`;
      return `${v} = ${v}[${v}[${quotedCol}] ${op} ${quotedVal}]`;
    }
    if (action === "cast_dtype") {
      if (isPolars) {
        const map = { int64: "pl.Int64", float64: "pl.Float64", str: "pl.Utf8", bool: "pl.Boolean" };
        return `${v} = ${v}.with_columns(pl.col(${quotedCol}).cast(${map[opts.dtype] || "pl.Utf8"}))`;
      }
      return `${v}[${quotedCol}] = ${v}[${quotedCol}].astype(${JSON.stringify(opts.dtype)})`;
    }
    if (action === "drop_duplicates") {
      if (isPolars) return col ? `${v} = ${v}.unique(subset=[${quotedCol}], maintain_order=True)` : `${v} = ${v}.unique(maintain_order=True)`;
      return col ? `${v} = ${v}.drop_duplicates(subset=[${quotedCol}])` : `${v} = ${v}.drop_duplicates()`;
    }
    if (action === "sort") {
      const asc = opts.ascending !== false;
      if (isPolars) return `${v} = ${v}.sort(${quotedCol}, descending=${asc ? "False" : "True"})`;
      return `${v} = ${v}.sort_values(by=${quotedCol}, ascending=${asc ? "True" : "False"})`;
    }
    return "";
  }

  function renderWranglerCard(wrangler, cellIdx) {
    const card = document.createElement("div");
    card.className = "bj-wrangler";
    wrangler.code_steps = Array.isArray(wrangler.code_steps) ? wrangler.code_steps : [];
    const cols = Array.isArray(wrangler.columns) ? wrangler.columns : [];

    const bar = document.createElement("div");
    bar.className = "bj-wrangler-bar";

    const colSel = document.createElement("select");
    const optAll = document.createElement("option");
    optAll.value = "";
    optAll.textContent = "All cols";
    colSel.appendChild(optAll);
    cols.forEach((c) => {
      const o = document.createElement("option");
      o.value = c.name;
      o.textContent = c.name;
      colSel.appendChild(o);
    });

    const opSel = document.createElement("select");
    ["==", "!=", ">", ">=", "<", "<=", "contains"].forEach((op) => {
      const o = document.createElement("option");
      o.value = op;
      o.textContent = op;
      opSel.appendChild(o);
    });

    const valInput = document.createElement("input");
    valInput.type = "text";
    valInput.placeholder = "value";
    valInput.size = 8;

    const fillSel = document.createElement("select");
    ["mean", "median", "custom"].forEach((s) => {
      const o = document.createElement("option");
      o.value = s;
      o.textContent = `NA: ${s}`;
      fillSel.appendChild(o);
    });

    const dtypeSel = document.createElement("select");
    ["int64", "float64", "str", "bool"].forEach((dt) => {
      const o = document.createElement("option");
      o.value = dt;
      o.textContent = dt;
      dtypeSel.appendChild(o);
    });

    const runAction = (action, extra = {}) => {
      const opts = { column: colSel.value, op: opSel.value, value: valInput.value, strategy: fillSel.value, dtype: dtypeSel.value, ...extra };
      applyWranglerTransformLocal(wrangler, action, opts);
      const line = generateCodeLine(wrangler, action, opts);
      if (line) wrangler.code_steps.push(line);
      render();
    };

    const mkBtn = (label, onClick, cls = "") => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      if (cls) b.className = cls;
      b.addEventListener("click", onClick);
      return b;
    };

    bar.appendChild(colSel);
    bar.appendChild(mkBtn("Drop Nulls", () => runAction("drop_nulls")));
    bar.appendChild(fillSel);
    bar.appendChild(mkBtn("Fill NA", () => runAction("fill_na")));
    bar.appendChild(opSel);
    bar.appendChild(valInput);
    bar.appendChild(mkBtn("Filter", () => runAction("filter_rows")));
    bar.appendChild(dtypeSel);
    bar.appendChild(mkBtn("Cast", () => runAction("cast_dtype")));
    bar.appendChild(mkBtn("Dedup", () => runAction("drop_duplicates")));
    bar.appendChild(mkBtn("Sort", () => runAction("sort", { ascending: true })));
    bar.appendChild(mkBtn("Insert Code Cell", () => {
      const code = wrangler.code_steps.join("\n") || `# No transforms recorded for ${wrangler.var_name || "df"}`;
      insertCellAt(cellIdx + 1, code);
    }, "primary"));

    const scroll = document.createElement("div");
    scroll.className = "bj-wrangler-scroll";

    const table = document.createElement("table");
    table.className = "bj-wrangler-table";

    const thead = document.createElement("thead");
    const htr = document.createElement("tr");
    cols.forEach((c) => {
      const th = document.createElement("th");
      th.innerHTML = `${escapeHtml(c.name)}<span class="bj-col-meta">${escapeHtml(c.dtype)} · ${c.nulls || 0} null</span>${buildSparklineSvg(c.profile)}`;
      htr.appendChild(th);
    });
    thead.appendChild(htr);

    const tbody = document.createElement("tbody");
    (wrangler.rows || []).slice(0, 100).forEach((r) => {
      const tr = document.createElement("tr");
      cols.forEach((c) => {
        const td = document.createElement("td");
        td.textContent = r[c.name] == null ? "null" : String(r[c.name]);
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });

    table.appendChild(thead);
    table.appendChild(tbody);
    scroll.appendChild(table);

    card.appendChild(bar);
    card.appendChild(scroll);

    if (wrangler.code_steps.length > 0) {
      const codePre = document.createElement("pre");
      codePre.className = "bj-wrangler-code";
      codePre.textContent = wrangler.code_steps.join("\n");
      card.appendChild(codePre);
    }

    return card;
  }

  function renderOutput(output, cellIdx) {
    const node = document.createElement("div");
    if (!output) return node;

    if (output.output_type === "stream") {
      const pre = document.createElement("pre");
      pre.className = "bj-out-text";
      pre.innerHTML = renderAnsi(output.text || "");
      node.appendChild(pre);
      return node;
    }

    if (output.output_type === "error") {
      const pre = document.createElement("pre");
      pre.className = "bj-out-error";
      const tb = Array.isArray(output.traceback) ? output.traceback.join("\n") : (output.evalue || "");
      pre.innerHTML = renderAnsi(tb);
      node.appendChild(pre);
      return node;
    }

    const data = output.data || {};
    if (data[WRANGLER_MIME]) {
      node.appendChild(renderWranglerCard(data[WRANGLER_MIME], cellIdx));
    } else if (data["image/png"]) {
      const img = document.createElement("img");
      img.className = "bj-out-image";
      img.src = `data:image/png;base64,${data["image/png"]}`;
      node.appendChild(img);
    } else if (data["image/svg+xml"]) {
      const wrap = document.createElement("div");
      wrap.className = "bj-out-html";
      wrap.innerHTML = data["image/svg+xml"];
      node.appendChild(wrap);
    } else if (data["text/html"]) {
      const wrap = document.createElement("div");
      wrap.className = "bj-out-html";
      wrap.innerHTML = Array.isArray(data["text/html"]) ? data["text/html"].join("") : data["text/html"];
      node.appendChild(wrap);
    } else if (data["text/plain"]) {
      const pre = document.createElement("pre");
      pre.className = "bj-out-text";
      const txt = Array.isArray(data["text/plain"]) ? data["text/plain"].join("") : data["text/plain"];
      pre.innerHTML = renderAnsi(txt);
      node.appendChild(pre);
    }
    return node;
  }

  function renderTabs() {
    els.tabList.innerHTML = "";
    state.tabs.forEach((tab, idx) => {
      const btn = document.createElement("div");
      btn.className = "bj-tab" + (idx === state.activeTab ? " active" : "");
      btn.addEventListener("click", () => {
        state.activeTab = idx;
        sendToBlood("switch_tab", { index: idx });
        render();
      });
      const label = document.createElement("span");
      label.textContent = tab.title;
      btn.appendChild(label);

      if (state.tabs.length > 1) {
        const close = document.createElement("button");
        close.type = "button";
        close.className = "bj-tab-close";
        close.textContent = "×";
        close.setAttribute("aria-label", `Close ${tab.title}`);
        close.addEventListener("click", (ev) => {
          ev.stopPropagation();
          state.tabs.splice(idx, 1);
          if (state.activeTab >= state.tabs.length) state.activeTab = state.tabs.length - 1;
          sendToBlood("close_tab", { index: idx });
          render();
        });
        btn.appendChild(close);
      }
      els.tabList.appendChild(btn);
    });
  }

  function renderVarDrawer() {
    els.varDrawer.hidden = !state.varDrawerOpen;
    els.varsBtn.setAttribute("aria-pressed", String(state.varDrawerOpen));
    if (!state.varDrawerOpen) return;

    els.varBody.innerHTML = "";
    if (!state.vars.length) {
      const empty = document.createElement("p");
      empty.style.cssText = "color:var(--bj-text-muted);font-size:12px;padding:8px;";
      empty.textContent = "No active user variables.";
      els.varBody.appendChild(empty);
      return;
    }

    const table = document.createElement("table");
    table.className = "bj-var-table";
    table.innerHTML = "<thead><tr><th>Name</th><th>Type</th><th>Shape</th><th>Mem</th><th></th></tr></thead>";
    const tbody = document.createElement("tbody");

    state.vars.forEach((v) => {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>${escapeHtml(v.name)}</td><td>${escapeHtml(v.type)}</td><td>${escapeHtml(v.shape)}</td><td>${escapeHtml(v.size_human)}</td>`;
      const actionTd = document.createElement("td");
      if (v.wrangleable) {
        const wb = document.createElement("button");
        wb.type = "button";
        wb.className = "bj-wrangle-btn";
        wb.textContent = "Wrangle";
        wb.addEventListener("click", () => {
          sendToBlood("execute", { index: currentTab().selected, code: `%bloody_wrangle ${v.name}` });
        });
        actionTd.appendChild(wb);
      }
      tr.appendChild(actionTd);
      tbody.appendChild(tr);
    });

    table.appendChild(tbody);
    els.varBody.appendChild(table);
  }

  function setMode(mode) {
    state.mode = mode;
    document.body.className = mode === "edit" ? "mode-edit" : "mode-command";
    els.mode.textContent = mode.toUpperCase();
  }

  function insertCellAt(index, source = "") {
    const tab = currentTab();
    const id = `cell-${Date.now()}`;
    tab.cells.splice(index, 0, { id, cell_type: "code", source, execution_count: null, duration_ms: null, outputs: [] });
    tab.selected = index;
    tab.dirty = true;
    sendToBlood("add_cell", { after: Math.max(0, index - 1), id, cell_type: "code", source });
    render();
  }

  function runSelected(advance) {
    const tab = currentTab();
    const cell = tab.cells[tab.selected];
    if (!cell) return;
    cell.outputs = [];
    sendToBlood("execute", { index: tab.selected, code: cell.source });
    if (advance) {
      if (tab.selected + 1 < tab.cells.length) tab.selected++;
      else insertCellAt(tab.selected + 1, "");
    }
    render();
  }

  function runAllAbove() {
    const tab = currentTab();
    sendToBlood("run_above", { index: tab.selected });
    els.status.textContent = `Queued ${tab.selected} cell(s) above`;
  }

  function runAllBelow() {
    const tab = currentTab();
    sendToBlood("run_below", { index: tab.selected });
    els.status.textContent = `Queued ${tab.cells.length - tab.selected} cell(s) below`;
  }

  function toggleVarDrawer() {
    state.varDrawerOpen = !state.varDrawerOpen;
    if (state.varDrawerOpen) sendToBlood("inspect_vars", {});
    renderVarDrawer();
  }

  function toggleCleanSave() {
    const tab = currentTab();
    tab.cleanSave = !tab.cleanSave;
    els.cleanBtn.setAttribute("aria-pressed", String(tab.cleanSave));
    els.status.textContent = tab.cleanSave ? "Git-Clean save ON (.bloody-cache.sqlite)" : "Git-Clean save OFF";
    sendToBlood("toggle_clean_save", { enabled: tab.cleanSave });
  }

  function saveCurrent() {
    const tab = currentTab();
    tab.dirty = false;
    els.dirty.hidden = true;
    sendToBlood("save", { clean_save: tab.cleanSave });
  }

  // Fuzzy Command Palette (Ctrl+Shift+P)
  const COMMANDS = [
    { label: "Run Selected Cell", key: "Ctrl+Enter", run: () => runSelected(false) },
    { label: "Run Cell and Advance", key: "Shift+Enter", run: () => runSelected(true) },
    { label: "Run All Above", key: "", run: () => runAllAbove() },
    { label: "Run All Below", key: "", run: () => runAllBelow() },
    { label: "Insert Cell Below", key: "B", run: () => insertCellAt(currentTab().selected + 1, "") },
    { label: "Interrupt Kernel", key: "", run: () => sendToBlood("interrupt", {}) },
    { label: "Restart Kernel", key: "", run: () => sendToBlood("restart", {}) },
    { label: "Switch Python Environment / Kernel", key: "", run: () => sendToBlood("switch_env", {}) },
    { label: "Toggle Variable Inspector", key: "Ctrl+Shift+V", run: () => toggleVarDrawer() },
    { label: "Toggle Git-Clean Save Mode", key: "", run: () => toggleCleanSave() },
    { label: "Save Notebook", key: "Ctrl+S", run: () => saveCurrent() },
    { label: "New Notebook Tab", key: "", run: () => openNewTab() }
  ];

  function fuzzyScore(query, text) {
    if (!query) return 1;
    const q = query.toLowerCase();
    const t = text.toLowerCase();
    let qi = 0;
    let score = 0;
    for (let ti = 0; ti < t.length && qi < q.length; ti++) {
      if (t[ti] === q[qi]) {
        score += 2;
        qi++;
      }
    }
    return qi === q.length ? score : 0;
  }

  function renderPaletteList() {
    const q = els.paletteInput.value.trim();
    state.paletteMatches = COMMANDS
      .map((cmd) => ({ cmd, score: fuzzyScore(q, cmd.label) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.cmd);

    if (state.paletteIndex >= state.paletteMatches.length) state.paletteIndex = 0;
    els.paletteList.innerHTML = "";

    state.paletteMatches.forEach((cmd, idx) => {
      const li = document.createElement("li");
      li.className = "bj-palette-item" + (idx === state.paletteIndex ? " active" : "");
      li.innerHTML = `<span>${escapeHtml(cmd.label)}</span><span class="bj-palette-key">${escapeHtml(cmd.key)}</span>`;
      li.addEventListener("click", () => {
        closePalette();
        cmd.run();
      });
      els.paletteList.appendChild(li);
    });
  }

  function openPalette() {
    state.paletteOpen = true;
    state.paletteIndex = 0;
    els.paletteBackdrop.hidden = false;
    els.paletteInput.value = "";
    renderPaletteList();
    els.paletteInput.focus();
  }

  function closePalette() {
    state.paletteOpen = false;
    els.paletteBackdrop.hidden = true;
  }

  function openNewTab() {
    const next = makeTab(`untitled-${state.tabs.length + 1}.ipynb`);
    state.tabs.push(next);
    state.activeTab = state.tabs.length - 1;
    sendToBlood("new_tab", { title: next.title });
    render();
  }

  function render() {
    const tab = currentTab();
    els.title.textContent = tab.title;
    els.badge.textContent = tab.kernel;
    els.dirty.hidden = !tab.dirty;
    els.cleanBtn.setAttribute("aria-pressed", String(tab.cleanSave));
    els.dot.className = `bj-dot ${tab.kernelState}`;
    els.count.textContent = `${tab.cells.length} cell${tab.cells.length === 1 ? "" : "s"}`;

    renderTabs();
    renderVarDrawer();

    els.cells.innerHTML = "";
    tab.cells.forEach((cell, idx) => {
      const row = document.createElement("section");
      row.className = "bj-cell" + (idx === tab.selected ? " selected" : "");
      row.dataset.index = String(idx);
      row.addEventListener("mousedown", () => {
        if (tab.selected !== idx) {
          tab.selected = idx;
          render();
        }
      });

      const gutter = document.createElement("div");
      gutter.className = "bj-gutter";
      const prompt = document.createElement("div");
      prompt.className = "bj-prompt";
      prompt.textContent = cell.cell_type === "code" ? `[${cell.execution_count ?? " "}]` : "MD";
      gutter.appendChild(prompt);

      if (typeof cell.duration_ms === "number") {
        const dur = document.createElement("span");
        dur.className = "bj-duration";
        dur.textContent = cell.duration_ms >= 1000 ? `${(cell.duration_ms / 1000).toFixed(2)} s` : `${cell.duration_ms} ms`;
        gutter.appendChild(dur);
      }

      const body = document.createElement("div");
      const editor = document.createElement("textarea");
      editor.className = "bj-editor";
      editor.value = cell.source || "";
      editor.spellcheck = false;
      editor.addEventListener("focus", () => {
        tab.selected = idx;
        setMode("edit");
      });
      editor.addEventListener("input", () => {
        cell.source = editor.value;
        tab.dirty = true;
        els.dirty.hidden = false;
        sendToBlood("update_source", { index: idx, source: cell.source });
      });
      body.appendChild(editor);

      if (Array.isArray(cell.outputs) && cell.outputs.length > 0) {
        const outs = document.createElement("div");
        outs.className = "bj-outputs";
        cell.outputs.forEach((o) => outs.appendChild(renderOutput(o, idx)));
        body.appendChild(outs);
      }

      row.appendChild(gutter);
      row.appendChild(body);
      els.cells.appendChild(row);
    });
  }

  // Keyboard shortcuts
  window.addEventListener("keydown", (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && ev.key.toLowerCase() === "p") {
      ev.preventDefault();
      if (state.paletteOpen) closePalette();
      else openPalette();
      return;
    }

    if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && ev.key.toLowerCase() === "v") {
      ev.preventDefault();
      toggleVarDrawer();
      return;
    }

    if (state.paletteOpen) {
      if (ev.key === "Escape") {
        ev.preventDefault();
        closePalette();
      } else if (ev.key === "ArrowDown") {
        ev.preventDefault();
        state.paletteIndex = Math.min(Math.max(0, state.paletteMatches.length - 1), state.paletteIndex + 1);
        renderPaletteList();
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        state.paletteIndex = Math.max(0, state.paletteIndex - 1);
        renderPaletteList();
      } else if (ev.key === "Enter") {
        ev.preventDefault();
        const cmd = state.paletteMatches[state.paletteIndex];
        closePalette();
        if (cmd) cmd.run();
      }
      return;
    }

    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "s") {
      ev.preventDefault();
      saveCurrent();
      return;
    }
    if (ev.shiftKey && ev.key === "Enter") {
      ev.preventDefault();
      runSelected(true);
      return;
    }
    if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
      ev.preventDefault();
      runSelected(false);
      return;
    }
    if (ev.key === "Escape") {
      setMode("command");
      const active = document.activeElement;
      if (active && active.blur) active.blur();
      return;
    }

    if (state.mode !== "command") return;
    const tab = currentTab();

    if (ev.key === "j" || ev.key === "ArrowDown") {
      ev.preventDefault();
      tab.selected = Math.min(tab.cells.length - 1, tab.selected + 1);
      render();
    } else if (ev.key === "k" || ev.key === "ArrowUp") {
      ev.preventDefault();
      tab.selected = Math.max(0, tab.selected - 1);
      render();
    } else if (ev.key === "Enter") {
      ev.preventDefault();
      setMode("edit");
      const ta = els.cells.querySelector(`.bj-cell[data-index="${tab.selected}"] textarea`);
      if (ta) ta.focus();
    } else if (ev.key === "b") {
      ev.preventDefault();
      insertCellAt(tab.selected + 1, "");
    }
  });

  // Wire buttons
  document.getElementById("bj-btn-run").addEventListener("click", () => runSelected(false));
  document.getElementById("bj-btn-run-above").addEventListener("click", () => runAllAbove());
  document.getElementById("bj-btn-run-below").addEventListener("click", () => runAllBelow());
  document.getElementById("bj-btn-add").addEventListener("click", () => insertCellAt(currentTab().selected + 1, ""));
  document.getElementById("bj-btn-interrupt").addEventListener("click", () => sendToBlood("interrupt", {}));
  document.getElementById("bj-btn-restart").addEventListener("click", () => sendToBlood("restart", {}));
  document.getElementById("bj-btn-clean-save").addEventListener("click", () => toggleCleanSave());
  document.getElementById("bj-btn-save").addEventListener("click", () => saveCurrent());
  document.getElementById("bj-btn-vars").addEventListener("click", () => toggleVarDrawer());
  document.getElementById("bj-btn-palette").addEventListener("click", () => openPalette());
  document.getElementById("bj-tab-new").addEventListener("click", () => openNewTab());
  document.getElementById("bj-vars-refresh").addEventListener("click", () => sendToBlood("inspect_vars", {}));
  document.getElementById("bj-vars-close").addEventListener("click", () => toggleVarDrawer());
  els.paletteInput.addEventListener("input", () => {
    state.paletteIndex = 0;
    renderPaletteList();
  });
  els.paletteBackdrop.addEventListener("click", (ev) => {
    if (ev.target === els.paletteBackdrop) closePalette();
  });

  // Inbound event bridge called directly by Blood via `webview_eval`.
  window.__bloodyReceive = (evt) => {
    if (!evt || !evt.type) return;
    const tab = currentTab();
    if (evt.type === "load_notebook") {
      tab.title = evt.title || "untitled.ipynb";
      tab.kernel = evt.kernel || "python3";
      tab.cells = Array.isArray(evt.cells) && evt.cells.length > 0 ? evt.cells : tab.cells;
      tab.selected = 0;
      tab.dirty = false;
      render();
    } else if (evt.type === "kernel_state") {
      tab.kernelState = evt.state || "idle";
      els.status.textContent = evt.message || tab.kernelState;
      render();
    } else if (evt.type === "output" && tab.cells[evt.index]) {
      tab.cells[evt.index].outputs.push(evt.output);
      render();
    } else if (evt.type === "cell_duration" && tab.cells[evt.index]) {
      tab.cells[evt.index].duration_ms = evt.duration_ms;
      render();
    } else if (evt.type === "vars_update" && Array.isArray(evt.vars)) {
      state.vars = evt.vars;
      renderVarDrawer();
    } else if (evt.type === "user_css" && typeof evt.css === "string") {
      els.userCss.textContent = evt.css;
    }
  };

  render();
})();
