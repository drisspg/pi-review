import { CheckIcon, CopyIcon } from "@primer/octicons-react";
import React, { lazy, Suspense, useState } from "react";
import type { Element, Root } from "hast";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkGemoji from "remark-gemoji";
import remarkGfm from "remark-gfm";

import { errorMessage, openFileInEditor } from "../api";
import { writeClipboard } from "../lib/dom";
import { loadFileText } from "../lib/file-text";
import { diffBlockHtml, highlightedHtml, languageForPath, textBlockHtml } from "../lib/highlight";
import { prUrlForNumber } from "../lib/pr";
import { Button } from "./Button";
import { InlineSnippetsContext, type FileLinkContext } from "./MarkdownContext";
import { Mermaid } from "./Mermaid";
import { ReviewVisual } from "./ReviewVisual";

// React Flow + ELK only load when an answer actually contains a schematic block.
const SchematicDiagram = lazy(() => import("./SchematicDiagram").then((module) => ({ default: module.SchematicDiagram })));

const fileReferencePattern = /((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9_+-]+):(\d+)(?:-(\d+))?/g;
const fileReferenceExactPattern = /^((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9_+-]+):(\d+)(?:-(\d+))?$/;
const fileReferenceCodePattern = /^((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9_+-]+):(\d+)(?:-(\d+))?(?:\s+[—-].*)?$/;
const pullRequestReferencePattern = /(^|[^\w/])#(\d+)\b/g;
const fileReferenceUrlPrefix = "pi-review-file://";
const pullRequestReferenceUrlPrefix = "/pi-review-pr/";

type FileReference = { path: string; line: number; endLine?: number };

const SNIPPET_CONTEXT_LINES = 2;
function InlineFileSnippet({ context, reference }: { context: FileLinkContext; reference: FileReference }) {
  const [state, setState] = React.useState<{ status: "loading" | "ready" | "error"; lines?: string[]; error?: string }>({ status: "loading" });
  const [collapsed, setCollapsed] = React.useState(false);
  React.useEffect(() => {
    if (context.headSha == null) {
      setState({ status: "error", error: "missing head SHA for snippet" });
      return;
    }
    let cancelled = false;
    setState({ status: "loading" });
    loadFileText(context.prUrl, reference.path, context.headSha).then((text) => {
      if (cancelled) return;
      setState({ status: "ready", lines: text.split("\n") });
    }).catch((err) => {
      if (cancelled) return;
      setState({ status: "error", error: errorMessage(err) });
    });
    return () => { cancelled = true; };
  }, [context.headSha, context.prUrl, reference.path]);
  const start = Math.max(1, reference.line - SNIPPET_CONTEXT_LINES);
  const endLine = reference.endLine ?? reference.line;
  if (state.status === "loading") return <span className="file-snippet loading"><span className="file-snippet-head"><span className="file-snippet-path">{referenceLabel(reference)}</span><span className="file-snippet-status muted">loading…</span></span></span>;
  if (state.status === "error") return <span className="file-snippet error"><span className="file-snippet-head"><span className="file-snippet-path">{referenceLabel(reference)}</span><span className="file-snippet-status muted">{state.error}</span></span></span>;
  const lines = state.lines ?? [];
  const stop = Math.min(lines.length, endLine + SNIPPET_CONTEXT_LINES);
  const language = languageForPath(reference.path);
  const slice = lines.slice(start - 1, stop);
  const html = highlightedHtml(slice.join("\n"), language);
  const rowHtmls = html.split("\n");
  return <span className={`file-snippet${collapsed ? " collapsed" : ""}`}>
    <span className="file-snippet-head" onClick={(event) => { event.preventDefault(); setCollapsed((current) => !current); }} role="button" aria-expanded={!collapsed} title={collapsed ? "Expand" : "Collapse"}>
      <span className="file-snippet-chevron" aria-hidden="true">{collapsed ? "›" : "⌄"}</span>
      <span className="file-snippet-path">{referenceLabel(reference)}</span>
    </span>
    {!collapsed && <span className="file-snippet-body">
      <span className="file-snippet-gutter" aria-hidden="true">{Array.from({ length: stop - start + 1 }, (_, index) => {
        const lineNumber = start + index;
        const inRange = lineNumber >= reference.line && lineNumber <= endLine;
        return <span key={lineNumber} className={`file-snippet-line-number${inRange ? " highlight" : ""}`}>{lineNumber}</span>;
      })}</span>
      <span className="file-snippet-code">{rowHtmls.map((row, index) => {
        const lineNumber = start + index;
        const inRange = lineNumber >= reference.line && lineNumber <= endLine;
        return <span key={index} className={`file-snippet-line${inRange ? " highlight" : ""}`} dangerouslySetInnerHTML={{ __html: row.length > 0 ? row : "&nbsp;" }} />;
      })}</span>
    </span>}
  </span>;
}

const remarkPlugins = [remarkGfm, remarkGemoji, remarkFileReferenceLinks, remarkPullRequestLinks];

/**
 * GitHub comments (especially bot comments) lean on inline HTML: <details>,
 * <summary>, <sub><img …>, <!-- markers -->. Render it like GitHub does, but
 * through an allowlist so a comment can never inject scripts or styles.
 */
const sanitizeSchema = {
  ...defaultSchema,
  tagNames: [...(defaultSchema.tagNames ?? []), "details", "summary", "sub", "sup", "kbd", "picture", "source", "u", "ins", "del", "mark"],
  attributes: {
    ...defaultSchema.attributes,
    "*": [...(defaultSchema.attributes?.["*"] ?? []), "align", "title", "width", "height"],
    details: ["open"],
    img: [...(defaultSchema.attributes?.img ?? []), "src", "alt", "width", "height", "align", "loading"],
    source: ["srcSet", "media", "type"],
    a: [...(defaultSchema.attributes?.a ?? []), "target", "rel"],
  },
  protocols: {
    ...defaultSchema.protocols,
    href: [...(defaultSchema.protocols?.href ?? []), "pi-review-file"],
  },
};
const rehypePlugins = [rehypeRaw, [rehypeSanitize, sanitizeSchema]] as unknown as NonNullable<React.ComponentProps<typeof ReactMarkdown>["rehypePlugins"]>;

/** Group the already-rendered Markdown around its illustration, without reparsing prose or breaking reference links. */
function layoutInlineFinding() {
  return (root: Root) => {
    const nodes = root.children.filter(node => node.type !== "doctype");
    const kinds = nodes.map(node => {
      if (node.type !== "element") return null;
      if (node.tagName === "table") return "table";
      if (node.tagName !== "pre") return null;
      const code = node.children.find(child => child.type === "element" && child.tagName === "code");
      const classes = code?.type === "element" && code.properties.className;
      return Array.isArray(classes) ? classes.find(name => String(name).startsWith("language-")) : null;
    });
    // A quoted excerpt can precede the actual diagram in the same finding.
    let i = kinds.findIndex(kind => kind === "language-schematic" || kind === "language-review-visual" || kind === "language-mermaid");
    if (i < 0) i = kinds.indexOf("table");
    if (i < 0) i = kinds.findIndex(kind => kind === "language-text" || kind === "language-diff");
    if (i < 0) return;
    const wrap = (className: string, children: Element["children"]): Element => ({ type: "element", tagName: "div", properties: { className: [className] }, children });
    root.children = [wrap("finding-lead", nodes.slice(0, i)), wrap("finding-illustration", [nodes[i]]), wrap("finding-followup", nodes.slice(i + 1))];
  };
}
const inlineFindingPlugins = [...rehypePlugins, layoutInlineFinding];

/** Wrap each h1–h3 and what follows it in a <section>, so a layout can place whole sections. */
function wrapSections() {
  return (root: Root) => {
    const out: Root["children"] = [];
    let current: Element | null = null;
    for (const node of root.children) {
      if (node.type === "element" && /^h[1-3]$/.test(node.tagName)) {
        current = { type: "element", tagName: "section", properties: { className: ["markdown-section"] }, children: [] };
        out.push(current);
      }
      if (current == null) out.push(node);
      else current.children.push(node as Element);
    }
    root.children = out;
  };
}
const sectionPlugins = [...rehypePlugins, wrapSections];

/** Default sanitization strips unknown protocols, which would empty our internal file-reference hrefs. */
function markdownUrlTransform(url: string): string {
  return url.startsWith(fileReferenceUrlPrefix) ? url : defaultUrlTransform(url);
}

export function MarkdownTextRenderer({ text, fileLinks, inlineFinding, sections }: { text: string; fileLinks?: FileLinkContext; inlineFinding?: boolean; sections?: boolean }) {
  const inlineCtx = React.useContext(InlineSnippetsContext);
  const prUrl = fileLinks?.prUrl;
  const headSha = fileLinks?.headSha ?? inlineCtx?.headSha;
  const snippets = fileLinks?.snippets ?? inlineCtx?.snippets ?? false;
  // Fresh component functions would remount the whole rendered tree (and drop
  // snippet/copy state) on every parent re-render, e.g. per streamed delta.
  const components = React.useMemo(() => {
    if (prUrl == null) return { code: MarkdownCode, pre: MarkdownPre };
    const mergedFileLinks: FileLinkContext = { prUrl, headSha, snippets };
    return {
      code: (props: MarkdownCodeProps) => <MarkdownCode {...props} fileLinks={mergedFileLinks} />,
      pre: (props: MarkdownPreProps) => <MarkdownPre {...props} fileLinks={mergedFileLinks} />,
      a: (props: MarkdownAnchorProps) => <MarkdownAnchor {...props} fileLinks={mergedFileLinks} />,
    };
  }, [prUrl, headSha, snippets]);
  return <div className="markdown"><ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={inlineFinding ? inlineFindingPlugins : sections ? sectionPlugins : rehypePlugins} components={components} urlTransform={markdownUrlTransform}>{text}</ReactMarkdown></div>;
}

type MarkdownCodeProps = { className?: string; children?: React.ReactNode; fileLinks?: FileLinkContext };
type MarkdownPreProps = React.HTMLAttributes<HTMLPreElement> & { children?: React.ReactNode; fileLinks?: FileLinkContext };
type MarkdownAnchorProps = React.AnchorHTMLAttributes<HTMLAnchorElement> & { fileLinks?: FileLinkContext };

function MarkdownCode({ className, children, fileLinks }: MarkdownCodeProps) {
  const code = String(children ?? "").replace(/\n$/, "");
  if (fileLinks != null) {
    const reference = parseCodeFileReference(code);
    if (reference != null) return <FileReferenceAnchor context={fileLinks} reference={reference}><code>{code}</code></FileReferenceAnchor>;
  }
  const language = className?.match(/language-(\w+)/)?.[1] ?? "";
  const html = language === "diff" ? diffBlockHtml(code) : language === "text" ? textBlockHtml(code) : highlightedHtml(code, language);
  return <code dangerouslySetInnerHTML={{ __html: html }} />;
}

function MarkdownPre({ children, fileLinks, ...props }: MarkdownPreProps) {
  const [copied, setCopied] = useState(false);
  const code = codeBlockText(children);
  const language = preBlockLanguage(children);
  if (language === "review-visual") return <ReviewVisual code={code} />;
  if (language === "mermaid") return <div className="markdown-mermaid-block"><Mermaid code={code} /></div>;
  if (language === "schematic") return <Suspense fallback={<div className="schematic-placeholder" aria-label="Rendering schematic" />}><SchematicDiagram code={code} fileLinks={fileLinks} /></Suspense>;

  async function copyCode() {
    await writeClipboard(code);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  }

  return <div className="markdown-code-block">{language != null && <span className="markdown-code-language">{language}</span>}<Button variant="icon" className="markdown-copy-button" onClick={() => void copyCode()} aria-label={copied ? "Copied code" : "Copy code"} title={copied ? "Copied" : "Copy"}>{copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}</Button><pre {...props}>{children}</pre></div>;
}

function preBlockLanguage(children: React.ReactNode): string | null {
  if (Array.isArray(children)) {
    for (const child of children) {
      const match = preBlockLanguage(child);
      if (match != null) return match;
    }
    return null;
  }
  if (!React.isValidElement<{ className?: string }>(children)) return null;
  const className = children.props.className ?? "";
  const match = className.match(/language-([\w-]+)/);
  return match == null ? null : match[1];
}

function MarkdownAnchor({ href, children, fileLinks, target, rel, ...props }: MarkdownAnchorProps) {
  if (fileLinks != null) {
    const reference = referenceFromUrl(href);
    if (reference != null) return <FileReferenceAnchor context={fileLinks} reference={reference}>{children}</FileReferenceAnchor>;
    const pullRequestNumber = pullRequestNumberFromUrl(href);
    const pullRequestUrl = pullRequestNumber == null ? null : prUrlForNumber(fileLinks.prUrl, pullRequestNumber);
    if (pullRequestUrl != null) return <a className="pull-request-reference-link" href={pullRequestUrl} target="_blank" rel="noreferrer" title="Open on GitHub">{children}</a>;
  }
  if (href != null && /^https?:\/\//i.test(href)) return <a href={href} target="_blank" rel="noreferrer" {...props}>{children}</a>;
  return <a href={href} target={target} rel={rel} {...props}>{children}</a>;
}

function FileReferenceAnchor({ context, reference, children }: { context: FileLinkContext; reference: FileReference; children: React.ReactNode }) {
  const [openError, setOpenError] = React.useState<string | null>(null);
  function open(event: React.MouseEvent<HTMLAnchorElement>) {
    event.preventDefault();
    setOpenError(null);
    void openFileInEditor(context.prUrl, reference.path, reference.line).catch(err => setOpenError(errorMessage(err)));
  }
  const link = <><a className="file-reference-link" href="#" title="Open in VS Code" onClick={open}>{children}</a>{openError && <span role="alert"> Could not open file: {openError}</span>}</>;
  if (!context.snippets || context.headSha == null) return link;
  return <span className="file-reference-with-snippet">{link}<InlineFileSnippet context={context} reference={reference} /></span>;
}

function remarkFileReferenceLinks() {
  return (tree: unknown) => visitTextNodes(tree);
}

function remarkPullRequestLinks() {
  return (tree: unknown) => visitPullRequestTextNodes(tree);
}

function visitTextNodes(node: unknown): void {
  if (!isNode(node)) return;
  if (!Array.isArray(node.children)) return;
  node.children = node.children.flatMap((child) => {
    if (!isNode(child)) return [child];
    if (child.type === "text" && typeof child.value === "string") return splitTextReferences(child.value);
    visitTextNodes(child);
    return [child];
  });
}

function visitPullRequestTextNodes(node: unknown): void {
  if (!isNode(node) || node.type === "link" || !Array.isArray(node.children)) return;
  node.children = node.children.flatMap((child) => {
    if (!isNode(child)) return [child];
    if (child.type === "text" && typeof child.value === "string") return splitPullRequestReferences(child.value);
    visitPullRequestTextNodes(child);
    return [child];
  });
}

function splitTextReferences(value: string): unknown[] {
  const nodes: unknown[] = [];
  let offset = 0;
  for (const match of value.matchAll(fileReferencePattern)) {
    const index = match.index ?? 0;
    if (index > offset) nodes.push({ type: "text", value: value.slice(offset, index) });
    const reference = referenceFromMatch(match);
    nodes.push({ type: "link", url: fileReferenceHref(reference), children: [{ type: "text", value: referenceLabel(reference) }] });
    offset = index + match[0].length;
  }
  if (offset < value.length) nodes.push({ type: "text", value: value.slice(offset) });
  return nodes.length === 0 ? [{ type: "text", value }] : nodes;
}

function splitPullRequestReferences(value: string): unknown[] {
  const nodes: unknown[] = [];
  let offset = 0;
  for (const match of value.matchAll(pullRequestReferencePattern)) {
    const index = match.index ?? 0;
    const prefix = match[1];
    if (index > offset) nodes.push({ type: "text", value: value.slice(offset, index) });
    if (prefix.length > 0) nodes.push({ type: "text", value: prefix });
    const number = Number.parseInt(match[2], 10);
    nodes.push({ type: "link", url: `${pullRequestReferenceUrlPrefix}${number}`, children: [{ type: "text", value: `#${number}` }] });
    offset = index + match[0].length;
  }
  if (offset < value.length) nodes.push({ type: "text", value: value.slice(offset) });
  return nodes.length === 0 ? [{ type: "text", value }] : nodes;
}

function parseFileReference(value: string): FileReference | null {
  const match = value.match(fileReferenceExactPattern);
  return match == null ? null : referenceFromMatch(match);
}

function parseCodeFileReference(value: string): FileReference | null {
  const match = value.match(fileReferenceCodePattern);
  return match == null ? null : referenceFromMatch(match);
}

function referenceFromUrl(url?: string): FileReference | null {
  if (url == null || !url.startsWith(fileReferenceUrlPrefix)) return null;
  return parseFileReference(decodeURIComponent(url.slice(fileReferenceUrlPrefix.length)));
}

function pullRequestNumberFromUrl(url?: string): number | null {
  if (url == null || !url.startsWith(pullRequestReferenceUrlPrefix)) return null;
  const number = Number.parseInt(url.slice(pullRequestReferenceUrlPrefix.length), 10);
  return Number.isFinite(number) ? number : null;
}

function referenceFromMatch(match: RegExpMatchArray): FileReference {
  const endLine = match[3] == null ? undefined : Number.parseInt(match[3], 10);
  return { path: match[1], line: Number.parseInt(match[2], 10), endLine };
}

function referenceLabel(reference: FileReference): string {
  return `${reference.path}:${reference.endLine == null ? reference.line : `${reference.line}-${reference.endLine}`}`;
}

function fileReferenceHref(reference: FileReference): string {
  return `${fileReferenceUrlPrefix}${encodeURIComponent(referenceLabel(reference))}`;
}

function isNode(value: unknown): value is { type?: string; value?: unknown; children?: unknown[] } {
  return typeof value === "object" && value !== null;
}

function codeBlockText(value: React.ReactNode): string {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(codeBlockText).join("");
  if (React.isValidElement<{ children?: React.ReactNode }>(value)) return codeBlockText(value.props.children);
  return "";
}
