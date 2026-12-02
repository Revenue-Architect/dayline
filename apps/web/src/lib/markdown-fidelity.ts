import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";

/**
 * Whether two Markdown texts mean the same document (plan 2026-11-29 D5): their CommonMark/GFM syntax trees
 * match once source positions are dropped. Spelling the parser already erases (bullet `-` or `*`, rule `---`
 * or `***`, table cell padding) never reaches the tree, so it never counts. Everything the tree keeps does:
 * list boundaries and nesting, ordered starts, checked and spread, table alignment, hard breaks, code text,
 * language and meta, HTML, link and image URLs and titles, definitions and footnotes. Blank lines at the end of
 * a code block don't count: the editor writes one there and reads it back without (QA Sam, 2026-11-29: a note
 * saved by the editor reopened as text).
 */
export function sameMarkdown(a: string, b: string): boolean {
  return JSON.stringify(tree(a)) === JSON.stringify(tree(b));
}

const parser = unified().use(remarkParse).use(remarkGfm);

function tree(md: string): unknown {
  return strip(parser.parse(md));
}

function strip(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(strip);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) if (k !== "position") out[k] = strip(v);
  if (out.type === "code" && typeof out.value === "string") out.value = out.value.replace(/\n+$/, "");
  return out;
}

/** Markdown with an image: the editor has no image block (D7), so such a note opens as text. */
export function hasImage(md: string): boolean {
  const walk = (n: { type?: string; children?: unknown[] }): boolean => n.type === "image" || n.type === "imageReference" || (n.children ?? []).some((c) => walk(c as never));
  return walk(parser.parse(md) as never);
}
