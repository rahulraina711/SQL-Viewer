// Run with:  node tests/analyzer.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { analyze } = require('../js/analyzer.js');

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed++; } catch (e) { failures.push(name + '\n    ' + e.message); }
}
const opsOf = r => r.statements.map(s => s.ops.map(e => `${e.op} ${e.key}`).join(' + ')).filter(Boolean);
const obj = (r, key) => r.objects.find(o => o.key === key);

test('splits T-SQL statements without semicolons', () => {
  const r = analyze(`
    CREATE TABLE #a (id int)
    INSERT INTO #a SELECT id FROM dbo.Src
    UPDATE #a SET id = id + 1
    DELETE FROM #a WHERE id > 10
    DROP TABLE #a`);
  assert.deepStrictEqual(opsOf(r), ['CREATE #a', 'INSERT #a', 'UPDATE #a', 'DELETE #a', 'DROP #a']);
  assert.deepStrictEqual(r.statements[1].reads, ['src']);
});

test('INSERT ... VALUES followed by SELECT is two statements', () => {
  const r = analyze(`INSERT INTO t (a) VALUES (1)
    SELECT * FROM t`);
  assert.strictEqual(r.statements.length, 2);
});

test('CASE ... END inside UPDATE does not end a block', () => {
  const r = analyze(`BEGIN
    UPDATE t SET a = CASE WHEN b = 1 THEN 2 ELSE 3 END WHERE id = 1
    DELETE FROM u WHERE id = 2
  END`);
  assert.deepStrictEqual(opsOf(r), ['UPDATE t', 'DELETE u']);
});

test('IF / ELSE without BEGIN nests the single statement', () => {
  const r = analyze(`IF @x = 1 INSERT INTO a VALUES (1) ELSE INSERT INTO b VALUES (2)`);
  const ins = r.statements.filter(s => s.type === 'INSERT');
  assert.deepStrictEqual(ins.map(s => s.ctx.map(c => c.kind).join('>')), ['IF', 'ELSE']);
});

test('UPDATE / DELETE via alias resolve to the real table', () => {
  const r = analyze(`UPDATE o SET o.x = 1 FROM dbo.Orders o JOIN dbo.C c ON c.id = o.cid;
    DELETE d FROM #Tmp d JOIN dbo.Orders o ON o.id = d.id;`);
  assert.deepStrictEqual(opsOf(r), ['UPDATE orders', 'DELETE #tmp']);
  assert.deepStrictEqual(r.statements[0].reads, ['c']);
});

test('DELETE through a CTE targets the underlying table', () => {
  const r = analyze(`;WITH d AS (SELECT id, ROW_NUMBER() OVER (ORDER BY id) rn FROM #T) DELETE FROM d WHERE rn > 1`);
  assert.deepStrictEqual(opsOf(r), ['DELETE #t']);
});

test('CTE names are not reported as tables', () => {
  const r = analyze(`WITH a AS (SELECT * FROM x), b AS (SELECT * FROM a JOIN y ON 1=1)
    INSERT INTO z SELECT * FROM b`);
  assert.deepStrictEqual(opsOf(r), ['INSERT z']);
  assert.deepStrictEqual(r.statements[0].reads.sort(), ['x', 'y']);
});

test('SELECT INTO creates and fills a temp table', () => {
  const r = analyze(`SELECT a, b INTO #x FROM dbo.T WHERE a = 1`);
  assert.deepStrictEqual(opsOf(r), ['CREATE #x + INSERT #x']);
});

test('SELECT @var = ... is not SELECT INTO', () => {
  const r = analyze(`SELECT @n = COUNT(*) FROM dbo.T`);
  assert.strictEqual(r.statements[0].ops.length, 0);
  assert.deepStrictEqual(r.statements[0].reads, ['t']);
});

test('OUTPUT ... INTO records an insert into the table variable', () => {
  const r = analyze(`DECLARE @ids TABLE (id int);
    UPDATE dbo.T SET x = 1 OUTPUT inserted.id INTO @ids WHERE y = 2;`);
  const ops = r.statements[1].ops.map(e => e.op + ' ' + e.key);
  assert.deepStrictEqual(ops, ['UPDATE t', 'INSERT @ids']);
});

test('MERGE actions are collected', () => {
  const r = analyze(`MERGE dbo.T AS t USING #S AS s ON t.id = s.id
    WHEN MATCHED THEN UPDATE SET t.v = s.v
    WHEN NOT MATCHED THEN INSERT (id, v) VALUES (s.id, s.v)
    WHEN NOT MATCHED BY SOURCE THEN DELETE;`);
  assert.strictEqual(r.statements.length, 1);
  assert.deepStrictEqual(r.statements[0].ops[0].actions, ['UPDATE', 'INSERT', 'DELETE']);
  assert.deepStrictEqual(r.statements[0].reads, ['#s']);
});

test('memory-optimized tables and table types are flagged', () => {
  const r = analyze(`CREATE TYPE dbo.L AS TABLE (id int PRIMARY KEY NONCLUSTERED) WITH (MEMORY_OPTIMIZED = ON)
    GO
    CREATE TABLE dbo.Cache (id int PRIMARY KEY NONCLUSTERED) WITH (MEMORY_OPTIMIZED = ON, DURABILITY = SCHEMA_ONLY)
    GO
    DECLARE @l dbo.L;
    INSERT INTO @l VALUES (1);`);
  assert.ok(obj(r, 'cache').memory);
  assert.strictEqual(obj(r, 'cache').durability, 'SCHEMA_ONLY');
  assert.ok(obj(r, '@l').memory);
  assert.strictEqual(obj(r, '@l').kind, 'tablevar');
});

test('DROP TABLE IF EXISTS stays one statement', () => {
  const r = analyze(`DROP TABLE IF EXISTS #a, #b
    CREATE TABLE #a (x int)`);
  assert.deepStrictEqual(opsOf(r), ['DROP #a + DROP #b', 'CREATE #a']);
});

test('tempdb..#name and #name are the same object', () => {
  const r = analyze(`CREATE TABLE #t (x int); SELECT * FROM tempdb..#t;`);
  assert.strictEqual(r.objects.filter(o => o.kind === 'temp').length, 1);
});

test('dynamic SQL built from literals is analyzed', () => {
  const r = analyze(`DECLARE @s NVARCHAR(MAX) = N'UPDATE dbo.A SET x = 1 ';
    SET @s = @s + N'WHERE y = 2';
    EXEC sp_executesql @s;
    EXEC (N'DELETE FROM dbo.B WHERE z = 1');`);
  const dyn = r.statements.filter(s => s.dynamicSql);
  assert.strictEqual(dyn.length, 2);
  assert.deepStrictEqual(dyn.map(s => s.ops.map(e => e.op + ' ' + e.key).join()), ['UPDATE a', 'DELETE b']);
});

test('dynamic SQL from unknown variables is flagged', () => {
  const r = analyze(`EXEC sp_executesql @unknown;`);
  assert.ok(r.insights.some(i => /Dynamic SQL/.test(i.message)));
});

test('UPDATE without WHERE on a permanent table warns', () => {
  const r = analyze(`UPDATE dbo.Config SET v = 1;`);
  assert.ok(r.insights.some(i => i.level === 'warn' && /no WHERE/.test(i.message)));
});

test('temp table used after drop warns', () => {
  const r = analyze(`CREATE TABLE #a (x int); DROP TABLE #a; SELECT * FROM #a;`);
  assert.ok(r.insights.some(i => /after it was dropped/.test(i.message)));
});

test('procedure header ends at AS and body statements get its context', () => {
  const r = analyze(`CREATE PROCEDURE dbo.p @a int, @t dbo.L READONLY AS
    SET NOCOUNT ON
    INSERT INTO #x SELECT * FROM @t
  GO
  SELECT 1 FROM dbo.Y`);
  const ins = r.statements.find(s => s.type === 'INSERT');
  assert.strictEqual(ins.ctx[0].kind, 'ROUTINE');
  assert.strictEqual(obj(r, '@t').kind, 'tvp');
  const last = r.statements[r.statements.length - 1];
  assert.strictEqual(last.ctx.length, 0, 'GO ends the procedure');
});

test('trigger header INSERT/UPDATE keywords do not split', () => {
  const r = analyze(`CREATE TRIGGER trg ON dbo.T AFTER INSERT, UPDATE AS
  BEGIN
    INSERT INTO dbo.Audit SELECT * FROM inserted
  END`);
  assert.deepStrictEqual(opsOf(r), ['DEFINE proc:trg', 'INSERT audit']);
  assert.deepStrictEqual(r.statements[1].reads, []);
});

test('cursor lifecycle', () => {
  const r = analyze(`DECLARE c CURSOR FOR SELECT id FROM dbo.T
    OPEN c
    FETCH NEXT FROM c INTO @id
    CLOSE c
    DEALLOCATE c`);
  const c = obj(r, 'cursor:c');
  assert.deepStrictEqual(c.events.map(e => e.op), ['CREATE', 'OPEN', 'FETCH', 'CLOSE', 'DEALLOC']);
  assert.ok(!c.neverDropped);
});

test('table hints, NOLOCK and comma joins', () => {
  const r = analyze(`SELECT * FROM dbo.A a WITH (NOLOCK), dbo.B b, [Sales].[C] AS c WHERE a.id = b.id`);
  assert.deepStrictEqual(r.statements[0].reads, ['a', 'b', 'sales.c']);
});

test('other dialects: CREATE TEMPORARY TABLE / CTAS / ON CONFLICT', () => {
  const r = analyze(`CREATE TEMPORARY TABLE stage AS SELECT * FROM src;
    INSERT INTO tgt SELECT * FROM stage ON CONFLICT (id) DO UPDATE SET v = excluded.v;
    DROP TABLE stage;`);
  assert.strictEqual(obj(r, 'stage').kind, 'temp');
  assert.deepStrictEqual(opsOf(r), ['CREATE stage + INSERT stage', 'INSERT tgt', 'DROP stage']);
});

test('INSERT ... EXEC links the procedure as a source', () => {
  const r = analyze(`INSERT INTO #r EXEC dbo.GetTotals @a, @b`);
  assert.deepStrictEqual(r.statements[0].reads, ['proc:gettotals']);
});

test('sample procedure analyzes end to end', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'samples', 'sample-procedure.sql'), 'utf8');
  const r = analyze(sql);
  assert.ok(r.statements.length > 40);
  assert.strictEqual(obj(r, '##salessummary').neverDropped, true);
  assert.ok(r.insights.some(i => /Global temp table ##SalesSummary/.test(i.message)));
  const dyn = r.statements.find(s => s.dynamicSql);
  assert.ok(dyn && dyn.ops.some(e => e.op === 'INSERT' && e.key === 'archive.dailysales'));
});

test('WHERE and MERGE ON conditions are captured', () => {
  const r = analyze(`UPDATE t SET a = 1 FROM dbo.X t JOIN dbo.Y y ON y.id = t.id WHERE t.s = 'X' AND y.d >= DATEADD(day, -1, GETDATE()) OPTION (RECOMPILE);
    INSERT INTO #a SELECT * FROM b WHERE c = 1 GROUP BY c;
    MERGE dbo.T AS t USING #s s ON t.id = s.id WHEN MATCHED THEN DELETE;`);
  assert.strictEqual(r.statements[0].where, "t.s = 'X' AND y.d >= DATEADD(day, -1, GETDATE())");
  assert.strictEqual(r.statements[1].where, 'c = 1');
  assert.strictEqual(r.statements[2].mergeOn, 't.id = s.id');
});

test('CREATE OR ALTER VIEW stays one statement', () => {
  const r = analyze(`CREATE OR ALTER VIEW dbo.v AS SELECT * FROM dbo.t`);
  assert.strictEqual(r.statements.length, 1);
  assert.deepStrictEqual(r.statements[0].reads, ['t']);
});

test('project: calls, triggers, views and caller-created temp tables across files', () => {
  const P = require('../js/project.js');
  const files = [
    { name: 'main.sql', sql: `CREATE PROCEDURE dbo.Main AS
      CREATE TABLE #work (id int)
      INSERT INTO dbo.Sales SELECT * FROM dbo.vw_Src
      EXEC dbo.Child
      EXEC dbo.Missing
    GO` },
    { name: 'child.sql', sql: `CREATE PROCEDURE dbo.Child AS
      UPDATE dbo.Target SET x = 1 WHERE id IN (SELECT id FROM #work)
    GO` },
    { name: 'objs.sql', sql: `CREATE VIEW dbo.vw_Src AS SELECT * FROM dbo.Raw
    GO
    CREATE TRIGGER dbo.trg ON dbo.Sales AFTER INSERT AS INSERT INTO dbo.SalesAudit SELECT * FROM inserted
    GO` },
  ].map(f => ({ name: f.name, result: analyze(f.sql) }));
  const p = P.build(files);
  assert.deepStrictEqual([...p.routines.keys()].sort(), ['proc:child', 'proc:main', 'proc:trg', 'vw_src']);
  assert.deepStrictEqual([...p.routines.get('proc:child').writes], ['target']);
  assert.deepStrictEqual(p.calledBy.get('proc:child').map(c => c.name), ['dbo.Main']);
  assert.deepStrictEqual([...p.unresolved.keys()], ['proc:missing']);
  const ins = files[1].result.insights.find(i => i.code === 'temp-external');
  assert.ok(/caller dbo\.Main/.test(ins.message), ins.message);
  const insertOp = files[0].result.statements.find(s => s.type === 'INSERT').ops[0];
  assert.deepStrictEqual(P.triggersFor(p, insertOp).map(t => t.name), ['dbo.trg']);
  const ex = P.expand(p, 0);
  assert.deepStrictEqual(ex.routines.map(r => r.name).sort(), ['dbo.Child', 'dbo.trg', 'dbo.vw_Src']);
  const edges = ex.entries.flatMap(e => e.ops.filter(o => ['INSERT', 'UPDATE', 'CREATE'].includes(o.op)).map(o => `${e.reads.join('|')}>${o.key}`));
  assert.ok(edges.includes('sales>salesaudit'), edges.join(' '));
});

/* ---------------- review checks & summary ---------------- */
const Review = require('../js/review.js');
const rules = sql => Review.check(analyze(sql)).map(f => f.rule);
const has = (sql, rule) => assert.ok(rules(sql).includes(rule), `expected ${rule} in ${JSON.stringify(rules(sql))}\n      for: ${sql}`);
const hasNot = (sql, rule) => assert.ok(!rules(sql).includes(rule), `did not expect ${rule}\n      for: ${sql}`);

test('review: = NULL in filters, but not in SET assignments', () => {
  has('SELECT a FROM t WHERE b = NULL', 'eq-null');
  has('IF @x <> NULL PRINT 1', 'eq-null');
  hasNot('UPDATE t SET a = NULL WHERE b = 1', 'eq-null');
  hasNot('SELECT a FROM t WHERE b IS NULL', 'eq-null');
  hasNot('DECLARE @x INT = NULL', 'eq-null');
});

test('review: string types without a length', () => {
  has("DECLARE @s VARCHAR = 'abcdef'", 'str-no-len');
  has('SELECT CAST(a AS NVARCHAR) FROM t', 'str-no-len');
  has('SELECT CONVERT(VARCHAR, a) FROM t', 'str-no-len');
  hasNot('DECLARE @s VARCHAR(20)', 'str-no-len');
  hasNot('SELECT CHAR(65), NCHAR(66)', 'str-no-len');
  hasNot('DECLARE @s NVARCHAR(MAX)', 'str-no-len');
});

test('review: functions on columns in WHERE/ON are non-sargable', () => {
  has('SELECT a FROM t WHERE YEAR(d) = 2024', 'non-sargable');
  has('SELECT a FROM t WHERE ISNULL(t.flag, 0) = 1', 'non-sargable');
  has('SELECT a FROM t JOIN u ON CONVERT(DATE, t.d) = u.d', 'non-sargable');
  hasNot('SELECT a FROM t WHERE d >= DATEADD(day, -1, @x)', 'non-sargable');
  hasNot('SELECT YEAR(d) FROM t WHERE d >= @x', 'non-sargable');
});

test('review: @@ROWCOUNT, @@IDENTITY, TOP, NOT IN, LIKE, COUNT(*)', () => {
  has("UPDATE t SET a = 1 WHERE b = 2\nPRINT 'done'\nIF @@ROWCOUNT = 0 RETURN", 'rowcount');
  hasNot('UPDATE t SET a = 1 WHERE b = 2\nSET @n = @@ROWCOUNT', 'rowcount');
  hasNot('UPDATE t SET a = 1 WHERE b = 2\nIF @@ROWCOUNT = 0 RETURN', 'rowcount');
  has('INSERT INTO t (a) VALUES (1)\nSELECT @id = @@IDENTITY', 'identity');
  has('SELECT TOP 10 a FROM t', 'top-no-order');
  hasNot('SELECT TOP 10 a FROM t ORDER BY a', 'top-no-order');
  hasNot('IF EXISTS (SELECT TOP 1 a FROM t) PRINT 1', 'top-no-order');
  has('SELECT a FROM t WHERE id NOT IN (SELECT id FROM u)', 'not-in-null');
  has("SELECT a FROM t WHERE name LIKE '%son'", 'leading-wildcard');
  hasNot("SELECT a FROM t WHERE name LIKE 'son%'", 'leading-wildcard');
  has('IF (SELECT COUNT(*) FROM t WHERE a = 1) > 0 PRINT 1', 'count-exists');
});

test('review: SELECT * in INSERT and result sets; SELECT * INTO is fine', () => {
  has('INSERT INTO dbo.Target SELECT * FROM dbo.Src', 'select-star-insert');
  has('SELECT * FROM dbo.Src', 'select-star');
  hasNot('SELECT * INTO #copy FROM dbo.Src', 'select-star');
  hasNot('SELECT * INTO #copy FROM dbo.Src', 'select-star-insert');
  hasNot('IF EXISTS (SELECT * FROM t) PRINT 1', 'select-star');
});

test('review: transactions, CATCH and ROLLBACK', () => {
  has('CREATE PROCEDURE p AS\nBEGIN\nBEGIN TRAN\nUPDATE a SET x = 1 WHERE id = 1\nCOMMIT\nEND', 'tran-no-catch');
  hasNot('CREATE PROCEDURE p AS\nBEGIN\nSET XACT_ABORT ON\nBEGIN TRAN\nUPDATE a SET x = 1 WHERE id = 1\nCOMMIT\nEND', 'tran-no-catch');
  const swallow = 'CREATE PROCEDURE p AS\nBEGIN\nBEGIN TRY\nBEGIN TRAN\nUPDATE a SET x = 1 WHERE id = 1\nCOMMIT\nEND TRY\nBEGIN CATCH\nROLLBACK\nINSERT INTO dbo.Err (m) VALUES (ERROR_MESSAGE())\nEND CATCH\nEND';
  has(swallow, 'catch-swallow');
  has(swallow, 'rollback-unguarded');
  const good = swallow.replace('ROLLBACK', 'IF @@TRANCOUNT > 0 ROLLBACK').replace('END CATCH', ';THROW\nEND CATCH');
  hasNot(good, 'catch-swallow');
  hasNot(good, 'rollback-unguarded');
  has('CREATE PROCEDURE p AS\nBEGIN\nUPDATE a SET x = 1 WHERE id = 1\nUPDATE b SET y = 1 WHERE id = 1\nEND', 'no-tran');
});

test('review: SQL injection only for unquoted string parameters', () => {
  has("CREATE PROCEDURE p @t NVARCHAR(100) AS\nBEGIN\nDECLARE @sql NVARCHAR(MAX)\nSET @sql = N'SELECT * FROM ' + @t\nEXEC sp_executesql @sql\nEND", 'injection');
  has("CREATE PROCEDURE p @w VARCHAR(100) AS\nBEGIN\nEXEC ('SELECT a FROM t WHERE ' + @w)\nEND", 'injection');
  hasNot("CREATE PROCEDURE p @t NVARCHAR(100) AS\nBEGIN\nDECLARE @sql NVARCHAR(MAX)\nSET @sql = N'SELECT * FROM ' + QUOTENAME(@t)\nEXEC sp_executesql @sql\nEND", 'injection');
  hasNot("CREATE PROCEDURE p @id INT AS\nBEGIN\nDECLARE @sql NVARCHAR(MAX)\nSET @sql = N'SELECT a FROM t WHERE id = @id'\nEXEC sp_executesql @sql, N'@id INT', @id = @id\nEND", 'injection');
});

test('review: NOCOUNT, unused parameters, cursors, NOLOCK', () => {
  has('CREATE PROCEDURE p @a INT, @b INT AS\nBEGIN\nSELECT x FROM t WHERE id = @a\nEND', 'unused-param');
  has('CREATE PROCEDURE p AS\nBEGIN\nUPDATE t SET a = 1 WHERE b = 1\nSELECT 1\nEND', 'nocount');
  hasNot('CREATE PROCEDURE p AS\nBEGIN\nSET NOCOUNT ON\nUPDATE t SET a = 1 WHERE b = 1\nEND', 'nocount');
  has('DECLARE c CURSOR FOR SELECT a FROM t\nOPEN c', 'cursor-options');
  hasNot('DECLARE c CURSOR LOCAL FAST_FORWARD FOR SELECT a FROM t\nOPEN c', 'cursor-options');
  const f = Review.check(analyze('SELECT a FROM dbo.Orders o WITH (NOLOCK) JOIN x ON x.id = o.id')).find(x => x.rule === 'nolock');
  assert.ok(f && /dbo\.Orders/.test(f.message), f && f.message);
});

test('summary: sample procedure in plain English', () => {
  const r = analyze(fs.readFileSync(path.join(__dirname, '..', 'samples', 'sample-procedure.sql'), 'utf8'));
  const sum = Review.summarize(r);
  const p = sum.find(u => u.kind === 'procedure');
  assert.ok(p, 'procedure unit');
  const text = segs => segs.map(x => (typeof x === 'string' ? x : x.k || x.label || '')).join('');
  const head = text(p.headline);
  assert.ok(/changes 6 permanent tables/.test(head), head);
  assert.ok(/returns 2 result sets/.test(head), head);
  const steps = p.steps.map(st => st.parts.map(x => text(x.segs)).join('; '));
  assert.ok(steps.some(x => /^Creates and loads #orders from orders/.test(x)), steps.join('\n'));
  assert.ok(steps.some(x => /^Cleans up: drops/.test(x)), steps.join('\n'));
  const tran = p.tran.map(text).join(' ');
  assert.ok(/run in one transaction inside TRY/.test(tran) && /rolls back/.test(tran) && /re-throws/.test(tran), tran);
});

console.log(`${passed} passed, ${failures.length} failed`);
if (failures.length) { console.log('\n' + failures.map(f => '✗ ' + f).join('\n')); process.exit(1); }
