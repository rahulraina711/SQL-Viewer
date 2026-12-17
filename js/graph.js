/*
 * SQL Viewer — data-flow graph
 * Builds a table-to-table graph (source → target, labelled with the operation),
 * lays it out left-to-right in layers and renders it as SVG with pan / zoom.
 */
(function () {
  'use strict';

  const SVGNS = 'http://www.w3.org/2000/svg';
  const FLOW_OPS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE']);
  const NODE_KINDS = new Set(['table', 'temp', 'global', 'tablevar', 'tvp', 'view', 'cursor', 'proc', 'function']);
  const OP_RANK = { MERGE: 5, DELETE: 4, UPDATE: 3, INSERT: 2, CREATE: 1 };
  const RESULT_KEY = '__result__';

  /**
   * opts.external: statements from other files (called procs, fired triggers, views):
   *   [{ ops, reads, origin: { fileIdx, stmt, line, via, kind } }]
   * opts.lookup(key): object lookup for objects that only exist in other files
   */
  function build(result, opts) {
    opts = opts || {};
    const objects = new Map(result.objects.map(o => [o.key, o]));
    const lookup = key => objects.get(key) || (opts.lookup ? opts.lookup(key) : null);
    const nodes = new Map();
    const edges = new Map();
    let order = 0;

    const ensure = key => {
      if (nodes.has(key)) return nodes.get(key);
      const obj = key === RESULT_KEY
        ? { key, name: 'Result set → caller', kind: 'result', events: [] }
        : lookup(key);
      if (!obj) return null;
      if (key !== RESULT_KEY && !NODE_KINDS.has(obj.kind)) return null;
      const n = { key, obj, order: order++, ops: new Set() };
      nodes.set(key, n);
      return n;
    };
    const addEdge = (from, to, op, stmt, origin) => {
      if (from === to) return;
      const a = ensure(from), b = ensure(to);
      if (!a || !b) return;
      const id = from + '→' + to;
      let e = edges.get(id);
      if (!e) { e = { id, from, to, ops: new Set(), stmts: [], ext: [] }; edges.set(id, e); }
      e.ops.add(op);
      if (origin) { if (!e.ext.some(x => x.fileIdx === origin.fileIdx && x.stmt === origin.stmt)) e.ext.push(origin); }
      else if (!e.stmts.includes(stmt)) e.stmts.push(stmt);
    };
    const addStatement = (s, stmt, origin) => {
      for (const e of s.ops) {
        const isFlow = FLOW_OPS.has(e.op) || e.flow;
        const n = !origin && (['CREATE', 'TRUNCATE', 'DROP', 'PARAM'].includes(e.op) || isFlow) ? ensure(e.key) : null;
        if (n) n.ops.add(e.op);
        if (!isFlow) continue;
        const sources = e.sources !== undefined ? e.sources : s.reads;
        const label = e.flow ? (e.via === 'VIEW' ? 'VIEW' : 'CURSOR') : e.op;
        sources.forEach(src => addEdge(src, e.key, label, stmt, origin));
      }
    };

    for (const s of result.statements) {
      addStatement(s, s.index, null);
      if (s.type === 'SELECT' && s.returnsRows && !s.ops.length && s.reads.length && !s.minor) {
        s.reads.forEach(src => addEdge(src, RESULT_KEY, 'RESULT', s.index));
      }
    }
    (opts.external || []).forEach(x => addStatement(x, null, x.origin));
    for (const n of nodes.values()) n.external = !objects.has(n.key) && n.key !== RESULT_KEY;
    return { nodes, edges };
  }

  let measureCtx = null;
  function textWidth(txt, font) {
    if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
    measureCtx.font = font;
    return measureCtx.measureText(txt).width;
  }

  function layout(g) {
    const ids = [...g.nodes.keys()];
    const out = new Map(ids.map(id => [id, []]));
    const inn = new Map(ids.map(id => [id, []]));
    for (const e of g.edges.values()) { out.get(e.from).push(e); inn.get(e.to).push(e); }

    // break cycles with an iterative DFS in order of first appearance
    const mark = new Map();
    const back = new Set();
    for (const root of ids) {
      if (mark.get(root)) continue;
      const stack = [[root, 0]];
      mark.set(root, 1);
      while (stack.length) {
        const top = stack[stack.length - 1];
        const list = out.get(top[0]);
        if (top[1] < list.length) {
          const e = list[top[1]++];
          const st = mark.get(e.to);
          if (st === 1) back.add(e.id);
          else if (!st) { mark.set(e.to, 1); stack.push([e.to, 0]); }
        } else { mark.set(top[0], 2); stack.pop(); }
      }
    }
    // longest-path layering (Kahn)
    const rank = new Map(ids.map(id => [id, 0]));
    const indeg = new Map(ids.map(id => [id, 0]));
    for (const e of g.edges.values()) if (!back.has(e.id)) indeg.set(e.to, indeg.get(e.to) + 1);
    const queue = ids.filter(id => indeg.get(id) === 0);
    while (queue.length) {
      const v = queue.shift();
      for (const e of out.get(v)) {
        if (back.has(e.id)) continue;
        rank.set(e.to, Math.max(rank.get(e.to), rank.get(v) + 1));
        indeg.set(e.to, indeg.get(e.to) - 1);
        if (indeg.get(e.to) === 0) queue.push(e.to);
      }
    }
    // sinks with no inputs but outputs nowhere: keep at their rank; pull pure sources next to their first target
    for (const id of ids) {
      const outs = out.get(id).filter(e => !back.has(e.id));
      if (!inn.get(id).length && outs.length) {
        const minTarget = Math.min(...outs.map(e => rank.get(e.to)));
        rank.set(id, Math.max(0, minTarget - 1));
      }
    }
    const maxRank = Math.max(0, ...ids.map(id => rank.get(id)));
    for (const id of ids) {
      if (!inn.get(id).length && !out.get(id).length) {
        const n = g.nodes.get(id);
        const written = [...n.ops].some(o => ['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'TRUNCATE'].includes(o));
        rank.set(id, written ? maxRank : 0);
      }
    }
    const layers = [];
    ids.sort((a, b) => g.nodes.get(a).order - g.nodes.get(b).order)
      .forEach(id => { const r = rank.get(id); (layers[r] = layers[r] || []).push(id); });
    for (let i = 0; i < layers.length; i++) layers[i] = layers[i] || [];

    // barycentre ordering
    const pos = new Map();
    const setPos = () => layers.forEach(L => L.forEach((id, i) => pos.set(id, i)));
    setPos();
    const bary = (id, dir) => {
      const list = dir === 'down' ? inn.get(id).map(e => e.from) : out.get(id).map(e => e.to);
      const ps = list.filter(x => rank.get(x) !== rank.get(id)).map(x => pos.get(x));
      return ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : pos.get(id);
    };
    for (let it = 0; it < 6; it++) {
      const dir = it % 2 ? 'up' : 'down';
      const seq = dir === 'down' ? layers.map((_, i) => i) : layers.map((_, i) => layers.length - 1 - i);
      for (const li of seq) {
        const L = layers[li];
        const b = new Map(L.map(id => [id, bary(id, dir)]));
        L.sort((x, y) => b.get(x) - b.get(y) || pos.get(x) - pos.get(y));
        L.forEach((id, i) => pos.set(id, i));
      }
    }

    // coordinates
    const NODE_H = 48, GAP_Y = 18, GAP_X = 84;
    const font = '600 13px ' + getComputedStyle(document.body).fontFamily;
    const sizes = new Map();
    for (const id of ids) {
      const n = g.nodes.get(id);
      const w = Math.min(260, Math.max(128, textWidth(n.obj.name, font) + 40));
      sizes.set(id, w);
    }
    const layerW = layers.map(L => Math.max(128, ...L.map(id => sizes.get(id))));
    const maxRows = Math.max(1, ...layers.map(L => L.length));
    const totalH = maxRows * (NODE_H + GAP_Y);
    let x = 0;
    layers.forEach((L, li) => {
      const h = L.length * (NODE_H + GAP_Y);
      let y = (totalH - h) / 2;
      for (const id of L) {
        const n = g.nodes.get(id);
        n.w = sizes.get(id); n.h = NODE_H;
        n.x = x + (layerW[li] - n.w) / 2; n.y = y;
        n.rank = li;
        y += NODE_H + GAP_Y;
      }
      x += layerW[li] + GAP_X;
    });
    for (const e of g.edges.values()) e.back = back.has(e.id) || rank.get(e.to) <= rank.get(e.from);
    g.width = Math.max(0, x - GAP_X);
    g.height = totalH;
    return g;
  }

  const el = (name, attrs, parent) => {
    const n = document.createElementNS(SVGNS, name);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(n);
    return n;
  };

  function dominantOp(ops) {
    let best = null;
    for (const o of ops) if (!best || (OP_RANK[o] || 0) > (OP_RANK[best] || 0)) best = o;
    return best;
  }

  const OP_CLASS = { INSERT: 'insert', UPDATE: 'update', DELETE: 'delete', MERGE: 'merge', VIEW: 'create', CURSOR: 'cursor', RESULT: 'read' };
  const OP_SHORT = { INSERT: 'INS', UPDATE: 'UPD', DELETE: 'DEL', MERGE: 'MRG', VIEW: 'VIEW', CURSOR: 'CUR', RESULT: 'SEL' };
  const KIND_LABEL = { table: 'table', temp: '#temp', global: '##global temp', tablevar: '@table var', tvp: 'TVP', view: 'view', cursor: 'cursor', proc: 'procedure', function: 'function', result: 'output' };

  /**
   * Renders the graph into `host`. Returns a controller with highlight(key) / fit().
   */
  function render(host, result, handlers, opts) {
    host.innerHTML = '';
    const g = layout(build(result, opts));
    const fileName = i => (opts && opts.fileName ? opts.fileName(i) : '');
    if (!g.nodes.size) {
      host.innerHTML = '<div class="empty-note">No data movement between tables found in this script.</div>';
      return { highlight() {}, fit() {} };
    }
    const svg = el('svg', { class: 'graph-svg' }, host);
    const defs = el('defs', {}, svg);
    for (const cls of ['insert', 'update', 'delete', 'merge', 'create', 'cursor', 'read']) {
      const m = el('marker', { id: 'arr-' + cls, viewBox: '0 0 10 10', refX: '9', refY: '5', markerWidth: '7', markerHeight: '7', orient: 'auto-start-reverse' }, defs);
      el('path', { d: 'M0,0 L10,5 L0,10 z', class: 'arrow-' + cls }, m);
    }
    const vp = el('g', { class: 'vp' }, svg);
    const gEdges = el('g', { class: 'edges' }, vp);
    const gNodes = el('g', { class: 'nodes' }, vp);
    const edgeEls = new Map();
    const nodeEls = new Map();

    for (const e of g.edges.values()) {
      const a = g.nodes.get(e.from), b = g.nodes.get(e.to);
      const op = dominantOp(e.ops);
      const cls = OP_CLASS[op] || 'read';
      let d, lx, ly;
      if (!e.back) {
        const x1 = a.x + a.w, y1 = a.y + a.h / 2, x2 = b.x - 2, y2 = b.y + b.h / 2;
        const dx = Math.max(40, (x2 - x1) / 2);
        d = `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`;
        lx = (x1 + x2) / 2; ly = (y1 + y2) / 2;
      } else {
        const x1 = a.x + a.w / 2, y1 = a.y + a.h, x2 = b.x + b.w / 2, y2 = b.y + b.h + 2;
        const drop = 46 + Math.abs(x1 - x2) * 0.08;
        d = `M${x1},${y1} C${x1},${y1 + drop} ${x2},${y2 + drop} ${x2},${y2}`;
        lx = (x1 + x2) / 2; ly = Math.max(y1, y2) + drop * 0.75;
      }
      const extOnly = !e.stmts.length && e.ext.length;
      const grp = el('g', { class: 'edge e-' + cls + (extOnly ? ' ext' : ''), 'data-id': e.id }, gEdges);
      el('path', { d, class: 'edge-hit' }, grp);
      el('path', { d, class: 'edge-line', 'marker-end': `url(#arr-${cls})` }, grp);
      const label = [...e.ops].map(o => OP_SHORT[o] || o).join(' · ');
      const t = el('text', { x: lx, y: ly - 5, class: 'edge-label', 'text-anchor': 'middle' }, grp);
      const count = e.stmts.length + e.ext.length;
      t.textContent = (extOnly ? '↪ ' : '') + label + (count > 1 ? ` ×${count}` : '');
      const tip = [...e.stmts].map(i => {
        const s = result.statements[i];
        return `L${s.line}  ${[...e.ops].join('/')}  ${a.obj.name} → ${b.obj.name}`;
      }).concat(e.ext.map(x => `${x.kind === 'trigger' ? 'trigger' : x.kind === 'view' ? 'view' : 'called proc'} ${x.via}  (${fileName(x.fileIdx)} L${x.line})`)).join('\n');
      grp.dataset.tip = tip + '\nClick to see the SQL behind this arrow';
      grp.addEventListener('click', ev => { ev.stopPropagation(); handlers.onEdge && handlers.onEdge(e); });
      edgeEls.set(e.id, grp);
    }

    for (const n of g.nodes.values()) {
      const kind = n.obj.kind;
      const grp = el('g', { class: `node k-${kind}${n.obj.memory ? ' mem' : ''}${n.external ? ' ext' : ''}`, transform: `translate(${n.x},${n.y})`, 'data-key': n.key }, gNodes);
      el('rect', { width: n.w, height: n.h, rx: 9, ry: 9, class: 'node-box' }, grp);
      el('rect', { width: 5, height: n.h - 14, x: 0, y: 7, rx: 2, class: 'node-stripe' }, grp);
      const title = el('text', { x: 14, y: 20, class: 'node-title' }, grp);
      let name = n.obj.name;
      if (name.length > 34) name = name.slice(0, 32) + '…';
      title.textContent = name;
      const sub = el('text', { x: 14, y: 37, class: 'node-sub' }, grp);
      const created = n.ops.has('CREATE') ? ' · created' : '';
      const dropped = n.ops.has('DROP') ? ' · dropped' : '';
      sub.textContent = (n.obj.memory ? '⚡ in-memory ' : '') + (KIND_LABEL[kind] || kind) + created + dropped;
      grp.dataset.tip = `${n.obj.name}\n${KIND_LABEL[kind] || kind}${n.obj.memory ? ' (memory-optimized)' : ''}\nClick to see its SQL`;
      grp.addEventListener('click', ev => { ev.stopPropagation(); handlers.onNode && handlers.onNode(n.key); });
      nodeEls.set(n.key, grp);
    }

    // ---- pan & zoom -------------------------------------------------------
    let view = { x: 0, y: 0, k: 1 };
    const apply = () => vp.setAttribute('transform', `translate(${view.x},${view.y}) scale(${view.k})`);
    const fit = () => {
      const r = svg.getBoundingClientRect();
      const pad = 40;
      const k = Math.min(1.15, (r.width - pad * 2) / Math.max(1, g.width), (r.height - pad * 2) / Math.max(1, g.height + 60));
      view.k = Math.max(0.85, k);
      view.x = g.width * view.k + pad * 2 > r.width ? pad : (r.width - g.width * view.k) / 2;
      view.y = Math.max(pad, (r.height - (g.height + 40) * view.k) / 2);
      apply();
      if (focusSet) panToFocus();
    };
    svg.addEventListener('wheel', ev => {
      ev.preventDefault();
      const r = svg.getBoundingClientRect();
      const mx = ev.clientX - r.left, my = ev.clientY - r.top;
      const f = Math.exp(-ev.deltaY * (ev.ctrlKey ? 0.01 : 0.0018));
      const k = Math.min(4, Math.max(0.1, view.k * f));
      view.x = mx - (mx - view.x) * (k / view.k);
      view.y = my - (my - view.y) * (k / view.k);
      view.k = k;
      apply();
    }, { passive: false });
    let drag = null;
    svg.addEventListener('pointerdown', ev => {
      if (ev.button !== 0) return;
      // remember what was pressed; capture the pointer only once it really drags,
      // otherwise the capture retargets the click away from the block/arrow
      drag = { x: ev.clientX, y: ev.clientY, vx: view.x, vy: view.y, moved: false, id: ev.pointerId, onItem: !!ev.target.closest('.node, .edge') };
    });
    svg.addEventListener('pointermove', ev => {
      if (!drag) return;
      const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
      if (!drag.moved) {
        if (Math.abs(dx) + Math.abs(dy) <= 4) return;
        drag.moved = true;
        svg.classList.add('panning');
        try { svg.setPointerCapture(drag.id); } catch (_) { /* pointer already gone */ }
      }
      view.x = drag.vx + dx; view.y = drag.vy + dy;
      apply();
    });
    const end = ev => {
      if (!drag) return;
      const { moved, onItem } = drag;
      drag = null;
      svg.classList.remove('panning');
      if (moved) {
        // swallow the click that follows a pan so it doesn't select whatever is under the pointer
        const stop = e => { e.stopPropagation(); e.preventDefault(); };
        svg.addEventListener('click', stop, { capture: true, once: true });
        setTimeout(() => svg.removeEventListener('click', stop, { capture: true }), 0);
      } else if (ev.type === 'pointerup' && !onItem) handlers.onBackground && handlers.onBackground();
    };
    svg.addEventListener('pointerup', end);
    svg.addEventListener('pointercancel', end);
    requestAnimationFrame(fit);
    // keep the focused nodes visible when the drawer opens/closes or the window resizes
    if (window.ResizeObserver) {
      let last = 0;
      new ResizeObserver(() => {
        const w = svg.getBoundingClientRect().width;
        if (Math.abs(w - last) > 4) { last = w; if (focusSet) panToFocus(); }
      }).observe(svg);
    }

    function highlight(key, stmtIndex, edgeId) {
      const active = key && nodeEls.has(key);
      const stmtActive = stmtIndex != null;
      const edgeActive = edgeId && edgeEls.has(edgeId);
      svg.classList.toggle('focus', !!(active || stmtActive || edgeActive));
      const keep = new Set();
      const stmtKeep = new Set();
      for (const [id, grp] of edgeEls) {
        const e = g.edges.get(id);
        const byStmt = stmtActive && e.stmts.includes(stmtIndex);
        const on = (active && (e.from === key || e.to === key)) || byStmt || id === edgeId;
        grp.classList.toggle('hl', !!on);
        grp.classList.toggle('sel', id === edgeId || (byStmt && (active || edgeActive)));
        if (on) { keep.add(e.from); keep.add(e.to); }
        if (byStmt) { stmtKeep.add(e.from); stmtKeep.add(e.to); }
      }
      if (active) keep.add(key);
      for (const [k, grp] of nodeEls) {
        grp.classList.toggle('hl', keep.has(k));
        grp.classList.toggle('sel', k === key || (edgeActive && (k === g.edges.get(edgeId).from || k === g.edges.get(edgeId).to)));
      }
      const newFocus = active || edgeActive ? keep : (stmtKeep.size ? stmtKeep : null);
      const changed = !focusSet || !newFocus || focusSet.size !== newFocus.size || [...newFocus].some(k => !focusSet.has(k));
      focusSet = newFocus;
      focusAnchor = active ? [key] : edgeActive ? [g.edges.get(edgeId).from, g.edges.get(edgeId).to] : null;
      if (changed) panToFocus();
    }
    let focusSet = null;
    // bring the focused node and its neighbours into view
    let focusAnchor = null;
    function panToFocus() {
      const keep = focusSet;
      if (!keep || !keep.size) return;
      const r = svg.getBoundingClientRect();
      if (!r.width) return;
      const box = keys => {
        let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
        keys.forEach(k => { const n = g.nodes.get(k); if (!n) return; x1 = Math.min(x1, n.x); y1 = Math.min(y1, n.y); x2 = Math.max(x2, n.x + n.w); y2 = Math.max(y2, n.y + n.h); });
        return { x1, y1, x2, y2 };
      };
      const b = box(keep);
      if (!Number.isFinite(b.x1)) return;
      const inView = bb => view.x + bb.x1 * view.k >= 12 && view.x + bb.x2 * view.k <= r.width - 12 && view.y + bb.y1 * view.k >= 12 && view.y + bb.y2 * view.k <= r.height - 12;
      if (inView(b) && view.k >= 0.7) return;
      const fitK = Math.min((r.width - 60) / (b.x2 - b.x1 || 1), (r.height - 60) / (b.y2 - b.y1 || 1));
      const MIN_READABLE = 0.72;
      let k = Math.min(1, Math.max(view.k, fitK));
      if (fitK >= MIN_READABLE) k = Math.min(k, fitK);
      else k = Math.max(MIN_READABLE, Math.min(view.k, 1));
      // when everything can't fit at a readable size, centre on the clicked block (or arrow)
      const c = fitK >= MIN_READABLE || !focusAnchor ? b : box(focusAnchor);
      view.k = k;
      view.x = r.width / 2 - ((c.x1 + c.x2) / 2) * k;
      view.y = r.height / 2 - ((c.y1 + c.y2) / 2) * k;
      apply();
    }
    return { highlight, fit, graph: g, edge: id => g.edges.get(id) };
  }

  window.SqlGraph = { build, render, RESULT_KEY };
})();
