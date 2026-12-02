import * as chrono from "chrono-node/en";

/**
 * Agent-written Markdown cut into sections and drawn with Dayline's own forms (ADR-061): a remark plugin, so it works
 * on the parsed tree, with no model involved, on every stored card and note. It never changes a word or the order: it
 * wraps nodes (a section in a tile, label lines in a facts grid, dated rows in a timeline) and gives a sentence its capital.
 *
 * A section starts at a heading, at a paragraph that opens with a bold label ("**The read:** …", "**Two gaps**"), and
 * after a rule. A body with fewer than two sections stays plain.
 */
export interface MdNode {
  type: string; value?: string; depth?: number; ordered?: boolean | null; children?: MdNode[];
  data?: { hName?: string; hProperties?: Record<string, unknown> };
  [k: string]: unknown;
}
export interface SectionOptions {
  /** The record's title: a first heading that repeats it is dropped. */
  title?: string;
  /** A draft card: "To" and "Subject" with the text between two rules are one message. */
  message?: boolean;
}

/** What a node says. An image and a footnote mark count as something, so neither is taken for an empty part and dropped. */
const textOf = (n: MdNode): string => (n.type === "image" || n.type === "imageReference" ? String(n.alt || "image") : n.type === "footnoteReference" ? "*" : n.value ?? "") + (n.children ?? []).map(textOf).join(n.type === "tableRow" || n.type === "list" ? " " : "");
const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;
const same = (a: string, b: string) => a.trim().replace(/\s+/g, " ").toLowerCase() === b.trim().replace(/\s+/g, " ").toLowerCase();
const el = (hName: string, className: string | null, children: MdNode[], props: Record<string, unknown> = {}): MdNode =>
  ({ type: "dlBlock", children, data: { hName, hProperties: { ...(className ? { className: [className] } : {}), ...props } } });

interface Label { label: MdNode[]; rest: MdNode[] }

/** A bold run of 2 to 60 characters that opens the nodes and is a label: it ends in a colon, or a colon follows it, or it is all there is. */
function labelOf(nodes: MdNode[]): Label | null {
  const [first, ...rest] = nodes;
  if (first?.type !== "strong") return null;
  const t = textOf(first).trim();
  if (t.length < 2 || t.length > 60) return null;
  const after = rest.map(textOf).join("");
  if (!after.trim()) return { label: trimColon(first.children ?? []), rest: [] };
  if (t.endsWith(":")) return { label: trimColon(first.children ?? []), rest: trimStart(rest) };
  const next = rest[0];
  if (next?.type === "text" && /^\s*:/.test(next.value ?? "")) return { label: first.children ?? [], rest: trimStart([{ ...next, value: next.value!.replace(/^\s*:/, "") }, ...rest.slice(1)]) };
  return null;
}
const trimColon = (nodes: MdNode[]): MdNode[] => nodes.map((n, i) => (i === nodes.length - 1 && n.type === "text" ? { ...n, value: n.value!.replace(/\s*:\s*$/, "") } : n));
function trimStart(nodes: MdNode[]): MdNode[] {
  const i = nodes.findIndex((n) => n.type !== "break" && !(n.type === "text" && !n.value!.trim()));
  if (i < 0) return [];
  const [n, ...rest] = nodes.slice(i);
  return [n!.type === "text" ? { ...n!, value: n!.value!.replace(/^\s+/, "") } : n!, ...rest];
}

/** "The read: they have shipped…" starts a sentence once its label stands above it. Only a plain first word: iOS and an address stay as written. */
function sentence(nodes: MdNode[]): MdNode[] {
  const [first, ...rest] = nodes;
  return first?.type === "text" && /^[a-z][a-z'’-]*(?=[\s,;:]|$)/.test(first.value!) ? [{ ...first, value: first.value![0]!.toUpperCase() + first.value!.slice(1) }, ...rest] : nodes;
}

/** Short "Label: value" lines in one paragraph ("**To:** Dana **Subject:** Timeline"), or null when it isn't only those. */
function factsIn(p: MdNode): Label[] | null {
  if (p.type !== "paragraph") return null;
  const groups: MdNode[][] = [];
  for (const n of p.children ?? []) {
    if (n.type === "strong" && /:\s*$/.test(textOf(n)) && textOf(n).trim().length <= 40) groups.push([n]);
    else if (groups.length) groups[groups.length - 1]!.push(n);
    else if (textOf(n).trim()) return null;
  }
  const facts = groups.map(labelOf);
  if (!facts.length || facts.some((f) => !f || !isShort(f.rest))) return null;
  return facts as Label[];
}
const isShort = (nodes: MdNode[]) => { const t = nodes.map(textOf).join("").trim(); return t.length > 0 && t.length <= 60; };

const factsGrid = (facts: Label[]): MdNode => el("dl", "dl-facts", facts.map((f) => el("div", null, [el("dt", null, f.label), el("dd", null, f.rest)])));

/** A bulleted list of "**Label:** value" items, all short: the same grid. */
function factsList(list: MdNode): Label[] | null {
  if (list.ordered || (list.children?.length ?? 0) < 2) return null;
  const out: Label[] = [];
  for (const item of list.children!) {
    const only = item.children?.length === 1 && item.children[0]!.type === "paragraph" && typeof item.checked !== "boolean" ? item.children[0]! : null;
    const l = only && labelOf(only.children ?? []);
    if (!l || !isShort(l.rest)) return null;
    out.push(l);
  }
  return out;
}

/** The day a cell names, as a sortable number; null when it doesn't name one. */
function dayOf(text: string): number | null {
  const t = text.trim().replace(/^(week of|w\/c|by|from)\s+/i, "");
  if (/^\d{4}$/.test(t)) return Date.UTC(Number(t), 0, 1);
  const r = chrono.parse(t, new Date(), {})[0];
  return r && r.text.length >= t.replace(/[.,]$/, "").length * 0.6 ? r.start.date().getTime() : null;
}

/** A table led by When, Date or Day whose rows are dated and in order is a timeline; any other table stays a table. */
function timeline(table: MdNode): MdNode | null {
  const [head, ...rows] = table.children ?? [];
  if (!head || rows.length < 2 || (head.children?.length ?? 0) < 2 || !/^(when|date|day)$/i.test(textOf(head.children![0]!).trim())) return null;
  const days = rows.map((r) => dayOf(textOf(r.children?.[0] ?? { type: "text", value: "" })));
  if (days.some((d) => d === null)) return null;
  const up = days.every((d, i) => i === 0 || d! >= days[i - 1]!), down = days.every((d, i) => i === 0 || d! <= days[i - 1]!);
  if (!up && !down) return null;
  return el("ol", "dl-timeline", rows.map((r) => {
    const [when, what, ...more] = r.children ?? [];
    const extra = more.filter((c) => textOf(c).trim());
    return el("li", null, [
      el("span", "dl-when", when?.children ?? []),
      el("div", "dl-what", [
        el("div", null, what?.children ?? []),
        ...(extra.length ? [el("div", "dl-more", extra.flatMap((c, i) => (i ? [{ type: "text", value: " · " }, ...(c.children ?? [])] : c.children ?? [])))] : []),
      ]),
    ]);
  }));
}

/** Each cell carries its column's name, so a narrow screen can stack the row. */
function labelCells(table: MdNode): MdNode {
  const names = (table.children?.[0]?.children ?? []).map((c) => textOf(c).trim());
  return { ...table, children: (table.children ?? []).map((r, i) => (i === 0 ? r : { ...r, children: (r.children ?? []).map((c, j) => ({ ...c, data: { ...c.data, hProperties: { ...c.data?.hProperties, "data-label": names[j] ?? "" } } })) })) };
}

/** One block in its own form. */
function block(n: MdNode): MdNode {
  if (n.type === "list") {
    const facts = factsList(n);
    if (facts) return factsGrid(facts);
    if (n.ordered) return { ...n, data: { ...n.data, hProperties: { ...n.data?.hProperties, className: ["dl-steps"] } } };
  }
  if (n.type === "table") return timeline(n) ?? labelCells(n);
  return n;
}

interface Section { label: MdNode[] | null; body: MdNode[]; message?: boolean }

function cut(children: MdNode[], o: SectionOptions = {}): { lead: MdNode[]; sections: Section[] } {
  const lead: MdNode[] = [], sections: Section[] = [];
  let cur: Section | null = null;
  const put = (n: MdNode) => (cur ? cur.body : lead).push(n);
  const start = (label: MdNode[] | null, body: MdNode[] = []) => { cur = { label, body }; sections.push(cur); };
  for (let i = 0; i < children.length; i++) {
    const n = children[i]!;
    if (n.type === "thematicBreak") { if (cur || lead.length) start(null); continue; }
    if (n.type === "heading") {
      if (i === 0 && o.title && same(textOf(n), o.title)) continue;
      start(n.children ?? []);
      continue;
    }
    // "To: … Subject: …" lines, in one paragraph or one after another, are one facts grid.
    const facts = factsIn(n);
    if (facts) {
      let j = i + 1;
      for (let more = children[j] && factsIn(children[j]!); more; more = children[++j] && factsIn(children[j]!)) facts.push(...more);
      const isMessage = o.message && facts.some((f) => /^(to|subject)$/i.test(f.label.map(textOf).join("").trim()));
      if (isMessage) {
        // The message is everything from here to the next rule, as the person would send it: nothing inside is cut.
        if (children[j]?.type === "thematicBreak") j++;
        let end = j;
        while (end < children.length && children[end]!.type !== "thematicBreak") end++;
        sections.push({ label: null, body: [factsGrid(facts), el("div", "dl-message-text", children.slice(j, end))], message: true });
        cur = null;
        if (end < children.length) { start(null); i = end; } else i = end - 1;
        continue;
      }
      if (facts.length > 1) { put(factsGrid(facts)); i = j - 1; continue; }
    }
    const l = n.type === "paragraph" ? labelOf(n.children ?? []) : null;
    if (l) { start(l.label, l.rest.length ? [{ ...n, children: sentence(l.rest) }] : []); continue; }
    put(n);
  }
  // A rule at the very end, or two in a row, leaves nothing to show.
  return { lead, sections: sections.filter((s) => s.label || s.body.length) };
}

/** Two tiles sit side by side when both are short and about the same size, so neither is mostly empty. */
const size = (s: Section) => words(s.body.map(textOf).join(" "));
const short = (s: Section) => !s.message && size(s) > 0 && size(s) < 60 && !s.body.some((n) => n.type === "table");
const pairs = (a: Section, b: Section | undefined) => !!b && short(a) && short(b) && Math.max(size(a), size(b)) <= 2.5 * Math.min(size(a), size(b));

/** The remark plugin. */
export function sectionize(o: SectionOptions = {}) {
  return (tree: MdNode) => {
    const all = tree.children ?? [];
    const { lead, sections } = cut(all, o);
    if (sections.length < 2 && !sections.some((s) => s.message)) {
      const kept = o.title && all[0]?.type === "heading" && same(textOf(all[0]), o.title) ? all.slice(1) : all;
      tree.children = kept.filter((n) => n.type !== "thematicBreak").map(block);
      return;
    }
    const tiles: MdNode[] = [];
    for (let i = 0; i < sections.length; i++) {
      const s = sections[i]!, pair = pairs(s, sections[i + 1]);
      const tile = (x: Section, half: boolean) => el("section", "dl-tile", [...(x.label ? [el("h3", null, x.label)] : []), ...x.body.map(block)],
        { ...(half ? { "data-half": "" } : {}), ...(x.message ? { "data-message": "" } : {}) });
      tiles.push(tile(s, pair));
      if (pair) tiles.push(tile(sections[++i]!, true));
    }
    tree.children = [...lead.map(block), el("div", "dl-sections", tiles)];
  };
}
