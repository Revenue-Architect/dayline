import { lazy, Suspense, useEffect, useRef, useState } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { copyText, toast } from "@dayline/ui";
import { sectionize, type SectionOptions } from "./sections";

// OpenUI's library is large: it loads the first time a block is on screen (ADR-031, amended 2026-11-28).
const GenUIRender = lazy(() => import("./Render"));

/**
 * Agent-written content, drawn safely (ADR-031, PRD §9.4 "no raw HTML"):
 * - Markdown through react-markdown, which never renders raw HTML; links open in a new tab. GitHub-style tables,
 *   strikethrough and task lists too (remark-gfm): agents write tables often, and they showed as raw pipes
 *   (visual pass on staging, 2026-11-29).
 * - OpenUI Lang through Dayline's library only (OpenUI's standard components plus Dayline's): unknown
 *   components are dropped, no HTML or scripts run, and data comes only from Dayline operations.
 * If a block yields nothing renderable, its text is shown instead, so content is never lost.
 */
export function MarkdownText({ text }: { text: string }) {
  return <div className="dl-markdown"><Markdown remarkPlugins={[remarkGfm]} components={SAFE}>{text}</Markdown></div>;
}

/**
 * A record's body at a glance (ADR-061): the same safe Markdown, cut into soft tiles at its own labels, headings and
 * rules, with steps, facts and dated rows drawn as such. For Inbox cards and notes; chat stays plain.
 */
export function SectionedMarkdown({ text, title, message }: { text: string } & SectionOptions) {
  return <div className="dl-markdown is-sectioned"><Markdown remarkPlugins={[remarkGfm, [sectionize, { title, message }]]} components={SECTIONED}>{text}</Markdown></div>;
}

const SAFE: Components = {
  a: ({ href, children }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>,
  // An image URL in agent text could carry data out to any server just by loading; show its description instead.
  img: ({ alt }) => <span className="text-xs text-ink-faint">(image not shown{alt ? `: ${alt}` : ""})</span>,
  // A wide table scrolls inside its own box, never the page.
  table: ({ children }) => <div className="dl-md-table"><table>{children}</table></div>,
  // A code block can be copied as it is (chat gaps doc, slice 1).
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
};
const SECTIONED: Components = {
  ...SAFE,
  section: ({ node: _, children, ...props }) => ("data-message" in props ? <MessageTile>{children}</MessageTile> : <section {...props}>{children}</section>),
};

const couldNotCopy = () => { toast.error("Your browser didn't allow the copy. Select the text instead."); };

/** The message's words alone: a code block inside has its own Copy button, whose label isn't part of it. */
function messageText(tile: HTMLElement | null): string {
  const text = tile?.querySelector<HTMLElement>(".dl-message-text");
  if (!text) return "";
  const buttons = [...text.querySelectorAll("button")];
  for (const b of buttons) b.hidden = true;
  const out = text.innerText.trim();
  for (const b of buttons) b.hidden = false;
  return out;
}

/** A message to send, as it would be sent, with one Copy. */
function MessageTile({ children }: { children?: React.ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  const [copied, setCopied] = useState(false);
  return (
    <section ref={ref} className="dl-tile" data-message="">
      <button type="button" className="dl-message-copy" aria-label={copied ? "Copied" : "Copy the message"}
        onClick={() => void copyText(messageText(ref.current)).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }, couldNotCopy)}>
        {copied ? "Copied" : "Copy"}
      </button>
      {children}
    </section>
  );
}

function CodeBlock({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  return (
    <div className="dl-code">
      <pre ref={ref}>{children}</pre>
      <button type="button" className="dl-code-copy" aria-label={copied ? "Copied" : "Copy code"}
        onClick={() => void copyText(ref.current?.innerText ?? "").then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }, couldNotCopy)}>
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

export function GenUI({ program, streaming = false }: { program: string; streaming?: boolean }) {
  const [empty, setEmpty] = useState(false);
  useEffect(() => setEmpty(false), [program]);
  const plain = <pre className="m-0 whitespace-pre-wrap rounded-control bg-panel-sunk p-2.5 font-mono text-xs">{program}</pre>;
  if (empty && !streaming) return plain;
  return <Suspense fallback={<div className="dl-genui" aria-busy="true" />}><GenUIRender program={program} streaming={streaming} onEmpty={setEmpty} /></Suspense>;
}

/** A card's body. `card` gives its title and kind, so the body doesn't repeat the one and a draft's message reads as a message. */
export function CardBody({ format, content, card }: { format: "markdown" | "openui"; content: string; card?: { title: string; kind: string } }) {
  return format === "openui" ? <GenUI program={content} /> : <SectionedMarkdown text={content} title={card?.title} message={card?.kind === "draft"} />;
}

/** Chat text with ```openui fenced blocks: prose as Markdown, each block rendered with the library. */
export function ChatText({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const parts = text.split(/```openui[^\n]*\n([\s\S]*?)(?:```|$)/g);
  if (parts.length === 1) return <MarkdownText text={text} />;
  return <>{parts.map((p, i) => (i % 2 ? <GenUI key={i} program={p} streaming={streaming && i === parts.length - 2} /> : p.trim() ? <MarkdownText key={i} text={p} /> : null))}</>;
}
