export type OfficeTab = { id: string; label: string; extended: boolean };

export const OFFICE_TABS: ReadonlyArray<OfficeTab> = [
  { id: "patients", label: "Patients & Demographics", extended: true },
  { id: "scheduling", label: "Scheduling", extended: true },
  { id: "clinical", label: "Clinical", extended: true },
  { id: "financial", label: "Financial", extended: false },
  { id: "finance", label: "Finance", extended: false },
  { id: "production", label: "Provider Production & Income", extended: false },
  { id: "insurance", label: "Insurance", extended: true },
  { id: "comms", label: "Comms & Documents", extended: true },
  { id: "admin", label: "Admin & System", extended: true },
];

export const visibleTabs = (extended: boolean) =>
  OFFICE_TABS.filter((t) => extended || !t.extended);
