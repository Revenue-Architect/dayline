import { ulid } from "ulid";

export type IdPrefix = "ws" | "usr" | "rtc" | "crd" | "act" | "ses" | "sec" | "mct" | "tsk" | "not" | "acc" | "rcp" | "psb" | "viw" | "mas"
  | "per" | "cmp" | "del" | "prj" | "mls" | "inv" | "lin" | "pay" | "exp" | "dsh" | "cac" | "run" | "wat" | "wrk";

export function newId(prefix: IdPrefix): string {
  return `${prefix}_${ulid().toLowerCase()}`;
}
