import { createContext, useContext } from "react";
import type { WorkingHours } from "@dayline/contracts";
import type { Me } from "./api";

/** Monday to Friday, 9:00 to 17:00: the server's default, for a session from before working hours existed. */
export const DEFAULT_HOURS: WorkingHours = { days: [1, 2, 3, 4, 5], start: "09:00", end: "17:00" };
export interface Session { me: Me; ws: { id: string; name: string; timezone: string; role: string; workingHours?: WorkingHours | null }; live: boolean; drawer: boolean; toggleDrawer: () => void; openDrawer: () => void }
export const SessionCtx = createContext<Session | null>(null);
export const useSession = () => { const s = useContext(SessionCtx); if (!s) throw new Error("no session"); return s; };
