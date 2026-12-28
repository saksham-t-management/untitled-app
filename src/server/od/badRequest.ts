/**
 * Why Open Dental answered 400. It uses 400 for eConnector, version, network
 * and formatting problems as well as parameters, so the status alone never
 * proves that a filter is unsupported.
 */
export type BadRequestCause =
  | "connection"
  | "version"
  | "format"
  | "filter"
  | "patient_required"
  | "other";

const CONNECTION =
  /e-?connector|registration key|time[d]?[ -]?out|network|not running|offline|unable to (connect|reach)|could not (connect|reach)|connection (was |is )?(lost|closed|refused|failed|error)/i;
const FORMAT =
  /\bformat\b|content-type|missing (request )?header|yyyy|not a valid date|invalid date/i;
const UNSUPPORTED =
  /not (a )?(supported|valid|recogni[sz]ed|allowed|available)|unsupported|unknown|unrecogni[sz]ed|unexpected|invalid (parameter|field|filter|query)|does not exist/i;

export function badRequestCause(
  detail: string,
  filter: string,
): BadRequestCause {
  const named = detail.toLowerCase().includes(filter.toLowerCase());
  if (CONNECTION.test(detail)) return "connection";
  if (
    /PatNum\b.*\b(required|missing)|\b(required|missing)\b.*\bPatNum/i.test(
      detail,
    )
  )
    return "patient_required";
  if (named && /version/i.test(detail)) return "filter";
  if (/version/i.test(detail)) return "version";
  if (FORMAT.test(detail)) return "format";
  if (named && UNSUPPORTED.test(detail)) return "filter";
  return "other";
}
