import type { Citation, RagSource } from '@/api/types';
import { safeExternalUrl, type UiSource } from '@/lib/uiFrame';

/** What an answer rests on: the web pages it cites, the data behind its views
 *  and tables, and the knowledge-base passages the model was given. */
export interface TurnGround {
  /** The turn it belongs to. */
  id: string;
  sources: RagSource[];
  web: Citation[];
  data: UiSource[];
}

/** Format a seconds offset as m:ss (or h:mm:ss) for a video timestamp label. */
function fmtTime(sec?: number): string | null {
  if (sec == null || !isFinite(sec)) return null;
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** "0:12–1:45" range label for an ASR segment; falls back to the start time
 *  alone when the segment carries no usable end. Null when there is no
 *  timing at all (e.g. the whole-file ASR fallback stores 0/0). */
export function fmtRange(start?: number, end?: number): string | null {
  const from = fmtTime(start);
  if (from == null) return null;
  if (start === 0 && (end == null || end === 0)) return null;
  const to = end != null && end > (start ?? 0) ? fmtTime(end) : null;
  return to ? `${from}–${to}` : from;
}

/** Merge a video's cited ASR segments into non-overlapping time ranges so
 *  three adjacent transcript chunks read as one "0:40–2:10" passage instead
 *  of three near-duplicates. Segments more than `gap` seconds apart stay
 *  separate passages. */
function mergeVideoSegments(segs: RagSource[], gap = 20): RagSource[] {
  const sorted = [...segs].sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
  const out: RagSource[] = [];
  for (const s of sorted) {
    const last = out[out.length - 1];
    const lastEnd = last ? Math.max(last.end ?? 0, last.start ?? 0) : 0;
    if (last && (s.start ?? 0) <= lastEnd + gap) {
      last.end = Math.max(lastEnd, s.end ?? s.start ?? 0);
      if (s.similarity > last.similarity) {
        last.similarity = s.similarity;
        last.snippet = s.snippet;
      }
    } else {
      out.push({ ...s });
    }
  }
  return out;
}

/** The chunk's page — the live stream carries the backend's `_page`. */
export function ragPage(s: RagSource): number | string | undefined {
  const p = s.page ?? s._page;
  return p == null || p === '' ? undefined : p;
}

function pageNum(s: RagSource): number {
  const n = Number(ragPage(s));
  return isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
}

type Kind = 'file' | 'video' | 'image';

/** One knowledge-base source of a turn: a cited file (or figure) and the
 *  passages of it that were fed to the model. */
export interface SourceGroup {
  key: string;
  kind: Kind;
  label: string;
  passages: RagSource[];
}

function buildGroups(sources: RagSource[]): SourceGroup[] {
  const files = new Map<string, RagSource[]>();
  const videos = new Map<string, RagSource[]>();
  const images = new Map<string, RagSource>();
  for (const s of sources) {
    if (s.modality === 'image' && s.image_url) {
      const prev = images.get(s.image_url);
      if (!prev || s.similarity > prev.similarity) images.set(s.image_url, s);
    } else {
      const bucket = s.modality === 'video' ? videos : files;
      const list = bucket.get(s.filename) ?? [];
      list.push(s);
      bucket.set(s.filename, list);
    }
  }

  const groups: SourceGroup[] = [];
  for (const [name, chunks] of files) {
    // The same chunk can arrive twice (several rounds of retrieval in one
    // turn) — one passage per distinct text, best score wins.
    const seen = new Map<string, RagSource>();
    for (const c of chunks) {
      const k = c.snippet.trim().slice(0, 160);
      const prev = seen.get(k);
      if (!prev || c.similarity > prev.similarity) seen.set(k, c);
    }
    // Reading order when pages are known, relevance otherwise.
    const passages = [...seen.values()].sort((a, b) => pageNum(a) - pageNum(b) || b.similarity - a.similarity);
    groups.push({ key: `file:${name}`, kind: 'file', label: name, passages });
  }
  for (const [name, segs] of videos) {
    groups.push({ key: `vid:${name}`, kind: 'video', label: name, passages: mergeVideoSegments(segs) });
  }
  for (const s of images.values()) {
    // Label the figure by its caption when the ingest produced one — the
    // filename is the *containing* document (often cited right next to it),
    // and the asset's on-disk crop name means nothing to the user.
    const caption = (s.image_caption || '').split('\n')[0].trim();
    groups.push({ key: `img:${s.image_url}`, kind: 'image', label: caption || s.filename, passages: [s] });
  }
  return groups;
}

/** Everything a turn rests on, in the order the list shows it: cited web
 *  pages, the data behind its views and tables, then knowledge-base files. */
export type Entry =
  | { key: string; type: 'web'; c: Citation }
  | { key: string; type: 'data'; s: UiSource }
  | { key: string; type: 'file'; g: SourceGroup };

/** The host behind a data source that names a web address, for its icon. */
export function dataHost(s: UiSource): string | null {
  const link = s.ref ? safeExternalUrl(s.ref) : null;
  if (!link) return null;
  try {
    return new URL(link).hostname.replace(/^www\./i, '');
  } catch {
    return null;
  }
}

export function groundEntries({ sources, web, data }: Omit<TurnGround, 'id'>): Entry[] {
  return [
    ...web.map((c): Entry => ({ key: `web:${c.n}`, type: 'web', c })),
    ...data.map((s, i): Entry => ({ key: `data:${i}`, type: 'data', s })),
    ...buildGroups(sources).map((g): Entry => ({ key: g.key, type: 'file', g })),
  ];
}
