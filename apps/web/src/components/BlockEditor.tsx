import { useEffect, useRef, useState } from "react";
import { NOTE_BODY_LIMIT } from "@dayline/contracts";
import { BlockNoteEditor, BlockNoteSchema, createHeadingBlockSpec, defaultBlockSpecs, defaultInlineContentSpecs, defaultStyleSpecs, filterSuggestionItems, insertOrUpdateBlockForSlashMenu } from "@blocknote/core";
import {
  DragHandleMenu, FormattingToolbar, FormattingToolbarController, RemoveBlockItem, SideMenu, SideMenuController, SuggestionMenuController,
  getDefaultReactSlashMenuItems, getFormattingToolbarItems, useCreateBlockNote,
} from "@blocknote/react";
import { BlockNoteView } from "@blocknote/shadcn";
import "@blocknote/shadcn/style.css";
import "./block-editor.css";
import { hasImage, sameMarkdown } from "../lib/markdown-fidelity";
import { useTheme } from "../lib/theme";

/**
 * The one file that imports BlockNote (plan 2026-11-29; pre-1.0, pinned at 0.57.0), loaded lazily with its CSS.
 * Only blocks Markdown can carry (D7): no media, toggles, colours or underline, so nothing can be typed,
 * pasted or dropped that the stored Markdown would lose. Markdown stays the stored form (D1).
 */
const schema = BlockNoteSchema.create({
  blockSpecs: {
    // Headings 1-3 only, and no toggle headings: Markdown has no toggles.
    paragraph: defaultBlockSpecs.paragraph, heading: createHeadingBlockSpec({ levels: [1, 2, 3], allowToggleHeadings: false }), quote: defaultBlockSpecs.quote,
    bulletListItem: defaultBlockSpecs.bulletListItem, numberedListItem: defaultBlockSpecs.numberedListItem,
    checkListItem: defaultBlockSpecs.checkListItem, codeBlock: defaultBlockSpecs.codeBlock,
    table: defaultBlockSpecs.table, divider: defaultBlockSpecs.divider,
  },
  inlineContentSpecs: { text: defaultInlineContentSpecs.text, link: defaultInlineContentSpecs.link },
  styleSpecs: { bold: defaultStyleSpecs.bold, italic: defaultStyleSpecs.italic, strike: defaultStyleSpecs.strike, code: defaultStyleSpecs.code },
});

// A detached editor that only converts: the note is parsed before the visible editor exists, so its blocks are
// the editor's starting document and not an edit (Ctrl Z can't undo opening the note; Codex review 2026-11-29).
type Codec = BlockNoteEditor<typeof schema.blockSchema, typeof schema.inlineContentSchema, typeof schema.styleSchema>;
let codec: Codec | null = null;
const getCodec = (): Codec => (codec ??= BlockNoteEditor.create({ schema, tables: { headers: true } }));

/** The blocks a note opens with, or null when the editor would change what its Markdown means (D5). */
function openBlocks(source: string) {
  try {
    if (hasImage(source)) return null;
    const c = getCodec();
    const blocks = c.tryParseMarkdownToBlocks(source);
    const out = c.blocksToMarkdownLossy(blocks);
    if (out.length > NOTE_BODY_LIMIT || !sameMarkdown(source, out)) return null;
    // Markdown keeps no empty paragraph after a closing table, so add it back: the arrow keys can leave the table.
    return blocks.at(-1)?.type === "table" ? [...blocks, { type: "paragraph" as const }] : blocks;
  } catch {
    return null;
  }
}

// Toolbar controls whose result Markdown can't hold: alignment, colour, merged cells, comments and files.
const LOST_IN_MARKDOWN = /textAlign|colorStyle|tableCellMerge|Comment|^file/;

/** The slash menu without Emoji, and a Table that starts with a header row, as Markdown stores it (QA, 2026-11-29). */
function slashItems(editor: Codec) {
  const blank = () => ({ cells: ["", "", ""] });
  return getDefaultReactSlashMenuItems(editor).filter((i) => i.title !== "Emoji").map((i) => i.title !== "Table" ? i : {
    ...i,
    onItemClick: () => {
      const table = insertOrUpdateBlockForSlashMenu(editor, { type: "table", content: { type: "tableContent", headerRows: 1, rows: [blank(), blank()] } });
      // A table at the end gets a paragraph after it, so the arrow keys can leave it (QA Vera, 2026-11-29).
      if (editor.document.at(-1)?.id === table.id) editor.insertBlocks([{ type: "paragraph" }], table, "after");
    },
  });
}

export interface BlockEditorProps {
  /** The stored Markdown. A new value (a newer clean version) is loaded only when the parent remounts this. */
  source: string;
  label: string;
  /** The body as Markdown after an edit; exactly `source` again when the document is back to how it opened. */
  onChange: (markdown: string) => void;
  /** The note can't open here without changing its meaning (D5): the parent shows it as text instead. */
  onUnsupported: () => void;
}

export default function BlockEditor({ source, label, onChange, onUnsupported }: BlockEditorProps) {
  const [opened] = useState(() => ({ source, blocks: openBlocks(source) }));
  const editor = useCreateBlockNote({
    schema,
    initialContent: opened.blocks?.length ? opened.blocks : undefined,
    domAttributes: { editor: { "aria-label": label } },
    // Header toggles stay off: GFM keeps only a first-row header, which every table gets on insert (slashItems).
  });
  const { theme } = useTheme();
  const unsupported = !opened.blocks;
  useEffect(() => { if (unsupported) onUnsupported(); }, [unsupported]); // eslint-disable-line react-hooks/exhaustive-deps
  // The document as it opened, as the editor writes it: an edit back to this is the stored text again, byte for byte.
  const baseline = useRef<string | null>(null);
  useEffect(() => { if (!unsupported) baseline.current = editor.blocksToMarkdownLossy(editor.document); }, [editor, unsupported]);
  if (unsupported) return null;

  return (
    <div className="dl-block-editor">
      <BlockNoteView
        editor={editor}
        className="dl-block-editor-root"
        theme={theme}
        emojiPicker={false}
        filePanel={false}
        slashMenu={false}
        sideMenu={false}
        formattingToolbar={false}
        onChange={() => {
          if (baseline.current === null) return;
          const md = editor.blocksToMarkdownLossy(editor.document);
          onChange(md === baseline.current ? opened.source : md);
        }}
      >
        {/* The slash menu without Emoji (there is no emoji picker), a block menu with Delete only (its colour
            choices would be lost), and a formatting toolbar without the controls Markdown can't keep (D7). */}
        <SuggestionMenuController triggerCharacter="/" getItems={async (query) => filterSuggestionItems(slashItems(editor), query)} />
        <SideMenuController sideMenu={(props) => <SideMenu {...props} dragHandleMenu={() => <DragHandleMenu><RemoveBlockItem>Delete</RemoveBlockItem></DragHandleMenu>} />} />
        <FormattingToolbarController formattingToolbar={() => <FormattingToolbar>{getFormattingToolbarItems().filter((el) => !LOST_IN_MARKDOWN.test(String(el.key)))}</FormattingToolbar>} />
      </BlockNoteView>
    </div>
  );
}
