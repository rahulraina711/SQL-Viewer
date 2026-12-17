/* Reporting view and the audit trigger on dbo.DailySales. */
CREATE OR ALTER VIEW dbo.vw_StoreSales
AS
SELECT d.SalesDate, d.StoreId, s.StoreName, s.Region, d.Revenue
FROM dbo.DailySales d
JOIN dbo.Stores s ON s.StoreId = d.StoreId;
GO

CREATE OR ALTER TRIGGER dbo.trg_DailySales_Audit
ON dbo.DailySales
AFTER INSERT, UPDATE, DELETE
AS
BEGIN
    SET NOCOUNT ON;

    INSERT INTO dbo.DailySalesAudit (SalesDate, StoreId, Action, ChangedAt)
    SELECT COALESCE(i.SalesDate, d.SalesDate),
           COALESCE(i.StoreId, d.StoreId),
           CASE WHEN d.StoreId IS NULL THEN 'I'
                WHEN i.StoreId IS NULL THEN 'D'
                ELSE 'U' END,
           SYSUTCDATETIME()
    FROM inserted i
    FULL JOIN deleted d ON d.SalesDate = i.SalesDate AND d.StoreId = i.StoreId;
END
GO
