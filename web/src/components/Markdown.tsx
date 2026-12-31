import { CheckIcon, CopyIcon, DownloadIcon } from '@/lib/icons';
import { memo, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import ReactMarkdown, { type Options as MarkdownOptions } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { cn, copyTextToClipboard } from '@/lib/utils';
import { lazyModule } from '@/lib/lazyModule';
import { normalizeMath } from '@/lib/math';
import { useUi } from '@/state/ui';
import { CitationRef, remarkCitations } from './Citations';

/* ── hast helpers: extract plain text/structure from the syntax tree the
      renderers receive, so copy/download get the raw content even after
      highlighting wrapped everything in spans. ── */

interface HastNode {
  type?: string;
  value?: string;
  tagName?: string;
  properties?: { className?: unknown };
  children?: HastNode[];
}

function hastText(node: HastNode | undefined): string {
  if (!node) return '';
  if (node.type === 'text') return node.value ?? '';
  return (node.children ?? []).map(hastText).join('');
}

function hastFind(node: HastNode | undefined, tagName: string): HastNode | undefined {
  if (!node?.children) return undefined;
  for (const child of node.children) {
    if (child.tagName === tagName) return child;
    const nested = hastFind(child, tagName);
    if (nested) return nested;
  }
  return undefined;
}

/** All rows of a <table> hast node as cell-text matrices. */
function tableRows(node: HastNode | undefined): string[][] {
  const rows: string[][] = [];
  const walk = (n: HastNode | undefined) => {
    if (!n?.children) return;
    for (const child of n.children) {
      if (child.tagName === 'tr') {
        rows.push((child.children ?? [])
          .filter((c) => c.tagName === 'th' || c.tagName === 'td')
          .map((c) => hastText(c).trim()));
      } else {
        walk(child);
      }
    }
  };
  walk(node);
  return rows;
}

const LANG_EXT: Record<string, string> = {
  python: 'py', javascript: 'js', typescript: 'ts', tsx: 'tsx', jsx: 'jsx',
  bash: 'sh', shell: 'sh', zsh: 'sh', sql: 'sql', json: 'json', yaml: 'yml',
  html: 'html', css: 'css', rust: 'rs', go: 'go', java: 'java', csharp: 'cs',
  cpp: 'cpp', c: 'c', ruby: 'rb', php: 'php', kotlin: 'kt', swift: 'swift',
  markdown: 'md', xml: 'xml', toml: 'toml', dockerfile: 'dockerfile',
};

export function downloadBlob(content: string, filename: string, mime: string) {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function csvEscape(cell: string): string {
  return /[",\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
}

/* ── Buttons in the corner of a block ── */

function BlockButton({ label, pressed, onClick, children }: { label: string; pressed?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      title={label}
      onClick={onClick}
      className="flex size-6 cursor-default items-center justify-center rounded-md text-icon-muted hover:bg-hover hover:text-icon aria-pressed:text-icon [&_svg]:size-4"
    >
      {children}
    </button>
  );
}

function CopyBlockButton({ text }: { text: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <BlockButton
      label={t(copied ? 'messages.copied' : 'messages.copy')}
      onClick={() => {
        void copyTextToClipboard(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      }}
    >
      {copied ? <CheckIcon className="copied-tick" /> : <CopyIcon />}
    </BlockButton>
  );
}

const CORNER =
  'absolute end-1 top-1 z-10 flex rounded-md opacity-0 group-hover/block:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100';

/* ── Code block: copy, wrap where a line runs out of the box, and download
      with a language-derived extension ── */

function CodeBlock({ node, children, ...props }: { node?: HastNode; children?: React.ReactNode }) {
  const { t } = useTranslation();
  const box = useRef<HTMLPreElement>(null);
  const [wrap, setWrap] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const codeNode = hastFind(node, 'code') ?? node;
  const text = hastText(codeNode).replace(/\n$/, '');
  const classNames = codeNode?.properties?.className;
  const lang = (Array.isArray(classNames) ? classNames : [])
    .map(String)
    .find((c) => c.startsWith('language-'))
    ?.slice('language-'.length);
  const ext = (lang && (LANG_EXT[lang] ?? lang)) || 'txt';
  return (
    // min-w-0 + max-w-full stop the wrapper from being widened by a very long
    // code line in a squeezed column, so the inner <pre> scrolls instead.
    <div
      className="code-block group/block relative max-w-full min-w-0"
      // Only asked when it matters: the button is out of sight until then.
      onPointerEnter={() => setOverflows(!!box.current && box.current.scrollWidth > box.current.clientWidth + 1)}
    >
      <div className={cn(CORNER, 'bg-(--code)')}>
        {(overflows || wrap) && (
          <BlockButton label={t('messages.wrapLines')} pressed={wrap} onClick={() => setWrap((v) => !v)}>
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M2.5 4h11M2.5 8h9a2 2 0 0 1 0 4H8.5M2.5 12h3M10 10.5 8.5 12l1.5 1.5" />
            </svg>
          </BlockButton>
        )}
        <BlockButton label={t('outputs.download')} onClick={() => downloadBlob(text, `code.${ext}`, 'text/plain;charset=utf-8')}>
          <DownloadIcon />
        </BlockButton>
        <CopyBlockButton text={text} />
      </div>
      <pre {...props} ref={box} className="scroll-x" data-wrap={wrap ? '' : undefined}>{children}</pre>
    </div>
  );
}

/* ── Table: copy as TSV (pastes into spreadsheets), download as CSV ── */

function TableBlock({ node, children, ...props }: { node?: HastNode; children?: React.ReactNode }) {
  const { t } = useTranslation();
  const tsv = () => tableRows(node).map((r) => r.join('\t')).join('\n');
  const csv = () => tableRows(node).map((r) => r.map(csvEscape).join(',')).join('\n');
  return (
    <div className="table-block group/block relative">
      <div className={cn(CORNER, 'bg-(--table-tray)')}>
        <BlockButton label={t('messages.downloadCsv')} onClick={() => downloadBlob(csv(), 'table.csv', 'text/csv;charset=utf-8')}>
          <DownloadIcon />
        </BlockButton>
        <CopyBlockButton text={tsv()} />
      </div>
      <div className="table-tray scroll-x">
        <table {...props}>{children}</table>
      </div>
    </div>
  );
}

/* ── Words fading in ──
   While the answer is written, the words of its newest paragraph stand in spans
   of their own. React keeps a span once it is there, so only words that were
   not there before run the fade. Everything further up is plain text again. */
const NO_WORDS = new Set(['pre', 'code', 'table', 'cite', 'svg', 'button']);

function wrapWords(node: HastNode) {
  if (!node.children) return;
  node.children = node.children.flatMap((child): HastNode[] => {
    if (child.type === 'text') {
      return (child.value ?? '').split(/(\s+)/).filter(Boolean).map((word) =>
        /^\s+$/.test(word)
          ? { type: 'text', value: word }
          : { type: 'element', tagName: 'span', properties: { className: ['word'] }, children: [{ type: 'text', value: word }] },
      );
    }
    const classes = child.properties?.className;
    const math = Array.isArray(classes) && classes.some((c) => String(c).startsWith('katex'));
    if (!math && !NO_WORDS.has(child.tagName ?? '')) wrapWords(child);
    return [child];
  });
}

function rehypeFreshWords() {
  return (tree: HastNode) => {
    let target = [...(tree.children ?? [])].reverse().find((n) => n.type === 'element');
    // The newest item of a list, not the list.
    while (target && (target.tagName === 'ul' || target.tagName === 'ol')) {
      const item = [...(target.children ?? [])].reverse().find((n) => n.tagName === 'li');
      if (!item) break;
      target = [...(item.children ?? [])].reverse().find((n) => n.tagName === 'ul' || n.tagName === 'ol') ?? item;
      if (target === item) break;
    }
    if (target && !NO_WORDS.has(target.tagName ?? '')) wrapWords(target);
  };
}

/* What the highlighter leaves among the plain text: brackets and operators step
   back, a name that is called reads as a function, a built-in type as a type. */
const PUNCTUATION = /([()[\]{}<>;,.:=+\-*/%!?&|^~@]+)/;
const CODE_PARTS = /([()[\]{}<>;,.:=+\-*/%!?&|^~@]+|[\p{L}_$][\p{L}\p{N}_$]*(?=\())/u;
const BUILT_IN_TYPES = new Set([
  'str', 'int', 'float', 'bool', 'bytes', 'list', 'dict', 'tuple', 'set', 'frozenset', 'object',
  'string', 'number', 'boolean', 'any', 'unknown', 'never', 'Array', 'Map', 'Set', 'Record', 'Promise', 'Date',
]);
const CODE_REFINE_MAX = 20_000;

const codeSpan = (className: string, value: string): HastNode => (
  { type: 'element', tagName: 'span', properties: { className: [className] }, children: [{ type: 'text', value }] }
);

function refineCode(node: HastNode) {
  node.children = (node.children ?? []).flatMap((child): HastNode[] => {
    if (child.type === 'text') {
      // Split on a capture group: every second piece is a match.
      return (child.value ?? '').split(CODE_PARTS).map((part, i): HastNode =>
        i % 2 === 0 ? { type: 'text', value: part } : codeSpan(PUNCTUATION.test(part) ? 'hljs-punctuation' : 'hljs-title', part),
      ).filter((part) => part.type !== 'text' || part.value);
    }
    const classes = String(child.properties?.className ?? '');
    if (/hljs-built_in\b/.test(classes) && BUILT_IN_TYPES.has(hastText(child))) return [codeSpan('hljs-type', hastText(child))];
    // Only where the highlighter wraps running code; a string or a comment is one thing.
    if (/hljs-(params|function|class|tag|subst)\b/.test(classes)) refineCode(child);
    return [child];
  });
}

function rehypeRefineCode() {
  const walk = (node: HastNode) => {
    for (const child of node.children ?? []) {
      const classes = child.properties?.className;
      if (child.tagName === 'code' && Array.isArray(classes) && classes.includes('hljs')) {
        if (hastText(child).length <= CODE_REFINE_MAX) refineCode(child);
      } else {
        walk(child);
      }
    }
  };
  return walk;
}

/* Stable plugin/component references so react-markdown doesn't see a fresh
   config object every render while a sibling message streams. */
const REMARK_PLUGINS = [remarkGfm, remarkMath, remarkCitations];
type RehypePlugins = NonNullable<MarkdownOptions['rehypePlugins']>;

/* Formulas and code colours are half a megabyte of code that most answers do
   not use, so they arrive when the first formula or code block does. Until then
   the source stands there as plain text.

   `strict: false` keeps a slightly loose formula rendering instead of turning
   the whole message red; errors render as the source text in place. */
const mathPlugins = lazyModule<RehypePlugins>(async () => {
  const [{ default: rehypeKatex }] = await Promise.all([import('rehype-katex'), import('katex/dist/katex.min.css')]);
  return [[rehypeKatex, { throwOnError: false, strict: false, output: 'html' }]];
});
const codePlugins = lazyModule<RehypePlugins>(async () => [(await import('rehype-highlight')).default, rehypeRefineCode]);

/** Fetch both ahead of need, once the page has settled. */
export function preloadMarkdownPlugins() {
  mathPlugins.preload();
  codePlugins.preload();
}

const HAS_MATH = /(^|[^\\])\$/;
const HAS_CODE = /```|~~~/;

// Inline images (e.g. RAG figures the model embeds) are constrained so a
// high-DPI crop doesn't blow out the message width; click opens the in-app
// lightbox (zoom + download) instead of a new tab, same as generated images.
// Same-origin /api/personal/rag-asset requests carry the session cookie.
function MarkdownImage({ src, alt }: { src?: string; alt?: string }) {
  return (
    <button
      type="button"
      onClick={() => src && useUi.getState().openLightbox({ src, label: alt || undefined })}
      className="block cursor-zoom-in border-0 bg-transparent p-0"
    >
      <img
        src={src}
        alt={alt ?? ''}
        loading="lazy"
        className="my-2 max-h-96 max-w-full rounded-md shadow-hairline"
      />
    </button>
  );
}

const MD_COMPONENTS = {
  pre: ({ node, ...props }: { node?: unknown; children?: React.ReactNode }) => <CodeBlock node={node as HastNode} {...props} />,
  table: ({ node, ...props }: { node?: unknown; children?: React.ReactNode }) => <TableBlock node={node as HastNode} {...props} />,
  img: MarkdownImage,
  cite: CitationRef,
} as const;

/** Assistant message body. Memoized — re-renders only when the text changes,
 *  which matters while sibling messages stream.
 *
 *  Highlighting is skipped while `streaming`: re-running rehypeHighlight on every
 *  token re-classifies still-incomplete code (colors flash), thrashes the DOM
 *  (janky scroll), and pops the horizontal scrollbar in and out (vertical jump).
 *  Code stays plain while it streams and colorizes once the message settles. */
export const Markdown = memo(function Markdown({
  text,
  streaming = false,
  caret = false,
}: {
  text: string;
  streaming?: boolean;
  /** This is the text being written now: let its new words fade in. */
  caret?: boolean;
}) {
  const source = useMemo(() => normalizeMath(text), [text]);
  // Math typesets while streaming, too: an unfinished `$$…` isn't math yet to
  // remark-math, so it stays literal and settles when the closing delimiter
  // arrives. Code colours wait for the end, see above.
  const math = mathPlugins.use(HAS_MATH.test(source));
  const code = codePlugins.use(!streaming && HAS_CODE.test(source));
  const rehypePlugins = useMemo(() => [...((!streaming && code) || []), ...(math ?? []), ...(streaming && caret ? [rehypeFreshWords] : [])] as RehypePlugins, [streaming, caret, code, math]);
  return (
    <div
      className="chat-markdown"
      data-streaming={streaming ? '' : undefined}
    >
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={rehypePlugins}
        components={MD_COMPONENTS}
      >
        {source}
      </ReactMarkdown>
    </div>
  );
});
