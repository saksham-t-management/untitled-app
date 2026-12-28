/**
 * Open Dental API paths and filter parameters used by synchronization.
 * Parameter names follow the Open Dental API v1 documentation; they are
 * verified only by synthetic tests until live credentials are supplied.
 */
export const OD_PATHS = {
  patients: "/patients",
  patient: (patNum: number) => `/patients/${patNum}`,
  appointments: "/appointments",
  procedurelogs: "/procedurelogs",
  claims: "/claims",
  claimprocs: "/claimprocs",
  payments: "/payments",
  paysplits: "/paysplits",
  adjustments: "/adjustments",
  documents: "/documents",
  patientnote: (patNum: number) => `/patientnotes/${patNum}`,
  sheets: "/sheets",
} as const;

/** Supported modified-since filters for incremental sync. */
export const CHANGE_FILTERS = {
  appointments: "DateTStamp",
  procedurelogs: "DateTStamp",
  claims: "SecDateTEdit",
  payments: "DateEntry",
} as const;

/**
 * Globally swept resources that can be read again without their filter. All
 * three forms are documented: unfiltered paging needs Open Dental 23.3.11
 * (the version that also added claims SecDateTEdit and made PatNum optional
 * for claims and payments); older versions need one PatNum request per
 * patient. `cutoffField` is compared here instead of by Open Dental.
 */
export const FILTER_RECOVERY = {
  claims: { filter: "SecDateTEdit", cutoffField: "SecDateTEdit" },
  payments: { filter: "DateEntry", cutoffField: "DateEntry" },
} as const;
export type RecoverableResource = keyof typeof FILTER_RECOVERY;

/** Filters Open Dental accepts only as "yyyy-MM-dd"; a time part is a 400. */
export const DATE_ONLY_FILTERS: ReadonlySet<string> = new Set(["DateEntry"]);

/** Reference / ordinary resources fetched globally with the ordinary cap. */
export const GLOBAL_RESOURCES = [
  "providers",
  "operatories",
  "insplans",
  "inssubs",
  "carriers",
  "benefits",
  "procedurecodes",
  "fees",
  "feescheds",
  "recalls",
  "treatplans",
  "commlogs",
  "statements",
  "medications",
  "labcases",
  "userods",
  "usergroups",
  "securitylogs",
  "subscriptions",
] as const;

/** Failure of these makes a snapshot unusable. */
export const CRITICAL_GLOBALS = new Set(["providers"]);

/** Patient-scoped history replaced per affected patient. */
export const PATIENT_HISTORY = [
  "procedurelogs",
  "claimprocs",
  "adjustments",
] as const;
