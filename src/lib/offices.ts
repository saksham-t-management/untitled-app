export type EnvMap = Record<string, string | undefined>;

export type OfficeStatus = "configured" | "pending" | "error";

export type Office = {
  slug: string;
  prefix: string;
  name: string;
  status: OfficeStatus;
  error?: string;
  /** Present only server-side; strip before sending to the client. */
  credentials?: { developerKey: string; customerKey: string };
};

export type OfficeConfig = {
  offices: Office[];
  errors: string[];
  legacy: boolean;
};

/** Reference reporting-office mapping (not automatic enabled config). */
export const REPORTING_OFFICES: ReadonlyArray<{
  slug: string;
  code: string;
  name: string;
}> = [
  { slug: "midtown-smile-center", code: "MSC", name: "Midtown Smile Center" },
  { slug: "buckhead-atlanta", code: "BAD", name: "Buckhead Atlanta Dentistry" },
  {
    slug: "douglasville-dental-associates",
    code: "DVD",
    name: "Douglasville Dental Associates",
  },
  {
    slug: "flat-creek-family-dentistry",
    code: "FCFD",
    name: "Flat Creek Family Dentistry",
  },
  {
    slug: "lawrenceville-dental-associates",
    code: "LDA",
    name: "Lawrenceville Dental Associates",
  },
  { slug: "start-smiling", code: "DSS", name: "Dentistry at Sandy Springs" },
  { slug: "peachtree-smiles", code: "PTS", name: "Peachtree Smiles" },
  { slug: "alpharetta", code: "ADA", name: "Alpharetta Dental Associates" },
  {
    slug: "life-point-dental-jefferson",
    code: "LPDJ",
    name: "Life Point Dental Jefferson",
  },
  {
    slug: "life-point-dental-athens",
    code: "LPDA",
    name: "Life Point Dental Athens",
  },
  { slug: "downtown-atlanta", code: "DAD", name: "Downtown Atlanta Dental" },
  {
    slug: "comprehensive-dental-associates",
    code: "CDA",
    name: "Comprehensive Dentistry",
  },
  {
    slug: "morrow-family-dentistry",
    code: "MFD",
    name: "Morrow Family Dentistry",
  },
];

function words(name: string): string[] {
  return name
    .trim()
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
}

export function toSlug(name: string): string {
  return words(name)
    .map((w) => w.toLowerCase())
    .join("-");
}

export function toPrefix(name: string): string {
  return words(name)
    .map((w) => w.toUpperCase())
    .join("_");
}

const clean = (v: string | undefined) => (v ?? "").trim();

function resolveKeys(
  dev: string,
  cust: string,
): Pick<Office, "status" | "error" | "credentials"> {
  if (!dev && !cust) return { status: "pending" };
  if (!dev || !cust) {
    return {
      status: "error",
      error: `Only the ${dev ? "developer" : "customer"} key is set; both are required.`,
    };
  }
  return {
    status: "configured",
    credentials: { developerKey: dev, customerKey: cust },
  };
}

export function parseOffices(env: EnvMap): OfficeConfig {
  const list = clean(env.OD_LOCATIONS)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const errors: string[] = [];

  if (list.length === 0) {
    const dev = clean(env.OD_DEVELOPER_KEY);
    const cust = clean(env.OD_CUSTOMER_KEY);
    if (!dev && !cust) return { offices: [], errors, legacy: false };
    const office: Office = {
      slug: "default",
      prefix: "",
      name: "Default office",
      ...resolveKeys(dev, cust),
    };
    if (office.error) errors.push(`default: ${office.error}`);
    return { offices: [office], errors, legacy: true };
  }

  const seen = new Map<string, string>();
  const offices: Office[] = [];
  for (const raw of list) {
    const slug = toSlug(raw);
    const prefix = toPrefix(raw);
    if (!slug) {
      errors.push(`"${raw}" does not contain any letters or digits.`);
      continue;
    }
    const prior = seen.get(slug);
    if (prior !== undefined) {
      errors.push(
        `"${raw}" and "${prior}" both normalize to "${slug}"; office names must be unique.`,
      );
      continue;
    }
    seen.set(slug, raw);
    const office: Office = {
      slug,
      prefix,
      name: clean(env[`OD_LOC_${prefix}_NAME`]) || raw,
      ...resolveKeys(
        clean(env[`OD_LOC_${prefix}_DEVELOPER_KEY`]),
        clean(env[`OD_LOC_${prefix}_CUSTOMER_KEY`]),
      ),
    };
    if (office.error) errors.push(`${slug}: ${office.error}`);
    offices.push(office);
  }
  return { offices, errors, legacy: false };
}

export function publicOffice(o: Office) {
  const ref = REPORTING_OFFICES.find((r) => r.slug === o.slug);
  return {
    slug: o.slug,
    name: o.name,
    status: o.status,
    error: o.error ?? null,
    code: ref?.code ?? null,
  };
}
export type PublicOffice = ReturnType<typeof publicOffice>;

/** Office-scoped identities — never merge across offices. */
export const patientId = (office: string, patNum: number) =>
  `${office}:${patNum}`;
export const providerId = (office: string, provNum: number) =>
  `${office}:${provNum}`;
