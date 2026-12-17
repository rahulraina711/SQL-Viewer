/*
 * SQL Viewer — plain-English summary + code-review checks.
 *
 * Works on the output of SqlAnalyzer.analyze(); no parsing of its own beyond
 * walking each statement's tokens. Runs in the browser (window.SqlReview)
 * and in Node (module.exports) for tests.
 *
 *   summarize(result) -> [{ kind, name, header, params, trigger, headline[], steps[], tran, facts }]
 *   check(result)     -> [{ rule, cat, level, stmt, line, key?, message, why }]
 *   categorize(insight) -> category for an analyzer insight
 *   RULES, CATEGORIES
 *
 * Text that refers to objects or lines is returned as "segments" so the UI can
 * turn them into clickable chips:  'plain text' | { k: objectKey } | { s: stmtIndex }
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SqlReview = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ------------------------------------------------------------------ */
  /* shared helpers                                                      */
  /* ------------------------------------------------------------------ */

  const TEMP_KINDS = new Set(['temp', 'global', 'tablevar', 'tvp', 'cursor']);
  const WRITE = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'TRUNCATE']);
  const isTempKey = k => /^(#|@|cursor:)/.test(k);
  const isRoutineKey = k => /^(proc|type|db):/.test(k);

  /** Non-whitespace, non-comment tokens of a statement (cached on the statement). */
  function stmtTokens(result, s) {
    if (s._toks) return s._toks;
    const out = [];
    const toks = result.tokens;
    // binary search for the first token at or after the statement start
    let lo = 0, hi = toks.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (toks[mid].start < s.startOff) lo = mid + 1; else hi = mid; }
    let i = lo;
    for (; i < toks.length && toks[i].start < s.endOff; i++) {
      const t = toks[i];
      if (t.start < s.startOff || t.type === 'ws' || t.type === 'comment') continue;
      // the tokenizer only upper-cases words; give variables a comparable form too
      out.push(t.type === 'var' && !t.u ? Object.assign({}, t, { u: t.value.toUpperCase() }) : t);
    }
    Object.defineProperty(s, '_toks', { value: out, enumerable: false });
    return out;
  }

  /** Index of the ')' matching the '(' at i (or toks.length - 1). */
  function matchParen(toks, i) {
    let d = 0;
    for (let j = i; j < toks.length; j++) {
      if (toks[j].u === '(') d++;
      else if (toks[j].u === ')' && --d === 0) return j;
    }
    return toks.length - 1;
  }

  /** Paren depth before each token. */
  function depths(toks) {
    const out = new Array(toks.length);
    let d = 0;
    for (let i = 0; i < toks.length; i++) {
      if (toks[i].u === ')') d = Math.max(0, d - 1);
      out[i] = d;
      if (toks[i].u === '(') d++;
    }
    return out;
  }

  const PRED_START = new Set(['WHERE', 'ON', 'HAVING', 'WHEN']);
  const PRED_END = new Set(['GROUP', 'ORDER', 'HAVING', 'OPTION', 'UNION', 'EXCEPT', 'INTERSECT', 'FOR', 'THEN', 'JOIN', 'INNER', 'LEFT',
    'RIGHT', 'FULL', 'CROSS', 'OUTER', 'WHERE', 'WHEN', 'SET', 'SELECT', 'OUTPUT', 'INTO', 'VALUES', 'INSERT', 'UPDATE', 'DELETE', 'RETURNING', 'WINDOW']);

  /** Marks tokens that sit inside a predicate (WHERE/ON/HAVING/WHEN … or an IF/WHILE condition). */
  function predicateMask(s, toks) {
    const mask = new Array(toks.length).fill(false);
    if (s.type === 'IF' || s.type === 'WHILE') { mask.fill(true); return mask; }
    const dp = depths(toks);
    const open = []; // stack of depths where a predicate started
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i];
      while (open.length && dp[i] < open[open.length - 1]) open.pop();
      if (t.type === 'word' && open.length && dp[i] === open[open.length - 1] && PRED_END.has(t.u)) open.pop();
      if (t.type === 'word' && PRED_START.has(t.u)) { open.push(dp[i]); continue; }
      if (open.length) mask[i] = true;
    }
    return mask;
  }

  const TYPE_WORDS = new Set(['INT', 'BIGINT', 'SMALLINT', 'TINYINT', 'BIT', 'DECIMAL', 'NUMERIC', 'MONEY', 'FLOAT', 'REAL', 'DATE', 'DATETIME',
    'DATETIME2', 'SMALLDATETIME', 'DATETIMEOFFSET', 'TIME', 'CHAR', 'VARCHAR', 'NCHAR', 'NVARCHAR', 'TEXT', 'NTEXT', 'BINARY', 'VARBINARY',
    'UNIQUEIDENTIFIER', 'XML', 'SYSNAME', 'MAX']);
  const DATEPARTS = new Set(['YEAR', 'YY', 'YYYY', 'QUARTER', 'QQ', 'Q', 'MONTH', 'MM', 'M', 'DAYOFYEAR', 'DY', 'Y', 'DAY', 'DD', 'D', 'WEEK',
    'WK', 'WW', 'WEEKDAY', 'DW', 'HOUR', 'HH', 'MINUTE', 'MI', 'N', 'SECOND', 'SS', 'S', 'MILLISECOND', 'MS', 'MICROSECOND', 'MCS', 'NANOSECOND', 'NS', 'ISO_WEEK', 'ISOWK', 'ISOWW']);
  const NOT_COLUMN = new Set(['NULL', 'AS', 'AND', 'OR', 'NOT', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'IS', 'IN', 'LIKE', 'BETWEEN', 'DISTINCT',
    'SELECT', 'FROM', 'WHERE', 'TRUE', 'FALSE', 'CURRENT_TIMESTAMP', 'USING', 'COLLATE', 'ESCAPE']);
  const SARG_FUNCS = new Set(['YEAR', 'MONTH', 'DAY', 'DATEPART', 'DATENAME', 'DATEADD', 'DATEDIFF', 'DATEDIFF_BIG', 'CONVERT', 'CAST', 'TRY_CONVERT',
    'TRY_CAST', 'ISNULL', 'COALESCE', 'UPPER', 'LOWER', 'LTRIM', 'RTRIM', 'TRIM', 'SUBSTRING', 'LEFT', 'RIGHT', 'LEN', 'REPLACE', 'FORMAT', 'ABS', 'EOMONTH']);
  const CMP = new Set(['=', '<', '>', '<=', '>=', '<>', '!=']);
  const CMP_WORDS = new Set(['LIKE', 'IN', 'BETWEEN']);

  /** A column reference inside tokens [a, b)? (an identifier that isn't a keyword, type, datepart, function or variable) */
  function hasColumn(toks, a, b, fn) {
    for (let i = a; i < b; i++) {
      const t = toks[i];
      if (t.type === 'qident') return true;
      if (t.type !== 'word') continue;
      if (NOT_COLUMN.has(t.u) || TYPE_WORDS.has(t.u)) continue;
      if (toks[i + 1] && toks[i + 1].u === '(') continue; // nested function
      // first argument of DATEADD/DATEPART/DATEDIFF is a datepart
      if (DATEPARTS.has(t.u) && i === a && /^(DATEADD|DATEPART|DATENAME|DATEDIFF|DATEDIFF_BIG|DATETRUNC)$/.test(fn)) continue;
      if (fn === 'CONVERT' && i === a) continue;
      return true;
    }
    return false;
  }

  /* ------------------------------------------------------------------ */
  /* units: each procedure/function/trigger/view, plus top-level script   */
  /* ------------------------------------------------------------------ */

  function units(result) {
    const st = result.statements;
    const list = [];
    const byLine = new Map();
    st.forEach(s => {
      if (s.category !== 'routine') return;
      const def = s.ops.find(e => e.op === 'DEFINE');
      if (!def) return;
      const kind = (def.routineKind || def.key.split(':')[0] || 'procedure').toLowerCase();
      const obj = result.objects.find(o => o.key === def.key);
      const u = {
        kind: kind === 'proc' ? 'procedure' : kind,
        key: def.key,
        name: obj ? obj.name : def.key.replace(/^\w+:/, ''),
        header: s.index,
        line: s.line,
        params: s.params || [],
        trigger: def.on ? { on: def.on, onName: def.onName, events: def.events } : null,
        body: [],
      };
      list.push(u);
      byLine.set(s.line, u);
    });
    const script = { kind: 'script', name: 'Script', header: null, line: 1, params: [], body: [] };
    st.forEach(s => {
      if (s.category === 'routine') return;
      const r = s.ctx[0] && s.ctx[0].kind === 'ROUTINE' ? byLine.get(s.ctx[0].line) : null;
      if (r) r.body.push(s.index);
      else if (s.ops.some(e => e.op === 'CREATE' && e.via === 'VIEW')) {
        const e = s.ops.find(x => x.op === 'CREATE' && x.via === 'VIEW');
        const obj = result.objects.find(o => o.key === e.key);
        list.push({ kind: 'view', key: e.key, name: obj ? obj.name : e.key, header: s.index, line: s.line, params: [], body: [s.index] });
      } else script.body.push(s.index);
    });
    list.sort((a, b) => a.line - b.line);
    if (script.body.some(i => !st[i].minor && st[i].type !== 'MARK')) {
      // a file that is mostly one procedure: lead with the procedure, put loose setup statements after it
      if (list.length) { script.name = 'Outside any procedure'; list.push(script); } else list.unshift(script);
    }
    return list;
  }

  /* ------------------------------------------------------------------ */
  /* plain-English summary                                               */
  /* ------------------------------------------------------------------ */

  const plural = (n, one, many) => `${n} ${n === 1 ? one : (many || one + 's')}`;
  /** ["a", "b", "c"] segments joined with commas and "and" */
  function joinKeys(keys, max) {
    const out = [];
    const shown = keys.slice(0, max || 6);
    shown.forEach((k, i) => {
      if (i) out.push(i === shown.length - 1 && keys.length <= shown.length ? ' and ' : ', ');
      out.push({ k });
    });
    if (keys.length > shown.length) out.push(` and ${keys.length - shown.length} more`);
    return out;
  }
  const shortText = (t, n) => (t && t.length > n ? t.slice(0, n - 1) + '…' : t || '');

  function tagsFor(s) {
    const tags = [];
    for (const c of s.ctx) {
      if (c.kind === 'IF') tags.push({ t: 'if', text: 'if ' + shortText(c.text, 48) });
      else if (c.kind === 'ELSE') tags.push({ t: 'else', text: 'otherwise' + (c.text ? ' (not ' + shortText(c.text, 40) + ')' : '') });
      else if (c.kind === 'WHILE') tags.push({ t: 'loop', text: /FETCH_STATUS/i.test(c.text || '') ? 'for each cursor row' : 'in a loop' });
      else if (c.kind === 'CATCH') tags.push({ t: 'catch', text: 'on error' });
    }
    return tags;
  }

  function describe(result, s, seenWrites) {
    const objOf = k => result.objects.find(o => o.key === k);
    const parts = [];
    const ops = s.ops;
    const srcs = keys => keys.filter(k => !/^proc:/.test(k));
    const where = s.where ? shortText(s.where, 70) : '';
    const target = ops.find(e => WRITE.has(e.op)) || ops.find(e => ['CREATE', 'DROP', 'CALL', 'INDEX', 'ALTER'].includes(e.op));
    if (!target) {
      if (s.type === 'SELECT' && s.returnsRows && s.reads.length) return { verb: 'return', target: null, segs: ['Returns rows from ', ...joinKeys(s.reads)], where };
      if (s.dynamicUnknown) return { verb: 'dynamic', segs: ['Runs dynamic SQL whose text is built at run time (its effect is unknown)'] };
      return null;
    }
    const k = target.key;
    const sources = srcs(target.sources || s.reads).filter(x => x !== k);
    const from = sources.length ? [' from ', ...joinKeys(sources, 4)] : [];
    const dyn = target.dynamic || s.dynamicSql ? ' (via dynamic SQL)' : '';
    const first = !seenWrites.has(k);
    switch (target.op) {
      case 'INSERT': {
        seenWrites.add(k);
        if (target.via === 'EXEC') {
          const call = ops.find(e => e.op === 'CALL');
          return { verb: 'load', target: k, segs: ['Fills ', { k }, ' with the rows returned by ', call ? { k: call.key } : 'a procedure', dyn], where };
        }
        if (target.via === 'VALUES') return { verb: 'insert', target: k, segs: ['Adds a row to ', { k }, dyn] };
        if (target.via === 'SELECT INTO') return { verb: 'create', target: k, segs: ['Creates ', { k }, ...from, dyn], where };
        if (target.via === 'OUTPUT … INTO') return null;
        if (!sources.length) return { verb: 'load', target: k, segs: ['Inserts rows into ', { k }, dyn], where };
        return { verb: 'load', target: k, segs: [first ? 'Loads ' : 'Adds rows to ', { k }, ...from, dyn], where };
      }
      case 'UPDATE': {
        seenWrites.add(k);
        const cols = target.columns && target.columns.length ? target.columns : [];
        return { verb: 'update', target: k, segs: ['Updates ', cols.length ? shortText(cols.join(', '), 40) + ' in ' : '', { k }, ...(sources.length ? [' using ', ...joinKeys(sources, 3)] : []), dyn], where };
      }
      case 'DELETE': {
        seenWrites.add(k);
        const out = ops.find(e => e.via === 'OUTPUT … INTO');
        return { verb: 'delete', target: k, segs: [s.where ? 'Deletes rows from ' : 'Deletes every row from ', { k }, ...(out ? [', copying them into ', { k: out.key }] : []), dyn], where };
      }
      case 'MERGE': {
        seenWrites.add(k);
        const acts = (target.actions || []).map(a => a.toLowerCase());
        const out = ops.find(e => e.via === 'OUTPUT … INTO');
        return { verb: 'merge', target: k, segs: ['Merges ', ...joinKeys(sources, 2), ' into ', { k }, acts.length ? ` (${acts.join(' / ')})` : '', ...(out ? [', logging changes to ', { k: out.key }] : [])], where: s.mergeOn ? 'on ' + shortText(s.mergeOn, 60) : '' };
      }
      case 'TRUNCATE': seenWrites.add(k); return { verb: 'delete', target: k, segs: ['Empties ', { k }, ' (TRUNCATE)'] };
      case 'CREATE': {
        const o = objOf(k);
        if (o && o.kind === 'cursor') return { verb: 'cursor', target: k, segs: ['Opens a row-by-row loop (cursor ', { k }, ') over ', ...joinKeys(s.reads, 3)] };
        if (target.via === 'VIEW') return { verb: 'view', target: k, segs: ['Defines view ', { k }, ...(s.reads.length ? [' over ', ...joinKeys(s.reads, 4)] : [])] };
        if (o && isTempKey(k)) return { verb: 'tempcreate', target: k, segs: ['Creates ', { k }] };
        return { verb: 'create', target: k, segs: ['Creates table ', { k }] };
      }
      case 'DROP': return { verb: isTempKey(k) ? 'tempdrop' : 'drop', target: k, segs: ['Drops ', { k }] };
      case 'INDEX': return { verb: 'index', target: k, segs: ['Indexes ', { k }] };
      case 'ALTER': return { verb: 'alter', target: k, segs: ['Alters ', { k }] };
      case 'CALL': return { verb: 'call', target: k, segs: ['Calls ', { k }] };
    }
    return null;
  }

  function summarizeUnit(result, u) {
    const st = result.statements;
    const objOf = k => result.objects.find(o => o.key === k);
    const body = u.body.map(i => st[i]);
    const writesPerm = new Map();   // key -> { ops:Set, stmts:[] }
    const tempObjs = new Map();
    const readsPerm = new Set();
    const calls = new Map();
    const results = [];
    const dynamic = [];
    for (const s of body) {
      for (const e of s.ops) {
        const o = objOf(e.key);
        if (e.op === 'CALL') { if (!calls.has(e.key)) calls.set(e.key, s.index); continue; }
        if (isRoutineKey(e.key) || (o && ['proc', 'function', 'trigger', 'type', 'database'].includes(o.kind))) continue;
        if (isTempKey(e.key) || (o && TEMP_KINDS.has(o.kind))) { if (e.op !== 'CHECK') tempObjs.set(e.key, true); continue; }
        if (WRITE.has(e.op) || e.op === 'CREATE' || e.op === 'DROP' || e.op === 'ALTER') {
          if (!writesPerm.has(e.key)) writesPerm.set(e.key, { ops: new Set(), stmts: [] });
          const w = writesPerm.get(e.key);
          w.ops.add(e.op === 'MERGE' && e.actions ? 'MERGE' : e.op);
          if (!w.stmts.includes(s.index)) w.stmts.push(s.index);
        }
      }
      s.reads.forEach(k => {
        if (/^proc:/.test(k)) return;
        if (isTempKey(k)) { tempObjs.set(k, true); return; }
        if (!writesPerm.has(k)) readsPerm.add(k);
      });
      if (s.type === 'SELECT' && s.returnsRows && !s.ops.length && s.reads.length && !s.minor) results.push(s.index);
      if (s.dynamicUnknown || s.dynamicSql) dynamic.push(s.index);
    }
    [...readsPerm].forEach(k => { if (writesPerm.has(k)) readsPerm.delete(k); });

    // ---- headline ---------------------------------------------------------
    const kindWord = { procedure: 'Procedure', function: 'Function', trigger: 'Trigger', view: 'View', script: 'This script' }[u.kind] || u.kind;
    const head = [];
    if (u.kind === 'trigger' && u.trigger) {
      head.push('Runs after every ', (u.trigger.events || []).join(' / ') || 'change', ' on ', { k: u.trigger.on }, '. ');
    }
    if (u.kind === 'view') {
      head.push('A saved query over ', ...joinKeys([...readsPerm].concat([...tempObjs.keys()])), '. It doesn\'t change data.');
    } else {
      const clauses = [];
      const permW = [...writesPerm.keys()];
      if (permW.length) clauses.push(['changes ', plural(permW.length, 'permanent table'), ' (', ...joinKeys(permW, 5), ')']);
      else clauses.push(['doesn\'t change any permanent table']);
      if (readsPerm.size) clauses.push(['reads ', ...joinKeys([...readsPerm], 5)]);
      if (tempObjs.size) clauses.push(['works through ', plural(tempObjs.size, 'temporary object')]);
      if (calls.size) clauses.push(['calls ', ...joinKeys([...calls.keys()], 4)]);
      if (results.length) clauses.push(['returns ', plural(results.length, 'result set'), ' to the caller']);
      head.push(u.kind === 'script' ? 'This script ' : 'It ');
      clauses.forEach((c, i) => {
        if (i) head.push(i === clauses.length - 1 ? ' and ' : ', ');
        head.push(...c);
      });
      head.push('.');
    }

    // ---- steps ---------------------------------------------------------------
    const seenWrites = new Set();
    const raw = [];
    const tempDrops = [];
    const bodyAll = body.filter(s => s.type !== 'MARK');
    bodyAll.forEach((s, pos) => {
      if (s.minor && !s.ops.length) return;
      // "IF OBJECT_ID(...) IS NOT NULL DROP TABLE #x" before the create: housekeeping
      if (s.ops.length && s.ops.every(e => e.op === 'CHECK')) return;
      if (s.ops.some(e => e.op === 'DROP') && s.ops.every(e => (e.op === 'DROP' && isTempKey(e.key)))) {
        const later = bodyAll.slice(pos + 1).some(x => x.ops.some(e => s.ops.some(d => d.key === e.key) && e.op !== 'DROP' && e.op !== 'CHECK'));
        if (!later) s.ops.forEach(e => tempDrops.push({ k: e.key, s: s.index }));
        return;
      }
      if (['OPEN', 'FETCH', 'CLOSE', 'DEALLOCATE'].includes(s.type) && s.ops.every(e => /^(OPEN|FETCH|CLOSE|DEALLOC)$/.test(e.op))) return;
      const d = describe(result, s, seenWrites);
      if (!d) return;
      d.stmt = s.index;
      d.tags = tagsFor(s);
      d.tagKey = d.tags.map(t => t.text).join('|');
      raw.push(d);
    });
    // merge: "Creates #x" + "Loads #x from …" -> one step; same target + same tags -> one step
    const steps = [];
    for (const d of raw) {
      const prev = steps[steps.length - 1];
      // consecutive empty working tables (DECLARE @t TABLE …) -> "Sets up @a and @b"
      if (d.verb === 'tempcreate' && /^@/.test(d.target)) {
        if (prev && prev.verb === 'setup' && prev.tagKey === d.tagKey) {
          prev.keys.push(d.target);
          prev.stmts.push(d.stmt);
          prev.parts[0].segs = ['Sets up working tables ', ...joinKeys(prev.keys)];
          continue;
        }
        steps.push({ verb: 'setup', keys: [d.target], target: null, tags: d.tags, tagKey: d.tagKey, stmts: [d.stmt], parts: [{ segs: ['Sets up working table ', { k: d.target }], stmt: d.stmt }] });
        continue;
      }
      if (prev && d.target && prev.target === d.target && prev.tagKey === d.tagKey && d.verb !== 'cursor' && prev.verb !== 'call' && d.verb !== 'call') {
        if (prev.verb === 'tempcreate' && (d.verb === 'load' || d.verb === 'insert')) {
          prev.parts[0] = { segs: ['Creates and loads ', { k: d.target }, ...d.segs.slice(2)], stmt: d.stmt, where: d.where };
          prev.verb = 'load';
          prev.stmts.push(d.stmt);
          continue;
        }
        prev.parts.push({ segs: lowerFirst(d.segs), stmt: d.stmt, where: d.where });
        prev.stmts.push(d.stmt);
        continue;
      }
      steps.push({ verb: d.verb, target: d.target, tags: d.tags, tagKey: d.tagKey, stmts: [d.stmt], parts: [{ segs: d.segs, stmt: d.stmt, where: d.where }] });
    }
    if (tempDrops.length) {
      const ks = [...new Set(tempDrops.map(x => x.k))];
      steps.push({ verb: 'cleanup', tags: [], stmts: tempDrops.map(x => x.s), parts: [{ segs: ['Cleans up: drops ', ...joinKeys(ks)], stmt: tempDrops[0].s }] });
    }

    // ---- transaction / error handling -----------------------------------------
    const tran = describeTran(result, u, body, writesPerm);

    return {
      kind: u.kind,
      kindWord,
      key: u.key,
      name: u.name,
      header: u.header,
      line: u.line,
      params: u.params,
      trigger: u.trigger,
      headline: head,
      steps,
      tran,
      facts: {
        writes: [...writesPerm.entries()].map(([k, w]) => ({ k, ops: [...w.ops], stmts: w.stmts })),
        reads: [...readsPerm],
        temps: [...tempObjs.keys()],
        calls: [...calls.entries()].map(([k, s]) => ({ k, s })),
        results,
        dynamic,
      },
    };
  }

  function lowerFirst(segs) {
    const out = segs.slice();
    if (typeof out[0] === 'string') out[0] = 'then ' + out[0][0].toLowerCase() + out[0].slice(1);
    return out;
  }

  function describeTran(result, u, body, writesPerm) {
    const out = [];
    const begins = body.filter(s => s.tran === 'BEGIN');
    const commits = body.filter(s => s.tran === 'COMMIT');
    const catches = body.filter(s => s.ctx.some(c => c.kind === 'CATCH'));
    const permWriteStmts = body.filter(s => !s.ctx.some(c => c.kind === 'CATCH') && s.ops.some(e => WRITE.has(e.op) && !isTempKey(e.key) && !isRoutineKey(e.key)));
    const xact = body.some(s => s.type === 'SET' && /XACT_ABORT\s+ON/i.test(result.source.slice(s.startOff, s.endOff)));
    if (begins.length) {
      const b = begins[0];
      const c = commits.length ? commits[commits.length - 1] : null;
      const inside = permWriteStmts.filter(s => s.index > b.index && (!c || s.index < c.index));
      const keys = [...new Set(inside.flatMap(s => s.ops.filter(e => WRITE.has(e.op) && !isTempKey(e.key)).map(e => e.key)))];
      const segs = ['Lines ', { s: b.index, label: String(b.line) }, '–', c ? { s: c.index, label: String(c.line) } : '…', ' run in one transaction'];
      if (b.ctx.some(x => x.kind === 'TRY')) segs.push(' inside TRY');
      if (keys.length) segs.push(': ', plural(inside.length, 'write'), ' to ', ...joinKeys(keys, 5), ' succeed or fail together');
      segs.push('.');
      out.push(segs);
      const outside = permWriteStmts.filter(s => s.index < b.index || (c && s.index > c.index));
      if (outside.length) out.push([outside.length === 1 ? '1 write to a permanent table runs' : `${outside.length} writes to permanent tables run`, ' outside it (', ...outside.slice(0, 4).flatMap((s, i) => [i ? ', ' : '', { s: s.index, label: 'line ' + s.line }]), ').']);
    } else if (permWriteStmts.length > 1) {
      out.push(['No explicit transaction: each of the ', plural(permWriteStmts.length, 'write'), ' to permanent tables commits on its own.']);
    }
    if (catches.length) {
      const rb = catches.some(s => s.tran === 'ROLLBACK');
      const logs = [...new Set(catches.flatMap(s => s.ops.filter(e => e.op === 'INSERT').map(e => e.key)))];
      const rethrow = catches.some(s => s.category === 'error' || s.type === 'THROW' || s.type === 'RAISERROR');
      const bits = [];
      if (rb) bits.push(['rolls back']);
      if (logs.length) bits.push(['logs to ', ...joinKeys(logs, 3)]);
      bits.push([rethrow ? 're-throws the error to the caller' : 'does not re-throw (the caller sees success)']);
      const segs = ['On error it '];
      bits.forEach((b, i) => { if (i) segs.push(i === bits.length - 1 ? ' and ' : ', '); segs.push(...b); });
      segs.push('.');
      out.push(segs);
    } else if (begins.length) {
      out.push([xact ? 'No TRY/CATCH, but XACT_ABORT ON rolls the transaction back if a statement fails.' : 'No TRY/CATCH and XACT_ABORT is not ON: a failing statement may leave the transaction open.']);
    }
    return out;
  }

  function summarize(result) {
    return units(result).map(u => summarizeUnit(result, u));
  }

  /* ------------------------------------------------------------------ */
  /* review checks                                                       */
  /* ------------------------------------------------------------------ */

  const CATEGORIES = [
    { id: 'bug', label: 'Likely bugs' },
    { id: 'safety', label: 'Data safety & errors' },
    { id: 'perf', label: 'Performance' },
    { id: 'maint', label: 'Maintainability' },
    { id: 'lifecycle', label: 'Temp tables & cursors' },
    { id: 'note', label: 'Notes' },
  ];

  const RULES = {
    'eq-null': { cat: 'bug', title: '= NULL comparison', why: 'Comparing with = NULL or <> NULL is never true (the result is UNKNOWN). Use IS NULL / IS NOT NULL.' },
    'str-no-len': { cat: 'bug', title: 'String type without length', why: 'VARCHAR/NVARCHAR/CHAR without a length means 1 character in DECLARE, parameters and columns, and 30 in CAST/CONVERT. Longer values are silently cut off.' },
    'rowcount': { cat: 'bug', title: '@@ROWCOUNT read too late', why: '@@ROWCOUNT describes the statement that ran just before it. SET, PRINT, IF, BEGIN/COMMIT TRAN and assignments in between overwrite it. Capture it straight after the statement you care about.' },
    'identity': { cat: 'bug', title: '@@IDENTITY', why: '@@IDENTITY returns the last identity created in the session, including by triggers on the table. SCOPE_IDENTITY() or an OUTPUT clause returns the value from your own INSERT.' },
    'top-no-order': { cat: 'bug', title: 'TOP without ORDER BY', why: 'Without ORDER BY, which rows TOP returns is not defined and can change between runs or after an index change.' },
    'not-in-null': { cat: 'bug', title: 'NOT IN (subquery)', why: 'If the subquery returns even one NULL, NOT IN matches no rows at all. NOT EXISTS behaves as expected.' },
    'tran-no-catch': { cat: 'safety', title: 'Transaction without error handling', why: 'Without TRY/CATCH or SET XACT_ABORT ON, many errors don\'t stop the batch: the remaining statements run and the transaction can be left open, holding locks.' },
    'catch-swallow': { cat: 'safety', title: 'CATCH hides the error', why: 'The CATCH block doesn\'t THROW, RAISERROR or RETURN a failure code, so the caller (or SQL Agent job) thinks it succeeded.' },
    'rollback-unguarded': { cat: 'safety', title: 'Unguarded ROLLBACK', why: 'ROLLBACK when no transaction is open raises a new error that hides the original one. Wrap it in IF @@TRANCOUNT > 0 (or check XACT_STATE()).' },
    'no-tran': { cat: 'safety', title: 'Several writes, no transaction', why: 'If a later statement fails, the earlier writes stay committed and the tables are left half-updated.' },
    'outside-tran': { cat: 'safety', title: 'Write outside the transaction', why: 'This write is not covered by the procedure\'s transaction, so it isn\'t rolled back together with the others. Fine for logging; check it for real data.' },
    'nolock': { cat: 'safety', title: 'NOLOCK / READ UNCOMMITTED', why: 'Dirty reads can return rows that are later rolled back, and can skip or double-count rows while pages split. Consider READ COMMITTED SNAPSHOT instead.' },
    'injection': { cat: 'safety', title: 'SQL injection risk', why: 'A parameter is pasted into dynamic SQL text. Pass values as sp_executesql parameters; wrap object names in QUOTENAME().' },
    'non-sargable': { cat: 'perf', title: 'Function on a column in a filter', why: 'Wrapping a column in a function (YEAR(col) = …, ISNULL(col, …) = …) stops SQL Server from seeking an index on it, so it scans. Rewrite as a range on the bare column, e.g. col >= \'2024-01-01\' AND col < \'2025-01-01\'.' },
    'leading-wildcard': { cat: 'perf', title: "LIKE '%…'", why: 'A pattern that starts with a wildcard can\'t use an index seek; the whole index or table is scanned.' },
    'count-exists': { cat: 'perf', title: 'COUNT(*) to test existence', why: 'IF (SELECT COUNT(*) …) > 0 counts every matching row. IF EXISTS (SELECT 1 …) stops at the first one.' },
    'cursor-loop': { cat: 'perf', title: 'Row-by-row cursor', why: 'Each loop iteration runs its statements once per row. A single set-based INSERT/UPDATE/MERGE is usually far faster.' },
    'cursor-options': { cat: 'perf', title: 'Cursor without LOCAL FAST_FORWARD', why: 'A cursor declared without options is global, updatable and dynamic — the slowest kind. LOCAL FAST_FORWARD (or STATIC READ_ONLY) is usually what you want.' },
    'select-star-insert': { cat: 'maint', title: 'INSERT … SELECT *', why: 'Columns are matched by position. Adding, removing or reordering a column in either table silently puts data into the wrong columns or breaks the insert.' },
    'select-star': { cat: 'maint', title: 'SELECT *', why: 'Returns every column, including ones added later; callers that depend on column order or count can break.' },
    'nocount': { cat: 'maint', title: 'SET NOCOUNT ON missing', why: 'Without it every statement sends a "rows affected" message to the client, which adds network chatter and confuses some drivers (e.g. ADO, SSIS).' },
    'unused-param': { cat: 'maint', title: 'Unused parameter', why: 'The parameter is declared but never referenced in the body.' },
  };

  function check(result) {
    const findings = [];
    const st = result.statements;
    const add = (rule, s, message, extra) => {
      const r = RULES[rule];
      findings.push(Object.assign({ rule, cat: r.cat, level: extra && extra.level || 'warn', stmt: s ? s.index : null, line: s ? s.line : null, message, why: r.why }, extra || {}));
    };
    const us = units(result);
    const unitOf = new Map();
    us.forEach(u => { if (u.header != null) unitOf.set(u.header, u); u.body.forEach(i => unitOf.set(i, u)); });

    st.forEach((s, idx) => {
      if (s.type === 'MARK') return;
      const toks = stmtTokens(result, s);
      if (!toks.length) return;
      const mask = predicateMask(s, toks);
      const dp = depths(toks);
      const at = i => toks[i] || {};

      for (let i = 0; i < toks.length; i++) {
        const t = toks[i];
        // ---- = NULL ----------------------------------------------------------
        if (t.type === 'op' && (t.value === '=' || t.value === '<>' || t.value === '!=') && mask[i] &&
            (at(i + 1).u === 'NULL' || (at(i - 1).u === 'NULL' && at(i - 2).u !== 'IS'))) {
          add('eq-null', s, `"${t.value} NULL" is never true — use ${t.value === '=' ? 'IS NULL' : 'IS NOT NULL'}`);
        }
        // ---- string types without a length ----------------------------------
        if (t.type === 'word' && /^(N?VARCHAR|N?CHAR|VARBINARY|BINARY)$/.test(t.u) && at(i + 1).u !== '(') {
          const prev = at(i - 1);
          const inCast = prev.u === 'AS' && toks.slice(0, i).reverse().some((x, j, arr) => x.u === '(' && /^(TRY_)?CAST$/.test((arr[j + 1] || {}).u || ''));
          const inConvert = prev.u === '(' && /^(TRY_)?CONVERT$/.test(at(i - 2).u || '');
          if (prev.u !== '.' && at(i + 1).u !== '.') {
            add('str-no-len', s, `${t.value} without a length ${inCast || inConvert ? 'is cut to 30 characters' : 'holds only 1 character'}`);
          }
        }
        // ---- @@IDENTITY ------------------------------------------------------
        if (t.type === 'var' && t.u === '@@IDENTITY') add('identity', s, '@@IDENTITY can return an identity created by a trigger — use SCOPE_IDENTITY() or OUTPUT');
        // ---- NOLOCK ------------------------------------------------------------
        if (t.type === 'word' && (t.u === 'NOLOCK' || t.u === 'READUNCOMMITTED') && at(i - 1).u !== 'SET') {
          // find the table: walk back to "WITH (" and take the name before the alias
          let j = i - 1;
          while (j > 0 && at(j).u !== '(') j--;
          let k = j - 1;
          if (at(k).u === 'WITH') k--;
          const seq = [];
          for (let m = k; m >= 0; m--) {
            const x = at(m);
            if (x.type === 'word' && /^(FROM|JOIN|APPLY|UPDATE|INTO|USING|DELETE)$/.test(x.u)) break;
            if (x.type === 'word' || x.type === 'qident' || x.u === '.') seq.unshift(x); else break;
          }
          let nm = seq.length ? seq[0].value : '';
          for (let m = 1; m + 1 < seq.length && seq[m].u === '.'; m += 2) nm += '.' + seq[m + 1].value;
          add('nolock', s, `Reads ${nm ? nm + ' ' : ''}WITH (${t.value}) — dirty reads can miss, duplicate or include rolled-back rows`, { level: 'info' });
        }
        // ---- LIKE '%…' ----------------------------------------------------------
        if (t.type === 'word' && t.u === 'LIKE' && at(i + 1).type === 'string' && /^N?'%/.test(at(i + 1).value) && mask[i]) {
          add('leading-wildcard', s, `LIKE ${at(i + 1).value} starts with a wildcard, so no index seek is possible`, { level: 'info' });
        }
        // ---- NOT IN (SELECT …) ---------------------------------------------------
        if (t.u === 'NOT' && at(i + 1).u === 'IN' && at(i + 2).u === '(' && at(i + 3).u === 'SELECT' && mask[i]) {
          add('not-in-null', s, 'NOT IN (SELECT …) matches nothing if the subquery returns a NULL — NOT EXISTS is safer', { level: 'info' });
        }
        // ---- functions on columns in filters ------------------------------------
        if (t.type === 'word' && SARG_FUNCS.has(t.u) && at(i + 1).u === '(' && mask[i]) {
          const close = matchParen(toks, i + 1);
          const before = at(i - 1), after = at(close + 1);
          const compared = (before.type === 'op' && CMP.has(before.value)) || CMP_WORDS.has(before.u) ||
                           (after.type === 'op' && CMP.has(after.value)) || CMP_WORDS.has(after.u) || (after.u === 'IS' );
          if (compared && hasColumn(toks, i + 2, close, t.u)) {
            const text = toks.slice(i, close + 1).map(x => x.value).join('').replace(/,/g, ', ');
            add('non-sargable', s, `${text.length > 50 ? text.slice(0, 49) + '…' : text} in a filter prevents an index seek on that column`, { level: 'info' });
            i = close;
          }
        }
      }

      // ---- statement-level checks ----------------------------------------------
      // SELECT * at the top level
      for (let i = 0; i < toks.length; i++) {
        if (toks[i].u !== 'SELECT' || dp[i] !== 0) continue;
        let j = i + 1;
        while (['DISTINCT', 'ALL'].includes(at(j).u)) j++;
        let hasTop = false;
        if (at(j).u === 'TOP') {
          hasTop = true;
          j += at(j + 1).u === '(' ? (matchParen(toks, j + 1) - j + 1) : 2;
          if (at(j).u === 'PERCENT') j++;
          if (at(j).u === 'WITH' && at(j + 1).u === 'TIES') j += 2;
        }
        const star = at(j).value === '*' || (at(j + 1).u === '.' && at(j + 2).value === '*');
        if (star) {
          const isInsert = s.type === 'INSERT' || s.ops.some(e => e.op === 'INSERT' && e.via === 'SELECT');
          if (isInsert) add('select-star-insert', s, 'INSERT … SELECT * matches columns by position — list the columns');
          else if (s.ops.some(e => e.via === 'SELECT INTO')) { /* SELECT * INTO #copy is a common, harmless idiom */ }
          else if (s.returnsRows) add('select-star', s, 'SELECT * returns every column to the caller', { level: 'info' });
        }
        if (hasTop && !s.assigns) {
          const tail = toks.slice(j);
          const ordered = tail.some((x, k) => x.u === 'ORDER' && dp[j + k] === 0);
          if (!ordered && !/EXISTS/i.test(s.type)) add('top-no-order', s, 'TOP without ORDER BY returns arbitrary rows', { level: 'info' });
        }
        break;
      }
      // IF (SELECT COUNT(*) …) > 0
      if ((s.type === 'IF' || s.type === 'WHILE')) {
        for (let i = 0; i < toks.length - 4; i++) {
          if (toks[i].u === 'SELECT' && at(i + 1).u === 'COUNT' && at(i + 2).u === '(' && (at(i + 3).value === '*' || at(i + 3).type === 'number')) {
            const close = matchParen(toks, i - 1 >= 0 && at(i - 1).u === '(' ? i - 1 : i);
            const nxt = at(close + 1), num = at(close + 2);
            if (nxt.type === 'op' && /^(>|>=|=|<>|!=)$/.test(nxt.value) && /^[01]$/.test(num.value || '')) {
              add('count-exists', s, 'IF (SELECT COUNT(*) …) compared with 0/1 — IF EXISTS stops at the first row', { level: 'info' });
            }
          }
        }
      }
      // @@ROWCOUNT read after something that resets it
      if (toks.some(x => x.u === '@@ROWCOUNT')) {
        let p = idx - 1;
        while (p >= 0 && (st[p].type === 'MARK' || (st[p].type === 'DECLARE' && !/=/.test(result.source.slice(st[p].startOff, st[p].endOff)) && !st[p].ops.length))) p--;
        const prev = st[p];
        const ownIf = s.ctx.length && prev && s.ctx[s.ctx.length - 1].kind === 'IF' && prev.type === 'IF' && prev.line === s.ctx[s.ctx.length - 1].line;
        if (prev && !ownIf) {
          const resets = ['SET', 'PRINT', 'TRAN', 'COMMIT', 'ROLLBACK', 'CLOSE', 'DEALLOCATE', 'USE', 'IF', 'WHILE', 'RAISERROR'].includes(prev.type) ||
                         (prev.type === 'DECLARE' && prev.category !== 'cursor');
          if (resets) {
            const what = prev.type === 'IF' || prev.type === 'WHILE' ? 'statement inside the ' + prev.type : prev.type === 'TRAN' ? 'BEGIN TRAN' : prev.type;
            add('rowcount', s, `@@ROWCOUNT here describes the ${what} on line ${prev.line}, not the data change before it`);
          }
        }
      }
      // EXEC ( '…' + @param ) directly
      if (s.type === 'EXEC' || s.category === 'exec') {
        const u = unitOf.get(idx);
        const strParams = u ? new Map(u.params.filter(p => /CHAR|TEXT|SYSNAME/i.test(p.type || '')).map(p => [p.name.toUpperCase(), p.name])) : new Map();
        if (strParams.size && at(1).u === '(') {
          const close = matchParen(toks, 1);
          const v = concatVars(toks, 2, close).filter(x => strParams.has(x));
          if (v.length) add('injection', s, `Dynamic SQL is built by concatenating ${v.map(x => strParams.get(x)).join(', ')}`);
        }
      }
    });

    // ---- per-unit checks -----------------------------------------------------------
    for (const u of us) {
      const body = u.body.map(i => st[i]);
      const text = s => result.source.slice(s.startOff, s.endOff);
      if (u.kind === 'procedure' || u.kind === 'trigger') {
        if (!body.some(s => s.type === 'SET' && /NOCOUNT\s+ON/i.test(text(s))) && body.length > 1) {
          add('nocount', st[u.header], `${u.name} doesn't SET NOCOUNT ON`, { level: 'info' });
        }
      }
      // unused parameters
      if (u.params.length) {
        const used = new Set();
        body.forEach(s => stmtTokens(result, s).forEach(t => { if (t.type === 'var') used.add(t.u); }));
        // parameters can also be used in a function's RETURN expression in the header itself
        u.params.forEach(p => {
          if (!used.has(p.name.toUpperCase()) && u.kind !== 'trigger' && body.length) add('unused-param', st[u.header], `Parameter ${p.name} is never used`, { level: 'info' });
        });
      }
      // transactions
      const begins = body.filter(s => s.tran === 'BEGIN');
      const xact = body.some(s => s.type === 'SET' && /XACT_ABORT\s+ON/i.test(text(s)));
      begins.forEach(b => {
        if (!b.ctx.some(c => c.kind === 'TRY') && !xact) add('tran-no-catch', b, 'BEGIN TRAN with no TRY/CATCH and XACT_ABORT off — an error can leave the transaction open');
      });
      const permWrites = body.filter(s => !s.ctx.some(c => c.kind === 'CATCH') && s.ops.some(e => WRITE.has(e.op) && !isTempKey(e.key) && !isRoutineKey(e.key)));
      if (!begins.length && permWrites.length > 1 && u.kind !== 'trigger' && u.kind !== 'view') {
        const keys = [...new Set(permWrites.flatMap(s => s.ops.filter(e => WRITE.has(e.op) && !isTempKey(e.key)).map(e => e.key)))];
        if (keys.length > 1 || permWrites.length > 2) add('no-tran', permWrites[1], `${permWrites.length} writes to permanent tables without a transaction — a failure part-way leaves them half-updated`, { level: 'info' });
      }
      if (begins.length) {
        const b = begins[0];
        const commits = body.filter(s => s.tran === 'COMMIT');
        const c = commits.length ? commits[commits.length - 1] : null;
        permWrites.filter(s => s.index < b.index || (c && s.index > c.index)).forEach(s => {
          const k = s.ops.find(e => WRITE.has(e.op) && !isTempKey(e.key));
          add('outside-tran', s, `Write to ${(result.objects.find(o => o.key === k.key) || { name: k.key }).name} runs ${s.index < b.index ? 'before BEGIN TRAN' : 'after COMMIT'}`, { level: 'info', key: k.key });
        });
      }
      // CATCH blocks
      const catchLines = new Set();
      body.forEach(s => s.ctx.forEach(c => { if (c.kind === 'CATCH') catchLines.add(c.line); }));
      catchLines.forEach(line => {
        const inCatch = body.filter(s => s.ctx.some(c => c.kind === 'CATCH' && c.line === line));
        const rethrows = inCatch.some(s => s.category === 'error' || s.type === 'THROW' || s.type === 'RAISERROR' || (s.type === 'RETURN' && /RETURN\s+[^;\s]/i.test(text(s))));
        const mark = st.find(s => s.type === 'MARK' && s.line === line) || inCatch[0];
        if (!rethrows && mark) add('catch-swallow', mark, 'CATCH block doesn\'t re-throw or return an error — the caller sees success');
        inCatch.filter(s => s.tran === 'ROLLBACK').forEach(s => {
          const guarded = s.ctx.some(c => c.kind === 'IF' && /TRANCOUNT|XACT_STATE/i.test(c.text || ''));
          if (!guarded) add('rollback-unguarded', s, 'ROLLBACK in CATCH without IF @@TRANCOUNT > 0', { level: 'info' });
        });
      });
      // dynamic SQL built from string parameters
      const strParams = new Map(u.params.filter(p => /CHAR|TEXT|SYSNAME/i.test(p.type || '')).map(p => [p.name.toUpperCase(), p.name]));
      if (strParams.size) {
        const executed = new Set();
        body.forEach(s => {
          if (!(s.type === 'EXEC' || s.category === 'exec')) return;
          const toks = stmtTokens(result, s);
          toks.forEach((t, i) => {
            if (t.type !== 'var') return;
            const prev = toks[i - 1] || {};
            if (prev.u === '(' || /^SP_EXECUTESQL$/i.test(prev.u) || (prev.u === '=' && /^@STATEMENT$/i.test((toks[i - 2] || {}).u))) executed.add(t.u);
          });
        });
        body.forEach(s => {
          if (!['SET', 'DECLARE', 'SELECT'].includes(s.type)) return;
          const toks = stmtTokens(result, s);
          for (let i = 0; i < toks.length - 1; i++) {
            if (toks[i].type === 'var' && executed.has(toks[i].u) && toks[i + 1].type === 'op' && /^\+?=$/.test(toks[i + 1].value)) {
              let end = i + 2;
              let d = 0;
              while (end < toks.length && !(d === 0 && toks[end].u === ',')) { if (toks[end].u === '(') d++; if (toks[end].u === ')') d--; end++; }
              const v = concatVars(toks, i + 2, end, toks[i + 1].value === '+=').filter(x => strParams.has(x));
              if (v.length) add('injection', s, `${toks[i].value} is built by concatenating ${v.map(x => strParams.get(x)).join(', ')} and then executed`);
            }
          }
        });
      }
    }

    // cursors
    result.objects.filter(o => o.kind === 'cursor' && o.createdAt != null).forEach(o => {
      const decl = st[o.createdAt];
      const toks = stmtTokens(result, decl);
      const ci = toks.findIndex(t => t.u === 'CURSOR');
      const fi = toks.findIndex((t, i) => i > ci && t.u === 'FOR');
      const opts = ci >= 0 ? toks.slice(ci + 1, fi < 0 ? undefined : fi).map(t => t.u) : [];
      const fetchLoop = st.filter(s => s.index > decl.index && s.ctx.some(c => c.kind === 'WHILE' && /FETCH_STATUS/i.test(c.text || '')));
      const work = fetchLoop.filter(s => !(s.ops.length && s.ops.every(e => e.op === 'FETCH')) && s.type !== 'MARK');
      const calls = [...new Set(work.flatMap(s => s.ops.filter(e => e.op === 'CALL').map(e => (result.objects.find(x => x.key === e.key) || { name: e.key.replace(/^proc:/, '') }).name)))];
      add('cursor-loop', decl, `Cursor ${o.name} ${work.length ? `runs ${plural(work.length, 'statement')} once per row` : 'processes rows one at a time'}${calls.length ? ` (calls ${calls.join(', ')} each time)` : ''} — check whether one set-based statement can do it`, { level: 'info', key: o.key });
      if (!opts.some(x => ['LOCAL', 'FAST_FORWARD', 'STATIC', 'READ_ONLY', 'FORWARD_ONLY', 'KEYSET'].includes(x)) && !/^@/.test(o.name)) {
        add('cursor-options', decl, `Cursor ${o.name} is declared without LOCAL FAST_FORWARD`, { level: 'info', key: o.key });
      }
    });

    // de-duplicate (same rule + statement + message)
    const seen = new Set();
    return findings.filter(f => {
      const id = f.rule + '|' + f.stmt + '|' + f.message;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    }).sort((a, b) => (a.stmt ?? -1) - (b.stmt ?? -1));
  }

  /** Variables concatenated with + (outside QUOTENAME) in toks[a, b). */
  function concatVars(toks, a, b, isAppend) {
    const out = [];
    let hasPlus = !!isAppend;
    let quote = 0;
    let d = 0;
    const quoteDepth = [];
    for (let i = a; i < b; i++) {
      const t = toks[i];
      if (t.u === '(') { d++; if ((toks[i - 1] || {}).u === 'QUOTENAME' || /^(CAST|CONVERT|STR)$/.test((toks[i - 1] || {}).u)) { quote++; quoteDepth.push(d); } }
      if (t.u === ')') { if (quoteDepth[quoteDepth.length - 1] === d) { quote--; quoteDepth.pop(); } d--; }
      if (t.type === 'op' && t.value === '+') hasPlus = true;
      if (t.type === 'var' && !quote && !t.u.startsWith('@@')) out.push(t.u);
    }
    return hasPlus ? [...new Set(out)] : [];
  }

  /* ------------------------------------------------------------------ */
  /* categories for the analyzer's own insights                          */
  /* ------------------------------------------------------------------ */

  function categorize(ins) {
    const m = ins.message || '';
    if (/no WHERE clause/i.test(m)) return { cat: 'safety', rule: 'no-where', title: 'UPDATE/DELETE without WHERE', why: 'Every row in the table is changed. If that is intended (e.g. a single-row control table), a comment saying so helps reviewers; otherwise a WHERE clause is missing.' };
    if (/Dynamic SQL/i.test(m)) return { cat: 'note', rule: 'dynamic', title: 'Dynamic SQL', why: 'The SQL text is assembled at run time, so this tool (and SQL Server\'s dependency tracking) can\'t see which tables it touches.' };
    if (/memory-optimized/i.test(m)) return { cat: 'note', rule: 'memory', title: 'Memory-optimized', why: 'In-memory OLTP tables live in RAM. SCHEMA_ONLY durability means the data is lost on restart; table variables of a memory-optimized type avoid tempdb.' };
    if (/TRANSACTION|ROLLBACK/i.test(m)) return { cat: 'safety', rule: 'tran', title: 'Transactions', why: 'Every BEGIN TRAN needs a matching COMMIT on success and a ROLLBACK on failure, or locks stay held until the connection closes.' };
    if (/after it was dropped|created again/i.test(m)) return { cat: 'bug', rule: 'lifecycle-bug', title: 'Temp object lifecycle', why: 'Using a temp object after DROP, or creating it twice, fails at run time with "Invalid object name" or "There is already an object named …".' };
    if (/never DEALLOCATE|never CLOSE/i.test(m)) return { cat: 'lifecycle', rule: 'lifecycle', title: 'Temp tables & cursors', why: 'An open or allocated cursor keeps its resources (and with a GLOBAL cursor, its name) until the connection closes; a second run of the procedure then fails with "A cursor with the name … already exists".' };
    if (/Global temp table/i.test(m)) return { cat: 'lifecycle', rule: 'lifecycle', title: 'Temp tables & cursors', why: '##tables are shared by every session. Two runs at the same time collide, and the table lingers until the creating connection closes.' };
    return { cat: 'lifecycle', rule: 'lifecycle', title: 'Temp tables & cursors', why: '' };
  }

  return { summarize, check, categorize, units, RULES, CATEGORIES };
});
