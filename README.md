# SQL Viewer

Paste or open a long SQL script or stored procedure and see what it does: what gets **inserted / updated / deleted / merged where**, when **#temp tables, ##global temp tables, @table variables, cursors and memory-optimized (in-memory) tables** are created and dropped, and how data flows between tables.

Everything runs locally in your browser. No server, no build step, no dependencies, and your SQL is never uploaded.

## Run it

Open `index.html` in a browser (double-click it). That's all.

- **Open files** / **Open folder**, or drag files or a whole folder onto the page. UTF-16 files saved by SSMS work.
- **Paste / edit** to paste SQL. It is analyzed as you type. Press `⌘/Ctrl + Enter` to switch to the visual view.
- **Load sample** loads a 4-file sample: a main procedure, the two procs it calls, and a view plus an audit trigger.
- Your workspace (all open files) is remembered in your browser's local storage.

### Working with several files

Load a procedure together with the procs, views and triggers it uses (or just open the whole folder). Use the file switcher at the top of the code pane (`‹ ›`, or click the name to filter). Then:

- **`EXEC dbo.X`** rows show what `X` writes, reads and calls, with a link to its definition. If its file isn't loaded, the row says so.
- **Writes to a table with a trigger** show `↯ fires trigger …` and what the trigger writes.
- **Data flow** has a *follow calls / triggers / views* toggle that draws the whole chain across files. Cross-file links are dashed. Click one to open where it happens.
- **#temp tables a callee uses but its caller creates** are explained ("the caller dbo.Main creates it") instead of being flagged.
- The **Project** tab lists every procedure, function, trigger and view, with *called by*, *calls*, *writes* and *reads*. It also lists procs that are called but not loaded, and procs defined in more than one file.

Every UPDATE, DELETE, INSERT…SELECT and SELECT INTO shows its **WHERE** condition (and MERGE its **ON** condition) under the row; the full text is in the detail panel.

### Share it on your Wi-Fi

```
./serve.sh          # or: ./serve.sh 9000 for another port
```

It prints the address to open on other devices on the same network (for example `http://192.168.x.x:8080`). Press Ctrl+C to stop. Only the app's files are served. SQL you open on another device is analyzed in that device's browser.

## Views

| View | What it shows |
|---|---|
| **Code** (left) | Syntax-highlighted source. A gutter badge on each statement (`INS`, `UPD`, `DEL`, `MRG`, `CRT`, `DRP`, `INTO`…) and a colored bar show what each block of code does. Click a line to select its statement; double-click a table name to focus on it. |
| **Summary** | Each procedure, function, trigger and view in plain English: what it changes, reads, calls and returns; a numbered step-by-step list (with WHERE conditions, IF/loop/error context and line links); how transactions and errors are handled; and its review findings. |
| **Flow** | Each statement in order, indented under its `IF` / `ELSE` / `WHILE` / `TRY` / `CATCH` / procedure. Every row reads as *operation → target ← sources*, with columns, MERGE actions, OUTPUT INTO and warnings. |
| **Lifecycle** | One swimlane per object (#temp, ##global, @table var, TVP, cursor, table). Columns are statements. Each lane shows where the object is created, inserted into, updated, deleted from, read and dropped. A bar shows how long it exists; a fading bar means it is never dropped. |
| **Data flow** | A graph from source tables through staging tables to final targets, including `INSERT … EXEC` procedure outputs and result sets returned to the caller. Scroll to zoom, drag to pan. **Click a block** to open a side panel with the full SQL that fills, changes, drops and reads it (grouped, highlighted, including statements in called procs and triggers in other files). **Click an arrow** to see just the statements that move data along it. `‹ ›` or `↑ ↓` step through them and jump the code pane to each; drag the panel edge to resize it. |
| **Objects** | A table of every object with its kind, created/dropped line, and counts of inserts, updates, deletes, merges, truncates and reads. |
| **Project** | Every procedure, function, trigger and view across the loaded files, with *called by*, *calls*, *writes* and *reads*. |
| **Insights** | Review findings grouped as *Likely bugs*, *Data safety & errors*, *Performance*, *Maintainability*, *Temp tables & cursors* and *Notes*. Each has a line link and a *why* explaining the risk and the fix; *mute* hides a rule you don't care about (remembered in the browser). Findings also appear under their statement in Flow. |

Click any object chip to **focus** on it everywhere. Flow is then filtered to the statements that touch it, its code is highlighted, and the detail panel lists its full timeline. Keyboard: `↑/↓` (or `j/k`) to step through statements, `1–5` to switch tabs, `Esc` to clear.

## What the analyzer understands

Its main target is T-SQL (SQL Server), and it also covers common Postgres, MySQL and Oracle syntax:

- Statements without semicolons, `GO` batches, `BEGIN/END`, `IF/ELSE` with or without `BEGIN`, `WHILE`, `TRY/CATCH`, and `CASE … END` inside statements
- `CREATE PROCEDURE/FUNCTION/TRIGGER` headers, parameters, and table-valued parameters (`READONLY`)
- `#temp`, `##global`, `tempdb..#t`, `@table` variables, `DECLARE @t dbo.TableType`, `CREATE TEMP/TEMPORARY TABLE`, CTAS
- `MEMORY_OPTIMIZED = ON` tables and table types (plus `DURABILITY`), and MySQL `ENGINE=MEMORY`
- `INSERT … SELECT / VALUES / EXEC`, `SELECT … INTO`, `UPDATE`/`DELETE` through an alias (`UPDATE t … FROM dbo.X t JOIN …`) or through a CTE, `MERGE` (with its INSERT/UPDATE/DELETE actions), `OUTPUT … INTO`, `TRUNCATE`, `DROP … IF EXISTS`, indexes
- Cursors (`DECLARE/OPEN/FETCH/CLOSE/DEALLOCATE`) and transactions
- Dynamic SQL: `EXEC('…')` and `sp_executesql` are analyzed when the text can be traced to string literals, including `SET @sql = @sql + N'…'`. Otherwise they are flagged.

It is a static analyzer rather than a full SQL parser. Unusual syntax may be summarized loosely, but it never stops the rest of the script from being analyzed.

## Files

```
index.html              the app
css/app.css             styles (follows the system light/dark setting)
js/analyzer.js          tokenizer, statement splitter, object/operation extraction (also runs in Node)
js/project.js           cross-file index: calls, callers, triggers, views (also runs in Node)
js/review.js            plain-English summary + review checks (also runs in Node)
js/graph.js             data-flow graph layout + SVG rendering
js/app.js               UI
js/sample.js            embedded copy of samples/*.sql (regenerate: node tools-build-sample.js)
tests/analyzer.test.js  run with: node tests/analyzer.test.js
```

URL options: `index.html#sample&tab=lifecycle` opens the sample on a specific tab (`summary`, `flow`, `lifecycle`, `graph`, `objects`, `insights`, `project`).

## Review checks

| Category | Checks |
|---|---|
| Likely bugs | `= NULL` / `<> NULL` comparisons · `VARCHAR`/`NVARCHAR`/`CHAR` without a length (1 char, or 30 in CAST/CONVERT) · `@@ROWCOUNT` read after a SET/PRINT/IF/COMMIT has reset it · `@@IDENTITY` · `TOP` without `ORDER BY` · `NOT IN (SELECT …)` · temp objects used after DROP or created twice |
| Data safety & errors | UPDATE/DELETE without WHERE · BEGIN TRAN with no TRY/CATCH and XACT_ABORT off · CATCH that doesn't re-throw · ROLLBACK not guarded by `@@TRANCOUNT` · several permanent-table writes with no transaction · writes outside the procedure's transaction · `NOLOCK` · string parameters concatenated into dynamic SQL (SQL injection) |
| Performance | functions wrapped around columns in WHERE/JOIN ON (`YEAR(col) = …`, `ISNULL(col, …) = …`) · `LIKE '%…'` · `IF (SELECT COUNT(*) …) > 0` · row-by-row cursors · cursors without `LOCAL FAST_FORWARD` |
| Maintainability | `INSERT … SELECT *` · `SELECT *` result sets · missing `SET NOCOUNT ON` · unused parameters |

Checks work from the script text alone: they can't see table schemas, indexes or data, so a finding is a prompt to look, not a verdict. Implicit type conversions aren't checked because column types of existing tables aren't known.
