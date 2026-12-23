/**
 * Read-only Open Dental ShortQuery definitions for Stage 4. Every statement is
 * a single SELECT that passes validateShortQuery; dates are validated literals.
 * Only portable SQL is used (CASE, COALESCE, DATE, SUM, COUNT, MIN, LEFT, LENGTH).
 */
const lit = (d: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error(`bad date ${d}`);
  return `'${d}'`;
};
const ident = (s: string) => {
  if (!/^[A-Za-z0-9]+$/.test(s)) throw new Error(`bad identifier ${s}`);
  return `'${s}'`;
};
const ints = (xs: number[]) => {
  if (!xs.length || xs.some((x) => !Number.isSafeInteger(x) || x < 0))
    throw new Error("bad id list");
  return xs.join(", ");
};

export const S4_SQL = {
  /**
   * New patients: each patient counted once, on the date of their first
   * completed appointment ever (AptStatus 2). Not record creation, first
   * procedure, or IsNewPatient. Aggregated upstream over complete history.
   */
  newPatients: (from: string, toExclusive: string) =>
    `SELECT DATE(f.FirstApt) AS d, COUNT(*) AS n FROM (SELECT PatNum, MIN(AptDateTime) AS FirstApt FROM appointment WHERE AptStatus = 2 GROUP BY PatNum) f WHERE f.FirstApt >= ${lit(from)} AND f.FirstApt < ${lit(toExclusive)} GROUP BY DATE(f.FirstApt) ORDER BY d`,

  /** Prior-year production pieces by day: fees incl. units, adjustments, received/supplemental write-offs. */
  priorFees: (a: string, b: string) =>
    `SELECT DATE(ProcDate) AS d, SUM(ProcFee * (UnitQty + BaseUnits)) AS v FROM procedurelog WHERE ProcStatus = 2 AND ProcDate BETWEEN ${lit(a)} AND ${lit(b)} GROUP BY DATE(ProcDate) ORDER BY d`,
  priorAdjustments: (a: string, b: string) =>
    `SELECT DATE(AdjDate) AS d, SUM(AdjAmt) AS v FROM adjustment WHERE AdjDate BETWEEN ${lit(a)} AND ${lit(b)} GROUP BY DATE(AdjDate) ORDER BY d`,
  priorWriteoffs: (a: string, b: string) =>
    `SELECT DATE(DateCP) AS d, SUM(WriteOff) AS v FROM claimproc WHERE Status IN (1, 4) AND DateCP BETWEEN ${lit(a)} AND ${lit(b)} GROUP BY DATE(DateCP) ORDER BY d`,

  /**
   * Scheduled work: treatment-planned procedures (ProcStatus 1) attached to
   * appointments still Scheduled (AptStatus 1) anywhere in the month. Fees are
   * summed from procedurelog alone, so multiple estimates never repeat a fee.
   */
  schedFees: (from: string, toExclusive: string) =>
    `SELECT COUNT(*) AS n, SUM(pl.ProcFee * (pl.UnitQty + pl.BaseUnits)) AS gross, SUM(pl.Discount + pl.DiscountPlanAmt) AS disc FROM procedurelog pl INNER JOIN appointment a ON a.AptNum = pl.AptNum WHERE pl.ProcStatus = 1 AND a.AptStatus = 1 AND a.AptDateTime >= ${lit(from)} AND a.AptDateTime < ${lit(toExclusive)}`,
  /** Estimate claimprocs (6 = PPO estimate, 8 = capitation estimate); override when set. */
  schedWriteoffs: (from: string, toExclusive: string) =>
    `SELECT cp.Status AS s, SUM(CASE WHEN cp.WriteOffEstOverride >= 0 THEN cp.WriteOffEstOverride WHEN cp.WriteOffEst > 0 THEN cp.WriteOffEst ELSE 0 END) AS wo FROM claimproc cp INNER JOIN procedurelog pl ON pl.ProcNum = cp.ProcNum INNER JOIN appointment a ON a.AptNum = pl.AptNum WHERE cp.Status IN (6, 8) AND pl.ProcStatus = 1 AND a.AptStatus = 1 AND a.AptDateTime >= ${lit(from)} AND a.AptDateTime < ${lit(toExclusive)} GROUP BY cp.Status ORDER BY s`,

  preference: (name: string) =>
    `SELECT PrefName AS k, ValueString AS v FROM preference WHERE PrefName = ${ident(name)}`,

  // ---- Morning schedule (direct read at send time) ----
  operatories: () =>
    `SELECT OperatoryNum AS id, OpName AS name, Abbrev AS abbr, ItemOrder AS ord, IsHidden AS hidden, IsHygiene AS ishyg, ProvDentist AS dentist, ProvHygienist AS hygienist FROM operatory ORDER BY ItemOrder, OperatoryNum`,
  providers: () =>
    `SELECT ProvNum AS id, Abbr AS abbr, FName AS fname, LName AS lname, IsSecondary AS hyg, ProvColor AS color, IsHidden AS hidden, IsHiddenReport AS hiddenrep, ItemOrder AS ord FROM provider ORDER BY ItemOrder, ProvNum`,
  /** Only the last initial is read, never the full surname. */
  appointments: (date: string) =>
    `SELECT a.AptNum AS id, a.Op AS op, a.AptDateTime AS aptat, LENGTH(a.Pattern) AS slots, a.AptStatus AS status, a.ProvNum AS prov, a.ProvHyg AS hyg, a.IsHygiene AS ishyg, a.ColorOverride AS color, a.ProcDescript AS descr, p.FName AS fname, LEFT(p.LName, 1) AS li FROM appointment a LEFT JOIN patient p ON p.PatNum = a.PatNum WHERE a.AptStatus IN (1, 2, 4) AND a.AptDateTime >= ${lit(date)} AND a.AptDateTime < ${lit(nextDay(date))} ORDER BY a.AptDateTime, a.AptNum`,
  apptProcs: (aptNums: number[]) =>
    `SELECT pl.ProcNum AS id, pl.AptNum AS apt, pl.ProvNum AS prov, pl.ProcStatus AS st, pl.ProcFee * (pl.UnitQty + pl.BaseUnits) AS fee, pc.AbbrDesc AS abbr, pc.ProcCode AS code FROM procedurelog pl LEFT JOIN procedurecode pc ON pc.CodeNum = pl.CodeNum WHERE pl.AptNum IN (${ints(aptNums)}) AND pl.ProcStatus IN (1, 2) ORDER BY pl.AptNum, pl.ProcNum`,
  /** Estimated (6, 8) or actual (0, 1, 4, 7) insurance write-offs per procedure. */
  apptWriteoffs: (aptNums: number[]) =>
    `SELECT cp.ProcNum AS proc, SUM(CASE WHEN cp.Status IN (6, 8) THEN (CASE WHEN cp.WriteOffEstOverride >= 0 THEN cp.WriteOffEstOverride WHEN cp.WriteOffEst > 0 THEN cp.WriteOffEst ELSE 0 END) ELSE cp.WriteOff END) AS wo FROM claimproc cp INNER JOIN procedurelog pl ON pl.ProcNum = cp.ProcNum WHERE pl.AptNum IN (${ints(aptNums)}) AND cp.Status IN (0, 1, 4, 6, 7, 8) GROUP BY cp.ProcNum ORDER BY proc`,
  apptAdjustments: (aptNums: number[]) =>
    `SELECT adj.ProcNum AS proc, SUM(adj.AdjAmt) AS v FROM adjustment adj INNER JOIN procedurelog pl ON pl.ProcNum = adj.ProcNum WHERE pl.AptNum IN (${ints(aptNums)}) AND adj.ProcNum > 0 GROUP BY adj.ProcNum ORDER BY proc`,
  /** Blockouts (SchedType 2) with their operatories and blockout-type definitions. */
  blockouts: (date: string) =>
    `SELECT s.ScheduleNum AS id, s.StartTime AS t1, s.StopTime AS t2, s.Note AS note, s.BlockoutType AS type, df.ItemName AS typename, df.ItemColor AS color, so.OperatoryNum AS op FROM schedule s LEFT JOIN scheduleop so ON so.ScheduleNum = s.ScheduleNum LEFT JOIN definition df ON df.DefNum = s.BlockoutType WHERE s.SchedType = 2 AND s.SchedDate = ${lit(date)} ORDER BY s.StartTime, s.ScheduleNum, so.OperatoryNum`,
} as const;

function nextDay(d: string) {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + 1);
  return x.toISOString().slice(0, 10);
}
