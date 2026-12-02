import type { Links } from "./links.js";
import type { OperationRunner, ServerModule } from "./operations.js";

/** What the composition root builds and transport uses: the module list, the link table and the one operation path. */
export interface Platform { modules: ServerModule[]; links: Links; runner: OperationRunner }
