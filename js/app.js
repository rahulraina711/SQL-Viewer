/*
 * SQL Viewer — UI
 * Everything runs locally in the browser; SQL never leaves the page.
 */
(function () {
  'use strict';

  const $ = sel => document.querySelector(sel);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const STORE_KEY = 'sqlviewer.v1';

  /* ------------------------------------------------------------------ */
  /* Vocabulary                                                          */
  /* ------------------------------------------------------------------ */

  const OPS = {
    CREATE: { short: 'C', cls: 'create', label: 'Create' },
    PARAM: { short: 'P', cls: 'create', label: 'Passed in (parameter)' },
    INSERT: { short: 'I', cls: 'insert', label: 'Insert' },
    UPDATE: { short: 'U', cls: 'update', label: 'Update' },
    DELETE: { short: 'D', cls: 'delete', label: 'Delete' },
    MERGE: { short: 'M', cls: 'merge', label: 'Merge' },
    TRUNCATE: { short: 'T', cls: 'delete', label: 'Truncate' },
    DROP: { short: '✕', cls: 'drop', label: 'Drop' },
    READ: { short: 'R', cls: 'read', label: 'Read' },
    CHECK: { short: '?', cls: 'read', label: 'Existence check' },
    ALTER: { short: 'A', cls: 'alter', label: 'Alter' },
    INDEX: { short: 'ix', cls: 'alter', label: 'Index' },
    STATS: { short: 'S', cls: 'alter', label: 'Update statistics' },
    CALL: { short: 'E', cls: 'exec', label: 'Exec' },
    DEFINE: { short: 'Df', cls: 'create', label: 'Define' },
    OPEN: { short: 'O', cls: 'cursor', label: 'Open' },
    FETCH: { short: 'F', cls: 'cursor', label: 'Fetch' },
    CLOSE: { short: 'Cl', cls: 'cursor', label: 'Close' },
    DEALLOC: { short: '✕', cls: 'drop', label: 'Deallocate' },
  };
  const OP_PRIORITY = ['CREATE', 'PARAM', 'DROP', 'DEALLOC', 'MERGE', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'ALTER', 'INDEX', 'STATS', 'OPEN', 'FETCH', 'CLOSE', 'CALL', 'READ', 'CHECK'];
  const KINDS = {
    temp: { label: '#temp table', group: 'Temp tables  #' },
    global: { label: '##global temp', group: 'Global temp tables  ##' },
    tablevar: { label: '@table variable', group: 'Table variables  @' },
    tvp: { label: 'table-valued param', group: 'Table-valued parameters' },
    table: { label: 'table', group: 'Permanent tables' },
    view: { label: 'view', group: 'Views' },
    cursor: { label: 'cursor', group: 'Cursors' },
    proc: { label: 'procedure', group: 'Procedures called' },
    function: { label: 'function', group: 'Functions' },
    trigger: { label: 'trigger', group: 'Triggers' },
    type: { label: 'table type', group: 'Table types' },
    database: { label: 'database', group: 'Databases' },
  };
  const LIFECYCLE_KINDS = ['temp', 'global', 'tablevar', 'tvp', 'table', 'view', 'cursor'];
  const TABS = ['summary', 'flow', 'lifecycle', 'graph', 'objects', 'insights', 'project'];
  const SQL_KEYWORDS = new Set(('ADD ALL ALTER AND ANY AS ASC AUTHORIZATION BACKUP BEGIN BETWEEN BREAK BY CASCADE CASE CATCH CHECK ' +
    'CLOSE CLUSTERED COLUMN COMMIT CONSTRAINT CONTINUE CREATE CROSS CURSOR DATABASE DEALLOCATE DECLARE DEFAULT DELETE DESC ' +
    'DISTINCT DROP ELSE END EXCEPT EXEC EXECUTE EXISTS FETCH FOR FOREIGN FROM FULL FUNCTION GO GOTO GRANT GROUP HAVING IDENTITY ' +
    'IF IN INDEX INNER INSERT INTERSECT INTO IS JOIN KEY LEFT LIKE MERGE NEXT NOCOUNT NONCLUSTERED NOT NULL OF OFF ON OPEN OPTION ' +
    'OR ORDER OUTER OUTPUT OVER PARTITION PERCENT PRIMARY PRINT PROC PROCEDURE RAISERROR READONLY REFERENCES RETURN RETURNS ' +
    'RIGHT ROLLBACK ROWCOUNT SAVE SCHEMA SELECT SET TABLE THEN THROW TOP TRAN TRANSACTION TRIGGER TRUNCATE TRY UNION UNIQUE ' +
    'UPDATE USE USING VALUES VIEW WAITFOR WHEN WHERE WHILE WITH MATCHED TARGET SOURCE APPLY PIVOT UNPIVOT LIMIT OFFSET ROWS ' +
    'ONLY FIRST TEMP TEMPORARY GLOBAL LOCAL RECURSIVE RETURNING CONFLICT DO NOTHING REPLACE TYPE MEMORY_OPTIMIZED DURABILITY ' +
    'SCHEMA_ONLY SCHEMA_AND_DATA NOLOCK FAST_FORWARD READ_ONLY STATIC DYNAMIC FORWARD_ONLY SCROLL INSENSITIVE XACT_ABORT ' +
    'IDENTITY_INSERT ATOMIC NATIVE_COMPILATION SCHEMABINDING RECOMPILE ENCRYPTION CALLER OWNER AFTER INSTEAD LANGUAGE ' +
    'INCLUDE COLLATE ESCAPE INTERVAL NULLS LATERAL NATURAL QUALIFY WINDOW ISOLATION LEVEL ON DELAY CURRENT OUT ROW_NUMBER').split(/\s+/));

  /* ------------------------------------------------------------------ */
  /* State                                                               */
  /* ------------------------------------------------------------------ */

  const state = {
    files: [],          // [{ name, sql, result, error }]
    active: 0,
    project: null,      // SqlProject index across all files
    isSample: false,
    graphExpand: true,
    selEdge: null,        // { id, from, to, stmts, ext } — arrow clicked in Data flow
    drawerFilter: null,   // 'writes' | 'reads' | 'all' (null = automatic)
    drawerSel: null,      // 'fileIdx:stmt' of the highlighted card
    drawerLimit: 40,
    drawerExpanded: new Set(),
    drawerList: [],
    mode: 'view',
    tab: 'summary',
    insightCat: 'all',
    muted: new Set(JSON.parse(localStorage.getItem('sqlviewer.muted') || '[]')),
    selStmt: null,
    selObj: null,
    showMinor: false,
    search: '',
    lcReads: true,
    lcPermanent: true,
    flowVisible: [],
  };

  let graphCtl = null;
  let graphDirty = true;
  let lineEls = [];
  let stmtByLine = [];

  /* ------------------------------------------------------------------ */
  /* Helpers                                                             */
  /* ------------------------------------------------------------------ */

  const cur = () => state.files[state.active] || null;
  const R = () => (cur() ? cur().result : null);
  const hasSql = () => !!(cur() && cur().sql.trim());
  const objOf = key => (R() && R().objectMap.get(key)) || (state.project && state.project.objects.get(key)) || null;
  const trunc = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
  const SQL_EXT = /\.(sql|txt|prc|fnc|vw|trg|tab|pkb|pks|pkg|psql|ddl|tsql|proc|udf|sp)$/i;

  function toast(msg, ms) {
    const t = $('#toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { t.hidden = true; }, ms || 3500);
  }

  /** Analyzer insights (categorised, live) + review findings, minus muted rules. */
  function findings(r, withMuted) {
    if (!r) return [];
    const Rv = window.SqlReview;
    const out = r.insights.map(it => {
      const c = Rv ? Rv.categorize(it) : { cat: 'lifecycle', rule: 'lifecycle', title: '' };
      return { level: it.level, cat: c.cat, rule: c.rule, title: c.title, stmt: it.stmt, key: it.key, message: it.message.replace(/^Line \d+: /, ''), resolvedBy: it.resolvedBy, why: c.why || '' };
    }).concat((r.review || []).map(f => Object.assign({ title: (Rv.RULES[f.rule] || {}).title }, f)));
    const list = withMuted ? out : out.filter(f => !state.muted.has(f.rule));
    return list.sort((a, b) => (a.level === b.level ? (a.stmt ?? -1) - (b.stmt ?? -1) : a.level === 'warn' ? -1 : 1));
  }
  function reviewByStmt(r) {
    const m = new Map();
    (r.review || []).forEach(f => { if (f.stmt != null && !state.muted.has(f.rule)) { if (!m.has(f.stmt)) m.set(f.stmt, []); m.get(f.stmt).push(f); } });
    return m;
  }

  function chip(key, extra) {
    if (key === RESULT_KEY) return `<span class="chip k-result" data-obj="${RESULT_KEY}" data-tip="Result sets returned to the caller">Result set → caller</span>`;
    const o = objOf(key);
    if (!o) return `<span class="chip">${esc(key)}</span>`;
    const sel = state.selObj === key ? ' sel' : '';
    return `<span class="chip k-${o.kind}${o.memory ? ' mem' : ''}${sel}${extra ? ' ' + extra : ''}" data-obj="${esc(key)}" data-tip="${esc(o.name + ' — ' + (KINDS[o.kind] || {}).label + (o.memory ? ' · memory-optimized' : '') + '\nClick to focus on this object')}">${o.memory ? '<i class="bolt">⚡</i>' : ''}${esc(o.name)}</span>`;
  }

  function badge(text, cls, tip) {
    return `<span class="badge b-${cls}"${tip ? ` data-tip="${esc(tip)}"` : ''}>${esc(text)}</span>`;
  }

  function stmtBadge(s) {
    switch (s.category) {
      case 'selectinto': return { text: 'INTO', cls: 'create' };
      case 'create': return s.ops[0] && s.ops[0].op === 'DEFINE' ? { text: 'DEF', cls: 'create' } : { text: 'CRT', cls: 'create' };
      case 'insert': return { text: 'INS', cls: 'insert' };
      case 'update': return { text: 'UPD', cls: 'update' };
      case 'delete': return { text: 'DEL', cls: 'delete' };
      case 'merge': return { text: 'MRG', cls: 'merge' };
      case 'truncate': return { text: 'TRN', cls: 'delete' };
      case 'drop': return { text: 'DRP', cls: 'drop' };
      case 'select': return { text: 'SEL', cls: 'read' };
      case 'exec': return s.dynamicSql || s.dynamicUnknown ? { text: 'DYN', cls: 'exec' } : { text: 'EXE', cls: 'exec' };
      case 'alter': return { text: 'ALT', cls: 'alter' };
      case 'cursor': return { text: 'CUR', cls: 'cursor' };
      case 'tran': return { text: 'TX', cls: 'tran' };
      case 'declare': return s.ops.length ? { text: 'VAR', cls: 'create' } : null;
      case 'routine': return { text: 'PROC', cls: 'routine' };
      case 'error': return { text: 'ERR', cls: 'drop' };
      case 'control': return s.type === 'IF' ? { text: 'IF', cls: 'control' } : s.type === 'WHILE' ? { text: 'LOOP', cls: 'control' } : null;
      default: return null;
    }
  }

  function sourceSnippet(s, max) {
    const txt = R().source.slice(s.startOff, s.endOff).replace(/\s+/g, ' ').trim();
    return txt.length > (max || 90) ? txt.slice(0, (max || 90) - 1) + '…' : txt;
  }

  function ctxText(s) {
    return s.ctx.map(c => {
      if (c.kind === 'ROUTINE') return (c.routineKind || 'PROC').toLowerCase() + ' ' + c.text;
      if (c.kind === 'IF') return 'IF ' + (c.text || '');
      if (c.kind === 'WHILE') return 'WHILE ' + (c.text || '');
      return c.kind;
    });
  }

  const RESULT_KEY = '__result__';
  const isResultSet = s => s.type === 'SELECT' && s.returnsRows && !s.ops.length && s.reads.length > 0 && !s.minor;
  function touches(s, key) {
    if (key === RESULT_KEY) return isResultSet(s);
    return s.ops.some(e => e.key === key) || s.reads.includes(key);
  }

  /** Group a statement's ops into display lines: one per target object. */
  function opLines(s) {
    const groups = [];
    const byKey = new Map();
    s.ops.forEach(e => {
      const k = e.key + (e.dynamic ? '|dyn' : '');
      if (!byKey.has(k)) { const g = { key: e.key, ops: [], dynamic: !!e.dynamic }; byKey.set(k, g); groups.push(g); }
      byKey.get(k).ops.push(e);
    });
    return groups.map(g => {
      const o = objOf(g.key) || { kind: 'table', name: g.key };
      const ops = g.ops.map(e => e.op);
      const first = g.ops[0];
      let label, cls, sources = null, verb = 'from';
      const flowOp = g.ops.find(e => ['INSERT', 'UPDATE', 'DELETE', 'MERGE'].includes(e.op) || e.flow);
      if (flowOp) sources = flowOp.sources !== undefined ? flowOp.sources : s.reads;
      if (ops.includes('CREATE') && ops.includes('INSERT')) {
        label = first.via === 'SELECT INTO' ? 'SELECT INTO' : 'CREATE AS SELECT'; cls = 'create';
        label += o.kind === 'temp' ? ' (temp)' : o.kind === 'global' ? ' (global temp)' : o.kind === 'table' ? ' (permanent!)' : '';
      } else {
        const e = flowOp || first;
        cls = (OPS[e.op] || {}).cls || 'misc';
        switch (e.op) {
          case 'CREATE':
            if (e.via === 'DECLARE CURSOR' || e.via === 'cursor variable') label = 'DECLARE CURSOR', cls = 'cursor', verb = 'over';
            else if (e.via && e.via.startsWith('DECLARE')) label = 'DECLARE TABLE VAR';
            else if (e.via === 'RETURNS TABLE') label = 'RETURNS TABLE';
            else if (e.via === 'VIEW') label = 'CREATE VIEW', verb = 'over';
            else if (o.kind === 'temp') label = 'CREATE TEMP TABLE';
            else if (o.kind === 'global') label = 'CREATE GLOBAL TEMP';
            else if (o.kind === 'database') label = 'CREATE DATABASE';
            else label = e.memory ? 'CREATE IN-MEMORY TABLE' : 'CREATE TABLE';
            break;
          case 'INSERT':
            label = e.via === 'OUTPUT … INTO' ? 'OUTPUT INTO' : e.via === 'EXEC' ? 'INSERT … EXEC' : e.via === 'VALUES' ? 'INSERT VALUES' : 'INSERT';
            if (e.via === 'OUTPUT … INTO') verb = 'captured from';
            break;
          case 'UPDATE': label = 'UPDATE'; verb = 'using'; break;
          case 'DELETE': label = 'DELETE'; verb = 'using'; break;
          case 'MERGE': label = 'MERGE' + (e.actions && e.actions.length ? ' · ' + e.actions.join('/') : ''); verb = 'from'; break;
          case 'DEFINE': label = e.via === 'TABLE TYPE' ? 'TABLE TYPE' : (e.routineKind || 'ROUTINE'); cls = e.via === 'TABLE TYPE' ? 'create' : 'routine'; break;
          case 'PARAM': label = 'TVP PARAMETER'; break;
          case 'CHECK': label = 'EXISTS?'; break;
          case 'CALL': label = 'EXEC'; break;
          case 'INDEX': label = e.text ? e.text.split(' ').slice(0, 2).join(' ') : 'INDEX'; break;
          case 'DEALLOC': label = 'DEALLOCATE'; break;
          default: label = e.op;
        }
      }
      const details = [];
      const cols = (g.ops.find(e => e.columns && e.columns.length) || {}).columns;
      if (cols) details.push((first.op === 'UPDATE' ? 'sets ' : 'cols ') + cols.slice(0, 8).join(', ') + (cols.length > 8 ? ` +${cols.length - 8}` : ''));
      if (first.op === 'INSERT' && first.via === 'VALUES' && s.valuesRows) details.push(`${s.valuesRows} row${s.valuesRows > 1 ? 's' : ''}`);
      if (first.durability) details.push('DURABILITY=' + first.durability);
      if (first.userType) details.push('type ' + first.userType);
      if (first.type) details.push('type ' + first.type);
      if (first.ifExists) details.push('IF EXISTS');
      return { key: g.key, label, cls, sources, verb, details, dynamic: g.dynamic };
    });
  }

  /* ------------------------------------------------------------------ */
  /* Analysis                                                            */
  /* ------------------------------------------------------------------ */

  function analyzeFile(f) {
    const t0 = performance.now();
    try {
      f.result = window.SqlAnalyzer.analyze(f.sql);
      f.result.objectMap = new Map(f.result.objects.map(o => [o.key, o]));
      try { f.result.review = window.SqlReview ? window.SqlReview.check(f.result) : []; } catch (err) { console.error(err); f.result.review = []; }
      f.result.ms = Math.round(performance.now() - t0);
      f.error = null;
    } catch (err) {
      console.error(err);
      f.result = null;
      f.error = err.message;
    }
  }
  function rebuildProject() {
    state.project = window.SqlProject.build(state.files);
  }
  function persist() {
    try {
      const json = JSON.stringify({ files: state.files.map(f => ({ name: f.name, sql: f.sql })), active: state.active, isSample: state.isSample });
      if (json.length < 4.5e6) localStorage.setItem(STORE_KEY, json);
      else localStorage.removeItem(STORE_KEY);
    } catch (e) { /* quota */ }
  }

  /** Re-analyze the active file after an edit. */
  function runAnalysis() {
    const f = cur();
    if (!f) { renderAll(); return; }
    analyzeFile(f);
    rebuildProject();
    state.selStmt = null;
    state.selEdge = null;
    if (state.selObj && !objOf(state.selObj) && state.selObj !== RESULT_KEY) state.selObj = null;
    graphDirty = true;
    persist();
    renderAll();
  }

  /** Replace the whole workspace. list: [{ name, sql }] */
  function loadWorkspace(list, mode, activeIdx, isSample) {
    state.files = (list || []).map(x => ({ name: x.name || 'untitled.sql', sql: String(x.sql || '').replace(/\r\n?/g, '\n'), result: null }));
    if (!state.files.length) state.files = [{ name: 'untitled.sql', sql: '', result: null }];
    state.files.forEach(analyzeFile);
    rebuildProject();
    state.isSample = !!isSample;
    state.active = Math.min(Math.max(0, activeIdx || 0), state.files.length - 1);
    state.selObj = null;
    state.selStmt = null;
    graphDirty = true;
    $('#editor').value = cur().sql;
    setMode(mode || (hasSql() ? 'view' : 'edit'), true);
    persist();
    renderAll();
  }
  function setSql(sql, name, mode) { loadWorkspace([{ name, sql }], mode); }

  /** Add files to the workspace (same name = replace). Opens the first one added. */
  function addFiles(list) {
    if (!list.length) return;
    const blank = state.files.length === 1 && !state.files[0].sql.trim();
    if (blank || state.isSample || !state.files.length) { loadWorkspace(list, 'view', 0); return; }
    let first = null;
    for (const x of list) {
      const sql = String(x.sql || '').replace(/\r\n?/g, '\n');
      let idx = state.files.findIndex(f => f.name === x.name);
      if (idx >= 0) state.files[idx].sql = sql;
      else { state.files.push({ name: x.name, sql, result: null }); idx = state.files.length - 1; }
      analyzeFile(state.files[idx]);
      if (first == null) first = idx;
    }
    rebuildProject();
    persist();
    openFile(first);
    if (list.length > 1) toast(`Added ${list.length} files · ${state.files.length} in the workspace`);
  }

  function openFile(idx, stmt) {
    if (idx == null || !state.files[idx]) return;
    if (idx !== state.active) {
      state.active = idx;
      state.selStmt = null;
      state.selEdge = null;
      if (state.selObj && !(R() && R().objectMap.has(state.selObj))) state.selObj = null;
      graphDirty = true;
      $('#editor').value = cur().sql;
      persist();
    }
    $('#file-pop').hidden = true;
    setMode('view', true);
    renderAll();
    if (stmt != null && R() && R().statements[stmt]) selectStmt(stmt, true);
  }

  function removeFile(idx) {
    state.files.splice(idx, 1);
    state.isSample = false;
    if (!state.files.length) { loadWorkspace([], 'edit'); return; }
    if (state.active >= state.files.length || state.active === idx) state.active = Math.max(0, Math.min(idx, state.files.length - 1));
    else if (idx < state.active) state.active--;
    rebuildProject();
    state.selStmt = null;
    graphDirty = true;
    $('#editor').value = cur().sql;
    persist();
    renderAll();
    renderFileList();
  }

  function newFile() {
    let n = 1;
    while (state.files.some(f => f.name === `untitled-${n}.sql`)) n++;
    if (state.isSample) { loadWorkspace([], 'edit'); return; }
    state.files.push({ name: `untitled-${n}.sql`, sql: '', result: null });
    analyzeFile(state.files[state.files.length - 1]);
    state.active = state.files.length - 1;
    state.selStmt = null;
    state.selObj = null;
    $('#editor').value = '';
    $('#file-pop').hidden = true;
    rebuildProject();
    setMode('edit', true);
    renderAll();
  }

  /* ------------------------------------------------------------------ */
  /* Rendering — shell                                                   */
  /* ------------------------------------------------------------------ */

  function renderAll() {
    renderCode();
    renderSummary();
    renderTabs();
    renderTab();
    renderDetail();
  }

  function setMode(mode, quiet) {
    state.mode = mode;
    $('#editor').hidden = mode !== 'edit';
    $('#code-view').hidden = mode === 'edit';
    $('#btn-view').hidden = mode !== 'edit';
    $('#btn-edit').classList.toggle('active', mode === 'edit');
    if (mode === 'edit') setTimeout(() => $('#editor').focus(), 0);
    else if (R() && !quiet) renderCode();
  }

  function renderSummary() {
    const r = R();
    const el = $('#summary');
    if (!r || !hasSql()) { el.innerHTML = ''; el.hidden = true; return; }
    el.hidden = false;
    const k = r.stats.byKind;
    const touchedTables = r.objects.filter(o => o.kind === 'table');
    const writtenTables = touchedTables.filter(o => o.events.some(e => ['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'TRUNCATE'].includes(e.op)));
    const oc = r.stats.opCounts;
    const warn = findings(r).filter(i => i.level === 'warn').length;
    const card = (n, label, cls, tab, tip) => `<button class="card ${cls || ''}" data-goto="${tab || ''}"${tip ? ` data-tip="${esc(tip)}"` : ''}><b>${n}</b><span>${label}</span></button>`;
    el.innerHTML = [
      card(r.stats.statements, `statements`, '', 'flow', `${r.stats.dataChanging} statements change data\n${r.stats.lines} lines analyzed in ${r.ms} ms`),
      card(k.temp || 0, '#temp', 'k-temp', 'lifecycle', 'Local temp tables (#name)'),
      card(k.global || 0, '##global', 'k-global', 'lifecycle', 'Global temp tables (##name)'),
      card((k.tablevar || 0) + (k.tvp || 0), '@vars · TVPs', 'k-tablevar', 'lifecycle', 'Table variables and table-valued parameters'),
      card(r.stats.memory, '⚡ in-memory', 'k-mem', 'objects', 'Memory-optimized tables, table types and table variables'),
      card(`${writtenTables.length}<small>/${touchedTables.length}</small>`, 'tables written', 'k-table', 'graph', 'Permanent tables written / touched'),
      `<div class="card ops" data-tip="Data-changing operations"><span class="op-mini b-insert">INS ${oc.INSERT || 0}</span><span class="op-mini b-update">UPD ${oc.UPDATE || 0}</span><span class="op-mini b-delete">DEL ${(oc.DELETE || 0) + (oc.TRUNCATE || 0)}</span><span class="op-mini b-merge">MRG ${oc.MERGE || 0}</span></div>`,
      card(warn, warn === 1 ? 'warning' : 'warnings', warn ? 'warn' : 'ok', 'insights'),
    ].join('');
  }

  function renderTabs() {
    document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === state.tab));
    const fl = R() ? findings(R()) : [];
    const n = fl.length;
    const fc = $('#tab-file-count');
    if (fc) fc.textContent = state.files.length > 1 ? state.files.length : '';
    $('#insight-count').textContent = n ? n : '';
    $('#insight-count').classList.toggle('warn', fl.some(i => i.level === 'warn'));
  }

  function renderToolbar() {
    const tb = $('#toolbar');
    if (!R() || !hasSql()) { tb.innerHTML = ''; return; }
    const focus = state.selObj ? `<span class="focus-pill">Focused on ${chip(state.selObj)} <button class="x" data-clear-focus data-tip="Clear focus (Esc)">✕</button></span>` : '';
    let html = '';
    if (state.tab === 'flow') {
      html = `<input type="search" id="flow-search" placeholder="Filter statements…" value="${esc(state.search)}">
        <label class="toggle"><input type="checkbox" id="show-minor" ${state.showMinor ? 'checked' : ''}> show SET / DECLARE / PRINT</label>
        <span class="spacer"></span>${focus}`;
    } else if (state.tab === 'lifecycle') {
      html = `<label class="toggle"><input type="checkbox" id="lc-perm" ${state.lcPermanent ? 'checked' : ''}> permanent tables</label>
        <label class="toggle"><input type="checkbox" id="lc-reads" ${state.lcReads ? 'checked' : ''}> show reads</label>
        <span class="legend">${['CREATE', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'TRUNCATE', 'DROP', 'READ', 'ALTER'].map(o => `<span><i class="g g-${OPS[o].cls}${o === 'READ' ? ' hollow' : ''}">${OPS[o].short}</i>${OPS[o].label}</span>`).join('')}<span><i class="life"></i>exists</span><span><i class="life open"></i>never dropped</span></span>
        <span class="spacer"></span>${focus}`;
    } else if (state.tab === 'graph') {
      html = `<span class="legend">${['insert', 'update', 'delete', 'merge'].map(c => `<span><i class="ln ln-${c}"></i>${c}</span>`).join('')}
        <span><i class="nd k-temp"></i>#temp</span><span><i class="nd k-global"></i>##global</span><span><i class="nd k-tablevar"></i>@var/TVP</span><span><i class="nd k-table"></i>table</span><span><i class="nd k-mem"></i>⚡ in-memory</span></span>
        <span class="spacer"></span>${focus}${expandToggle()}<button class="btn small" id="graph-fit">Fit</button>`;
    } else {
      html = focus ? `<span class="spacer"></span>${focus}` : '';
    }
    tb.innerHTML = html;
  }

  function renderTab() {
    renderToolbar();
    const body = $('#tab-body');
    if (state.tab === 'project' && state.project) { body.className = 'tab-body tab-project'; graphCtl = null; renderProject(body); return; }
    if (!R() || !hasSql()) { body.innerHTML = cur() && cur().error ? `<div class="empty-note">Couldn't analyze this file: ${esc(cur().error)}</div>` : emptyState(); body.className = 'tab-body'; return; }
    body.className = 'tab-body tab-' + state.tab;
    if (state.tab !== 'graph') graphCtl = null;
    switch (state.tab) {
      case 'summary': renderSummaryTab(body); break;
      case 'flow': renderFlow(body); break;
      case 'lifecycle': renderLifecycle(body); break;
      case 'graph': renderGraph(body); break;
      case 'objects': renderObjects(body); break;
      case 'insights': renderInsights(body); break;
      case 'project': renderProject(body); break;
    }
  }

  function emptyState() {
    return `<div class="empty">
      <h2>See what a SQL script actually does</h2>
      <p>Paste a script or stored procedure, open <code>.sql</code> files or a whole folder, or drop them anywhere on the page.
      Everything stays in your browser; nothing is uploaded.</p>
      <div class="empty-actions">
        <button class="btn primary" data-act="edit">Paste SQL</button>
        <button class="btn" data-act="open">Open files</button>
        <button class="btn" data-act="folder">Open folder</button>
        <button class="btn ghost" data-act="sample">Try the sample procedure</button>
      </div>
      <div class="empty-grid">
        <div><b>Flow</b><span>Every statement in order, nested under its IF / WHILE / TRY blocks: what it writes, and where the data comes from.</span></div>
        <div><b>Lifecycle</b><span>One row per #temp table, @table variable, cursor and table. You can see when each one is created, filled, changed and dropped.</span></div>
        <div><b>Data flow</b><span>A graph of how data moves from source tables through staging tables into the final targets.</span></div>
        <div><b>Insights</b><span>Flags UPDATE or DELETE without WHERE, temp tables used after DROP, cursors left open, dynamic SQL, and transaction gaps.</span></div>
      </div>
    </div>`;
  }

  /* ------------------------------------------------------------------ */
  /* Code view                                                           */
  /* ------------------------------------------------------------------ */

  function tokenClass(tk, next) {
    switch (tk.type) {
      case 'comment': return 'tc';
      case 'string': return 'ts';
      case 'number': return 'tn';
      case 'var': return tk.value.startsWith('@@') ? 'tsys' : 'tv';
      case 'qident': return 'ti';
      case 'word':
        if (tk.value[0] === '#') return 'tt';
        if (SQL_KEYWORDS.has(tk.u)) return 'tk';
        if (next && next.value === '(') return 'tf';
        return 'ti';
      default: return '';
    }
  }
  const wordKey = tk => {
    let v = tk.value;
    if (tk.type === 'qident') v = v.slice(1, -1);
    return v.toLowerCase();
  };

  function renderCode() {
    const view = $('#code-view');
    const r = R();
    const lines = [''];
    renderFileBar();
    if (!r || !hasSql()) {
      view.innerHTML = state.mode === 'view' ? '<div class="code-empty">No SQL loaded. Click <b>Paste / edit</b> or <b>Open files</b>.</div>' : '';
      $('#code-meta').textContent = '';
      lineEls = [];
      return;
    }
    const toks = r.tokens;
    let nextSig = null;
    for (let i = 0; i < toks.length; i++) {
      const tk = toks[i];
      nextSig = null;
      if (tk.type === 'word') for (let j = i + 1; j < toks.length && j < i + 4; j++) if (toks[j].type !== 'ws') { nextSig = toks[j]; break; }
      const cls = tokenClass(tk, nextSig);
      const w = (tk.type === 'word' || tk.type === 'qident' || tk.type === 'var') ? ` data-w="${esc(wordKey(tk))}"` : '';
      const pieces = tk.value.split('\n');
      for (let p = 0; p < pieces.length; p++) {
        if (p > 0) lines.push('');
        if (!pieces[p]) continue;
        lines[lines.length - 1] += cls || w ? `<span class="${cls}"${w}>${esc(pieces[p])}</span>` : esc(pieces[p]);
      }
    }

    // gutter markers: colour bar by the innermost data statement covering each line
    const n = lines.length;
    const lineCat = new Array(n + 1).fill('');
    const lineBadge = new Array(n + 1).fill('');
    stmtByLine = new Array(n + 1).fill(null);
    for (const s of r.statements) {
      for (let l = s.line; l <= s.endLine && l <= n; l++) {
        const cur = stmtByLine[l];
        const span = s.endLine - s.line;
        if (cur == null || (s.type !== 'MARK' && span <= r.statements[cur].endLine - r.statements[cur].line) || r.statements[cur].type === 'MARK') stmtByLine[l] = s.index;
      }
      if (s.minor || s.category === 'routine' || s.type === 'MARK') continue;
      const b = stmtBadge(s);
      if (!b) continue;
      for (let l = s.line; l <= s.endLine && l <= n; l++) lineCat[l] = b.cls;
      if (!lineBadge[s.line]) lineBadge[s.line] = `<i class="gb b-${b.cls}">${b.text}</i>`;
    }
    const html = new Array(n);
    for (let i = 0; i < n; i++) {
      const l = i + 1;
      html[i] = `<div class="cl${lineCat[l] ? ' cat-' + lineCat[l] : ''}" data-l="${l}"><span class="cg">${l}</span><span class="cb">${lineBadge[l]}</span><span class="cc">${lines[i] || ' '}</span></div>`;
    }
    view.innerHTML = html.join('');
    lineEls = view.children;
    $('#code-meta').textContent = `${n.toLocaleString()} lines`;
    applyCodeHighlight(false);
  }

  let prevSelLines = [];
  let prevHitLines = [];
  let prevWordHits = [];
  function applyCodeHighlight(scroll) {
    const r = R();
    if (!r || !lineEls.length) return;
    prevSelLines.forEach(el => el.classList.remove('sel', 'sel-first', 'sel-last'));
    prevHitLines.forEach(el => el.classList.remove('hit'));
    prevWordHits.forEach(el => el.classList.remove('whl'));
    prevSelLines = []; prevHitLines = []; prevWordHits = [];

    if (state.selObj) {
      const o = objOf(state.selObj);
      for (const s of r.statements) {
        if (!touches(s, state.selObj)) continue;
        for (let l = s.line; l <= s.endLine; l++) { const el = lineEls[l - 1]; if (el) { el.classList.add('hit'); prevHitLines.push(el); } }
      }
      if (o) {
        const last = o.name.split('.').pop().toLowerCase();
        const view = $('#code-view');
        try {
          view.querySelectorAll(`[data-w="${CSS.escape(last)}"]`).forEach(el => { el.classList.add('whl'); prevWordHits.push(el); });
        } catch (e) { /* ignore */ }
      }
    }
    if (state.selStmt != null) {
      const s = r.statements[state.selStmt];
      for (let l = s.line; l <= s.endLine; l++) {
        const el = lineEls[l - 1];
        if (!el) continue;
        el.classList.add('sel');
        if (l === s.line) el.classList.add('sel-first');
        if (l === s.endLine) el.classList.add('sel-last');
        prevSelLines.push(el);
      }
      if (scroll && prevSelLines.length) {
        const view = $('#code-view');
        const first = prevSelLines[0];
        const top = first.offsetTop;
        const h = prevSelLines.length * first.offsetHeight;
        if (top < view.scrollTop + 20 || top + Math.min(h, view.clientHeight * 0.6) > view.scrollTop + view.clientHeight - 20) {
          const target = Math.max(0, top - view.clientHeight * 0.25);
          view.scrollTo({ top: target, behavior: Math.abs(target - view.scrollTop) < 1500 ? 'smooth' : 'auto' });
        }
      }
    }
    if (state.mode === 'edit' && state.selStmt != null && scroll) {
      const s = r.statements[state.selStmt];
      const ed = $('#editor');
      ed.focus();
      ed.setSelectionRange(s.startOff, s.endOff);
      const lh = parseFloat(getComputedStyle(ed).lineHeight) || 18;
      ed.scrollTop = Math.max(0, (s.line - 4) * lh);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Flow tab                                                            */
  /* ------------------------------------------------------------------ */

  function renderFlow(body) {
    const r = R();
    const q = state.search.trim().toLowerCase();
    const rows = [];
    const visible = [];
    flowReview = reviewByStmt(r);
    for (const s of r.statements) {
      if (s.minor && !state.showMinor) continue;
      if (state.selObj && !touches(s, state.selObj)) continue;
      if (q && !sourceSnippet(s, 100000).toLowerCase().includes(q)) continue;
      visible.push(s.index);
      rows.push(flowRow(s, !!(state.selObj || q)));
    }
    state.flowVisible = visible;
    if (!rows.length) {
      body.innerHTML = `<div class="empty-note">No statements match${state.selObj ? ' the focused object' : ''}${q ? ' “' + esc(q) + '”' : ''}.</div>`;
      return;
    }
    body.innerHTML = `<div class="flow">${rows.join('')}</div>`;
    const sel = body.querySelector('.row.sel');
    if (sel) sel.scrollIntoView({ block: 'nearest' });
  }

  let flowReview = null;
  function flowRow(s, showCtx) {
    const sel = state.selStmt === s.index ? ' sel' : '';
    const depth = showCtx ? 0 : Math.max(0, s.depth - (s.ctx[0] && s.ctx[0].kind === 'ROUTINE' ? 1 : 0));
    const indent = `<span class="indent" style="width:${depth * 18}px"></span>`;
    const line = `<span class="row-line">${s.line}</span>`;
    const ctx = showCtx && s.ctx.length ? `<div class="row-ctx">${ctxText(s).map(esc).join(' › ')}</div>` : '';
    const rv = (flowReview && flowReview.get(s.index)) || [];
    const warn = (s.warnings.length ? s.warnings.map(w => `<div class="row-warn">⚠ ${esc(w)}</div>`).join('') : '') +
      rv.map(f => `<div class="row-${f.level === 'warn' ? 'warn' : 'tip'}" data-tip="${esc(f.why)}">${f.level === 'warn' ? '⚠' : '💡'} ${esc(f.message)}</div>`).join('');
    const note = s.notes.length ? s.notes.map(w => `<div class="row-note">${esc(w)}</div>`).join('') : '';

    if (s.type === 'MARK') {
      return `<div class="row ctrl mark${sel}" data-i="${s.index}">${line}${indent}<div class="row-main"><span class="kw">${esc(s.mark)}</span>${warn}${ctx}</div></div>`;
    }
    if (s.category === 'control') {
      const checks = s.ops.filter(e => e.op === 'CHECK').map(e => chip(e.key)).join(' ');
      const reads = s.reads.length ? ` <span class="verb">reads</span> ${s.reads.map(k => chip(k)).join(' ')}` : '';
      return `<div class="row ctrl${sel}" data-i="${s.index}">${line}${indent}<div class="row-main"><div class="row-ops"><span class="kw">${s.type === 'WHILE' ? '⟳ WHILE' : '⑂ IF'}</span> <code>${esc(s.cond)}</code>${checks ? ` <span class="verb">checks</span> ${checks}` : ''}${reads}</div>${warn}${ctx}</div></div>`;
    }
    if (s.category === 'routine') {
      const def = s.ops.find(e => e.op === 'DEFINE');
      const o = def ? objOf(def.key) : null;
      const params = (s.params || []).map(p => `<span class="param${p.flags.includes('READONLY') ? ' tvp' : ''}" data-tip="${esc(p.type + (p.flags.length ? ' ' + p.flags.join(' ') : ''))}">${esc(p.name)}</span>`).join('');
      return `<div class="row routine${sel}" data-i="${s.index}">${line}<div class="row-main"><div class="row-ops">${badge((def && def.routineKind) || 'PROCEDURE', 'routine')} <b>${esc(o ? o.name : '')}</b></div>${params ? `<div class="row-sub params">${params}</div>` : ''}${warn}${note}</div></div>`;
    }
    if (s.category === 'tran') {
      return `<div class="row tran${sel}" data-i="${s.index}">${line}${indent}<div class="row-main"><div class="row-ops">${badge(s.tran === 'BEGIN' ? 'BEGIN TRAN' : s.tran, 'tran')}</div>${warn}${ctx}</div></div>`;
    }

    const lines = opLines(s);
    let opsHtml = '';
    for (const L of lines) {
      const src = L.sources && L.sources.length ? ` <span class="verb">${L.verb}</span> ${L.sources.map(k => chip(k)).join(' ')}` : '';
      const det = L.details.length ? ` <span class="det">${esc(L.details.join(' · '))}</span>` : '';
      opsHtml += `<div class="row-ops">${L.dynamic ? '<span class="dyn" data-tip="Inside dynamic SQL">dyn</span>' : ''}${badge(L.label, L.cls)} ${chip(L.key)}${src}${det}</div>`;
    }
    if (!lines.length) {
      if (s.category === 'select' && s.reads.length) {
        opsHtml = `<div class="row-ops">${badge('SELECT', 'read')} <span class="verb">reads</span> ${s.reads.map(k => chip(k)).join(' ')} <span class="det">${s.assigns ? 'assigns variables' : 'returns rows'}</span></div>`;
      } else if (s.dynamicUnknown) {
        opsHtml = `<div class="row-ops">${badge('DYNAMIC SQL', 'exec')} <span class="det">contents unknown</span></div>`;
      } else {
        opsHtml = `<div class="row-ops minor-text"><code>${esc(s.title || sourceSnippet(s, 80))}</code></div>`;
      }
    } else if (s.reads.length && !lines.some(L => L.sources)) {
      opsHtml += `<div class="row-ops"><span class="verb">reads</span> ${s.reads.map(k => chip(k)).join(' ')}</div>`;
    }
    opsHtml += whereHtml(s, false) + xrefHtml(s, false);
    const b = stmtBadge(s);
    return `<div class="row${s.minor ? ' minor' : ''}${b ? ' cat-' + b.cls : ''}${sel}" data-i="${s.index}">${line}${indent}<div class="row-main">${opsHtml}${warn}${note}${ctx}</div></div>`;
  }

  /* ------------------------------------------------------------------ */
  /* Lifecycle tab                                                       */
  /* ------------------------------------------------------------------ */

  function renderLifecycle(body) {
    const r = R();
    const ignore = state.lcReads ? new Set() : new Set(['READ', 'CHECK']);
    let objs = r.objects.filter(o => LIFECYCLE_KINDS.includes(o.kind) && o.events.some(e => !ignore.has(e.op)));
    if (!state.lcPermanent) objs = objs.filter(o => o.kind !== 'table' || o.memory || o.createdAt != null);
    if (!objs.length) { body.innerHTML = '<div class="empty-note">No tables, temp tables, table variables or cursors found.</div>'; return; }

    const colsFor = list => {
      const set = new Set();
      list.forEach(o => o.events.forEach(e => { if (!ignore.has(e.op)) set.add(e.stmt); }));
      return [...set].sort((a, b) => a - b);
    };
    let cols = colsFor(objs);
    // very large scripts: keep the grid responsive
    const BUDGET = 60000;
    let notice = '';
    if (objs.length * cols.length > BUDGET) {
      if (state.selObj && objs.some(o => o.key === state.selObj)) {
        objs = objs.filter(o => o.key === state.selObj);
        cols = colsFor(objs);
        notice = 'Large script: showing only the focused object. Clear the focus to see every object.';
      } else {
        const total = cols.length;
        cols = cols.slice(0, Math.max(50, Math.floor(BUDGET / objs.length)));
        notice = `Large script: showing the first ${cols.length} of ${total} statements. Focus an object (click it) to see its full lifecycle, or untick “permanent tables” / “show reads”.`;
      }
    }
    const colIdx = new Map(cols.map((c, i) => [c, i]));

    const groups = LIFECYCLE_KINDS.map(k => ({ kind: k, objs: objs.filter(o => o.kind === k && o.events.some(e => colIdx.has(e.stmt))).sort((a, b) => a.events[0].stmt - b.events[0].stmt) })).filter(g => g.objs.length);

    let head = '<tr><th class="lc-corner">Object <span class="muted">· statement line →</span></th>';
    for (const c of cols) {
      const s = r.statements[c];
      const b = stmtBadge(s) || { cls: 'misc', text: '' };
      const inLoop = s.ctx.some(x => x.kind === 'WHILE');
      head += `<th class="lc-col c-${b.cls}${state.selStmt === c ? ' sel' : ''}${inLoop ? ' loop' : ''}" data-i="${c}" data-tip="${esc(`Line ${s.line}${inLoop ? ' (inside a loop)' : ''}\n${sourceSnippet(s, 120)}`)}"><span>${s.line}</span></th>`;
    }
    head += '</tr>';

    let rowsHtml = '';
    for (const g of groups) {
      rowsHtml += `<tr class="lc-group"><th class="lc-gname">${esc(KINDS[g.kind].group)} <span class="muted">${g.objs.length}</span></th><td colspan="${cols.length}"></td></tr>`;
      for (const o of g.objs) {
        const cells = new Array(cols.length).fill(null).map(() => ({ ops: [] }));
        o.events.forEach(e => { if (!ignore.has(e.op) && colIdx.has(e.stmt)) cells[colIdx.get(e.stmt)].ops.push(e); });
        // lifespans
        const spans = [];
        let start = null, startType = null;
        const scoped = o.kind !== 'table' || o.createdAt != null;
        if (scoped) {
          for (const e of o.events) {
            if (!colIdx.has(e.stmt)) continue;
            const ci = colIdx.get(e.stmt);
            if (e.op === 'CREATE' || e.op === 'PARAM') { if (start == null) { start = ci; startType = 'own'; } }
            else if (e.op === 'DROP' || e.op === 'DEALLOC') { if (start != null) { spans.push([start, ci, startType]); start = null; } }
            else if (e.op !== 'CHECK' && start == null && !o.events.some(x => (x.op === 'CREATE' || x.op === 'PARAM') && x.stmt < e.stmt)) { start = ci; startType = 'ext'; }
          }
          if (start != null) spans.push([start, cols.length - 1, startType === 'ext' ? 'ext open' : ['table', 'view'].includes(o.kind) ? 'persist' : 'open']);
        }
        const life = new Array(cols.length).fill('');
        spans.forEach(([a, b, t]) => { for (let i = a; i <= b; i++) life[i] = 'in ' + t + (i === a ? ' first' : '') + (i === b ? ' last' : ''); });

        const lc = o.createdAt != null ? `L${r.statements[o.createdAt].line}` : o.kind === 'table' ? '' : 'external';
        const ld = o.neverDropped ? (o.kind === 'temp' ? 'auto-drop' : o.kind === 'tablevar' || o.kind === 'tvp' ? 'scope end' : ['table', 'view'].includes(o.kind) ? 'persists' : 'never') : (o.droppedAt != null ? `L${r.statements[o.droppedAt].line}` : '');
        const meta = lc || ld ? `<span class="lc-meta">${esc(lc)}${ld ? ' → ' + esc(ld) : ''}</span>` : '';
        let tr = `<tr class="lc-row${state.selObj === o.key ? ' sel' : ''}" data-obj-row="${esc(o.key)}"><th class="lc-name">${chip(o.key)}${meta}</th>`;
        cells.forEach((cell, i) => {
          const selCol = state.selStmt === cols[i] ? ' selcol' : '';
          let glyph = '';
          if (cell.ops.length) {
            const opsSorted = cell.ops.map(e => e.op).sort((a, b) => OP_PRIORITY.indexOf(a) - OP_PRIORITY.indexOf(b));
            const main = opsSorted[0];
            const meta2 = OPS[main] || { short: main[0], cls: 'misc' };
            const combo = opsSorted.includes('CREATE') && opsSorted.includes('INSERT') ? 'C+I' : meta2.short;
            const s = r.statements[cols[i]];
            const tip = `Line ${s.line}: ${[...new Set(opsSorted)].map(x => (OPS[x] || { label: x }).label).join(' + ')} ${o.name}\n${sourceSnippet(s, 140)}`;
            glyph = `<i class="g g-${meta2.cls}${main === 'READ' || main === 'CHECK' ? ' hollow' : ''}${combo.length > 2 ? ' wide' : ''}" data-i="${cols[i]}" data-tip="${esc(tip)}">${esc(combo)}</i>`;
          }
          tr += `<td class="lc-cell ${life[i]}${selCol}" data-i="${cols[i]}">${glyph}</td>`;
        });
        rowsHtml += tr + '</tr>';
      }
    }
    body.innerHTML = `${notice ? `<div class="notice">${esc(notice)}</div>` : ''}<div class="lc-wrap"><table class="lc"><thead>${head}</thead><tbody>${rowsHtml}</tbody></table></div>`;
    const selTh = body.querySelector('th.lc-col.sel');
    if (selTh) { const wrap = body.querySelector('.lc-wrap'); const x = selTh.offsetLeft - wrap.clientWidth / 2; wrap.scrollLeft = Math.max(0, x); }
  }

  /* ------------------------------------------------------------------ */
  /* Graph tab                                                           */
  /* ------------------------------------------------------------------ */

  function renderGraph(body) {
    body.innerHTML = '<div class="graph-wrap"><div class="graph-host" id="graph-host"></div><div class="drawer-resize" id="drawer-resize" hidden></div><aside class="graph-drawer" id="graph-drawer" hidden></aside></div>';
    const savedW = localStorage.getItem('sqlviewer.drawer');
    if (savedW) body.querySelector('.graph-wrap').style.setProperty('--drawer-w', savedW);
    const ex = state.graphExpand && state.project ? window.SqlProject.expand(state.project, state.active) : { entries: [] };
    graphCtl = window.SqlGraph.render($('#graph-host'), R(), {
      onNode: key => selectObj(state.selObj === key && !state.selEdge ? null : key),
      onEdge: e => {
        const same = state.selEdge && state.selEdge.id === e.id;
        state.selEdge = same ? null : { id: e.id, from: e.from, to: e.to, stmts: e.stmts.slice(), ext: e.ext.slice() };
        state.selObj = null;
        state.selStmt = null;
        resetDrawer();
        refreshSelection(false);
      },
      onBackground: () => { if (state.selObj || state.selEdge || state.selStmt != null) { state.selObj = null; state.selEdge = null; state.selStmt = null; refreshSelection(true); } },
    }, {
      external: ex.entries,
      lookup: k => (state.project ? state.project.objects.get(k) : null),
      fileName: i => (state.files[i] ? state.files[i].name : ''),
    });
    graphDirty = false;
    if (state.selEdge && !graphCtl.edge(state.selEdge.id)) state.selEdge = null;
    renderDrawer(true);
    graphCtl.highlight(state.selObj, state.selStmt, state.selEdge && state.selEdge.id);
  }

  /* ------------------------------------------------------------------ */
  /* Objects & insights                                                  */
  /* ------------------------------------------------------------------ */

  function renderObjects(body) {
    const r = R();
    const order = ['temp', 'global', 'tablevar', 'tvp', 'table', 'view', 'cursor', 'type', 'proc', 'function', 'trigger', 'database'];
    const objs = r.objects.slice().sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || (a.events[0] ? a.events[0].stmt : 0) - (b.events[0] ? b.events[0].stmt : 0));
    const c = (o, op) => { const n = o.counts[op] || 0; return n ? `<td class="num"><span class="g g-${OPS[op].cls}${op === 'READ' ? ' hollow' : ''}">${n}</span></td>` : '<td class="num muted">·</td>'; };
    const line = i => (i == null ? '' : `<a class="lnk" data-i="${i}">L${r.statements[i].line}</a>`);
    let html = `<table class="objtable"><thead><tr><th>Object</th><th>Kind</th><th>Created</th><th>Dropped</th>
      <th class="num">Ins</th><th class="num">Upd</th><th class="num">Del</th><th class="num">Mrg</th><th class="num">Trn</th><th class="num">Read</th><th>Columns</th></tr></thead><tbody>`;
    for (const o of objs) {
      const created = o.createdAt != null ? line(o.createdAt) : (['temp', 'global'].includes(o.kind) ? '<span class="muted">outside script</span>' : '<span class="muted">—</span>');
      let dropped = o.droppedAt != null && !o.neverDropped ? line(o.droppedAt) : '<span class="muted">—</span>';
      if (o.neverDropped) dropped = o.kind === 'temp' ? '<span class="muted">auto (scope end)</span>' : o.kind === 'global' || o.kind === 'cursor' ? '<span class="warn-text">never</span>' : ['table', 'view'].includes(o.kind) ? '<span class="muted">persists</span>' : '<span class="muted">scope end</span>';
      const kindLabel = (KINDS[o.kind] || { label: o.kind }).label + (o.memory ? ' ⚡' : '') + (o.durability ? ` (${o.durability})` : '');
      html += `<tr class="${state.selObj === o.key ? 'sel' : ''}" data-obj-row="${esc(o.key)}"><td>${chip(o.key)}</td><td class="muted">${esc(kindLabel)}</td><td>${created}</td><td>${dropped}</td>
        ${c(o, 'INSERT')}${c(o, 'UPDATE')}${c(o, 'DELETE')}${c(o, 'MERGE')}${c(o, 'TRUNCATE')}${c(o, 'READ')}
        <td class="cols">${o.columns && o.columns.length ? esc(o.columns.slice(0, 6).join(', ') + (o.columns.length > 6 ? ` +${o.columns.length - 6}` : '')) : ''}</td></tr>`;
    }
    body.innerHTML = html + '</tbody></table>';
  }

  function renderInsights(body) {
    const r = R();
    const all = findings(r, true);
    const list = all.filter(f => !state.muted.has(f.rule));
    const cats = (window.SqlReview ? window.SqlReview.CATEGORIES : [{ id: 'lifecycle', label: 'Temp tables & cursors' }]);
    const counts = {};
    list.forEach(f => { counts[f.cat] = (counts[f.cat] || 0) + 1; });
    if (state.insightCat !== 'all' && !counts[state.insightCat]) state.insightCat = 'all';
    const warnN = list.filter(f => f.level === 'warn').length;
    const filt = `<div class="seg ins-seg">
      <button data-ins-cat="all" class="${state.insightCat === 'all' ? 'on' : ''}">All <b>${list.length}</b></button>
      ${cats.filter(c => counts[c.id]).map(c => `<button data-ins-cat="${c.id}" class="${state.insightCat === c.id ? 'on' : ''}">${esc(c.label)} <b>${counts[c.id]}</b></button>`).join('')}
      <span class="spacer"></span><span class="det">${warnN ? `⚠ ${warnN} to check · ` : ''}💡 ${list.length - warnN} worth a look</span></div>`;
    const item = f => {
      const ln = f.stmt != null && r.statements[f.stmt] ? `<a class="lnk" data-i="${f.stmt}">line ${r.statements[f.stmt].line}</a>` : '';
      const caller = f.resolvedBy ? openLink(f.resolvedBy.fileIdx, f.resolvedBy.stmt, 'open caller ↗') : '';
      const why = f.why ? `<details class="why"><summary>why</summary>${esc(f.why)}</details>` : '';
      const mute = f.rule && f.rule !== 'lifecycle' ? `<button class="mute" data-mute="${esc(f.rule)}" data-tip="Hide every “${esc(f.title || f.rule)}” finding (in all files)">mute</button>` : '';
      return `<li class="ins-${f.level}"><span class="ins-icon">${f.level === 'warn' ? '⚠' : '💡'}</span><div class="ins-body"><span class="ins-msg">${esc(f.message)}</span>${f.key ? ' ' + chip(f.key) : ''}${why}</div><span class="ins-side">${ln}${caller}${mute}</span></li>`;
    };
    let html = filt;
    if (!list.length) html += '<div class="empty-note">Nothing to flag. Temp objects are created before use and cleaned up, and none of the review checks matched.</div>';
    cats.forEach(c => {
      if (state.insightCat !== 'all' && state.insightCat !== c.id) return;
      const xs = list.filter(f => f.cat === c.id);
      if (!xs.length) return;
      html += `<h3 class="ins-h">${esc(c.label)} <span class="count">${xs.length}</span></h3><ul class="insights">${xs.map(item).join('')}</ul>`;
    });
    if (state.muted.size) {
      const R2 = window.SqlReview ? window.SqlReview.RULES : {};
      html += `<div class="muted-rules">Muted: ${[...state.muted].map(id => `<button class="chip" data-unmute="${esc(id)}" data-tip="Show these again">${esc((R2[id] || {}).title || id)} ✕</button>`).join(' ')}</div>`;
    }
    body.innerHTML = html;
  }

  /* ------------------------------------------------------------------ */
  /* Summary                                                             */
  /* ------------------------------------------------------------------ */

  function segHtml(segs) {
    return segs.map(x => {
      if (typeof x === 'string') return esc(x);
      if (x.k) return chip(x.k);
      if (x.s != null) return `<a class="lnk" data-i="${x.s}">${esc(x.label || 'line ' + R().statements[x.s].line)}</a>`;
      return '';
    }).join('');
  }

  function renderSummaryTab(body) {
    const r = R();
    if (!window.SqlReview) { body.innerHTML = '<div class="empty-note">Summary unavailable.</div>'; return; }
    if (!r._summary) Object.defineProperty(r, '_summary', { value: window.SqlReview.summarize(r), writable: true });
    const units = r._summary;
    if (!units.length) { body.innerHTML = '<div class="empty-note">Nothing to summarise — the script has no statements that change or return data.</div>'; return; }
    const all = findings(r);
    const KIND_CLS = { procedure: 'proc', function: 'function', trigger: 'trigger', view: 'view', script: 'table' };
    const lineLink = (i, txt) => `<a class="lnk sum-ln" data-i="${i}">${esc(txt || 'L' + r.statements[i].line)}</a>`;
    let html = '<div class="sumtab">';
    if (units.length > 2) {
      html += `<nav class="sum-toc">${units.map((u, i) => `<a class="xlink" data-sum-jump="${i}">${esc(u.kindWord === 'This script' ? 'Script' : u.name)}</a>`).join('')}</nav>`;
    }
    units.forEach((u, ui) => {
      const stmts = new Set(u.header != null ? [u.header] : []);
      r.statements.forEach(s => {
        const inUnit = u.kind === 'script' ? !(s.ctx[0] && s.ctx[0].kind === 'ROUTINE') && s.category !== 'routine'
          : (s.ctx[0] && s.ctx[0].kind === 'ROUTINE' && s.ctx[0].line === u.line);
        if (inUnit) stmts.add(s.index);
      });
      const fs = all.filter(f => f.stmt != null && stmts.has(f.stmt));
      const warns = fs.filter(f => f.level === 'warn');
      const tips = fs.filter(f => f.level !== 'warn');
      const title = u.header != null ? lineLink(u.header, u.name) : esc(u.name);
      const params = u.params.length ? `<div class="sum-params">${u.params.map(p => `<span class="param"><b>${esc(p.name)}</b> ${esc(p.type || '')}${p.flags && p.flags.length ? ' <i>' + esc(p.flags.join(' ')) + '</i>' : ''}</span>`).join('')}</div>` : '';
      html += `<section class="sum-unit" id="sum-u-${ui}">
        <header class="sum-title"><span class="sum-kind k-${KIND_CLS[u.kind] || 'table'}">${esc(u.kind === 'script' ? 'script' : u.kind)}</span><h2>${title}</h2>${u.header != null ? `<span class="det">line ${u.line}</span>` : ''}</header>
        ${params}
        <p class="sum-head">${segHtml(u.headline)}</p>`;
      if (fs.length) {
        const top = (warns.length ? warns : tips).slice(0, 4);
        html += `<div class="sum-review ${warns.length ? 'has-warn' : ''}">
          <div class="sum-review-h"><b>Review</b> ${warns.length ? `<span class="pill warn">⚠ ${warns.length} to check</span>` : ''}${tips.length ? `<span class="pill">💡 ${tips.length} worth a look</span>` : ''}<span class="spacer"></span><a class="xlink" data-goto="insights">all findings →</a></div>
          <ul>${top.map(f => `<li class="ins-${f.level}" data-tip="${esc(f.why || '')}">${f.level === 'warn' ? '⚠' : '💡'} ${esc(f.message)} ${f.stmt != null ? lineLink(f.stmt) : ''}</li>`).join('')}</ul></div>`;
      }
      if (u.steps.length) {
        html += `<h3>What it does, step by step</h3><ol class="sum-steps">${u.steps.map(st => `<li>
          ${st.parts.map(p => `<span class="sum-part">${segHtml(p.segs)}${p.where ? ` <code class="sum-where" data-tip="${esc(p.where)}">${esc(p.where)}</code>` : ''} ${lineLink(p.stmt)}</span>`).join('<span class="sum-then"></span>')}
          ${st.tags.length ? `<span class="sum-tags">${st.tags.map(t => `<span class="sum-tag t-${t.t}">${esc(t.text)}</span>`).join('')}</span>` : ''}
        </li>`).join('')}</ol>`;
      }
      if (u.tran.length) html += `<h3>Transactions &amp; errors</h3><ul class="sum-tran">${u.tran.map(t => `<li>${segHtml(t)}</li>`).join('')}</ul>`;
      const f = u.facts;
      const OPL = { INSERT: 'insert', UPDATE: 'update', DELETE: 'delete', MERGE: 'merge', TRUNCATE: 'delete', CREATE: 'create', DROP: 'drop', ALTER: 'create' };
      const facts = [];
      if (f.writes.length) facts.push(`<div class="fact-h">Changes</div><div class="fact-v">${f.writes.map(w => `<div class="sum-w">${chip(w.k)} ${w.ops.map(o => badge(o, OPL[o] || 'read')).join(' ')} <span class="det">${w.stmts.slice(0, 6).map(i => lineLink(i)).join(' ')}${w.stmts.length > 6 ? ' …' : ''}</span></div>`).join('')}</div>`);
      if (f.reads.length) facts.push(`<div class="fact-h">Reads</div><div class="fact-v">${f.reads.map(k => chip(k)).join(' ')}</div>`);
      if (f.temps.length) facts.push(`<div class="fact-h">Temporary</div><div class="fact-v">${f.temps.map(k => chip(k)).join(' ')}</div>`);
      if (f.calls.length) facts.push(`<div class="fact-h">Calls</div><div class="fact-v">${f.calls.map(c => {
        const rt = state.project && state.project.routines.get(c.k);
        return `<div class="sum-w">${rt ? routineLink(rt, rt.name) : chip(c.k)} ${lineLink(c.s)}${rt ? ` <span class="det">— ${routineSummary(rt)}</span>` : ' <span class="det">— not in the loaded files</span>'}</div>`;
      }).join('')}</div>`);
      if (f.results.length) facts.push(`<div class="fact-h">Returns</div><div class="fact-v">${f.results.map(i => `<div class="sum-w">${plural2(r.statements[i].reads.length, 'source')}: ${r.statements[i].reads.map(k => chip(k)).join(' ')} ${lineLink(i)}</div>`).join('')}</div>`);
      if (f.dynamic.length) facts.push(`<div class="fact-h">Dynamic SQL</div><div class="fact-v">${f.dynamic.map(i => lineLink(i)).join(' ')}</div>`);
      if (facts.length) html += `<h3>At a glance</h3><div class="sum-facts">${facts.join('')}</div>`;
      html += '</section>';
    });
    html += '</div>';
    body.innerHTML = html;
  }
  const plural2 = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

  /* ------------------------------------------------------------------ */
  /* Cross-file helpers                                                  */
  /* ------------------------------------------------------------------ */

  function openLink(fi, stmt, text) {
    const f = state.files[fi];
    return `<a class="xlink" data-open="${fi}:${stmt == null ? '' : stmt}" data-tip="${esc('Open ' + (f ? f.name : ''))}">${esc(text)}</a>`;
  }
  function routineLink(rt, text) {
    const where = rt.fileIdx === state.active ? `L${rt.line}` : `${state.files[rt.fileIdx].name}:${rt.line}`;
    return openLink(rt.fileIdx, rt.header, text || where);
  }
  function chipList(keys, max) {
    const a = [...keys];
    const m = max || 6;
    return a.slice(0, m).map(k => chip(k)).join(' ') + (a.length > m ? ` <span class="det">+${a.length - m} more</span>` : '');
  }
  function routineSummary(rt) {
    const parts = [];
    if (rt.writes.size) parts.push(`<span class="verb">writes</span> ${chipList(rt.writes)}`);
    const reads = [...rt.reads].filter(k => !rt.writes.has(k));
    if (reads.length) parts.push(`<span class="verb">reads</span> ${chipList(reads)}`);
    if (rt.calls.size) parts.push(`<span class="verb">calls</span> ${[...rt.calls].map(k => { const r = state.project.routines.get(k); return r ? routineLink(r, r.name) : `<span class="det">${esc(k.replace(/^proc:/, ''))}</span>`; }).join(', ')}`);
    return parts.length ? parts.join(' <span class="sep">·</span> ') : '<span class="det">changes no tables</span>';
  }
  function callKeys(s) {
    const keys = new Set();
    s.ops.forEach(e => { if (e.op === 'CALL') keys.add(e.key); });
    s.reads.forEach(k => { if (k.startsWith('proc:')) keys.add(k); });
    return keys;
  }
  /** "what does the called proc do", "which triggers fire", "what is this view over" */
  function xrefHtml(s, full) {
    const p = state.project;
    if (!p) return '';
    const out = [];
    for (const k of callKeys(s)) {
      const rt = p.routines.get(k);
      if (rt) out.push(`<div class="row-xref">↳ <b>${esc(rt.name)}</b> ${routineLink(rt)} ${routineSummary(rt)}</div>`);
      else if (!window.SqlProject.isSystemProc(k)) {
        const o = objOf(k);
        out.push(`<div class="row-xref missing">↳ ${esc(o ? o.name : k.replace(/^proc:/, ''))} isn't in the loaded files. Add its .sql file to see what it does.</div>`);
      }
    }
    const fired = new Map();
    s.ops.forEach(e => window.SqlProject.triggersFor(p, e).forEach(t => fired.set(t.key, t)));
    for (const t of fired.values()) {
      out.push(`<div class="row-xref trig">↯ fires trigger <b>${esc(t.name)}</b> ${routineLink(t)}${t.writes.size ? ` <span class="verb">which writes</span> ${chipList(t.writes)}` : ''}</div>`);
    }
    if (full) {
      for (const k of s.reads) {
        const rt = p.routines.get(k);
        if (rt && rt.kind === 'view') out.push(`<div class="row-xref">↳ ${chip(k)} is a view over ${chipList(rt.reads)} ${routineLink(rt)}</div>`);
      }
    }
    return out.join('');
  }
  function whereHtml(s, full) {
    if (s.minor || s.category === 'control') return '';
    const parts = [];
    if (s.mergeOn) parts.push(['on', s.mergeOn]);
    if (s.where) parts.push(['where', s.where]);
    return parts.map(([k, v]) => {
      const shown = full ? v : trunc(v, 120);
      const tip = !full && shown !== v ? ` data-tip="${esc(v)}"` : '';
      return `<div class="row-where"><span class="kw-where">${k}</span><code${tip}>${esc(shown)}</code></div>`;
    }).join('');
  }
  function expandToggle() {
    if (!state.project) return '';
    const n = window.SqlProject.expand(state.project, state.active).routines.length;
    if (!n) return '';
    return `<label class="toggle" data-tip="Draw what called procedures, fired triggers and referenced views do (from your other loaded files)"><input type="checkbox" id="graph-expand" ${state.graphExpand ? 'checked' : ''}> follow ${n} call${n > 1 ? 's' : ''} / trigger${n > 1 ? 's' : ''} / view${n > 1 ? 's' : ''}</label>`;
  }

  /* ------------------------------------------------------------------ */
  /* File switcher                                                       */
  /* ------------------------------------------------------------------ */

  function fileWarnCount(f) { return f.result ? findings(f.result).filter(i => i.level === 'warn').length : 0; }

  function renderFileBar() {
    const f = cur();
    $('#file-name').textContent = f ? f.name : 'untitled.sql';
    const many = state.files.length > 1;
    $('#file-count').textContent = many ? `${state.active + 1}/${state.files.length}` : '';
    $('#file-prev').hidden = !many;
    $('#file-next').hidden = !many;
    if (!$('#file-pop').hidden) renderFileList();
  }

  function renderFileList() {
    const q = ($('#file-filter').value || '').toLowerCase();
    const rows = state.files.map((f, i) => ({ f, i })).filter(x => !q || x.f.name.toLowerCase().includes(q));
    $('#file-list').innerHTML = rows.map(({ f, i }) => {
      const r = f.result;
      const routines = state.project ? [...state.project.routines.values()].filter(x => x.fileIdx === i).length : 0;
      const w = fileWarnCount(f);
      return `<div class="file-item${i === state.active ? ' active' : ''}" data-file="${i}">
        <span class="fi-name">${esc(f.name)}</span>
        <span class="fi-meta">${r ? r.stats.statements + ' stmts' : (f.error ? 'error' : 'empty')}${routines ? ` · ${routines} routine${routines > 1 ? 's' : ''}` : ''}</span>
        ${w ? `<span class="fi-warn">⚠ ${w}</span>` : ''}
        <button class="x" data-remove-file="${i}" data-tip="Remove from workspace">✕</button>
      </div>`;
    }).join('') || '<div class="empty-note">No files match.</div>';
  }

  /* ------------------------------------------------------------------ */
  /* Project tab                                                         */
  /* ------------------------------------------------------------------ */

  function renderProject(body) {
    const p = state.project;
    const files = state.files;
    const routines = [...p.routines.values()].sort((a, b) => a.fileIdx - b.fileIdx || a.line - b.line);
    const KIND = { proc: 'procedure', function: 'function', trigger: 'trigger', view: 'view' };
    let html = '<div class="project">';
    if (files.length < 2) {
      html += `<div class="hint">This tab is for working across files. Use <b>Open files</b> / <b>Open folder</b>, or drop several .sql files, to load the procedures, views and triggers this script uses.
        SQL Viewer then links each <code>EXEC</code> to its definition, shows which triggers fire, and draws the whole chain in <b>Data flow</b>.</div>`;
    }
    const unresolved = [...p.unresolved.entries()];
    if (unresolved.length) {
      html += `<h3>Called but not loaded <span class="muted">${unresolved.length}</span></h3><div class="unresolved">${unresolved.map(([k, sites]) => {
        const o = p.objects.get(k);
        return `<div class="unres"><span class="chip k-proc">${esc(o ? o.name : k.replace(/^proc:/, ''))}</span> <span class="muted">called from</span> ${sites.slice(0, 4).map(cs => openLink(cs.fileIdx, cs.stmt, `${files[cs.fileIdx].name}:${files[cs.fileIdx].result.statements[cs.stmt].line}`)).join(', ')}${sites.length > 4 ? ` +${sites.length - 4}` : ''}</div>`;
      }).join('')}</div>`;
    }
    html += `<h3>Procedures, functions, triggers &amp; views <span class="muted">${routines.length}</span></h3>`;
    if (!routines.length) html += '<div class="empty-note">No CREATE PROCEDURE / FUNCTION / TRIGGER / VIEW found in the loaded files.</div>';
    else {
      html += `<div class="tbl-scroll"><table class="objtable proj"><thead><tr><th>Routine</th><th>Called by</th><th>Calls</th><th>Writes</th><th>Reads</th></tr></thead><tbody>`;
      for (const rt of routines) {
        const callers = p.calledBy.get(rt.key) || [];
        const kind = rt.trigger ? `trigger on ${esc(rt.trigger.onName)} <span class="muted">(${rt.trigger.events.join('/')})</span>` : (KIND[rt.kind] || rt.kind);
        const reads = [...rt.reads].filter(k => !rt.writes.has(k));
        html += `<tr><td class="rt-cell">${openLink(rt.fileIdx, rt.header, rt.name)}<div class="rt-meta">${kind} · ${openLink(rt.fileIdx, rt.header, `${files[rt.fileIdx].name}:${rt.line}`)}</div></td>
          <td>${callers.map(c => openLink(c.fileIdx, c.stmt, c.name)).join('<br>') || '<span class="muted">—</span>'}</td>
          <td>${[...rt.calls].map(k => { const r = p.routines.get(k); return r ? openLink(r.fileIdx, r.header, r.name) : `<span class="muted">${esc(k.replace(/^proc:/, ''))}</span>`; }).join('<br>') || '<span class="muted">—</span>'}</td>
          <td class="wrap">${chipList(rt.writes, 4) || '<span class="muted">—</span>'}</td><td class="wrap">${chipList(reads, 4) || '<span class="muted">—</span>'}</td></tr>`;
      }
      html += '</tbody></table></div>';
    }
    if (p.duplicates.length) {
      html += `<h3>Defined more than once</h3>${p.duplicates.map(d => `<div class="unres">${esc(d.existing.name)}: ${routineLink(d.existing)} and ${routineLink(d.other)} <span class="muted">(the first one is used)</span></div>`).join('')}`;
    }
    html += `<h3>Files <span class="muted">${files.length}</span></h3><table class="objtable proj"><thead><tr><th>File</th><th class="num">Lines</th><th class="num">Statements</th><th class="num">Routines</th><th class="num">Warnings</th></tr></thead><tbody>`;
    files.forEach((f, i) => {
      const r = f.result;
      const n = routines.filter(x => x.fileIdx === i).length;
      const w = fileWarnCount(f);
      html += `<tr class="${i === state.active ? 'sel' : ''}"><td>${openLink(i, null, f.name)}</td><td class="num">${r ? r.stats.lines : '—'}</td><td class="num">${r ? r.stats.statements : '—'}</td><td class="num">${n || '·'}</td><td class="num">${w ? `<span class="warn-text">${w}</span>` : '·'}</td></tr>`;
    });
    html += '</tbody></table></div>';
    body.innerHTML = html;
  }

  /* ------------------------------------------------------------------ */
  /* Data-flow drawer: the SQL behind a block or an arrow                 */
  /* ------------------------------------------------------------------ */

  const FILL_OPS = new Set(['CREATE', 'PARAM', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'TRUNCATE', 'ALTER', 'INDEX', 'STATS', 'DROP', 'DEALLOC', 'DEFINE']);
  const WZ_END = new Set(['GROUP', 'ORDER', 'HAVING', 'OPTION', 'UNION', 'EXCEPT', 'INTERSECT', 'WHEN', 'FOR', 'RETURNING', 'OUTPUT']);
  let drawerTarget = '';

  const drawerOpen = () => state.tab === 'graph' && !!(state.selObj || state.selEdge);
  function resetDrawer() {
    state.drawerFilter = null;
    state.drawerSel = null;
    state.drawerLimit = 40;
    state.drawerExpanded = new Set();
  }

  /** Every statement (in this file, and in followed procs/triggers/views) that touches `key`. */
  function drawerItemsForObject(key) {
    const items = [];
    const seen = new Set();
    const add = (fi, s, via, viaTrigger) => {
      const id = fi + ':' + s.index;
      if (seen.has(id)) return;
      seen.add(id);
      const ops = key === RESULT_KEY ? [] : s.ops.filter(e => e.key === key).map(e => e.op);
      const role = !viaTrigger && ops.some(o => FILL_OPS.has(o)) ? 'writes' : 'reads';
      items.push({ fi, s, via, viaTrigger: !!viaTrigger, role, ops });
    };
    R().statements.forEach(s => { if (touches(s, key)) add(state.active, s, null); });
    if (key !== RESULT_KEY && state.graphExpand && state.project) {
      const ex = window.SqlProject.expand(state.project, state.active);
      for (const rt of ex.routines) {
        const st = state.files[rt.fileIdx].result.statements;
        for (const bi of rt.body) {
          const s = st[bi];
          if (touches(s, key)) add(rt.fileIdx, s, rt);
          else if (rt.trigger && rt.trigger.on === key && s.ops.length) add(rt.fileIdx, s, rt, true);
        }
      }
    }
    return items;
  }
  function drawerItemsForEdge(edge) {
    const items = edge.stmts.map(i => ({ fi: state.active, s: R().statements[i], via: null, role: 'writes', ops: [] }));
    edge.ext.forEach(x => {
      const f = state.files[x.fileIdx];
      const s = f && f.result && f.result.statements[x.stmt];
      const rt = window.SqlProject.routineOf(state.project, x.fileIdx, x.stmt) || (state.project && state.project.routines.get(x.kind === 'view' ? edge.to : ''));
      if (s) items.push({ fi: x.fileIdx, s, via: rt || { name: x.via, kind: x.kind, fileIdx: x.fileIdx }, viaTrigger: x.kind === 'trigger', role: 'writes', ops: [] });
    });
    return items;
  }

  /** Statement source, dedented, as an array of lines. */
  function statementLines(fi, s) {
    const src = state.files[fi].result.source;
    const lineStart = src.lastIndexOf('\n', s.startOff - 1) + 1;
    const prefix = src.slice(lineStart, s.startOff).replace(/[^\t]/g, ' ');
    const lines = (prefix + src.slice(s.startOff, s.endOff)).split('\n');
    const ind = Math.min(...lines.filter(l => l.trim()).map(l => l.match(/^[ \t]*/)[0].length));
    return lines.map(l => l.slice(Number.isFinite(ind) ? ind : 0));
  }

  /** Syntax-highlight a block; emphasise the given object names and the WHERE clause. */
  function highlightBlock(text, names) {
    const toks = window.SqlAnalyzer.tokenize(text);
    const lines = [''];
    let depth = 0;
    let wz = null;
    for (let i = 0; i < toks.length; i++) {
      const tk = toks[i];
      if (tk.u === '(') depth++;
      if (tk.u === ')') { depth--; if (wz != null && depth < wz) wz = null; }
      if (tk.u === ';') wz = null;
      if (tk.type === 'word' && wz != null && depth === wz && WZ_END.has(tk.u)) wz = null;
      if (tk.type === 'word' && tk.u === 'WHERE' && wz == null) wz = depth;
      let next = null;
      if (tk.type === 'word') for (let j = i + 1; j < toks.length && j < i + 4; j++) if (toks[j].type !== 'ws') { next = toks[j]; break; }
      let cls = tokenClass(tk, next);
      if (names && (tk.type === 'word' || tk.type === 'qident' || tk.type === 'var') && names.has(wordKey(tk))) cls += ' whl';
      if (wz != null) cls += ' wz';
      cls = cls.trim();
      const pieces = tk.value.split('\n');
      for (let p = 0; p < pieces.length; p++) {
        if (p > 0) lines.push('');
        if (pieces[p]) lines[lines.length - 1] += cls ? `<span class="${cls}">${esc(pieces[p])}</span>` : esc(pieces[p]);
      }
    }
    return lines;
  }

  function cardHeader(item, key) {
    const s = item.s;
    const lines = opLines(s);
    let head = '';
    if (key && key !== RESULT_KEY) {
      const mine = lines.filter(L => L.key === key);
      if (mine.length && !item.viaTrigger) {
        head = mine.map(L => {
          const src = L.sources && L.sources.filter(k => k !== key);
          return `${badge(L.label, L.cls)}${src && src.length ? ` <span class="verb">${L.verb}</span> ${src.slice(0, 4).map(k => chip(k)).join(' ')}` : ''}`;
        }).join(' ');
      } else {
        const into = lines.filter(L => L.key !== key && ['insert', 'update', 'delete', 'merge', 'create', 'cursor'].includes(L.cls));
        head = badge(item.viaTrigger ? 'TRIGGER' : (s.ops.some(e => e.key === key && e.op === 'CHECK') ? 'EXISTS?' : 'READ'), item.viaTrigger ? 'tran' : 'read') +
          (into.length ? ` <span class="verb">→</span> ${into.slice(0, 2).map(L => `${badge(L.label, L.cls)} ${chip(L.key)}`).join(' ')}` : isResultSet(s) ? ' <span class="verb">returns rows to the caller</span>' : s.assigns ? ' <span class="verb">into variables</span>' : '');
      }
    } else {
      head = lines.slice(0, 2).map(L => `${badge(L.label, L.cls)} ${chip(L.key)}`).join(' ') || badge('SELECT', 'read') + (isResultSet(s) ? ' <span class="verb">returns rows</span>' : '');
    }
    return head;
  }

  function renderCard(item, key, names) {
    const s = item.s;
    const id = item.fi + ':' + s.index;
    const f = state.files[item.fi];
    const all = statementLines(item.fi, s);
    const long = all.length > 24 && !state.drawerExpanded.has(id);
    const shown = long ? all.slice(0, 18) : all;
    const html = highlightBlock(shown.join('\n'), names);
    const ctx = s.ctx.filter(c => c.kind !== 'ROUTINE').map(c => (c.kind === 'IF' || c.kind === 'WHILE') ? `${c.kind} ${c.text || ''}` : c.kind);
    const viaKind = item.via ? (item.viaTrigger || item.via.trigger || /trigger/i.test(item.via.kind || '') ? 'trigger' : /view/i.test(item.via.kind || '') ? 'view' : /function/i.test(item.via.kind || '') ? 'function' : 'proc') : '';
    const where = item.fi === state.active ? '' : `<span class="sc-file">${item.via ? esc(viaKind + ' ' + item.via.name) + ' · ' : ''}${esc(f.name)}</span>`;
    return `<div class="sc-card${state.drawerSel === id ? ' sel' : ''}${item.fi !== state.active ? ' ext' : ''}" data-card="${id}">
      <div class="sc-head">
        <div class="sc-ops">${cardHeader(item, key)}</div>
        <div class="sc-meta">
          <span class="sc-line">L${s.line}${s.endLine > s.line ? '–' + s.endLine : ''}</span>
          ${ctx.length ? `<span class="sc-ctx" data-tip="${esc(ctx.join(' › '))}">${esc(trunc(ctx[ctx.length - 1], 34))}</span>` : ''}
          ${where}
          <span class="spacer"></span>
          ${openLink(item.fi, s.index, item.fi === state.active ? 'show in code ↗' : 'open file ↗')}
        </div>
      </div>
      <div class="sc-code">${html.map((h, i) => `<div class="sc-l"><span class="sc-n">${s.line + i}</span><span class="sc-c">${h || ' '}</span></div>`).join('')}
        ${long ? `<button class="sc-more" data-expand-card="${id}">Show all ${all.length} lines</button>` : ''}</div>
      ${s.warnings.length ? s.warnings.map(w => `<div class="sc-warn">⚠ ${esc(w)}</div>`).join('') : ''}
    </div>`;
  }

  function renderDrawer(force) {
    const el = $('#graph-drawer');
    if (!el) return;
    const open = drawerOpen();
    el.hidden = !open;
    $('#drawer-resize').hidden = !open;
    if (!open) { drawerTarget = ''; state.drawerList = []; return; }
    const target = state.selEdge ? 'e:' + state.selEdge.id : 'o:' + state.selObj;
    if (!force && target === drawerTarget) { updateDrawerSelection(); return; }
    drawerTarget = target;

    let items, title, names, key = null;
    const nameKey = k => { const o = objOf(k); return o ? o.name.split('.').pop().toLowerCase() : k; };
    if (state.selEdge) {
      const e = state.selEdge;
      items = drawerItemsForEdge(e);
      names = new Set([nameKey(e.from), nameKey(e.to)]);
      title = `${chip(e.from)} <span class="verb">→</span> ${chip(e.to)}`;
    } else {
      key = state.selObj;
      items = drawerItemsForObject(key);
      names = key === RESULT_KEY ? null : new Set([nameKey(key)]);
      const o = objOf(key);
      title = `${chip(key)} <span class="muted">${esc(o ? (KINDS[o.kind] || { label: o.kind }).label + (o.memory ? ' · ⚡ memory-optimized' : '') : '')}</span>`;
    }
    const writes = items.filter(x => x.role === 'writes');
    const reads = items.filter(x => x.role === 'reads');
    let filter = state.drawerFilter;
    if (state.selEdge || key === RESULT_KEY) filter = 'all';
    else if (!filter) filter = writes.length ? 'writes' : 'all';
    const list = filter === 'writes' ? writes : filter === 'reads' ? reads : items;
    state.drawerList = list.map(x => x.fi + ':' + x.s.index);

    const seg = state.selEdge || key === RESULT_KEY ? '' : `<div class="seg">
      <button data-drawer-filter="writes" class="${filter === 'writes' ? 'on' : ''}" ${writes.length ? '' : 'disabled'}>Filled &amp; changed <b>${writes.length}</b></button>
      <button data-drawer-filter="reads" class="${filter === 'reads' ? 'on' : ''}" ${reads.length ? '' : 'disabled'}>Read by <b>${reads.length}</b></button>
      <button data-drawer-filter="all" class="${filter === 'all' ? 'on' : ''}">All <b>${items.length}</b></button></div>`;
    const local = list.filter(x => x.fi === state.active).slice(0, state.drawerLimit);
    const ext = list.filter(x => x.fi !== state.active).slice(0, Math.max(0, state.drawerLimit - local.length));
    const more = list.length - local.length - ext.length;
    const hint = !list.length
      ? `<div class="empty-note">${items.length ? 'Nothing in this group.' : 'No statements found for this block in the loaded files.'}</div>`
      : '';
    el.innerHTML = `
      <div class="dr-head">
        <div class="dr-title">${title}</div>
        <div class="dr-actions">
          ${list.length > 1 ? `<button class="btn small ghost" data-drawer-step="-1" data-tip="Previous (↑)">‹</button><span class="dr-pos" id="dr-pos"></span><button class="btn small ghost" data-drawer-step="1" data-tip="Next (↓) — jumps the code pane to it">›</button>` : ''}
          <button class="x" data-drawer-close data-tip="Close (Esc)">✕</button>
        </div>
      </div>
      ${seg}
      <div class="dr-body" id="dr-body">
        ${local.map(x => renderCard(x, key, names)).join('')}
        ${ext.length ? `<div class="dr-sep">from other files (${ext.length})</div>${ext.map(x => renderCard(x, key, names)).join('')}` : ''}
        ${more > 0 ? `<button class="btn small" data-drawer-more>Show ${Math.min(60, more)} more of ${more}</button>` : ''}
        ${hint}
      </div>`;
    updateDrawerSelection();
  }

  function updateDrawerSelection() {
    const el = $('#graph-drawer');
    if (!el || el.hidden) return;
    if (state.selStmt != null && (!state.drawerSel || +state.drawerSel.split(':')[0] === state.active)) state.drawerSel = state.active + ':' + state.selStmt;
    el.querySelectorAll('.sc-card').forEach(c => c.classList.toggle('sel', c.dataset.card === state.drawerSel));
    const pos = $('#dr-pos');
    if (pos) { const i = state.drawerList.indexOf(state.drawerSel); pos.textContent = `${i < 0 ? '–' : i + 1}/${state.drawerList.length}`; }
    const sel = el.querySelector('.sc-card.sel');
    if (sel) {
      const body = $('#dr-body');
      const top = sel.offsetTop - body.offsetTop;
      if (top < body.scrollTop || top > body.scrollTop + body.clientHeight - 60) body.scrollTo({ top: Math.max(0, top - 8), behavior: 'smooth' });
    }
  }

  /** Select a card: same file → highlight + scroll the code pane; other file → just mark it. */
  function selectCard(id, scrollCode) {
    state.drawerSel = id;
    const [fi, st] = id.split(':').map(Number);
    if (fi === state.active) selectStmt(st, scrollCode);
    else { state.selStmt = null; applyCodeHighlight(false); updateDrawerSelection(); if (graphCtl) graphCtl.highlight(state.selObj, null, state.selEdge && state.selEdge.id); }
  }
  function stepDrawer(delta) {
    const list = state.drawerList;
    if (!list.length) return;
    let i = list.indexOf(state.drawerSel);
    i = i < 0 ? (delta > 0 ? 0 : list.length - 1) : (i + delta + list.length) % list.length;
    const el = $('#graph-drawer');
    if (el && !el.querySelector(`[data-card="${list[i]}"]`)) {
      state.drawerLimit = Math.max(state.drawerLimit, i + 40);
      state.drawerSel = list[i];
      renderDrawer(true);
    }
    selectCard(list[i], true);
  }

  /* ------------------------------------------------------------------ */
  /* Detail panel                                                        */
  /* ------------------------------------------------------------------ */

  function renderDetail() {
    const d = $('#detail');
    const r = R();
    if (!r || (state.selStmt == null && !state.selObj) || drawerOpen()) { d.hidden = true; return; }
    d.hidden = false;
    if (state.selStmt != null) {
      const s = r.statements[state.selStmt];
      const b = stmtBadge(s);
      const lines = opLines(s);
      const crumbs = ctxText(s);
      const code = r.source.slice(s.startOff, s.endOff);
      const codeLines = code.split('\n');
      const shown = codeLines.length > 40 ? codeLines.slice(0, 40).join('\n') + `\n… (${codeLines.length - 40} more lines)` : code;
      d.innerHTML = `
        <div class="detail-head">
          ${b ? badge(b.text, b.cls) : ''}
          <b>Line${s.endLine > s.line ? 's' : ''} ${s.line}${s.endLine > s.line ? '–' + s.endLine : ''}</b>
          ${crumbs.length ? `<span class="crumbs">${crumbs.map(c => `<span>${esc(c)}</span>`).join('<i>›</i>')}</span>` : ''}
          <span class="spacer"></span>
          <button class="btn small ghost" data-nav="-1" data-tip="Previous statement (↑)">↑</button>
          <button class="btn small ghost" data-nav="1" data-tip="Next statement (↓)">↓</button>
          <button class="x" data-close-detail data-tip="Close (Esc)">✕</button>
        </div>
        <div class="detail-body">
          <div class="detail-facts">
            ${lines.map(L => `<div class="fact">${badge(L.label, L.cls)} ${chip(L.key)}${L.sources && L.sources.length ? ` <span class="verb">${L.verb}</span> ${L.sources.map(k => chip(k)).join(' ')}` : ''}${L.details.length ? `<div class="det">${esc(L.details.join(' · '))}</div>` : ''}</div>`).join('')}
            ${!lines.length && s.reads.length ? `<div class="fact"><span class="verb">reads</span> ${s.reads.map(k => chip(k)).join(' ')}</div>` : ''}
            ${s.ctes.length ? `<div class="fact"><span class="verb">CTEs</span> ${s.ctes.map(c => `<span class="chip k-cte">${esc(c)}</span>`).join(' ')}</div>` : ''}
            ${s.warnings.map(w => `<div class="fact warn-text">⚠ ${esc(w)}</div>`).join('')}
            ${s.notes.map(w => `<div class="fact muted">${esc(w)}</div>`).join('')}
            ${whereHtml(s, true)}
            ${xrefHtml(s, true)}
            ${s.dynamicSql ? `<div class="fact"><span class="verb">dynamic SQL text</span><pre class="dyn-sql">${esc(s.dynamicSql)}</pre></div>` : ''}
          </div>
          <pre class="detail-code">${esc(shown)}</pre>
        </div>`;
    } else {
      const o = objOf(state.selObj);
      if (!o) { d.hidden = true; return; }
      const evs = o.events.filter(e => e.op !== 'CHECK');
      d.innerHTML = `
        <div class="detail-head">
          ${chip(o.key)} <span class="muted">${esc((KINDS[o.kind] || { label: o.kind }).label)}${o.memory ? ' · ⚡ memory-optimized' : ''}${o.durability ? ' · DURABILITY=' + esc(o.durability) : ''}</span>
          <span class="spacer"></span>
          <button class="x" data-close-detail data-tip="Close (Esc)">✕</button>
        </div>
        <div class="detail-body obj">
          <div class="timeline">${evs.map(e => {
            const m = OPS[e.op] || { short: e.op[0], cls: 'misc', label: e.op };
            const s = r.statements[e.stmt];
            return `<a class="tl-item" data-i="${e.stmt}"><i class="g g-${m.cls}${e.op === 'READ' ? ' hollow' : ''}">${m.short}</i><span>L${s.line}</span><span class="tl-op">${esc(m.label)}${e.via ? ' · ' + esc(e.via) : ''}</span><span class="tl-code">${esc(sourceSnippet(s, 70))}</span></a>`;
          }).join('')}</div>
          ${o.columns && o.columns.length ? `<div class="fact"><span class="verb">columns</span> ${esc(o.columns.join(', '))}</div>` : ''}
        </div>`;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Selection                                                           */
  /* ------------------------------------------------------------------ */

  function selectStmt(i, scrollCode) {
    state.selStmt = i;
    refreshSelection(scrollCode !== false);
  }
  function selectObj(key) {
    if (key !== state.selObj) resetDrawer();
    state.selObj = key;
    state.selEdge = null;
    state.selStmt = null;
    refreshSelection(false);
  }
  function refreshSelection(scrollCode) {
    applyCodeHighlight(scrollCode);
    renderDetail();
    if (state.tab === 'graph' && graphCtl && !graphDirty) {
      renderToolbar();
      renderDrawer(false);
      graphCtl.highlight(state.selObj, state.selStmt, state.selEdge && state.selEdge.id);
    } else {
      renderTab();
    }
  }
  function moveSelection(delta) {
    const r = R();
    if (!r) return;
    if (drawerOpen() && state.drawerList.length) { stepDrawer(delta); return; }
    const list = state.tab === 'flow' && state.flowVisible.length ? state.flowVisible : r.statements.filter(s => !s.minor).map(s => s.index);
    if (!list.length) return;
    let pos = list.indexOf(state.selStmt);
    pos = pos < 0 ? (delta > 0 ? 0 : list.length - 1) : Math.min(list.length - 1, Math.max(0, pos + delta));
    selectStmt(list[pos], true);
  }

  /* ------------------------------------------------------------------ */
  /* File loading                                                        */
  /* ------------------------------------------------------------------ */

  function decode(buf) {
    const b = new Uint8Array(buf);
    if (b[0] === 0xFF && b[1] === 0xFE) return new TextDecoder('utf-16le').decode(b.subarray(2));
    if (b[0] === 0xFE && b[1] === 0xFF) return new TextDecoder('utf-16be').decode(b.subarray(2));
    if (b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF) return new TextDecoder('utf-8').decode(b.subarray(3));
    // UTF-16 without BOM (SSMS sometimes): lots of zero bytes at odd positions
    let zeros = 0;
    const n = Math.min(b.length, 2000);
    for (let i = 1; i < n; i += 2) if (b[i] === 0) zeros++;
    if (n > 20 && zeros > n / 4) return new TextDecoder('utf-16le').decode(b);
    try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch (e) { return new TextDecoder('windows-1252').decode(b); }
  }
  function readFile(file, name) {
    return new Promise(resolve => {
      const reader = new FileReader();
      reader.onload = () => resolve({ name: name || file.webkitRelativePath || file.name, sql: decode(reader.result) });
      reader.onerror = () => resolve(null);
      reader.readAsArrayBuffer(file);
    });
  }
  /** items: [{ file, name? }]; onlySql: skip non-SQL files (used for folders) */
  async function loadFiles(items, onlySql) {
    let list = items.filter(x => x && x.file);
    if (onlySql) list = list.filter(x => SQL_EXT.test(x.name || x.file.name));
    if (!list.length) { toast(onlySql ? 'No .sql files found in that folder' : 'Nothing to open'); return; }
    if (list.length > 1000) { toast(`Opening the first 1000 of ${list.length} files`); list = list.slice(0, 1000); }
    else if (list.length > 20) toast(`Analyzing ${list.length} files…`);
    const read = (await Promise.all(list.map(x => readFile(x.file, x.name)))).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
    await new Promise(r => setTimeout(r, 0));
    addFiles(read);
  }
  async function entriesFromDrop(dt) {
    const roots = [...(dt.items || [])].map(i => (i.webkitGetAsEntry ? i.webkitGetAsEntry() : null)).filter(Boolean);
    if (!roots.length) return { items: [...dt.files].map(file => ({ file })), folder: false };
    const out = [];
    let folder = false;
    async function walk(entry, path) {
      if (entry.isFile) {
        const file = await new Promise(res => entry.file(res, () => res(null)));
        if (file) out.push({ file, name: path + file.name });
      } else if (entry.isDirectory) {
        folder = true;
        const reader = entry.createReader();
        let batch;
        do {
          batch = await new Promise(res => reader.readEntries(res, () => res([])));
          for (const e of batch) await walk(e, path + entry.name + '/');
        } while (batch.length);
      }
    }
    for (const e of roots) await walk(e, '');
    return { items: out, folder };
  }

  /* ------------------------------------------------------------------ */
  /* Events                                                              */
  /* ------------------------------------------------------------------ */

  function bind() {
    $('#btn-open').onclick = () => $('#file-input').click();
    $('#btn-folder').onclick = () => $('#folder-input').click();
    $('#file-input').onchange = e => { loadFiles([...e.target.files].map(file => ({ file })), false); e.target.value = ''; };
    $('#folder-input').onchange = e => { loadFiles([...e.target.files].map(file => ({ file, name: file.webkitRelativePath || file.name })), true); e.target.value = ''; };
    $('#btn-edit').onclick = () => setMode(state.mode === 'edit' ? 'view' : 'edit');
    $('#btn-view').onclick = () => setMode('view');
    $('#btn-sample').onclick = () => loadWorkspace(window.SQL_VIEWER_SAMPLES || [], 'view', 0, true);
    $('#btn-clear').onclick = () => { loadWorkspace([], 'edit'); };

    // file switcher
    $('#file-btn').onclick = e => {
      e.stopPropagation();
      const pop = $('#file-pop');
      pop.hidden = !pop.hidden;
      if (!pop.hidden) { $('#file-filter').value = ''; renderFileList(); setTimeout(() => $('#file-filter').focus(), 0); }
    };
    $('#file-prev').onclick = () => openFile((state.active - 1 + state.files.length) % state.files.length);
    $('#file-next').onclick = () => openFile((state.active + 1) % state.files.length);
    $('#file-filter').addEventListener('input', renderFileList);
    $('#file-filter').addEventListener('keydown', e => {
      if (e.key === 'Enter') { const first = $('#file-list [data-file]'); if (first) openFile(+first.dataset.file); }
    });

    let timer = null;
    $('#editor').addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => { cur().sql = $('#editor').value; state.isSample = false; runAnalysis(); }, 350);
    });
    $('#editor').addEventListener('paste', () => {
      const wasEmpty = !$('#editor').value.trim();
      setTimeout(() => {
        cur().sql = $('#editor').value;
        state.isSample = false;
        if (wasEmpty && /^untitled/.test(cur().name)) {
          const base = cur().name === 'untitled.sql' ? 'pasted.sql' : cur().name.replace('untitled', 'pasted');
          cur().name = state.files.some((f, i) => i !== state.active && f.name === base) ? `pasted-${state.active + 1}.sql` : base;
        }
        if (wasEmpty && cur().sql.trim()) setMode('view', true);
        runAnalysis();
      }, 0);
    });
    $('#editor').addEventListener('keydown', e => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); cur().sql = $('#editor').value; setMode('view', true); runAnalysis(); }
      if (e.key === 'Tab') { e.preventDefault(); const ed = e.target; const p = ed.selectionStart; ed.setRangeText('    ', p, ed.selectionEnd, 'end'); ed.dispatchEvent(new Event('input')); }
    });

    $('#tabs').addEventListener('click', e => {
      const b = e.target.closest('button[data-tab]');
      if (!b) return;
      state.tab = b.dataset.tab;
      renderTabs();
      renderTab();
    });

    // code view clicks
    $('#code-view').addEventListener('click', e => {
      const line = e.target.closest('.cl');
      if (!line || !R()) return;
      const i = stmtByLine[+line.dataset.l];
      if (i != null) selectStmt(i, false);
    });
    $('#code-view').addEventListener('dblclick', e => {
      const w = e.target.closest('[data-w]');
      if (!w || !R()) return;
      const name = w.dataset.w;
      const o = R().objects.find(x => x.name.split('.').pop().toLowerCase() === name && LIFECYCLE_KINDS.includes(x.kind));
      if (o) { selectObj(o.key); window.getSelection().removeAllRanges(); }
    });

    // generic delegated clicks across the viz pane
    document.addEventListener('click', e => {
      const t = e.target;
      if (!t.closest('#file-pop, #file-btn')) $('#file-pop').hidden = true;
      const rm = t.closest('[data-remove-file]');
      if (rm) { e.stopPropagation(); removeFile(+rm.dataset.removeFile); return; }
      const fileEl = t.closest('[data-file]');
      if (fileEl) { openFile(+fileEl.dataset.file); return; }
      const openEl = t.closest('[data-open]');
      if (openEl) {
        e.preventDefault();
        const [fi, st] = openEl.dataset.open.split(':');
        if (+fi === state.active && st !== '') {
          state.drawerSel = fi + ':' + st;
          selectStmt(+st, true);
        } else openFile(+fi, st === '' ? null : +st);
        return;
      }
      const objEl = t.closest('[data-obj]');
      if (objEl && !t.closest('#code-view')) {
        e.stopPropagation();
        const inDrawer = !!t.closest('#graph-drawer');
        selectObj(!inDrawer && state.selObj === objEl.dataset.obj && state.selStmt == null ? null : objEl.dataset.obj);
        return;
      }
      const ic = t.closest('[data-ins-cat]');
      if (ic) { state.insightCat = ic.dataset.insCat; renderTab(); return; }
      const mu = t.closest('[data-mute]') || t.closest('[data-unmute]');
      if (mu) {
        if (mu.dataset.mute) state.muted.add(mu.dataset.mute); else state.muted.delete(mu.dataset.unmute);
        localStorage.setItem('sqlviewer.muted', JSON.stringify([...state.muted]));
        renderSummary(); renderTabs(); renderTab(); if (typeof renderFileBar === 'function') renderFileBar();
        return;
      }
      const sj = t.closest('[data-sum-jump]');
      if (sj) { const el = document.getElementById('sum-u-' + sj.dataset.sumJump); if (el) el.scrollIntoView({ block: 'start', behavior: 'smooth' }); return; }
      if (t.closest('[data-drawer-close]')) { state.selObj = null; state.selEdge = null; state.selStmt = null; refreshSelection(false); return; }
      const df = t.closest('[data-drawer-filter]');
      if (df) { state.drawerFilter = df.dataset.drawerFilter; state.drawerLimit = 40; renderDrawer(true); return; }
      const ds = t.closest('[data-drawer-step]');
      if (ds) { stepDrawer(+ds.dataset.drawerStep); return; }
      const dx = t.closest('[data-expand-card]');
      if (dx) { state.drawerExpanded.add(dx.dataset.expandCard); renderDrawer(true); return; }
      if (t.closest('[data-drawer-more]')) { state.drawerLimit += 60; renderDrawer(true); return; }
      const card = t.closest('[data-card]');
      if (card && !window.getSelection().toString()) { selectCard(card.dataset.card, true); return; }
      if (t.closest('[data-clear-focus]')) { selectObj(null); return; }
      if (t.closest('[data-close-detail]')) { state.selStmt = null; if (!state.selObj) refreshSelection(false); else { state.selObj = null; refreshSelection(false); } return; }
      const nav = t.closest('[data-nav]');
      if (nav) { moveSelection(+nav.dataset.nav); return; }
      const goto = t.closest('[data-goto]');
      if (goto && goto.dataset.goto) { state.tab = goto.dataset.goto; renderTabs(); renderTab(); return; }
      const act = t.closest('[data-act]');
      if (act) {
        ({
          edit: () => setMode('edit'), open: () => $('#file-input').click(), folder: () => $('#folder-input').click(), sample: () => $('#btn-sample').click(),
          'add-files': () => $('#file-input').click(), 'add-folder': () => $('#folder-input').click(), 'new-file': newFile,
        })[act.dataset.act]();
        return;
      }
      if (t.id === 'graph-fit' && graphCtl) { graphCtl.fit(); return; }
      const objRow = t.closest('[data-obj-row]');
      const iEl = t.closest('[data-i]');
      if (iEl && t.closest('#tab-body, #detail')) { selectStmt(+iEl.dataset.i, true); return; }
      if (objRow) { selectObj(objRow.dataset.objRow); return; }
    });

    document.addEventListener('change', e => {
      if (e.target.id === 'show-minor') { state.showMinor = e.target.checked; renderTab(); }
      if (e.target.id === 'lc-reads') { state.lcReads = e.target.checked; renderTab(); }
      if (e.target.id === 'lc-perm') { state.lcPermanent = e.target.checked; renderTab(); }
      if (e.target.id === 'graph-expand') { state.graphExpand = e.target.checked; graphDirty = true; renderTab(); }
    });
    document.addEventListener('input', e => {
      if (e.target.id === 'flow-search') {
        state.search = e.target.value;
        renderFlow($('#tab-body'));
      }
    });

    document.addEventListener('keydown', e => {
      const inField = e.target.matches('textarea, input');
      if (e.key === 'Escape') {
        if (state.selEdge) { state.selEdge = null; state.selStmt = null; refreshSelection(false); }
        else if (state.selStmt != null) { state.selStmt = null; refreshSelection(false); }
        else if (state.selObj) selectObj(null);
        else if (!$('#file-pop').hidden) $('#file-pop').hidden = true;
        else if (state.mode === 'edit' && hasSql()) setMode('view');
        return;
      }
      if (inField) return;
      if (e.key === 'ArrowDown' || e.key === 'j') { e.preventDefault(); moveSelection(1); }
      if (e.key === 'ArrowUp' || e.key === 'k') { e.preventDefault(); moveSelection(-1); }
      if (/^[1-7]$/.test(e.key)) { state.tab = TABS[+e.key - 1]; renderTabs(); renderTab(); }
    });

    // tooltips
    const tip = $('#tooltip');
    document.addEventListener('mouseover', e => {
      const el = e.target.closest('[data-tip]');
      if (!el) { tip.hidden = true; return; }
      tip.textContent = el.dataset.tip;
      tip.hidden = false;
    });
    document.addEventListener('mousemove', e => {
      if (tip.hidden) return;
      const pad = 14;
      let x = e.clientX + pad, y = e.clientY + pad;
      const w = tip.offsetWidth, h = tip.offsetHeight;
      if (x + w > innerWidth - 8) x = e.clientX - w - pad;
      if (y + h > innerHeight - 8) y = e.clientY - h - pad;
      tip.style.transform = `translate(${x}px, ${y}px)`;
    });

    // drag & drop
    let dragDepth = 0;
    const overlay = $('#drop-overlay');
    window.addEventListener('dragenter', e => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) { dragDepth++; overlay.hidden = false; e.preventDefault(); } });
    window.addEventListener('dragover', e => { if (!overlay.hidden) e.preventDefault(); });
    window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) overlay.hidden = true; });
    window.addEventListener('drop', async e => {
      if (overlay.hidden) return;
      e.preventDefault(); dragDepth = 0; overlay.hidden = true;
      const { items, folder } = await entriesFromDrop(e.dataTransfer);
      loadFiles(items, folder);
    });

    // splitter
    const splitter = $('#splitter');
    const layout = $('#layout');
    const savedW = localStorage.getItem('sqlviewer.left');
    if (savedW) layout.style.setProperty('--left', savedW);
    splitter.addEventListener('pointerdown', e => {
      splitter.setPointerCapture(e.pointerId);
      const move = ev => {
        const r = layout.getBoundingClientRect();
        const pct = Math.min(75, Math.max(18, ((ev.clientX - r.left) / r.width) * 100));
        layout.style.setProperty('--left', pct + '%');
      };
      const up = () => {
        splitter.removeEventListener('pointermove', move);
        splitter.removeEventListener('pointerup', up);
        localStorage.setItem('sqlviewer.left', layout.style.getPropertyValue('--left'));
        if (graphCtl) graphCtl.fit();
      };
      splitter.addEventListener('pointermove', move);
      splitter.addEventListener('pointerup', up);
    });
    window.addEventListener('resize', () => { if (graphCtl && state.tab === 'graph') graphCtl.fit(); });
    document.addEventListener('pointerdown', e => {
      const h = e.target.closest('#drawer-resize');
      if (!h) return;
      const wrap = h.parentElement;
      h.setPointerCapture(e.pointerId);
      const move = ev => {
        const r = wrap.getBoundingClientRect();
        const pct = Math.min(75, Math.max(25, ((r.right - ev.clientX) / r.width) * 100));
        wrap.style.setProperty('--drawer-w', pct + '%');
      };
      const up = () => {
        h.removeEventListener('pointermove', move);
        h.removeEventListener('pointerup', up);
        localStorage.setItem('sqlviewer.drawer', wrap.style.getPropertyValue('--drawer-w'));
      };
      h.addEventListener('pointermove', move);
      h.addEventListener('pointerup', up);
    });
  }

  /* ------------------------------------------------------------------ */
  /* Boot                                                                */
  /* ------------------------------------------------------------------ */

  bind();
  // URL hash options: #sample, #tab=graph, #select=12 (statement index)
  const hash = new URLSearchParams(location.hash.slice(1));
  if (TABS.includes(hash.get('tab'))) state.tab = hash.get('tab');
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null'); } catch (e) { /* ignore */ }
  if (hash.has('sample')) {
    loadWorkspace(window.SQL_VIEWER_SAMPLES || [], 'view', +(hash.get('file') || 0), true);
    if (hash.has('select')) selectStmt(+hash.get('select'), true);
    if (hash.has('focus')) selectObj(hash.get('focus'));
  } else if (saved && Array.isArray(saved.files) && saved.files.some(f => f.sql && f.sql.trim())) {
    loadWorkspace(saved.files, 'view', saved.active, saved.isSample);
  } else if (saved && saved.sql && saved.sql.trim()) {
    setSql(saved.sql, saved.name, 'view');               // workspace saved by the single-file version
  } else {
    loadWorkspace([], 'view');
  }
})();
