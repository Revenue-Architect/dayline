import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type Ref } from "react";
import { Check, ChevronDown } from "lucide-react";
import { MorphPopover } from "./MorphPopover";
import { touchFirst } from "../../lib/touchInput";

export type MorphSelectOption = { value: string; label: string };

/**
 * A form dropdown in the morphlet idiom: the field itself grows into a small
 * card holding its choices, and picking one folds the card back into the
 * field, which now reads the new value. On phones the card is a bottom sheet.
 * Long lists get a filter box. Replaces a native <select> in form fields.
 */
export function MorphSelect({
  id,
  value,
  options,
  placeholder = "Select…",
  noneLabel = "None",
  onChange,
  required,
  invalid,
  describedBy,
  fieldRef,
  ariaLabel,
  disabled,
  className,
}: {
  id?: string;
  value: string | undefined;
  options: MorphSelectOption[];
  placeholder?: string;
  /** The clearing row of an optional field, when "nothing" is a real choice with its own name ("Whole project", "Unassigned"). */
  noneLabel?: string;
  onChange: (value: string | undefined) => void;
  required?: boolean;
  invalid?: boolean;
  describedBy?: string;
  fieldRef?: Ref<HTMLButtonElement>;
  /** Accessible name when the field has no visible <label htmlFor>. */
  ariaLabel?: string;
  disabled?: boolean;
  /** Extra class on the field, e.g. "is-inline" for a value edited in place on a record page. */
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [width, setWidth] = useState(240);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const listId = useId();
  const searchable = options.length > 8;
  const selected = options.find((option) => option.value === value);

  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const matches = needle ? options.filter((option) => option.label.toLowerCase().includes(needle)) : options;
    // An optional field can be cleared back to nothing.
    return required || needle ? matches : [{ value: "", label: noneLabel }, ...matches];
  }, [noneLabel, options, query, required]);

  // Land on the current choice, or the filter box for a long list.
  useEffect(() => {
    if (!open) return;
    if (searchable && !touchFirst()) {
      search.current?.focus();
      return;
    }
    const rows = panel.current?.querySelectorAll<HTMLButtonElement>("[role='option']");
    const current = panel.current?.querySelector<HTMLButtonElement>("[role='option'][aria-selected='true']");
    (current ?? rows?.[0])?.focus();
  }, [open, searchable]);

  const choose = (next: string) => {
    onChange(next || undefined);
    setOpen(false);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      // Close only this card, not a form card it sits in.
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      return;
    }
    // In the filter box, Home and End move the caret, as in any text field.
    if ((event.key === "Home" || event.key === "End") && document.activeElement === search.current) return;
    const rows = Array.from(panel.current?.querySelectorAll<HTMLButtonElement>("[role='option']") ?? []);
    if (!rows.length) return;
    const index = rows.indexOf(document.activeElement as HTMLButtonElement);
    let next: number;
    if (event.key === "ArrowDown") next = index < 0 ? 0 : Math.min(rows.length - 1, index + 1);
    else if (event.key === "ArrowUp") next = index <= 0 ? (searchable ? -1 : 0) : index - 1;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = rows.length - 1;
    else if (event.key === "Enter" && document.activeElement === search.current) {
      event.preventDefault();
      rows[0]?.click();
      return;
    } else return;
    event.preventDefault();
    if (next < 0) search.current?.focus();
    else rows[next]?.focus();
  };

  return (
    <MorphPopover
      className={className ? `morph-select ${className}` : "morph-select"}
      tone="surface"
      open={open}
      onOpenChange={(next) => setOpen(next)}
      panelWidth={width}
      panelRole="dialog"
      panelLabel={selected ? `Change ${selected.label}` : placeholder}
      panelRef={panel}
      onPanelKeyDown={onKeyDown}
      triggerRef={(node) => {
        trigger.current = node;
        if (typeof fieldRef === "function") fieldRef(node);
        else if (fieldRef) (fieldRef as React.MutableRefObject<HTMLButtonElement | null>).current = node;
      }}
      triggerProps={{
        id,
        "aria-haspopup": "listbox",
        "aria-invalid": invalid || undefined,
        "aria-required": required || undefined,
        "aria-describedby": describedBy,
        "aria-label": ariaLabel,
        disabled,
        className: selected ? "" : "is-placeholder",
        // A long value is cut short in a narrow field; the full text on hover.
        title: selected?.label,
      }}
      onTriggerClick={() => {
        if (open) {
          setOpen(false);
          return;
        }
        setWidth(Math.max(220, Math.round(trigger.current?.getBoundingClientRect().width ?? 240)));
        setQuery("");
        setOpen(true);
      }}
      trigger={
        <>
          <span className="morph-select-value">{selected?.label ?? placeholder}</span>
          <ChevronDown size={15} aria-hidden className="morph-select-chevron" />
        </>
      }
    >
      {searchable && (
        <input
          ref={search}
          className="morph-select-search"
          type="search"
          placeholder="Filter…"
          aria-label="Filter choices"
          aria-controls={listId}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      )}
      <div className="morph-select-list" id={listId} role="listbox" data-morphlet-scroll>
        {shown.length === 0 && <div className="morph-select-empty">No matches</div>}
        {shown.map((option) => {
          const isSelected = (value ?? "") === option.value;
          return (
            <button
              key={option.value || "none"}
              type="button"
              role="option"
              aria-selected={isSelected}
              className={`morph-select-option${option.value ? "" : " is-none"}`}
              onClick={() => choose(option.value)}
            >
              <span>{option.label}</span>
              {isSelected && <Check size={15} aria-hidden />}
            </button>
          );
        })}
      </div>
    </MorphPopover>
  );
}
