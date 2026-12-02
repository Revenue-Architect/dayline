/** The first line of Markdown as plain text, for one-line previews (notes, chats): no heading, list or emphasis marks, and not the title again. */
export const firstPlainLine = (md: string, title?: string) =>
  md.split("\n").map((l) => l.replace(/^\s*(#{1,6}|[-*+]|\d+\.|>)\s+/, "").replace(/[*_`]/g, "").trim()).find((l) => l && l !== title?.trim()) ?? "";

/** Markdown as one line of plain text, for snippets (chat search): marks dropped, lines joined. */
export const plainText = (md: string) =>
  md.split("\n")
    .map((l) => l
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1") // [text](url) and images: just the text
      .replace(/^\s*\|?\s*:?-{3,}.*$/, "") // table rules and horizontal rules
      .replace(/\s*\|\s*/g, " ") // table cell pipes
      .replace(/^\s*(#{1,6}|[-*+]|\d+\.|>)\s+/, "").replace(/[*_`~]/g, "").trim())
    .filter(Boolean).join(" · ");
