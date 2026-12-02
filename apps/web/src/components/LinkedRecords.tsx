import { useRouter } from "@tanstack/react-router";
import { kindMeta } from "./LinkPicker";
import { hrefOf } from "../genui/href";
import { useModules } from "../lib/modules";

/**
 * What a record is linked to, both directions (workspace_get_context's `linked`), each one opening its own page.
 * Shared by a project and an invoice; records in a module that is off, or gone, never appear (the server leaves them out).
 */
export function LinkedRecords({ linked, hide }: { linked: { ref: string; title: string }[]; hide?: (ref: string) => boolean }) {
  const router = useRouter();
  const { on } = useModules();
  const shown = linked.filter((l, i, all) => on(l.ref.split(":")[0]!) && !hide?.(l.ref) && all.findIndex((x) => x.ref === l.ref) === i);
  if (!shown.length) return null;
  return (
    <section aria-label="Linked" className="flex flex-col gap-1.5">
      <h3 className="m-0 text-[12.5px] font-semibold text-ink-muted">Linked</h3>
      <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
        {shown.map((l) => {
          const m = kindMeta(l.ref); const href = hrefOf(l.ref);
          const body = <><span className="shrink-0 text-ink-faint">{m.icon}</span><span className="min-w-0 flex-1 truncate">{l.title}</span><span className="shrink-0 text-xs text-ink-faint">{m.label}</span></>;
          return (
            <li key={l.ref}>
              {href ? <a href={href} onClick={(e) => { e.preventDefault(); router.history.push(href); }} className="flex min-h-9 items-center gap-2 rounded-[10px] px-1.5 text-sm text-ink no-underline hover:bg-panel-sunk">{body}</a>
                : <span className="flex min-h-9 items-center gap-2 px-1.5 text-sm">{body}</span>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** A module's page while that module is turned off: say so calmly, with the way back on. */
export function ModuleOff({ title }: { title: string }) {
  const router = useRouter();
  return (
    <>
      <header className="page-head"><h1>{title}</h1></header>
      <div className="page-body">
        <p className="m-0 max-w-[520px] text-sm text-ink-muted">
          {title} is off.{" "}
          <a href="/settings" onClick={(e) => { e.preventDefault(); router.history.push("/settings"); }} className="font-medium text-ink underline-offset-2 hover:underline">Turn it on in Settings</a>
        </p>
      </div>
    </>
  );
}
