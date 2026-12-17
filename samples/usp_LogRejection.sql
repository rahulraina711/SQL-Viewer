/* Records a rejected order and flags it on the source table. */
CREATE OR ALTER PROCEDURE dbo.usp_LogRejection
    @OrderId INT,
    @Reason  NVARCHAR(200)
AS
BEGIN
    SET NOCOUNT ON;

    INSERT INTO dbo.RejectionLog (OrderId, Reason, LoggedAt)
    VALUES (@OrderId, @Reason, SYSUTCDATETIME());

    UPDATE dbo.Orders
    SET Status = 'REJECTED', UpdatedAt = SYSUTCDATETIME()
    WHERE OrderId = @OrderId
      AND Status <> 'REJECTED';
END
GO
