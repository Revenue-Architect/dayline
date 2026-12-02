import type { ModuleManifest } from "./core.js";
import { inboxManifest } from "./inbox.js";
import { tasksManifest } from "./tasks.js";
import { notesManifest } from "./notes.js";
import { calendarManifest } from "./calendar.js";
import { viewsManifest } from "./views.js";
import { appsManifest } from "./apps.js";
import { crmManifest } from "./crm.js";
import { projectsManifest } from "./projects.js";
import { financeManifest } from "./finance.js";
import { integrationsManifest } from "./integrations.js";

/** Every module the web shows, in Settings order. The server checks each one has a server module. */
export const MANIFESTS: ModuleManifest[] = [inboxManifest, tasksManifest, notesManifest, calendarManifest, viewsManifest, appsManifest, integrationsManifest, crmManifest, projectsManifest, financeManifest];
