/* Returns revenue per store for the date range.
   Reads #Orders, which its caller (usp_RebuildDailySales) creates. */
CREATE OR ALTER PROCEDURE dbo.usp_GetStoreTotals
    @FromDate DATE,
    @ToDate   DATE
AS
BEGIN
    SET NOCOUNT ON;

    SELECT ss.StoreId, SUM(ss.Revenue) AS Revenue
    FROM dbo.vw_StoreSales ss
    WHERE ss.SalesDate BETWEEN @FromDate AND @ToDate
      AND EXISTS (SELECT 1 FROM #Orders o WHERE o.StoreId = ss.StoreId)
    GROUP BY ss.StoreId;
END
GO
