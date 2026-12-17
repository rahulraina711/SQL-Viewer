/* =============================================================
   Sample: nightly sales summary rebuild
   Shows temp tables, a global temp table, table variables,
   a memory-optimized table type & table, CTE deletes, MERGE,
   a cursor, TRY/CATCH + transaction and dynamic SQL.
   ============================================================= */
CREATE TYPE dbo.IdList AS TABLE
(
    Id INT NOT NULL PRIMARY KEY NONCLUSTERED
) WITH (MEMORY_OPTIMIZED = ON);
GO

CREATE TABLE dbo.SalesCache
(
    SalesDate DATE NOT NULL,
    StoreId   INT  NOT NULL,
    Revenue   DECIMAL(18,2),
    CONSTRAINT PK_SalesCache PRIMARY KEY NONCLUSTERED (SalesDate, StoreId)
) WITH (MEMORY_OPTIMIZED = ON, DURABILITY = SCHEMA_ONLY);
GO

CREATE OR ALTER PROCEDURE dbo.usp_RebuildDailySales
    @FromDate   DATE,
    @ToDate     DATE,
    @StoreIds   dbo.IdList READONLY,
    @Debug      BIT = 0
AS
BEGIN
    SET NOCOUNT ON;
    SET XACT_ABORT ON;

    DECLARE @RowCount INT = 0,
            @BatchId  UNIQUEIDENTIFIER = NEWID(),
            @sql      NVARCHAR(MAX);

    DECLARE @Rejected TABLE
    (
        OrderId INT,
        Reason  NVARCHAR(200)
    );

    DECLARE @ChangedStores dbo.IdList;   -- memory-optimized table variable

    IF OBJECT_ID('tempdb..#Orders') IS NOT NULL
        DROP TABLE #Orders;

    CREATE TABLE #Orders
    (
        OrderId     INT PRIMARY KEY,
        CustomerId  INT,
        StoreId     INT,
        OrderDate   DATE,
        Amount      DECIMAL(18,2),
        Status      VARCHAR(20)
    );

    -- 1. Stage the orders in range
    INSERT INTO #Orders (OrderId, CustomerId, StoreId, OrderDate, Amount, Status)
    SELECT o.OrderId, o.CustomerId, o.StoreId, o.OrderDate, o.TotalAmount, o.Status
    FROM dbo.Orders o WITH (NOLOCK)
    JOIN @StoreIds s ON s.Id = o.StoreId
    WHERE o.OrderDate BETWEEN @FromDate AND @ToDate;

    SET @RowCount = @@ROWCOUNT;

    -- 2. Customer attributes via SELECT INTO
    SELECT c.CustomerId, c.Segment, c.Region
    INTO #Customers
    FROM dbo.Customers c
    WHERE EXISTS (SELECT 1 FROM #Orders t WHERE t.CustomerId = c.CustomerId);

    CREATE NONCLUSTERED INDEX IX_Customers ON #Customers (CustomerId);

    -- 3. Remove duplicate lines
    ;WITH Dupes AS
    (
        SELECT OrderId,
               ROW_NUMBER() OVER (PARTITION BY OrderId ORDER BY OrderDate DESC) AS rn
        FROM #Orders
    )
    DELETE FROM Dupes WHERE rn > 1;

    -- 4. Reject cancelled orders, keeping a record of them
    DELETE o
    OUTPUT deleted.OrderId, N'Cancelled' INTO @Rejected (OrderId, Reason)
    FROM #Orders o
    WHERE o.Status = 'CANCELLED';

    -- 5. Apply currency adjustments
    UPDATE t
    SET t.Amount = t.Amount * fx.Rate,
        t.Status = CASE WHEN fx.Rate <> 1 THEN 'ADJUSTED' ELSE t.Status END
    FROM #Orders t
    JOIN dbo.FxRates fx ON fx.StoreId = t.StoreId AND fx.RateDate = t.OrderDate;

    IF @Debug = 1
        SELECT * FROM #Orders;

    -- 6. Summary in a global temp table for the reporting job
    IF OBJECT_ID('tempdb..##SalesSummary') IS NOT NULL
        DROP TABLE ##SalesSummary;

    SELECT o.OrderDate, o.StoreId, c.Region,
           SUM(o.Amount) AS Revenue, COUNT(*) AS OrderCount
    INTO ##SalesSummary
    FROM #Orders o
    JOIN #Customers c ON c.CustomerId = o.CustomerId
    GROUP BY o.OrderDate, o.StoreId, c.Region;

    BEGIN TRY
        BEGIN TRANSACTION;

        DELETE FROM dbo.DailySales
        WHERE SalesDate BETWEEN @FromDate AND @ToDate;

        MERGE dbo.DailySales AS tgt
        USING ##SalesSummary AS src
            ON tgt.SalesDate = src.OrderDate AND tgt.StoreId = src.StoreId
        WHEN MATCHED THEN
            UPDATE SET tgt.Revenue = src.Revenue, tgt.OrderCount = src.OrderCount
        WHEN NOT MATCHED BY TARGET THEN
            INSERT (SalesDate, StoreId, Region, Revenue, OrderCount)
            VALUES (src.OrderDate, src.StoreId, src.Region, src.Revenue, src.OrderCount)
        OUTPUT inserted.StoreId INTO @ChangedStores (Id);

        INSERT INTO dbo.SalesCache (SalesDate, StoreId, Revenue)
        SELECT OrderDate, StoreId, SUM(Revenue)
        FROM ##SalesSummary
        GROUP BY OrderDate, StoreId;

        INSERT INTO dbo.EtlAudit (BatchId, ProcName, RowsLoaded, RunAt)
        VALUES (@BatchId, OBJECT_NAME(@@PROCID), @RowCount, SYSUTCDATETIME());

        UPDATE dbo.EtlControl
        SET LastRunDate = @ToDate;

        COMMIT TRANSACTION;
    END TRY
    BEGIN CATCH
        IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;

        INSERT INTO dbo.EtlErrors (BatchId, ErrorNumber, ErrorMessage)
        VALUES (@BatchId, ERROR_NUMBER(), ERROR_MESSAGE());

        THROW;
    END CATCH;

    -- 7. Log every rejected order (cursor)
    DECLARE reject_cursor CURSOR LOCAL FAST_FORWARD FOR
        SELECT OrderId, Reason FROM @Rejected;
    DECLARE @OrderId INT, @Reason NVARCHAR(200);

    OPEN reject_cursor;
    FETCH NEXT FROM reject_cursor INTO @OrderId, @Reason;
    WHILE @@FETCH_STATUS = 0
    BEGIN
        EXEC dbo.usp_LogRejection @OrderId = @OrderId, @Reason = @Reason;
        FETCH NEXT FROM reject_cursor INTO @OrderId, @Reason;
    END
    CLOSE reject_cursor;
    -- (no DEALLOCATE)

    -- 8. Archive old rows with dynamic SQL
    SET @sql = N'INSERT INTO archive.DailySales SELECT * FROM dbo.DailySales '
             + N'WHERE SalesDate < DATEADD(year, -2, GETDATE());';
    EXEC sp_executesql @sql;

    -- 9. Hand results back to the caller
    CREATE TABLE #Result (StoreId INT, Revenue DECIMAL(18,2));
    INSERT INTO #Result EXEC dbo.usp_GetStoreTotals @FromDate, @ToDate;

    SELECT r.StoreId, r.Revenue
    FROM #Result r
    JOIN @ChangedStores cs ON cs.Id = r.StoreId
    ORDER BY r.Revenue DESC;

    DROP TABLE #Orders;
    DROP TABLE #Result;
    -- #Customers is left for the session to clean up
END
GO
