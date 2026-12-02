import { splitRef } from "@dayline/contracts";
import { recordLink } from "../lib/module-registry";

/** Where a record ref opens in the app (the module registry's link for its type), or null. */
export const hrefOf = (ref: string) => {
  const r = splitRef(ref);
  if (!r || !r.id) return null;
  return recordLink(r.module, r.type)?.href(r.id) ?? null;
};
