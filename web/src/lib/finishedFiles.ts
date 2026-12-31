import type { UiMessage } from '@/state/chat';
import { previewKind } from './files';
import { presentedOutputs, type SessionFile } from './useSessionFiles';

/** Tells what a chat was after from what was only written on the way there:
 *  scripts, intermediate data, copies made for checking. */

interface FileLike { path: string; name: string; mime?: string; source?: string }

/** Names and folders that mark a file as made in passing. Same words as
 *  _AUTO_PRESENT_SKIP in src/agent_loop.py. */
const PASSING = /(^|[/_.-])(tmp|temp|orig|backup|bak|preview|recalc|test)([/_.-]|$)/i;

const inPassing = (path: string) =>
  path.split('/').some((part) => /^[._]/.test(part)) || path.startsWith('skills/') || PASSING.test(path);

/** 3: made to be handed on. 2: could be the result or a step towards it.
 *  1: a tool of the trade. */
function rank(file: FileLike): 0 | 1 | 2 | 3 {
  // A document written in the editor or a generated image was asked for.
  if (file.source && file.source !== 'workspace') return 3;
  const path = file.path.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
  if (inPassing(path)) return 0;
  switch (previewKind(file.name, file.mime)) {
    case 'excel': case 'word': case 'presentation': case 'pdf': case 'html':
      return 3;
    case 'image': case 'markdown': case 'csv':
      return path.toLowerCase().startsWith('output/') ? 3 : 2;
    default:
      return 1;
  }
}

/** The files of ONE chat that look like results: the best kind there is. A
 *  chat that only wrote scripts was about the scripts. */
export function finishedFiles<T extends FileLike>(files: T[]): Set<T> {
  const ranked = files.map((file) => ({ file, rank: rank(file) }));
  const best = Math.max(0, ...ranked.map((r) => r.rank));
  return new Set(ranked.filter((r) => r.rank === best).map((r) => r.file));
}

export interface SortedFiles {
  /** Handed over last, or the newest result where nothing was handed over. */
  latest: SessionFile[];
  /** Results from before that. */
  earlier: SessionFile[];
  /** Everything else, likely results first. */
  helpers: SessionFile[];
}

/** The files of the open chat in the order somebody looks for them. */
export function sortSessionFiles(messages: UiMessage[], outputs: SessionFile[]): SortedFiles {
  const finished = finishedFiles(outputs);
  const presented = presentedOutputs(messages, outputs).reverse();
  let results = presented;
  let latest: SessionFile[] = [];
  if (presented.length > 0) {
    let end = messages.length;
    while (end > 0 && !messages[end - 1].tools?.some((tool) => tool.presented_files?.length)) end -= 1;
    let start = end;
    while (start > 0 && messages[start - 1].role !== 'user') start -= 1;
    latest = presentedOutputs(messages.slice(start, end), outputs);
    // Handed over last, but deleted since: the ones before it move up.
    if (latest.length === 0) latest = presented.slice(0, 1);
  } else {
    results = outputs.filter((f) => finished.has(f));
    latest = results.slice(0, 1);
  }
  const others = outputs.filter((f) => !results.includes(f));
  return {
    latest,
    earlier: results.filter((f) => !latest.includes(f)),
    helpers: [...others.filter((f) => finished.has(f)), ...others.filter((f) => !finished.has(f))],
  };
}
