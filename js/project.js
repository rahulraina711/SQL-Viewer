/*
 * SQL Viewer — project (multi-file) index
 * Indexes procedures, functions, triggers and views across every loaded file so the
 * UI can jump to definitions, summarise what a called proc does, show which triggers a
 * write fires, follow calls in the data-flow graph and explain temp tables a caller creates.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SqlProject = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const WRITES = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'TRUNCATE']);
  const isSystemProc = key => /^proc:(sys\.)?(sp_|xp_)/i.test(key);

  /**
   * files: [{ name, result }] where result is SqlAnalyzer.analyze() output.
   */
  function build(files) {
    const routines = new Map();      // key -> routine
    const duplicates = [];           // same routine defined in more than one file
    const objects = new Map();       // key -> object (first definition wins)
    const triggers = new Map();      // table key -> [trigger routine]
    const calledBy = new Map();      // routine key -> [{ key|null, name, fileIdx, stmt }]
    const byFileLine = new Map();    // `${fileIdx}:${line}` -> routine (header line)
    const callSites = [];            // { key, fileIdx, stmt, caller }

    files.forEach((f, fi) => {
      const r = f.result;
      if (!r) return;
      r.objects.forEach(o => {
        const ex = objects.get(o.key);
        if (!ex || (ex.createdAt == null && o.createdAt != null)) objects.set(o.key, o);
      });
      r.statements.forEach(s => {
        if (s.category === 'routine') {
          const def = s.ops.find(e => e.op === 'DEFINE');
          if (!def) return;
          const o = r.objectMap ? r.objectMap.get(def.key) : r.objects.find(x => x.key === def.key);
          const rt = {
            key: def.key, name: o ? o.name : def.key.replace(/^proc:/, ''), kind: o ? o.kind : 'proc',
            fileIdx: fi, fileName: f.name, header: s.index, line: s.line, body: [], params: s.params || [],
          };
          if (def.on) rt.trigger = { on: def.on, onName: def.onName, events: def.events || [] };
          byFileLine.set(fi + ':' + s.line, rt);
          if (routines.has(def.key)) duplicates.push({ existing: routines.get(def.key), other: rt });
          else routines.set(def.key, rt);
          return;
        }
        s.ops.forEach(e => {
          if (e.via === 'VIEW' && (e.op === 'CREATE' || e.op === 'ALTER') && !routines.has(e.key)) {
            const o = r.objects.find(x => x.key === e.key);
            routines.set(e.key, { key: e.key, name: o ? o.name : e.key, kind: 'view', fileIdx: fi, fileName: f.name, header: s.index, line: s.line, body: [s.index], params: [] });
          }
        });
        const c0 = s.ctx[0];
        const owner = c0 && c0.kind === 'ROUTINE' ? byFileLine.get(fi + ':' + c0.line) : null;
        if (owner) owner.body.push(s.index);
        const calls = new Set();
        s.ops.forEach(e => { if (e.op === 'CALL') calls.add(e.key); });
        s.reads.forEach(k => { if (k.startsWith('proc:')) calls.add(k); });
        calls.forEach(k => callSites.push({ key: k, fileIdx: fi, stmt: s.index, caller: owner }));
      });
    });

    // what each routine does
    for (const rt of routines.values()) {
      const st = files[rt.fileIdx].result.statements;
      rt.writes = new Set();
      rt.creates = new Set();
      rt.reads = new Set();
      rt.calls = new Set();
      for (const bi of rt.body) {
        const s = st[bi];
        s.ops.forEach(e => {
          if (WRITES.has(e.op)) rt.writes.add(e.key);
          if (e.op === 'CREATE' && !e.flow) rt.creates.add(e.key);
          if (e.op === 'CALL') rt.calls.add(e.key);
        });
        s.reads.forEach(k => (k.startsWith('proc:') ? rt.calls.add(k) : rt.reads.add(k)));
      }
      if (rt.kind === 'view') rt.writes.clear();
      if (rt.trigger) {
        const list = triggers.get(rt.trigger.on) || [];
        list.push(rt);
        triggers.set(rt.trigger.on, list);
      }
    }

    // who calls whom
    const unresolved = new Map(); // key -> [call sites]
    for (const cs of callSites) {
      const entry = { key: cs.caller ? cs.caller.key : null, name: cs.caller ? cs.caller.name : files[cs.fileIdx].name, fileIdx: cs.fileIdx, stmt: cs.stmt };
      const list = calledBy.get(cs.key) || [];
      if (!list.some(x => x.key === entry.key && x.fileIdx === entry.fileIdx && x.stmt === entry.stmt)) list.push(entry);
      calledBy.set(cs.key, list);
      if (!routines.has(cs.key) && !isSystemProc(cs.key)) {
        const u = unresolved.get(cs.key) || [];
        u.push(cs);
        unresolved.set(cs.key, u);
      }
    }

    // temp tables used in a routine but created by one of its callers
    files.forEach((f, fi) => {
      const r = f.result;
      if (!r) return;
      r.insights.forEach(i => {
        if (i.origMessage) { i.message = i.origMessage; i.level = i.origLevel; delete i.origMessage; delete i.origLevel; delete i.resolvedBy; }
        if (i.code !== 'temp-external') return;
        const s = r.statements[i.stmt];
        const c0 = s && s.ctx[0];
        const rt = c0 && c0.kind === 'ROUTINE' ? byFileLine.get(fi + ':' + c0.line) : null;
        if (!rt) return;
        const callers = calledBy.get(rt.key) || [];
        for (const c of callers) {
          const crt = c.key ? routines.get(c.key) : null;
          const createsIt = crt ? crt.creates.has(i.key) : files[c.fileIdx].result.statements.some(x => x.index < c.stmt && x.ops.some(e => e.op === 'CREATE' && e.key === i.key));
          if (!createsIt) continue;
          const o = objects.get(i.key);
          i.origMessage = i.message;
          i.origLevel = i.level;
          i.level = 'info';
          i.message = `${o ? o.name : i.key} is not created here; the caller ${crt ? crt.name : c.name} (${files[c.fileIdx].name}) creates it before running ${rt.name}`;
          i.resolvedBy = { fileIdx: c.fileIdx, stmt: c.stmt };
          break;
        }
      });
    });

    return { files, routines, objects, triggers, calledBy, unresolved, duplicates, byFileLine };
  }

  /** Triggers fired by one write op. */
  function triggersFor(project, e) {
    const list = project.triggers.get(e.key);
    if (!list) return [];
    let events;
    if (e.op === 'MERGE') events = e.actions && e.actions.length ? e.actions : ['INSERT', 'UPDATE', 'DELETE'];
    else if (['INSERT', 'UPDATE', 'DELETE'].includes(e.op)) events = [e.op];
    else return [];
    return list.filter(t => !t.trigger.events.length || t.trigger.events.some(x => events.includes(x)));
  }

  /** The routine whose body contains statement `stmt` of file `fileIdx`. */
  function routineOf(project, fileIdx, stmt) {
    const f = project.files[fileIdx];
    const s = f && f.result && f.result.statements[stmt];
    const c0 = s && s.ctx[0];
    return c0 && c0.kind === 'ROUTINE' ? project.byFileLine.get(fileIdx + ':' + c0.line) || null : null;
  }

  /**
   * Follow EXEC calls, fired triggers and referenced views out of `fileIdx` (into other
   * files) and return their statements so the graph can draw the whole chain.
   */
  function expand(project, fileIdx, maxDepth) {
    const limit = maxDepth || 8;
    const entries = [];
    const used = new Map();
    const fileResult = project.files[fileIdx] && project.files[fileIdx].result;
    if (!fileResult) return { entries, routines: [] };

    function consider(s, depth) {
      if (depth > limit) return;
      const keys = new Set();
      s.ops.forEach(e => {
        if (e.op === 'CALL') keys.add(e.key);
        triggersFor(project, e).forEach(t => keys.add(t.key));
      });
      s.reads.forEach(k => {
        const r = project.routines.get(k);
        if (r && (r.kind === 'view' || k.startsWith('proc:'))) keys.add(k);
      });
      for (const k of keys) {
        const r = project.routines.get(k);
        if (!r || r.fileIdx === fileIdx || used.has(k)) continue;
        used.set(k, r);
        const st = project.files[r.fileIdx].result.statements;
        for (const bi of r.body) {
          const bs = st[bi];
          const reads = r.trigger && !bs.reads.includes(r.trigger.on) ? bs.reads.concat([r.trigger.on]) : bs.reads;
          entries.push({ ops: bs.ops, reads, origin: { fileIdx: r.fileIdx, stmt: bi, line: bs.line, via: r.name, kind: r.kind } });
          consider(bs, depth + 1);
        }
      }
    }
    fileResult.statements.forEach(s => consider(s, 0));
    return { entries, routines: [...used.values()] };
  }

  return { build, expand, triggersFor, routineOf, isSystemProc };
});
