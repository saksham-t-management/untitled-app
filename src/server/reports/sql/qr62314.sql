/*QR62314 Practice Production and Collections*/

/*---------------------DO NOT MODIFY BELOW THIS LINE---------------------*/
/*Query code written/modified 07/10/2025:SalinaK, 07/14/2025:SalinaK*/

/*
SPECIFICATIONS
Overall Goal:
This query is intended to assess production and collection rates for the practice and production, exam, and referral counts for providers.
This query is broken out into multiple sections.

Section 1
Goal:
This section is intended to assess production and collection rates for the practice.

Limitations and Conditions:
Each line will show totals for the current date, month-to-date, and year-to-date.
Each total line will show if there is a transaction(1) with a transaction date(2) in the year up to, and including, the date the report is run.

Columns:
When you run the query, you will see 8 columns: RowType, Gross Production, Adjustment, Writeoffs, Net Production, Collections, Ratio, and NP

- RowType will display 'Current' for the current date total line, 'MTD' for the month-to-date total line, and 'YTD' for the year-to-date total line.

- Gross Production will show the sum of full procedure fees on completed procedures with a procedure date in each total line's respective date range(3).

- Adjustment will show the sum of adjustment amounts on adjustments with an adjustment date in each total line's respective date range.

- Writeoffs will show the sum of writeoff amounts on Received and Supplemental claim procedures with an insurance payment date in each total line's respective date range.

- Net Production will show the net production for each total line. See Calculations for more details on how net production is calculated.

- Collections will show the sum of patient payments with a payment date in each total line's respective date range, plus the sum of finalized insurance payments with a claim payment check date in each total line's respective date range.

- Ratio will show the collection-to-production ratio for each total line's respective date range. See Calculations for more details on how the collection-to-production ratio is calculated.

-  NP will show the count of distinct patients whose first completed procedure, excluding missed/cancelled procedure codes(4), has a procedure date in each total line's respective date range.

Section 2:
Goal:
This section is intended to assess production, exam, and referral counts for providers.

Limitations and Conditions:
Each line will show a provider. There will be a line of column headers before the first provider.
Each provider will show if they are the provider on a transaction with a transaction date in the year up to, and including, the date the report is run. Additionally, the provider must not be marked as 'Hidden' or 'Hidden on Reports'. The column headers line will show if there is at least one transaction.

Columns:
When you run the query, you will see 18 columns: Provider, Daily D0120, Daily D0140, Daily D0150, Daily Perio - ZCA031, Daily Endo - ZCA032, Daily Ortho - ZCA033, Daily OS - ZCA034, Daily Production, MTD D0120, MTD D0140, MTD D0150, MTD Perio - ZCA031, MTD Endo - ZCA032, MTD Ortho - ZCA033, MTD OS - ZCA034, MTD Production, and YTD Production

- Provider will show the provider abbreviation for each provider. It will display 'Provider' for the column headers line.

- Daily D0120 will show the count of completed procedures with a procedure date of the current date and a procedure code of D0120 for each provider. It will display 'Daily D0120' for the column headers line.

- Daily D0140 will show the count of completed procedures with a procedure date of the current date and a procedure code of D0140 for each provider. It will display 'Daily D0140' for the column headers line.

- Daily D0150 will show the count of completed procedures with a procedure date of the current date and a procedure code of D0150 for each provider. It will display 'Daily D0150' for the column headers line.

- Daily Perio - ZCA031 will show the count of completed procedures with a procedure date of the current date and a procedure code of ZCA031 for each provider. It will display 'Daily Perio - ZCA031' for the column headers line.

- Daily Endo - ZCA032 will show the count of completed procedures with a procedure date of the current date and a procedure code of ZCA032 for each provider. It will display 'Daily Endo - ZCA032' for the column headers line.

- Daily Ortho - ZCA033 will show the count of completed procedures with a procedure date of the current date and a procedure code of ZCA033 for each provider. It will display 'Daily Ortho - ZCA033' for the column headers line.

- Daily OS - ZCA034 will show the count of completed procedures with a procedure date of the current date and a procedure code of ZCA034 for each provider. It will display 'Daily OS - ZCA034' for the column headers line.

- Daily Production will show the net production on the current date for each provider. It will display 'Daily Production' for the column headers line. See Calculations for more details on how net production is calculated.

- MTD D0120 will show the count of completed procedures with a procedure date in the month-to-date and a procedure code of D0120 for each provider. It will display 'MTD D0120' for the column headers line.

- MTD D0140 will show the count of completed procedures with a procedure date in the month-to-date and a procedure code of D0140 for each provider. It will display 'MTD D0140' for the column headers line.

- MTD D0150 will show the count of completed procedures with a procedure date in the month-to-date and a procedure code of D0150 for each provider. It will display 'MTD D0150' for the column headers line.

- MTD Perio - ZCA031 will show the count of completed procedures with a procedure date in the month-to-date and a procedure code of ZCA031 for each provider. It will display 'MTD Perio - ZCA031' for the column headers line.

- MTD Endo - ZCA032 will show the count of completed procedures with a procedure date in the month-to-date and a procedure code of ZCA032 for each provider. It will display 'MTD Endo - ZCA032' for the column headers line.

- MTD Ortho - ZCA033 will show the count of completed procedures with a procedure date in the month-to-date and a procedure code of ZCA033 for each provider. It will display 'MTD Ortho - ZCA033' for the column headers line.

- MTD OS - ZCA034 will show the count of completed procedures with a procedure date in the month-to-date and a procedure code of ZCA034 for each provider. It will display 'MTD OS - ZCA034' for the column headers line.

- MTD Production will show the net production in the month-to-date for each provider. It will display 'MTD Production' for the column headers line. See Calculations for more details on how net production is calculated.

-  YTD Production will show the net production in the year-to-date for each provider. It will display 'YTD Production' for the column headers line. See Calculations for more details on how net production is calculated.

Considerations:
- The first column in this section, Provider, will start in the second column of section 1, Gross Production.

Specification Differences:
These specifications differ from the initially submitted request in that we are including year-to-date production, we are changing the way adjustments and writeoffs are considered in the provider production totals, and we are changing the way new patients are considered in the first section. These changes were made because they give more detail for the data being considered. These changes also allow the query to match the logic of the internal reports within Open Dental.

These specifications differ from QR39578 in the following ways:
	1. We are changing the name of the Adjustments column in section 1 to Adjustment to prevent it from automatically formatting the values in the user query window.
	2. We are changing the way new patients are defined in the NP column in section 1 so that it matches the logic of the internal New Patients report.
	3. We are adding a column for YTD production totals for each provider in section 2.
	4. We are adding columns for Daily and MTD counts for four referral procedure codes to section 2.
	5. We are not requiring adjustments and writeoffs to be attached to completed procedures with a procedure date in the same date range for the provider production totals in section 2.

Overall Considerations:
- Based on QR39578

Technical Details:
- Global (1) Transactions are completed procedures, adjustments, writeoffs, patient payments, and insurance payments.

- Global (2) Transaction dates are as follows: procedure date for completed procedures, adjustment date for adjustments, insurance payment date for writeoffs, payment date for patient payments, and claim payment check date for insurance payments.

- Global (3) The date used for the current date is the date the report is run. The date range used for the month-to-date is the first day of the month up to, and including, the date the report is run. The date range used for the year-to-date is the first day of the year up to, and including, the date the report is run.

- Section 1 (4) Missed/cancelled procedure codes are D9986 and D9987.

Calculations:
- Section 1 Net Production: Gross Production + Adjustments - Writeoffs

- Section 1 Ratio: (Collections / Net Production) * 100. Rounded to the nearest whole number, with a percentage symbol appended to the end.

- Section 2 Daily/MTD/YTD Production: The sum of full procedure fees on completed procedures for each provider + the sum of adjustment amounts on adjustments for each provider - the sum of writeoff amounts on Received and Supplemental claim procedures for each provider. The date range used will reflect each respective date range (current date, month-to-date, year-to-date).
*/
#
SET @AsOf=CURDATE();
#
SET @MoFrom=DATE_FORMAT(@AsOf,'%Y-%m-01'), @YrFrom=DATE_FORMAT(@AsOf,'%Y-01-01');

/*Broken appointment codes*/
SELECT
	GROUP_CONCAT(DISTINCT pc.CodeNum) INTO @Broken
FROM procedurecode pc
WHERE pc.ProcCode IN ('D9986','D9987');

SELECT
	dup.RowType
	,(CASE
		WHEN dup.Label = 'Cur' THEN FORMAT(CAST(SUM(IF(core.TranDate = DATE(@AsOf),core.ProcFee,0)) AS DECIMAL(14,2)),2)
		WHEN dup.Label = 'Mo' THEN FORMAT(CAST(SUM(IF(core.TranDate BETWEEN DATE(@MoFrom) AND DATE(@AsOf),core.ProcFee,0)) AS DECIMAL(14,2)),2)
		WHEN dup.Label = 'Yr' THEN FORMAT(CAST(SUM(IFNULL(core.ProcFee,0)) AS DECIMAL(14,2)),2)
		WHEN dup.Label = 'ProvHeaders' THEN 'Provider'
		WHEN dup.Label = 'ProvRows' THEN pr.Abbr
	END) AS 'Gross Production'
	,(CASE
		WHEN dup.Label = 'Cur' THEN FORMAT(CAST(SUM(IF(core.TranDate = DATE(@AsOf),core.Adj,0)) AS DECIMAL(14,2)),2)
		WHEN dup.Label = 'Mo' THEN FORMAT(CAST(SUM(IF(core.TranDate BETWEEN DATE(@MoFrom) AND DATE(@AsOf),core.Adj,0)) AS DECIMAL(14,2)),2)
		WHEN dup.Label = 'Yr' THEN FORMAT(CAST(SUM(IFNULL(core.Adj,0)) AS DECIMAL(14,2)),2)
		WHEN dup.Label = 'ProvHeaders' THEN'Daily D0120'
		WHEN dup.Label = 'ProvRows' THEN COUNT(DISTINCT IF(core.ProcCode = 'D0120' AND core.TranDate = DATE(@AsOf),core.TranID,NULL))
	END) AS 'Adjustment'
	,(CASE
		WHEN dup.Label = 'Cur' THEN FORMAT(CAST(SUM(IF(core.TranDate = DATE(@AsOf),core.Wo,0)) AS DECIMAL(14,2)),2)
		WHEN dup.Label = 'Mo' THEN FORMAT(CAST(SUM(IF(core.TranDate BETWEEN DATE(@MoFrom) AND DATE(@AsOf),core.Wo,0)) AS DECIMAL(14,2)),2)
		WHEN dup.Label = 'Yr' THEN FORMAT(CAST(SUM(IFNULL(core.Wo,0)) AS DECIMAL(14,2)),2)
		WHEN dup.Label = 'ProvHeaders' THEN 'Daily D0140'
		WHEN dup.Label = 'ProvRows' THEN COUNT(DISTINCT IF(core.ProcCode = 'D0140' AND core.TranDate = DATE(@AsOf),core.TranID,NULL))
	END) AS 'Writeoffs'
	,(CASE
		WHEN dup.Label = 'Cur' THEN FORMAT(CAST(SUM(IF(core.TranDate = DATE(@AsOf),core.ProcFee + core.Adj - core.Wo,0)) AS DECIMAL(14,2)),2)
		WHEN dup.Label = 'Mo' THEN FORMAT(CAST(SUM(IF(core.TranDate BETWEEN DATE(@MoFrom) AND DATE(@AsOf),core.ProcFee + core.Adj - core.Wo,0)) AS DECIMAL(14,2)),2)
		WHEN dup.Label = 'Yr' THEN FORMAT(CAST(SUM(IFNULL(core.ProcFee + core.Adj - core.Wo,0)) AS DECIMAL(14,2)),2)
		WHEN dup.Label = 'ProvHeaders' THEN 'Daily D0150'
		WHEN dup.Label = 'ProvRows' THEN COUNT(DISTINCT IF(core.ProcCode = 'D0150' AND core.TranDate = DATE(@AsOf),core.TranID,NULL))
	END) AS 'Net Production'
	,(CASE
		WHEN dup.Label = 'Cur' THEN FORMAT(CAST(SUM(IF(core.TranDate = DATE(@AsOf),core.PtInc + core.InsInc,0)) AS DECIMAL(14,2)),2)
		WHEN dup.Label = 'Mo' THEN FORMAT(CAST(SUM(IF(core.TranDate BETWEEN DATE(@MoFrom) AND DATE(@AsOf),core.PtInc + core.InsInc,0)) AS DECIMAL(14,2)),2)
		WHEN dup.Label = 'Yr' THEN FORMAT(CAST(SUM(IFNULL(core.PtInc + core.InsInc,0)) AS DECIMAL(14,2)),2)
		WHEN dup.Label = 'ProvHeaders' THEN 'Daily Perio - ZCA031'
		WHEN dup.Label = 'ProvRows' THEN COUNT(DISTINCT IF(core.ProcCode = 'ZCA031' AND core.TranDate = DATE(@AsOf),core.TranID,NULL))
	END) AS 'Collections'
	,(CASE
		WHEN dup.Label = 'Cur' 
			THEN CONCAT(CAST(
					IFNULL(
						(SUM(IF(core.TranDate = DATE(@AsOf),core.PtInc + core.InsInc,0)) / SUM(IF(core.TranDate = DATE(@AsOf),core.ProcFee + core.Adj - core.Wo,0))) * 100
					,0)
				AS DECIMAL(14,0)),'%')
		WHEN dup.Label = 'Mo' 
			THEN CONCAT(CAST(
					IFNULL(
						(SUM(IF(core.TranDate BETWEEN DATE(@MoFrom) AND DATE(@AsOf),core.PtInc + core.InsInc,0))
							/ SUM(IF(core.TranDate BETWEEN DATE(@MoFrom) AND DATE(@AsOf),core.ProcFee + core.Adj - core.Wo,0))
						) * 100
					,0)
				 AS DECIMAL(14,0)),'%')
		WHEN dup.Label = 'Yr' 
			THEN CONCAT(CAST(IFNULL((SUM(IFNULL(core.PtInc + core.InsInc,0)) / SUM(IFNULL(core.ProcFee + core.Adj - core.Wo,0))) * 100,0) AS DECIMAL(14,0)),'%')
		WHEN dup.Label = 'ProvHeaders' THEN 'Daily Endo - ZCA032'
		WHEN dup.Label = 'ProvRows' THEN COUNT(DISTINCT IF(core.ProcCode = 'ZCA032' AND core.TranDate = DATE(@AsOf),core.TranID,NULL))
	END) AS 'Ratio'
	,(CASE
		WHEN dup.Label = 'Cur' THEN COUNT(DISTINCT IF(core.TranDate = DATE(@AsOf),core.New,NULL))
		WHEN dup.Label = 'Mo' THEN COUNT(DISTINCT IF(core.TranDate BETWEEN DATE(@MoFrom) AND DATE(@AsOf),core.New,NULL))
		WHEN dup.Label = 'Yr' THEN COUNT(DISTINCT core.New)
		WHEN dup.Label = 'ProvHeaders' THEN 'Daily Ortho - ZCA033'
		WHEN dup.Label = 'ProvRows' THEN COUNT(DISTINCT IF(core.ProcCode = 'ZCA033' AND core.TranDate = DATE(@AsOf),core.TranID,NULL))
	END) AS 'NP'
	,(CASE
		WHEN dup.Label = 'ProvHeaders' THEN 'Daily OS - ZCA034'
		WHEN dup.Label = 'ProvRows' THEN COUNT(DISTINCT IF(core.ProcCode = 'ZCA034' AND core.TranDate = DATE(@AsOf),core.TranID,NULL))
		ELSE ''
	END) AS ''
	,(CASE
		WHEN dup.Label = 'ProvHeaders' THEN 'Daily Production'
		WHEN dup.Label = 'ProvRows' 
			THEN FORMAT(CAST(IFNULL(SUM(IF(core.TranDate = DATE(@AsOf),core.ProcFee + core.Adj - core.Wo,0)),0) AS DECIMAL(14,2)),2)
		ELSE ''
	END) AS ''
	,(CASE
		WHEN dup.Label = 'ProvHeaders' THEN 'MTD D0120'
		WHEN dup.Label = 'ProvRows' THEN COUNT(DISTINCT IF(core.ProcCode = 'D0120' AND core.TranDate BETWEEN DATE(@MoFrom) AND DATE(@AsOf),core.TranID,NULL))
		ELSE ''
	END) AS ''
	,(CASE
		WHEN dup.Label = 'ProvHeaders' THEN 'MTD D0140'
		WHEN dup.Label = 'ProvRows' THEN COUNT(DISTINCT IF(core.ProcCode = 'D0140' AND core.TranDate BETWEEN DATE(@MoFrom) AND DATE(@AsOf),core.TranID,NULL))
		ELSE ''
	END) AS ''
	,(CASE
		WHEN dup.Label = 'ProvHeaders' THEN 'MTD D0150'
		WHEN dup.Label = 'ProvRows' THEN COUNT(DISTINCT IF(core.ProcCode = 'D0150' AND core.TranDate BETWEEN DATE(@MoFrom) AND DATE(@AsOf),core.TranID,NULL))
		ELSE ''
	END) AS ''
	,(CASE
		WHEN dup.Label = 'ProvHeaders' THEN 'MTD Perio - ZCA031'
		WHEN dup.Label = 'ProvRows' THEN COUNT(DISTINCT IF(core.ProcCode = 'ZCA031' AND core.TranDate BETWEEN DATE(@MoFrom) AND DATE(@AsOf),core.TranID,NULL))
		ELSE ''
	END) AS ''
	,(CASE
		WHEN dup.Label = 'ProvHeaders' THEN 'MTD Endo - ZCA032'
		WHEN dup.Label = 'ProvRows' THEN COUNT(DISTINCT IF(core.ProcCode = 'ZCA032' AND core.TranDate BETWEEN DATE(@MoFrom) AND DATE(@AsOf),core.TranID,NULL))
		ELSE ''
	END) AS ''
	,(CASE
		WHEN dup.Label = 'ProvHeaders' THEN 'MTD Ortho - ZCA033'
		WHEN dup.Label = 'ProvRows' THEN COUNT(DISTINCT IF(core.ProcCode = 'ZCA033' AND core.TranDate BETWEEN DATE(@MoFrom) AND DATE(@AsOf),core.TranID,NULL))
		ELSE ''
	END) AS ''
	,(CASE
		WHEN dup.Label = 'ProvHeaders' THEN 'MTD OS - ZCA034'
		WHEN dup.Label = 'ProvRows' THEN COUNT(DISTINCT IF(core.ProcCode = 'ZCA034' AND core.TranDate BETWEEN DATE(@MoFrom) AND DATE(@AsOf),core.TranID,NULL))
		ELSE ''
	END) AS ''
	,(CASE
		WHEN dup.Label = 'ProvHeaders' THEN 'MTD Production'
		WHEN dup.Label = 'ProvRows' THEN FORMAT(CAST(SUM(IF(core.TranDate BETWEEN DATE(@MoFrom) AND DATE(@AsOf),core.ProcFee + core.Adj - core.Wo,0)) AS DECIMAL(14,2)),2)
		ELSE ''
	END) AS ''
	,(CASE
		WHEN dup.Label = 'ProvHeaders' THEN 'YTD Production'
		WHEN dup.Label = 'ProvRows' THEN FORMAT(CAST(SUM(core.ProcFee + core.Adj - core.Wo) AS DECIMAL(14,2)),2)
		ELSE ''
	END) AS ''
FROM (
	/*Procedures completed in the specified date range*/
	SELECT
		'Proc' AS 'TranType'
		,pl.ProcNum AS 'TranID'
		,pl.PatNum
		,pl.ProvNum
		,pl.ProcDate AS 'TranDate'
		,pl.ProcFee * (pl.UnitQty + pl.BaseUnits) AS 'ProcFee'
		,IF(pl.ProcDate = (
							/*First completed procedure date */
							SELECT
								MIN(plf.ProcDate)
							FROM procedurelog plf
							WHERE plf.ProcStatus = 2 /*complete*/
								AND !FIND_IN_SET(plf.CodeNum,@Broken)
								AND plf.PatNum = pl.PatNum
						)
			,pl.PatNum
			,NULL) AS 'New'
		,pc.ProcCode
		,0 AS 'Adj'
		,0 AS 'Wo'
		,0 AS 'PtInc'
		,0 AS 'InsInc'
	FROM procedurelog pl
	INNER JOIN procedurecode pc
		ON pc.CodeNum = pl.CodeNum
	WHERE pl.ProcStatus = 2 /*complete*/
		AND pl.ProcDate BETWEEN DATE(@YrFrom) AND DATE(@AsOf)

	UNION ALL

	/*Adjustments in the specified date range*/
	SELECT
		'Adj' AS 'TranType'
		,adj.AdjNum AS 'TranID'
		,adj.PatNum
		,adj.ProvNum
		,adj.AdjDate AS 'TranDate'
		,0 AS 'ProcFee'
		,NULL AS 'New'
		,NULL AS 'ProcCode'
		,adj.AdjAmt AS 'Adj'
		,0 AS 'Wp'
		,0 AS 'PtInc'
		,0 AS 'InsInc'
	FROM adjustment adj
	WHERE adj.AdjDate BETWEEN DATE(@YrFrom) AND DATE(@AsOf)

	UNION ALL
	
	/*Writeoffs on received/supplemental ins payments in the specified date range (finalization not needed)*/
	SELECT
		'Wo' AS 'TranType'
		,cp.ClaimProcNum AS 'TranID'
		,cp.PatNum
		,cp.ProvNum
		,cp.DateCP AS 'TranDate'
		,0 AS 'ProcFee'
		,NULL AS 'New'
		,NULL AS 'ProcCode'
		,0 AS 'Adj'
		,cp.Writeoff AS 'Wo'
		,0 AS 'PtInc'
		,0 AS 'InsInc'
	FROM claimproc cp
	WHERE cp.Status IN (1,4) /*Received, supplemental*/
		AND cp.DateCP BETWEEN DATE(@YrFrom) AND DATE(@AsOf)

	UNION ALL

	/*Patient payments in the specified date range*/
	SELECT
		'PtPay' AS 'TranType'
		,ps.SplitNum AS 'TranID'
		,ps.PatNum
		,ps.ProvNum
		,ps.DatePay AS 'TranDate'
		,0 AS 'ProcFee'
		,NULL AS 'New'
		,NULL AS 'ProcCode'
		,0 AS 'Adj'
		,0 AS 'Wo'
		,ps.SplitAmt AS 'PtInc'
		,0 AS 'InsInc'
	FROM paysplit ps
	WHERE ps.DatePay BETWEEN DATE(@YrFrom) AND DATE(@AsOf)

	UNION ALL

	/*Finalized insurance payments in the specified date range*/
	SELECT
		'InsPay' AS 'TranType'
		,cpay.ClaimPaymentNum AS 'TranID'
		,NULL AS 'PatNum'
		,NULL AS 'ProvNum'
		,cpay.CheckDate AS 'TranDate'
		,0 AS 'ProcFee'
		,NULL AS 'New'
		,NULL AS 'ProcCode'
		,0 AS 'Adj'
		,0 AS 'Wo'
		,0 AS 'PtInc'
		,cpay.CheckAmt AS 'InsInc'
	FROM claimpayment cpay
	WHERE cpay.CheckDate BETWEEN DATE(@YrFrom) AND DATE(@AsOf)
) core
LEFT JOIN provider pr
	ON pr.ProvNum = core.ProvNum
LEFT JOIN (
	/*Table of numbers and labels for separate grouping without running the whole query repeatedly*/
	SELECT 1 AS 'Num', 'Current' AS 'RowType', 'Cur' AS 'Label'
	UNION ALL
	SELECT 2, 'MTD', 'Mo'
	UNION ALL
	SELECT 3, 'YTD', 'Yr'
	UNION ALL
	SELECT 4, '', 'ProvHeaders'
	UNION ALL
	SELECT 5, '', 'ProvRows'
) dup
	ON TRUE
WHERE (CASE
		WHEN dup.Label = 'ProvRows' 
			THEN core.ProvNum IN (
									/*Non-hidden providers*/
									SELECT
										pv.ProvNum
									FROM provider pv
									WHERE !pv.IsHidden 
										AND !pv.IsHiddenReport
									)
		ELSE TRUE
	END)
GROUP BY IF(dup.Num = 5,CONCAT(dup.Num,'+',core.ProvNum),dup.Num)