/*
 * SQL Viewer — analyzer
 * Tokenizes a SQL script, splits it into statements (T-SQL aware: no semicolons
 * required, BEGIN/END blocks, IF/ELSE/WHILE, TRY/CATCH, procedures), and extracts
 * what each statement does to which object: CREATE / INSERT / UPDATE / DELETE /
 * MERGE / TRUNCATE / DROP / reads / proc calls / cursors / transactions.
 *
 * Runs in the browser (window.SqlAnalyzer) and in Node (module.exports).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SqlAnalyzer = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ------------------------------------------------------------------ */
  /* Tokenizer                                                           */
  /* ------------------------------------------------------------------ */

  const WORD_START = /[A-Za-z_#À-￿]/;
  const WORD_CHAR = /[\w$#@À-￿]/;
  const NUM_RE = /0[xX][0-9a-fA-F]*|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
  const MULTI_OPS = ['->>', '<>', '!=', '>=', '<=', '::', '||', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '=>', '->'];

  function tokenize(src) {
    const out = [];
    const n = src.length;
    let i = 0;
    let line = 1;

    function add(type, s, e) {
      const value = src.slice(s, e);
      const tok = { type, value, start: s, end: e, line, endLine: line, u: '' };
      for (let k = 0; k < value.length; k++) if (value.charCodeAt(k) === 10) line++;
      tok.endLine = line;
      if (type === 'word') tok.u = value.toUpperCase();
      else if (type === 'punct' || type === 'op') tok.u = value;
      out.push(tok);
    }
    function readQuoted(pos, q) {
      let j = pos + 1;
      while (j < n) {
        if (src[j] === q) {
          if (src[j + 1] === q) j += 2;
          else return j + 1;
        } else j++;
      }
      return n;
    }

    while (i < n) {
      const c = src[i];
      const c2 = src[i + 1];

      if (/\s/.test(c)) {
        let j = i + 1;
        while (j < n && /\s/.test(src[j])) j++;
        add('ws', i, j); i = j; continue;
      }
      if (c === '-' && c2 === '-') {
        let j = src.indexOf('\n', i);
        if (j < 0) j = n;
        add('comment', i, j); i = j; continue;
      }
      if (c === '/' && c2 === '*') {
        let depth = 1, j = i + 2;
        while (j < n && depth > 0) {
          if (src[j] === '/' && src[j + 1] === '*') { depth++; j += 2; }
          else if (src[j] === '*' && src[j + 1] === '/') { depth--; j += 2; }
          else j++;
        }
        add('comment', i, j); i = j; continue;
      }
      if (c === "'") { const j = readQuoted(i, "'"); add('string', i, j); i = j; continue; }
      if ('NnEeXxBb'.indexOf(c) >= 0 && c2 === "'") { const j = readQuoted(i + 1, "'"); add('string', i, j); i = j; continue; }
      if (c === '"' || c === '`') { const j = readQuoted(i, c); add('qident', i, j); i = j; continue; }
      if (c === '[') {
        let j = i + 1;
        while (j < n) {
          if (src[j] === ']') { if (src[j + 1] === ']') j += 2; else { j++; break; } }
          else if (src[j] === '\n') { j = i + 1; break; } // not an identifier: treat '[' as op
          else j++;
        }
        if (j === i + 1) { add('op', i, j); i = j; continue; }
        add('qident', i, j); i = j; continue;
      }
      if (c === '$') {
        const m = /^\$([A-Za-z_][\w]*)?\$/.exec(src.slice(i, i + 64));
        if (m) {
          const tag = m[0];
          const end = src.indexOf(tag, i + tag.length);
          const j = end < 0 ? n : end + tag.length;
          add('string', i, j); i = j; continue;
        }
      }
      if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(c2 || ''))) {
        NUM_RE.lastIndex = i;
        const m = NUM_RE.exec(src);
        const j = m && m.index === i ? i + m[0].length : i + 1;
        add('number', i, j); i = j; continue;
      }
      if (c === '@') {
        let j = i + 1;
        if (src[j] === '@') j++;
        while (j < n && WORD_CHAR.test(src[j])) j++;
        add('var', i, j); i = j; continue;
      }
      if (WORD_START.test(c)) {
        let j = i + 1;
        while (j < n && WORD_CHAR.test(src[j])) j++;
        add('word', i, j); i = j; continue;
      }
      if (c === '(' || c === ')' || c === ',' || c === ';' || c === '.') { add('punct', i, i + 1); i++; continue; }
      let matched = false;
      for (const op of MULTI_OPS) {
        if (src.startsWith(op, i)) { add('op', i, i + op.length); i += op.length; matched = true; break; }
      }
      if (!matched) { add('op', i, i + 1); i++; }
    }
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* Shared helpers                                                      */
  /* ------------------------------------------------------------------ */

  function unquote(tok) {
    const v = tok.value;
    if (tok.type === 'qident') {
      const q = v[0];
      const close = q === '[' ? ']' : q;
      let inner = v.slice(1, v.endsWith(close) && v.length > 1 ? -1 : undefined);
      return inner.split(close + close).join(close);
    }
    return v;
  }

  function isNamePart(tok) {
    return !!tok && (tok.type === 'word' || tok.type === 'qident' || tok.type === 'var');
  }

  /** Reads a possibly multi-part name (db.schema.table, tempdb..#t, [a].[b]). */
  function readName(toks, j) {
    if (!isNamePart(toks[j])) return null;
    const start = j;
    const parts = [unquote(toks[j])];
    j++;
    while (j < toks.length && toks[j].u === '.') {
      j++;
      if (j < toks.length && toks[j].u === '.') { parts.push(''); continue; }
      if (j < toks.length && isNamePart(toks[j])) { parts.push(unquote(toks[j])); j++; }
      else { parts.push(''); break; }
    }
    return { parts, start, end: j, display: displayOf(parts), isVar: toks[start].type === 'var' };
  }

  function displayOf(parts) {
    const ps = parts.filter(p => p !== '');
    const hash = ps.find(p => p[0] === '#');
    return hash || ps.join('.');
  }

  function keyOf(parts) {
    const ps = parts.filter(p => p !== '');
    if (!ps.length) return '';
    const hash = ps.find(p => p[0] === '#');
    if (hash) return hash.toLowerCase();
    let lp = ps.map(p => p.toLowerCase());
    if (lp.length === 2 && lp[0] === 'dbo') lp = [lp[1]];
    return lp.join('.');
  }

  function kindFromName(name) {
    if (name.startsWith('##')) return 'global';
    if (name.startsWith('#')) return 'temp';
    if (name.startsWith('@')) return 'tablevar';
    return 'table';
  }

  function skipParens(toks, j) {
    // toks[j] must be '('; returns index just after the matching ')'
    let depth = 0;
    for (let k = j; k < toks.length; k++) {
      if (toks[k].u === '(') depth++;
      else if (toks[k].u === ')') { depth--; if (depth === 0) return k + 1; }
    }
    return toks.length;
  }

  function depths(toks) {
    const d = new Array(toks.length);
    let x = 0;
    for (let k = 0; k < toks.length; k++) {
      const u = toks[k].u;
      if (u === ')') x = Math.max(0, x - 1);
      d[k] = x;
      if (u === '(') x++;
    }
    return d;
  }

  function isCteAt(toks, i) {
    let j = i + 1;
    if (toks[j] && toks[j].u === 'RECURSIVE') j++;
    if (!toks[j] || !(toks[j].type === 'word' || toks[j].type === 'qident')) return false;
    j++;
    if (toks[j] && toks[j].u === '(') j = skipParens(toks, j);
    return !!(toks[j] && toks[j].u === 'AS' && toks[j + 1] && toks[j + 1].u === '(');
  }

  const CREATE_MODS = new Set(['GLOBAL', 'LOCAL', 'TEMP', 'TEMPORARY', 'VOLATILE', 'UNLOGGED', 'TRANSIENT', 'MULTISET',
    'SET', 'UNIQUE', 'CLUSTERED', 'NONCLUSTERED', 'COLUMNSTORE', 'MATERIALIZED', 'PRIVATE', 'EXTERNAL', 'SECURE',
    'RECURSIVE', 'FULLTEXT', 'SPATIAL', 'XML', 'PRIMARY', 'HASH']);
  const OBJ_ALIAS = { PROC: 'PROCEDURE' };
  const ROUTINES = new Set(['PROCEDURE', 'FUNCTION', 'TRIGGER']);

  function peekCreate(toks, i) {
    let j = i + 1;
    const mods = [];
    if (toks[j] && toks[j].u === 'OR') j += 2; // OR ALTER / OR REPLACE
    while (toks[j] && CREATE_MODS.has(toks[j].u)) { mods.push(toks[j].u); j++; }
    const rawObj = toks[j] ? toks[j].u : '';
    const obj = OBJ_ALIAS[rawObj] || rawObj;
    j++;
    if (toks[j] && toks[j].u === 'IF') {
      j++;
      if (toks[j] && toks[j].u === 'NOT') j++;
      if (toks[j] && toks[j].u === 'EXISTS') j++;
    }
    const nm = readName(toks, j);
    return { mods, obj, nameIdx: j, name: nm };
  }

  /* ------------------------------------------------------------------ */
  /* Statement splitter                                                  */
  /* ------------------------------------------------------------------ */

  const STARTERS = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'CREATE', 'ALTER', 'DROP', 'TRUNCATE',
    'DECLARE', 'SET', 'EXEC', 'EXECUTE', 'CALL', 'WITH', 'IF', 'WHILE', 'RETURN', 'PRINT', 'RAISERROR', 'THROW',
    'COMMIT', 'ROLLBACK', 'SAVE', 'USE', 'OPEN', 'CLOSE', 'FETCH', 'DEALLOCATE', 'BREAK', 'CONTINUE', 'WAITFOR',
    'GOTO', 'GRANT', 'REVOKE', 'DENY']);
  const NORMAL_TYPE = { EXECUTE: 'EXEC', CALL: 'EXEC' };
  const IF_EXISTS_PREV = new Set(['TABLE', 'VIEW', 'PROC', 'PROCEDURE', 'FUNCTION', 'TYPE', 'INDEX', 'DATABASE',
    'SCHEMA', 'COLUMN', 'CONSTRAINT', 'TRIGGER', 'SEQUENCE', 'SYNONYM', 'STATISTICS', 'USER', 'ROLE', 'LOGIN']);

  function condText(t, s) {
    const parts = [];
    for (let k = s.start + 1; k <= s.end && parts.length < 40; k++) parts.push(t[k].value);
    let txt = parts.join(' ').replace(/\s*([(),.])\s*/g, '$1 ').replace(/\(\s/g, '(').replace(/\s\)/g, ')')
      .replace(/\s+/g, ' ').replace(/\s\./g, '.').replace(/\.\s/g, '.').trim();
    if (txt.length > 70) txt = txt.slice(0, 67) + '…';
    return txt;
  }

  function split(t) {
    const stmts = [];
    let cur = null;
    let pd = 0;
    let blocks = [];   // { labels: [ctx], routine?: true }
    let pending = [];  // context labels waiting to apply to the next statement/block
    let lastIf = [];   // inherited context of the last IF at each block level (for ELSE)

    const blockLabels = () => { const a = []; for (const b of blocks) a.push(...b.labels); return a; };

    function begin(i, type) {
      const ctx = blockLabels().concat(pending);
      cur = { type, start: i, end: i, main: i, ctx, flags: {}, caseDepth: 0 };
      if (type === 'IF' || type === 'WHILE') cur.inherited = pending.slice();
      pending = [];
      stmts.push(cur);
      return cur;
    }
    function finish() {
      if (!cur) return;
      const s = cur;
      cur = null;
      if (s.type === 'IF' || s.type === 'WHILE') {
        const label = { kind: s.type, line: t[s.start].line, text: condText(t, s) };
        if (s.type === 'IF') lastIf[blocks.length] = s.inherited;
        pending = s.inherited.concat([label]);
      }
    }
    function marker(i, endI, label, ctx) {
      stmts.push({ type: 'MARK', mark: label, start: i, end: endI, main: i, ctx, flags: {} });
    }
    function isGo(i) {
      const prev = t[i - 1], next = t[i + 1], line = t[i].line;
      if (prev && prev.endLine >= line) return false;
      if (!next || next.line > line) return true;
      return next.type === 'number' && (!t[i + 2] || t[i + 2].line > line);
    }
    function continues(c, i, u) {
      const p = t[i - 1] ? t[i - 1].u : '';
      if (p === 'FOR') return true; // cursor FOR SELECT, FOR UPDATE
      if (p === 'OR' && u === 'ALTER') return true; // CREATE OR ALTER …
      if (u === 'IF' && IF_EXISTS_PREV.has(p) && t[i + 1] && (t[i + 1].u === 'EXISTS' || t[i + 1].u === 'NOT')) return true;
      if (p === 'ON' && (u === 'DELETE' || u === 'UPDATE')) return true;
      if ((p === 'KEY' || p === 'DO') && u === 'UPDATE') return true;
      if (u === 'SET' && p === 'UPDATE') return true;
      if ((u === 'SELECT' || u === 'WITH') && ['UNION', 'ALL', 'EXCEPT', 'INTERSECT', 'MINUS', 'DISTINCT'].includes(p)) return true;
      switch (c.type) {
        case 'WITH':
          if (!c.flags.main && ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE'].includes(u)) {
            c.type = u; c.main = i; c.flags = { main: true, cte: true };
            return true;
          }
          return false;
        case 'INSERT':
          if (!c.flags.src && ['SELECT', 'EXEC', 'EXECUTE', 'WITH', 'CALL'].includes(u)) { c.flags.src = true; return true; }
          return false;
        case 'UPDATE':
          if (u === 'SET' && !c.flags.set) { c.flags.set = true; return true; }
          return false;
        case 'MERGE':
          return p === 'THEN' && (u === 'INSERT' || u === 'UPDATE' || u === 'DELETE');
        case 'CREATE':
          return p === 'AS' && (u === 'SELECT' || u === 'WITH');
        case 'ALTER':
          if (p === 'AS' && (u === 'SELECT' || u === 'WITH')) return true;
          return u === 'DROP' || u === 'ALTER' || u === 'SET';
        case 'GRANT': case 'REVOKE': case 'DENY':
          return p === 'GRANT' || p === 'REVOKE' || p === 'DENY' || p === ',';
        default:
          return false;
      }
    }

    for (let i = 0; i < t.length; i++) {
      const tk = t[i];
      const u = tk.u;

      if (tk.type === 'punct') {
        if (u === ';') { if (cur) { cur.end = i; finish(); } pd = 0; continue; }
        if (!cur) begin(i, 'OTHER');
        if (u === '(') pd++;
        else if (u === ')' && pd > 0) pd--;
        cur.end = i;
        continue;
      }
      if (pd > 0 || tk.type !== 'word') {
        if (!cur) begin(i, 'OTHER');
        cur.end = i;
        continue;
      }

      // ---- a word at parenthesis depth 0 ----
      if (u === 'GO' && isGo(i)) {
        finish(); blocks = []; pending = []; lastIf = [];
        if (t[i + 1] && t[i + 1].type === 'number' && t[i + 1].line === tk.line) i++;
        continue;
      }
      if (cur && cur.caseDepth > 0) {
        if (u === 'END') cur.caseDepth--;
        else if (u === 'CASE') cur.caseDepth++;
        cur.end = i;
        continue;
      }
      if (u === 'CASE') { if (!cur) begin(i, 'OTHER'); cur.caseDepth++; cur.end = i; continue; }

      if (cur && cur.routineHeader) {
        const p = t[i - 1] ? t[i - 1].u : '';
        if ((u === 'AS' || u === 'IS') && p !== 'EXECUTE' && p !== 'EXEC') {
          cur.end = i;
          const name = cur.routineName;
          const kind = cur.routineKind;
          const line = t[cur.start].line;
          finish();
          const bodyIsString = t[i + 1] && t[i + 1].type === 'string';
          blocks = bodyIsString ? [] : [{ labels: [{ kind: 'ROUTINE', routineKind: kind, text: name, line }], routine: true }];
          pending = []; lastIf = [];
          continue;
        }
        cur.end = i;
        continue;
      }

      if (u === 'WITH' && !isCteAt(t, i)) { if (!cur) begin(i, 'OTHER'); cur.end = i; continue; }

      if (u === 'END') {
        finish();
        const nx = t[i + 1] ? t[i + 1].u : '';
        if (nx === 'TRY' || nx === 'CATCH') i++;
        else if ((nx === 'IF' || nx === 'LOOP' || nx === 'WHILE') && t[i + 2] && t[i + 2].u === ';') i++;
        if (blocks.length && !blocks[blocks.length - 1].routine) blocks.pop();
        pending = [];
        continue;
      }
      if (u === 'BEGIN') {
        const nx = t[i + 1] ? t[i + 1].u : ';';
        if (cur && cur.caseDepth === 0) finish();
        if (['TRAN', 'TRANSACTION', 'DISTRIBUTED', 'WORK', ';'].includes(nx)) { begin(i, 'TRAN'); continue; }
        if (nx === 'TRY' || nx === 'CATCH' || nx === 'ATOMIC') {
          const label = { kind: nx, line: tk.line };
          marker(i, i + 1, 'BEGIN ' + nx, blockLabels().concat(pending));
          blocks.push({ labels: pending.concat([label]) });
          pending = [];
          i++;
          continue;
        }
        blocks.push({ labels: pending });
        pending = [];
        continue;
      }
      if (u === 'ELSE') {
        finish();
        const inh = lastIf[blocks.length] || [];
        marker(i, i, 'ELSE', blockLabels().concat(inh));
        pending = inh.concat([{ kind: 'ELSE', line: tk.line }]);
        continue;
      }
      if (!cur && t[i + 1] && t[i + 1].u === ':' && !STARTERS.has(u)) { i++; continue; } // label:

      if (STARTERS.has(u)) {
        if (cur && continues(cur, i, u)) { cur.end = i; continue; }
        finish();
        const s = begin(i, NORMAL_TYPE[u] || u);
        if (u === 'CREATE' || u === 'ALTER') {
          const info = peekCreate(t, i);
          if (ROUTINES.has(info.obj)) {
            s.routineHeader = true;
            s.routineKind = info.obj;
            s.routineName = info.name ? info.name.display : '?';
            blocks = []; pending = []; lastIf = [];
            s.ctx = [];
          }
        }
        continue;
      }

      if (!cur) begin(i, 'OTHER');
      cur.end = i;
      if (cur.type === 'INSERT' && (u === 'VALUES' || u === 'DEFAULT')) cur.flags.src = true;
    }
    finish();
    return stmts;
  }

  /* ------------------------------------------------------------------ */
  /* Statement analysis                                                  */
  /* ------------------------------------------------------------------ */

  const ALIAS_STOP = new Set(['WHERE', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'OUTER', 'CROSS', 'ON', 'GROUP',
    'ORDER', 'HAVING', 'UNION', 'EXCEPT', 'INTERSECT', 'MINUS', 'WITH', 'OPTION', 'SET', 'OUTPUT', 'WHEN', 'THEN',
    'INTO', 'VALUES', 'SELECT', 'FROM', 'AND', 'OR', 'NOT', 'PIVOT', 'UNPIVOT', 'APPLY', 'FOR', 'LIMIT', 'OFFSET',
    'FETCH', 'WINDOW', 'RETURNING', 'USING', 'NATURAL', 'LATERAL', 'QUALIFY', 'TABLESAMPLE', 'ELSE', 'END', 'BEGIN',
    'GO', 'IS', 'IN', 'AS', 'HASH', 'LOOP', 'MERGE', 'REMOTE', 'STRAIGHT_JOIN', 'CONNECT', 'START', 'PARTITION',
    'BY', 'DO', 'RETURN', 'DEFAULT', 'COLLATE', 'FOR', 'WHILE', 'IF']);
  for (const s of STARTERS) ALIAS_STOP.add(s);

  const BUILTIN_TVF = new Set(['OPENJSON', 'OPENROWSET', 'OPENQUERY', 'OPENDATASOURCE', 'OPENXML', 'STRING_SPLIT',
    'GENERATE_SERIES', 'UNNEST', 'CHANGETABLE', 'CONTAINSTABLE', 'FREETEXTTABLE', 'JSON_TABLE', 'TABLE', 'LATERAL',
    'FLATTEN', 'GENERATE_SUBSCRIPTS', 'JSON_EACH', 'JSON_ARRAY_ELEMENTS', 'JSONB_ARRAY_ELEMENTS', 'JSONB_EACH',
    'REGEXP_SPLIT_TO_TABLE', 'XMLTABLE', 'NODES', 'PREDICT', 'VALUES']);

  const SOURCE_KW = new Set(['FROM', 'JOIN', 'APPLY', 'USING']);
  const WHERE_END = new Set(['GROUP', 'ORDER', 'HAVING', 'OPTION', 'UNION', 'EXCEPT', 'INTERSECT', 'MINUS', 'FOR', ';',
    'WINDOW', 'LIMIT', 'OFFSET', 'QUALIFY', 'RETURNING', 'ON']);
  const WRITE_OPS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE']);

  /** Collect CTE definitions: name + token range of their body. */
  function collectCtes(toks) {
    const out = [];
    for (let i = 0; i < toks.length; i++) {
      if (toks[i].u !== 'WITH' || !isCteAt(toks, i)) continue;
      let j = i + 1;
      if (toks[j] && toks[j].u === 'RECURSIVE') j++;
      while (j < toks.length) {
        if (!isNamePart(toks[j])) break;
        const name = unquote(toks[j]);
        j++;
        if (toks[j] && toks[j].u === '(') j = skipParens(toks, j);
        if (!toks[j] || toks[j].u !== 'AS') break;
        j++;
        if (toks[j] && toks[j].u === 'NOT') j++;            // AS NOT MATERIALIZED
        if (toks[j] && toks[j].u === 'MATERIALIZED') j++;
        if (!toks[j] || toks[j].u !== '(') break;
        const open = j;
        j = skipParens(toks, j);
        out.push({ name, lower: name.toLowerCase(), open, close: j - 1 });
        if (toks[j] && toks[j].u === ',') { j++; continue; }
        break;
      }
    }
    return out;
  }

  /** Find every table reference after FROM / JOIN / APPLY / USING. */
  function scanRefs(toks, exclude) {
    const refs = [];
    const aliases = Object.create(null);
    const stack = []; // per open paren: is it a subquery?
    const inScope = () => stack.length === 0 || stack[stack.length - 1];

    function parseRef(k, viaKw) {
      let j = k;
      if (!toks[j]) return j;
      if (toks[j].u === '(') return j; // derived table: inner FROMs are scanned anyway
      if (toks[j].u === 'ONLY' || toks[j].u === 'LATERAL') j++;
      const nm = readName(toks, j);
      if (!nm) return j;
      j = nm.end;
      let isFunc = false;
      if (toks[j] && toks[j].u === '(') { isFunc = true; j = skipParens(toks, j); }
      if (toks[j] && toks[j].u === 'WITH' && toks[j + 1] && toks[j + 1].u === '(') j = skipParens(toks, j + 1);
      if (toks[j] && toks[j].u === 'AS') j++;
      let alias = null;
      if (toks[j] && (toks[j].type === 'word' || toks[j].type === 'qident') && !(toks[j].type === 'word' && ALIAS_STOP.has(toks[j].u))) {
        alias = unquote(toks[j]);
        j++;
        if (toks[j] && toks[j].u === '(' && isFunc) j = skipParens(toks, j); // AS t(col, col)
      }
      if (toks[j] && toks[j].u === 'WITH' && toks[j + 1] && toks[j + 1].u === '(') j = skipParens(toks, j + 1);
      const ref = { parts: nm.parts, display: nm.display, isFunc, isVar: nm.isVar, alias, idx: nm.start, via: viaKw };
      refs.push(ref);
      if (alias) aliases[alias.toLowerCase()] = ref;
      return j;
    }

    for (let k = 0; k < toks.length; k++) {
      const u = toks[k].u;
      if (u === '(') {
        const nx = toks[k + 1] ? toks[k + 1].u : '';
        stack.push(nx === 'SELECT' || nx === 'WITH' || nx === 'VALUES' || nx === '(');
        continue;
      }
      if (u === ')') { stack.pop(); continue; }
      if (!SOURCE_KW.has(u) || !inScope() || (exclude && exclude.has(k))) continue;
      if (u === 'FROM' && toks[k - 1] && toks[k - 1].u === 'DISTINCT') continue; // IS DISTINCT FROM
      let j = parseRef(k + 1, u);
      if (u === 'FROM') {
        while (toks[j] && toks[j].u === ',') j = parseRef(j + 1, u);
      }
    }
    return { refs, aliases };
  }

  function columnDefs(toks, open) {
    // toks[open] === '(' : return first identifier of every top-level item
    const cols = [];
    const close = skipParens(toks, open) - 1;
    let k = open + 1;
    let itemStart = true;
    let depth = 0;
    const SKIP = new Set(['CONSTRAINT', 'PRIMARY', 'INDEX', 'UNIQUE', 'FOREIGN', 'CHECK', 'PERIOD', 'KEY']);
    for (; k < close; k++) {
      const tk = toks[k];
      if (tk.u === '(') depth++;
      else if (tk.u === ')') depth--;
      else if (depth === 0 && tk.u === ',') { itemStart = true; continue; }
      if (itemStart && depth === 0) {
        itemStart = false;
        if ((tk.type === 'word' && !SKIP.has(tk.u)) || tk.type === 'qident') cols.push(unquote(tk));
      }
    }
    return cols;
  }

  function nameList(toks, open) {
    const out = [];
    const close = skipParens(toks, open) - 1;
    for (let k = open + 1; k < close; k++) {
      if (isNamePart(toks[k]) && (k === open + 1 || toks[k - 1].u === ',')) {
        const nm = readName(toks, k);
        if (nm) out.push(nm.parts[nm.parts.length - 1]);
      }
    }
    return out;
  }

  function literalValue(tok) {
    let v = tok.value;
    if (/^[NnEeXxBb]'/.test(v)) v = v.slice(1);
    if (v[0] === "'") return v.slice(1, v.length > 1 && v.endsWith("'") ? -1 : undefined).replace(/''/g, "'");
    if (v[0] === '$') {
      const m = /^\$[^$]*\$/.exec(v);
      return m ? v.slice(m[0].length, v.length - m[0].length) : v;
    }
    return null;
  }

  /** Re-assemble tokens a..b-1 into readable, single-line SQL. */
  function exprText(toks, a, b, max) {
    let out = '';
    let prev = null;
    for (let k = a; k < b && k < toks.length; k++) {
      const v = toks[k].value;
      const tight = !prev || prev.u === '(' || prev.u === '.' || v === ')' || v === ',' || v === '.' || v === ';' ||
        (v === '(' && prev && (prev.type === 'word' || prev.type === 'qident') && !/^(AND|OR|NOT|IN|EXISTS|ON|WHERE|WHEN|THEN|ELSE|AS)$/.test(prev.u));
      const unary = prev && prev.value === '-' && (k - 2 < a || ['(', ','].includes(toks[k - 2].u) || toks[k - 2].type === 'op');
      out += (tight || unary ? '' : ' ') + v;
      prev = toks[k];
      if (max && out.length > max) return out.slice(0, max - 1) + '…';
    }
    return out.trim();
  }

  function snippet(toks, a, b, max) {
    const parts = [];
    for (let k = a; k < b && k < toks.length && parts.length < (max || 12); k++) parts.push(toks[k].value);
    return parts.join(' ').replace(/\s+([,.)])/g, '$1').replace(/([.(])\s+/g, '$1');
  }

  /* ------------------------------------------------------------------ */
  /* Main entry                                                          */
  /* ------------------------------------------------------------------ */

  function analyze(srcIn) {
    const src = String(srcIn || '').replace(/\r\n?/g, '\n');
    const tokens = tokenize(src);
    const sig = tokens.filter(x => x.type !== 'ws' && x.type !== 'comment');
    const objects = new Map();
    const tableTypes = new Map();   // type key -> { memory }
    const varStrings = new Map();   // @var -> string literal value (for dynamic SQL)
    const raw = split(sig);

    function objByKey(key, name, kind) {
      let o = objects.get(key);
      if (!o) {
        o = { key, name, kind, memory: false, durability: null, columns: [], events: [], notes: [] };
        objects.set(key, o);
      } else {
        if (name && name.length > o.name.length && !/^tempdb\./i.test(name)) o.name = name;
        if (kind && kind !== o.kind && (o.kind === 'table' || (o.kind === 'tablevar' && kind === 'tvp'))) o.kind = kind;
      }
      return o;
    }
    function tableObj(parts, kindHint) {
      const key = keyOf(parts);
      if (!key) return null;
      const byName = kindFromName(key);
      return objByKey(key, displayOf(parts), byName !== 'table' ? (kindHint === 'tvp' ? 'tvp' : byName) : (kindHint || 'table'));
    }
    function routineObj(parts, kind) {
      const key = keyOf(parts);
      return key ? objByKey('proc:' + key, displayOf(parts), kind) : null;
    }
    function cursorObj(name) {
      return objByKey('cursor:' + name.toLowerCase(), name, 'cursor');
    }

    function concatLiteral(toks, a, b) {
      let out = '';
      let expectVal = true;
      for (let k = a; k < b; k++) {
        const x = toks[k];
        if (expectVal) {
          if (x.type === 'string') out += literalValue(x);
          else if (x.type === 'var' && varStrings.has(x.value.toLowerCase())) out += varStrings.get(x.value.toLowerCase());
          else return null;
          expectVal = false;
        } else if (x.u === '+' || x.u === '||') expectVal = true;
        else return null;
      }
      return expectVal ? null : out;
    }

    function analyzeRaw(r, T, level) {
      const toks = T.slice(r.start, r.end + 1);
      const d = depths(toks);
      const m = Math.max(0, r.main - r.start);
      const U = k => (toks[k] ? toks[k].u : '');
      const s = {
        type: r.type, category: 'misc', ops: [], reads: [], ctes: [], notes: [], warnings: [],
        ctx: r.ctx || [], minor: false, title: '', mark: r.mark || null,
      };
      const op = (o, kind, extra) => {
        if (!o) return null;
        const e = Object.assign({ op: kind, key: o.key }, extra || {});
        s.ops.push(e);
        return e;
      };
      const findTop = (from, pred) => {
        for (let k = from; k < toks.length; k++) if (d[k] === 0 && pred(toks[k], k)) return k;
        return -1;
      };
      const hasTop = (word, from) => findTop(from || 0, x => x.u === word) >= 0;
      const skipTop = j => {
        if (U(j) === 'TOP') {
          j++;
          if (U(j) === '(') j = skipParens(toks, j); else j++;
          if (U(j) === 'PERCENT') j++;
          if (U(j) === 'WITH' && U(j + 1) === 'TIES') j += 2;
        }
        return j;
      };

      const cteDefs = collectCtes(toks);
      s.ctes = cteDefs.map(c => c.name);
      const cteByName = Object.create(null);
      cteDefs.forEach(c => { cteByName[c.lower] = c; });

      const exclude = new Set();
      let scan = { refs: [], aliases: Object.create(null) };
      let doScan = r.type !== 'MARK' && r.type !== 'FETCH';
      if (r.type === 'DELETE') {
        const j = skipTop(m + 1);
        if (U(j) === 'FROM') exclude.add(j);
      }
      if (doScan) scan = scanRefs(toks, exclude);

      // Resolve a ref/name to an object; CTEs resolve to the first real table inside them.
      const cteUnderlying = (cte, seen) => {
        for (const ref of scan.refs) {
          if (ref.idx > cte.open && ref.idx < cte.close && !ref.isFunc) {
            const lower = ref.parts.length === 1 ? ref.parts[0].toLowerCase() : null;
            if (lower && cteByName[lower]) {
              if (seen.has(lower)) continue;
              seen.add(lower);
              const inner = cteUnderlying(cteByName[lower], seen);
              if (inner) return inner;
              continue;
            }
            return tableObj(ref.parts);
          }
        }
        return null;
      };
      const resolveTarget = (nm, allowAlias) => {
        if (!nm) return null;
        if (nm.parts.length === 1 && !nm.isVar) {
          const lower = nm.parts[0].toLowerCase();
          if (cteByName[lower]) {
            const o = cteUnderlying(cteByName[lower], new Set([lower]));
            if (o) { s.notes.push(`Targets CTE “${nm.parts[0]}”, which resolves to ${o.name}`); return o; }
            return null;
          }
          if (allowAlias && scan.aliases[lower]) {
            const ref = scan.aliases[lower];
            if (ref.parts.length === 1 && cteByName[ref.parts[0].toLowerCase()]) return resolveTarget({ parts: ref.parts, isVar: false }, false);
            return tableObj(ref.parts);
          }
        }
        return tableObj(nm.parts);
      };

      const outputInto = (mainObj) => {
        const out = findTop(m, x => x.u === 'OUTPUT');
        if (out < 0) return;
        const into = findTop(out + 1, x => x.u === 'INTO');
        if (into < 0) return;
        const nm = readName(toks, into + 1);
        const o = nm && tableObj(nm.parts);
        if (o) op(o, 'INSERT', { via: 'OUTPUT … INTO', sources: mainObj ? [mainObj.key] : [] });
      };
      const whereCheck = (o, verb) => {
        if (!o) return;
        if (hasTop('WHERE', m)) return;
        const joined = hasTop('JOIN', m);
        if (o.kind === 'table' && !joined) {
          s.warnings.push(`${verb} on ${o.name} has no WHERE clause — it affects every row`);
        }
      };

      const dynamic = (text, how) => {
        if (text == null) {
          s.warnings.push(`Dynamic SQL (${how}) — its text can't be determined statically, so its effects are unknown`);
          s.dynamicUnknown = true;
          return;
        }
        s.dynamicSql = (s.dynamicSql ? s.dynamicSql + '\n' : '') + text;
        if (level > 3) return;
        const inner = runText(text, level + 1);
        inner.forEach(is => {
          is.ops.forEach(e => {
            const ne = Object.assign({}, e, { dynamic: true });
            if (WRITE_OPS.has(e.op) || e.flow) ne.sources = e.sources || is.reads.slice();
            s.ops.push(ne);
          });
          is.reads.forEach(k => { if (!s.reads.includes(k)) s.reads.push(k); });
          is.warnings.forEach(w => s.warnings.push(w + ' (inside dynamic SQL)'));
        });
        s.notes.push('Contains dynamic SQL — analyzed from its string literal');
      };

      const handleExec = (k) => {
        let j = k + 1;
        if (toks[j] && toks[j].type === 'var' && U(j + 1) === '=') j += 2;
        if (U(j) === '(') {
          const close = skipParens(toks, j);
          return dynamic(concatLiteral(toks, j + 1, close - 1), 'EXEC (…)');
        }
        if (toks[j] && toks[j].type === 'var') {
          return dynamic(null, `EXEC ${toks[j].value}`);
        }
        const nm = readName(toks, j);
        if (!nm) return null;
        const last = nm.parts[nm.parts.length - 1].toLowerCase();
        if (last === 'sp_executesql') {
          let a = nm.end;
          if (toks[a] && toks[a].type === 'var' && U(a + 1) === '=' && /^@stmt$/i.test(toks[a].value)) a += 2;
          let b = a;
          while (b < toks.length && !(d[b] === d[a] && (toks[b].u === ',' || toks[b].u === ';'))) b++;
          return dynamic(concatLiteral(toks, a, b), 'sp_executesql');
        }
        const o = routineObj(nm.parts, 'proc');
        op(o, 'CALL');
        return o;
      };

      switch (r.type) {
        case 'MARK': {
          s.category = 'control';
          s.title = r.mark;
          break;
        }
        case 'IF':
        case 'WHILE': {
          s.category = 'control';
          s.title = r.type;
          s.cond = condText(toks, { start: 0, end: toks.length - 1 });
          toks.forEach((x, k) => {
            if (x.type === 'string' && /OBJECT_ID/i.test((toks[k - 2] || {}).value || '')) {
              const lit = literalValue(x) || '';
              const mm = /(#{1,2}[\w$#@]+)/.exec(lit) || /([\w.\[\]]+)$/.exec(lit);
              if (mm) {
                const parts = mm[1].split('.').map(p => p.replace(/^\[|\]$/g, ''));
                op(tableObj(parts), 'CHECK');
              }
            }
          });
          break;
        }
        case 'INSERT': {
          s.category = 'insert';
          let j = skipTop(m + 1);
          while (['INTO', 'OVERWRITE', 'TABLE', 'IGNORE', 'LOW_PRIORITY', 'DELAYED', 'HIGH_PRIORITY'].includes(U(j))) j++;
          const nm = readName(toks, j);
          const o = resolveTarget(nm, false);
          if (!o) break;
          j = nm.end;
          if (U(j) === 'WITH' && U(j + 1) === '(') j = skipParens(toks, j + 1);
          let columns = [];
          if (U(j) === '(' && U(j + 1) !== 'SELECT' && U(j + 1) !== 'WITH') { columns = nameList(toks, j); j = skipParens(toks, j); }
          const srcIdx = findTop(j, x => ['VALUES', 'DEFAULT', 'SELECT', 'EXEC', 'EXECUTE', 'CALL', 'WITH'].includes(x.u));
          let via = 'SELECT';
          let procSource = null;
          if (srcIdx >= 0) {
            const su = U(srcIdx);
            if (su === 'VALUES') via = 'VALUES';
            else if (su === 'DEFAULT') via = 'DEFAULT VALUES';
            else if (su === 'EXEC' || su === 'EXECUTE' || su === 'CALL') {
              via = 'EXEC';
              procSource = handleExec(srcIdx);
            }
          }
          if (via === 'VALUES') {
            let rows = 0;
            for (let k = srcIdx + 1; k < toks.length; k++) if (d[k] === 0 && toks[k].u === '(') rows++;
            s.valuesRows = rows;
          }
          const e = op(o, 'INSERT', { columns, via });
          if (procSource) s.reads.push(procSource.key);
          if (e && via === 'EXEC' && s.dynamicSql === undefined && !procSource) e.sources = [];
          outputInto(o);
          break;
        }
        case 'UPDATE': {
          s.category = 'update';
          if (U(m + 1) === 'STATISTICS') {
            const nm = readName(toks, m + 2);
            op(nm && tableObj(nm.parts), 'STATS');
            s.category = 'alter';
            break;
          }
          const j = skipTop(m + 1);
          const nm = readName(toks, j);
          const o = resolveTarget(nm, true);
          const columns = [];
          const setIdx = findTop(j, x => x.u === 'SET');
          if (setIdx >= 0) {
            let k = setIdx + 1;
            while (k < toks.length && columns.length < 40) {
              const cn = readName(toks, k);
              if (cn) columns.push(cn.parts[cn.parts.length - 1]);
              while (k < toks.length && !(d[k] === 0 && (toks[k].u === ',' || ['FROM', 'WHERE', 'OUTPUT', 'OPTION'].includes(toks[k].u)))) k++;
              if (toks[k] && toks[k].u === ',') { k++; continue; }
              break;
            }
          }
          op(o, 'UPDATE', { columns });
          whereCheck(o, 'UPDATE');
          outputInto(o);
          break;
        }
        case 'DELETE': {
          s.category = 'delete';
          let j = skipTop(m + 1);
          if (U(j) === 'FROM') j++;
          const nm = readName(toks, j);
          const o = resolveTarget(nm, true);
          op(o, 'DELETE');
          whereCheck(o, 'DELETE');
          outputInto(o);
          break;
        }
        case 'MERGE': {
          s.category = 'merge';
          let j = skipTop(m + 1);
          if (U(j) === 'INTO') j++;
          const nm = readName(toks, j);
          const o = resolveTarget(nm, false);
          const actions = [];
          for (let k = 0; k < toks.length; k++) {
            if (toks[k].u === 'THEN' && ['INSERT', 'UPDATE', 'DELETE'].includes(U(k + 1)) && !actions.includes(U(k + 1))) actions.push(U(k + 1));
          }
          op(o, 'MERGE', { actions });
          outputInto(o);
          break;
        }
        case 'SELECT': {
          s.category = 'select';
          const from = findTop(m + 1, x => x.u === 'FROM');
          const into = findTop(m + 1, x => x.u === 'INTO');
          if (into >= 0 && (from < 0 || into < from)) {
            const nm = readName(toks, into + 1);
            if (nm && !nm.isVar && !['OUTFILE', 'DUMPFILE'].includes(U(into + 1))) {
              const o = tableObj(nm.parts);
              op(o, 'CREATE', { via: 'SELECT INTO' });
              op(o, 'INSERT', { via: 'SELECT INTO' });
              s.category = 'selectinto';
              if (o && o.kind === 'table') s.notes.push(`SELECT INTO creates a permanent table ${o.name}`);
              break;
            }
          }
          let k = m + 1;
          while (['DISTINCT', 'ALL'].includes(U(k))) k++;
          k = skipTop(k);
          s.assigns = !!(toks[k] && toks[k].type === 'var' && U(k + 1) === '=');
          s.returnsRows = !s.assigns;
          break;
        }
        case 'CREATE':
        case 'ALTER': {
          const info = peekCreate(toks, m);
          const nm = info.name;
          const isAlter = r.type === 'ALTER';
          s.category = isAlter ? 'alter' : 'create';
          switch (info.obj) {
            case 'TABLE': {
              if (!nm) break;
              if (isAlter) {
                const o = tableObj(nm.parts);
                op(o, 'ALTER', { text: snippet(toks, nm.end, toks.length, 10) });
                break;
              }
              const tempMod = info.mods.some(x => ['TEMP', 'TEMPORARY', 'VOLATILE', 'PRIVATE'].includes(x));
              const o = tableObj(nm.parts, tempMod ? 'temp' : undefined);
              let memory = false;
              let durability = null;
              for (let k = 0; k < toks.length - 2; k++) {
                if (toks[k].u === 'MEMORY_OPTIMIZED' && U(k + 1) === '=' && U(k + 2) === 'ON') memory = true;
                if (toks[k].u === 'ENGINE' && U(k + 1) === '=' && U(k + 2) === 'MEMORY') memory = true;
                if (toks[k].u === 'DURABILITY' && U(k + 1) === '=') durability = U(k + 2);
              }
              const columns = U(nm.end) === '(' ? columnDefs(toks, nm.end) : [];
              if (memory) { o.memory = true; o.durability = durability; }
              if (columns.length && !o.columns.length) o.columns = columns;
              op(o, 'CREATE', { columns, memory, durability, temporary: tempMod });
              const asIdx = findTop(nm.end, (x, k) => x.u === 'AS' && ['SELECT', 'WITH', '('].includes(U(k + 1)));
              if (asIdx >= 0) { op(o, 'INSERT', { via: 'CREATE TABLE AS' }); s.category = 'selectinto'; }
              if (U(nm.end) === 'LIKE') { const ln = readName(toks, nm.end + 1); if (ln) s.notes.push(`Structure copied from ${ln.display}`); }
              break;
            }
            case 'VIEW': {
              if (!nm) break;
              const o = tableObj(nm.parts, 'view');
              op(o, isAlter ? 'ALTER' : 'CREATE', { flow: true, via: 'VIEW' });
              break;
            }
            case 'PROCEDURE':
            case 'FUNCTION':
            case 'TRIGGER': {
              s.category = 'routine';
              doScan = false;
              const kind = info.obj === 'PROCEDURE' ? 'proc' : info.obj === 'FUNCTION' ? 'function' : 'trigger';
              const o = nm && routineObj(nm.parts, kind);
              const defOp = op(o, 'DEFINE', { routineKind: info.obj, alter: isAlter });
              const params = [];
              for (let k = nm ? nm.end : m; k < toks.length; k++) {
                const x = toks[k];
                if (x.type === 'var' && (k === 0 || [',', '('].includes(U(k - 1)) || (nm && k === nm.end))) {
                  let q = k + 1;
                  if (U(q) === 'AS') q++;
                  const tn = readName(toks, q);
                  let typeText = tn ? tn.display : '';
                  let e = tn ? tn.end : q;
                  if (U(e) === '(') { typeText += snippet(toks, e, skipParens(toks, e), 8); e = skipParens(toks, e); }
                  const flags = [];
                  for (let z = e; z < toks.length && z < e + 6; z++) {
                    if (toks[z].u === ',' || toks[z].u === 'AS') break;
                    if (['OUTPUT', 'OUT', 'READONLY'].includes(toks[z].u)) flags.push(toks[z].u);
                  }
                  params.push({ name: x.value, type: typeText, flags });
                  if (flags.includes('READONLY') || (tn && tableTypes.has(keyOf(tn.parts)))) {
                    const p = tableObj([x.value], 'tvp');
                    if (p && tn && tableTypes.get(keyOf(tn.parts)) && tableTypes.get(keyOf(tn.parts)).memory) p.memory = true;
                    op(p, 'PARAM', { via: 'table-valued parameter', type: typeText });
                  }
                }
                if (x.u === 'RETURNS' && toks[k + 1] && toks[k + 1].type === 'var' && U(k + 2) === 'TABLE') {
                  const rv = tableObj([toks[k + 1].value]);
                  op(rv, 'CREATE', { via: 'RETURNS TABLE', columns: U(k + 3) === '(' ? columnDefs(toks, k + 3) : [] });
                }
              }
              s.params = params;
              if (info.obj === 'TRIGGER') {
                const on = findTop(nm ? nm.end : m, x => x.u === 'ON');
                const tn = on >= 0 ? readName(toks, on + 1) : null;
                if (tn) {
                  const evts = [];
                  for (let k = on; k < toks.length; k++) if (['INSERT', 'UPDATE', 'DELETE'].includes(toks[k].u)) evts.push(toks[k].u);
                  if (defOp) { defOp.on = keyOf(tn.parts); defOp.onName = tn.display; defOp.events = evts; }
                  s.notes.push(`Trigger fires on ${evts.join('/') || 'changes'} to ${tn.display}; INSERTED / DELETED pseudo-tables are available inside`);
                }
              }
              break;
            }
            case 'TYPE': {
              if (!nm) break;
              const asTable = findTop(nm.end, (x, k) => x.u === 'AS' && U(k + 1) === 'TABLE');
              let memory = false;
              for (let k = 0; k < toks.length - 2; k++) if (toks[k].u === 'MEMORY_OPTIMIZED' && U(k + 1) === '=' && U(k + 2) === 'ON') memory = true;
              if (asTable >= 0) {
                tableTypes.set(keyOf(nm.parts), { memory, name: nm.display });
                const o = objByKey('type:' + keyOf(nm.parts), nm.display, 'type');
                o.memory = memory;
                const columns = U(asTable + 2) === '(' ? columnDefs(toks, asTable + 2) : [];
                o.columns = columns;
                op(o, 'DEFINE', { memory, columns, via: 'TABLE TYPE' });
              } else s.minor = true;
              break;
            }
            case 'INDEX': {
              const on = findTop(m, x => x.u === 'ON');
              const tn = on >= 0 ? readName(toks, on + 1) : null;
              const o = tn && tableObj(tn.parts);
              op(o, 'INDEX', { name: nm ? nm.display : '', text: (isAlter ? 'ALTER INDEX ' : 'CREATE INDEX ') + (nm ? nm.display : '') });
              s.category = 'alter';
              break;
            }
            case 'DATABASE': {
              if (!nm) break;
              const o = objByKey('db:' + keyOf(nm.parts), nm.display, 'database');
              op(o, isAlter ? 'ALTER' : 'CREATE');
              break;
            }
            default:
              s.minor = true;
              s.title = (isAlter ? 'ALTER ' : 'CREATE ') + info.obj + (nm ? ' ' + nm.display : '');
          }
          break;
        }
        case 'DROP': {
          s.category = 'drop';
          let j = m + 1;
          const what = OBJ_ALIAS[U(j)] || U(j);
          j++;
          if (U(j) === 'IF' && U(j + 1) === 'EXISTS') { j += 2; s.ifExists = true; }
          while (j < toks.length) {
            const nm = readName(toks, j);
            if (!nm) break;
            let o = null;
            if (what === 'TABLE') o = tableObj(nm.parts);
            else if (what === 'VIEW') o = tableObj(nm.parts, 'view');
            else if (what === 'PROCEDURE') o = routineObj(nm.parts, 'proc');
            else if (what === 'FUNCTION') o = routineObj(nm.parts, 'function');
            else if (what === 'TYPE') o = objByKey('type:' + keyOf(nm.parts), nm.display, 'type');
            else if (what === 'DATABASE') o = objByKey('db:' + keyOf(nm.parts), nm.display, 'database');
            else if (what === 'INDEX') {
              let tn = null;
              if (U(nm.end) === 'ON') tn = readName(toks, nm.end + 1);
              else if (nm.parts.length > 1) tn = { parts: nm.parts.slice(0, -1) };
              if (tn) op(tableObj(tn.parts), 'INDEX', { text: 'DROP INDEX ' + nm.parts[nm.parts.length - 1] });
              s.category = 'alter';
              break;
            }
            if (o) op(o, 'DROP', { ifExists: !!s.ifExists });
            else { s.minor = true; s.title = 'DROP ' + what + ' ' + nm.display; }
            j = nm.end;
            if (U(j) === ',') { j++; continue; }
            break;
          }
          break;
        }
        case 'TRUNCATE': {
          s.category = 'truncate';
          let j = m + 1;
          if (U(j) === 'TABLE') j++;
          const nm = readName(toks, j);
          const o = nm && tableObj(nm.parts);
          op(o, 'TRUNCATE');
          if (o && o.kind === 'table') s.notes.push(`TRUNCATE removes every row from permanent table ${o.name}`);
          break;
        }
        case 'DECLARE': {
          s.category = 'declare';
          const scalars = [];
          let j = m + 1;
          while (j < toks.length) {
            const x = toks[j];
            if (x.type === 'var') {
              let k = j + 1;
              if (U(k) === 'AS') k++;
              if (U(k) === 'TABLE') {
                const o = tableObj([x.value]);
                const columns = U(k + 1) === '(' ? columnDefs(toks, k + 1) : [];
                if (columns.length) o.columns = columns;
                op(o, 'CREATE', { via: 'DECLARE … TABLE', columns });
              } else if (U(k) === 'CURSOR') {
                op(cursorObj(x.value), 'CREATE', { via: 'cursor variable' });
              } else {
                const tn = readName(toks, k);
                const tk = tn && keyOf(tn.parts);
                if (tk && tableTypes.has(tk)) {
                  const tt = tableTypes.get(tk);
                  const o = tableObj([x.value]);
                  if (tt.memory) o.memory = true;
                  op(o, 'CREATE', { via: 'DECLARE ' + tn.display, memory: tt.memory, userType: tn.display });
                } else {
                  scalars.push(x.value);
                  // track string literals for later dynamic SQL
                  const eq = findTop(k, (y, q) => y.u === '=' || y.u === ',');
                  if (eq >= 0 && toks[eq].u === '=') {
                    let end = eq + 1;
                    while (end < toks.length && !(d[end] === 0 && (toks[end].u === ',' || toks[end].u === ';'))) end++;
                    const lit = concatLiteral(toks, eq + 1, end);
                    if (lit != null) varStrings.set(x.value.toLowerCase(), lit);
                  }
                }
              }
            } else if (isNamePart(x) && (U(j + 1) === 'CURSOR' || ['INSENSITIVE', 'SCROLL'].includes(U(j + 1)))) {
              op(cursorObj(unquote(x)), 'CREATE', { via: 'DECLARE CURSOR', flow: true });
              s.category = 'cursor';
              break;
            }
            while (j < toks.length && !(toks[j].u === ',' && d[j] === 0)) j++;
            j++;
          }
          s.scalars = scalars;
          break;
        }
        case 'SET': {
          s.category = 'set';
          const v = toks[m + 1];
          if (v && v.type === 'var' && (U(m + 2) === '=' || U(m + 2) === '+=')) {
            const key = v.value.toLowerCase();
            const lit = concatLiteral(toks, m + 3, toks.length - (U(toks.length - 1) === ';' ? 1 : 0));
            if (lit != null) varStrings.set(key, U(m + 2) === '+=' ? (varStrings.get(key) || '') + lit : lit);
            else varStrings.delete(key);
            s.assigns = v.value;
          } else {
            s.option = snippet(toks, m + 1, toks.length, 6);
          }
          break;
        }
        case 'EXEC': {
          s.category = 'exec';
          handleExec(m);
          break;
        }
        case 'OPEN': case 'CLOSE': case 'DEALLOCATE': case 'FETCH': {
          s.category = 'cursor';
          let j = m + 1;
          if (r.type === 'FETCH') { const f = findTop(m, x => x.u === 'FROM'); j = f >= 0 ? f + 1 : j; }
          if (U(j) === 'GLOBAL') j++;
          const x = toks[j];
          if (x && isNamePart(x)) op(cursorObj(unquote(x)), r.type === 'DEALLOCATE' ? 'DEALLOC' : r.type);
          break;
        }
        case 'TRAN':
        case 'COMMIT':
        case 'ROLLBACK':
        case 'SAVE': {
          s.category = 'tran';
          s.tran = r.type === 'TRAN' ? 'BEGIN' : r.type;
          s.title = snippet(toks, 0, toks.length, 4).replace(/;$/, '');
          break;
        }
        case 'USE': {
          s.category = 'db';
          s.title = 'USE ' + (toks[1] ? unquote(toks[1]) : '');
          break;
        }
        case 'THROW':
        case 'RAISERROR': {
          s.category = 'error';
          s.title = snippet(toks, 0, toks.length, 8);
          break;
        }
        default: {
          s.category = 'misc';
          s.title = snippet(toks, 0, toks.length, 8);
        }
      }

      // ---- filter conditions ---------------------------------------------
      if (['INSERT', 'UPDATE', 'DELETE', 'SELECT', 'MERGE'].includes(r.type) || (r.type === 'DECLARE' && s.category === 'cursor')) {
        const wIdx = findTop(m, x => x.u === 'WHERE');
        if (wIdx >= 0) {
          let e = wIdx + 1;
          while (e < toks.length && !(d[e] === 0 && WHERE_END.has(toks[e].u))) e++;
          const text = exprText(toks, wIdx + 1, e, 600);
          if (text) s.where = text;
        }
        if (r.type === 'MERGE') {
          const using = findTop(m, x => x.u === 'USING');
          const on = using >= 0 ? findTop(using, x => x.u === 'ON') : -1;
          if (on >= 0) {
            let e = on + 1;
            while (e < toks.length && !(d[e] === 0 && (toks[e].u === 'WHEN' || toks[e].u === ';'))) e++;
            s.mergeOn = exprText(toks, on + 1, e, 600);
          }
        }
      }

      // ---- reads -------------------------------------------------------
      if (doScan) {
        const targetKeys = new Set(s.ops.filter(e => e.op !== 'CHECK').map(e => e.key));
        for (const ref of scan.refs) {
          const lower = ref.parts.length === 1 ? ref.parts[0].toLowerCase() : null;
          if (lower && cteByName[lower]) continue;
          if (ref.isFunc) {
            if (ref.parts.length === 1 && BUILTIN_TVF.has(ref.parts[0].toUpperCase())) continue;
            const f = routineObj(ref.parts, 'function');
            if (f && !s.reads.includes(f.key)) s.reads.push(f.key);
            continue;
          }
          if (ref.parts.length === 1 && /^(inserted|deleted)$/i.test(ref.parts[0])) continue;
          const o = tableObj(ref.parts);
          if (!o || targetKeys.has(o.key) || s.reads.includes(o.key)) continue;
          s.reads.push(o.key);
        }
      }
      if (s.type === 'SELECT' && !s.ops.length && !s.reads.length) s.minor = true;
      if (['set', 'declare', 'misc', 'db'].includes(s.category) && !s.ops.length && !s.reads.length) s.minor = true;
      if (s.dynamicUnknown || s.dynamicSql) s.minor = false;
      return s;
    }

    function runText(text, level) {
      const tk = tokenize(String(text).replace(/\r\n?/g, '\n')).filter(x => x.type !== 'ws' && x.type !== 'comment');
      return split(tk).map(r => analyzeRaw(r, tk, level));
    }

    // ---- analyze the top-level script ------------------------------------
    const statements = raw.map((r, index) => {
      const s = analyzeRaw(r, sig, 0);
      s.index = index;
      s.startTok = r.start;
      s.startOff = sig[r.start].start;
      s.endOff = sig[r.end].end;
      s.line = sig[r.start].line;
      s.endLine = sig[r.end].endLine;
      s.depth = s.ctx.length;
      return s;
    });

    // ---- events per object ------------------------------------------------
    statements.forEach(s => {
      s.ops.forEach(e => {
        const o = objects.get(e.key);
        if (o) o.events.push(Object.assign({ stmt: s.index, line: s.line }, e));
      });
      s.reads.forEach(k => {
        const o = objects.get(k);
        if (o) o.events.push({ stmt: s.index, line: s.line, op: 'READ', key: k });
      });
    });

    const insights = [];
    const isIn = (s, kind) => s.ctx.some(c => c.kind === kind);
    const isBranch = s => s.ctx.some(c => c.kind === 'IF' || c.kind === 'ELSE');

    for (const o of objects.values()) {
      o.events.sort((a, b) => a.stmt - b.stmt);
      const creates = o.events.filter(e => e.op === 'CREATE' || e.op === 'PARAM');
      const drops = o.events.filter(e => e.op === 'DROP' || e.op === 'DEALLOC');
      o.createdAt = creates.length ? creates[0].stmt : null;
      o.droppedAt = drops.length ? drops[drops.length - 1].stmt : null;
      const counts = {};
      o.events.forEach(e => { counts[e.op] = (counts[e.op] || 0) + 1; });
      o.counts = counts;

      const scoped = ['temp', 'global', 'tablevar', 'cursor', 'tvp'].includes(o.kind) || creates.length > 0;
      if (!scoped || ['proc', 'function', 'trigger', 'type', 'database'].includes(o.kind)) continue;

      let alive = false;
      let everCreated = false;
      let lastCreate = null;
      let warnedBefore = false;
      const seenStmt = new Set();
      for (const e of o.events) {
        if (e.op === 'CHECK') continue;
        const st = statements[e.stmt];
        if (e.op === 'CREATE' || e.op === 'PARAM') {
          if (alive && lastCreate !== e.stmt && o.kind !== 'cursor') {
            const both = isBranch(st) || (lastCreate != null && isBranch(statements[lastCreate]));
            insights.push({
              level: both ? 'info' : 'warn', key: o.key, stmt: e.stmt,
              message: both
                ? `${o.name} is created in more than one place (probably in different IF/ELSE branches)`
                : `${o.name} is created again on line ${st.line} while it still exists (no DROP in between) — this fails at runtime`,
            });
          }
          if (isIn(st, 'WHILE') && o.kind !== 'tablevar') {
            insights.push({ level: 'info', key: o.key, stmt: e.stmt, message: `${o.name} is created inside a WHILE loop (line ${st.line})` });
          }
          alive = true; everCreated = true; lastCreate = e.stmt;
        } else if (e.op === 'DROP' || e.op === 'DEALLOC') {
          alive = false;
        } else {
          if (seenStmt.has(e.stmt + ':' + e.op)) continue;
          seenStmt.add(e.stmt + ':' + e.op);
          if (!alive && everCreated) {
            insights.push({ level: 'warn', key: o.key, stmt: e.stmt, message: `${o.name} is used on line ${st.line} after it was dropped` });
          } else if (!alive && !everCreated && !warnedBefore && ['temp', 'global'].includes(o.kind)) {
            warnedBefore = true;
            insights.push({ level: 'info', code: 'temp-external', key: o.key, stmt: e.stmt, message: `${o.name} is used on line ${st.line} but never created in this script — it must already exist (created by a caller or an earlier batch)` });
          }
        }
      }
      o.neverDropped = everCreated && alive;
      if (o.neverDropped) {
        if (o.kind === 'temp') insights.push({ level: 'info', key: o.key, stmt: o.createdAt, message: `${o.name} is never dropped explicitly — SQL Server drops it automatically when the procedure or session that created it ends` });
        else if (o.kind === 'global') insights.push({ level: 'warn', key: o.key, stmt: o.createdAt, message: `Global temp table ${o.name} is never dropped — it stays visible to every session until the creating session ends` });
        else if (o.kind === 'cursor') insights.push({ level: 'warn', key: o.key, stmt: o.createdAt, message: `Cursor ${o.name} is never DEALLOCATEd` });
      }
      if (o.kind === 'cursor' && (o.counts.OPEN || 0) > 0 && !(o.counts.CLOSE || 0)) {
        insights.push({ level: 'warn', key: o.key, stmt: o.createdAt, message: `Cursor ${o.name} is OPENed but never CLOSEd` });
      }
      if (o.memory) {
        insights.push({ level: 'info', key: o.key, stmt: o.createdAt, message: `${o.name} is memory-optimized (in-memory OLTP)${o.durability ? ', DURABILITY = ' + o.durability : ''}` });
      }
    }

    statements.forEach(s => {
      s.warnings.forEach(w => insights.push({ level: 'warn', stmt: s.index, message: `Line ${s.line}: ${w}` }));
    });

    const trans = { BEGIN: 0, COMMIT: 0, ROLLBACK: 0, SAVE: 0 };
    statements.forEach(s => { if (s.tran) trans[s.tran]++; });
    if (trans.BEGIN && !trans.COMMIT) insights.push({ level: 'warn', message: `BEGIN TRANSACTION appears ${trans.BEGIN}× but there is no COMMIT` });
    if (trans.BEGIN && !trans.ROLLBACK) insights.push({ level: 'info', message: 'Transaction has no ROLLBACK path — check how errors are handled' });

    insights.sort((a, b) => (a.level === b.level ? (a.stmt ?? 1e9) - (b.stmt ?? 1e9) : a.level === 'warn' ? -1 : 1));

    // ---- stats ------------------------------------------------------------
    const objList = [...objects.values()];
    const byKind = {};
    objList.forEach(o => { byKind[o.kind] = (byKind[o.kind] || 0) + 1; });
    const opCounts = {};
    statements.forEach(s => s.ops.forEach(e => { opCounts[e.op] = (opCounts[e.op] || 0) + 1; }));

    return {
      source: src,
      tokens,
      statements,
      objects: objList,
      insights,
      stats: {
        statements: statements.filter(s => s.type !== 'MARK').length,
        dataChanging: statements.filter(s => s.ops.some(e => WRITE_OPS.has(e.op) || ['TRUNCATE', 'CREATE', 'DROP'].includes(e.op))).length,
        lines: src.split('\n').length,
        byKind,
        memory: objList.filter(o => o.memory && o.kind !== 'type').length,
        opCounts,
        transactions: trans,
      },
    };
  }

  return { analyze, tokenize, WRITE_OPS: [...WRITE_OPS] };
});
