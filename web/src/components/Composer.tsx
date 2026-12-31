import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CirclePauseIcon,
  CircleStopIcon,
  MicIcon,
  PlayIcon,
  XIcon,
  ScanSearchIcon,
  TriangleAlertIcon,
} from '@/lib/icons';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { fetchCapabilities, uploadFiles, type UploadedFile } from '@/api/client';
import { useChat } from '@/state/chat';
import { usePrefs } from '@/state/prefs';
import { useUi } from '@/state/ui';
import { beforeReload } from '@/lib/newVersion';
import { cn } from '@/lib/utils';
import { useDictation, type DictationStatus, type Heard } from '@/lib/useDictation';
import { matchesBinding, useKeybinds } from '@/lib/keybinds';
import { artifactSelectionLocator } from '@/lib/artifactSelection';
import { ComposerAddMenu, DeepResearchChip } from './ComposerAddMenu';
import { ComposerAttachments } from './ComposerAttachments';
import { ComposerMentionMenu, mentionQuery, mentionRuns, mentionStartBefore, useMentionItems, type MentionItem } from './ComposerMentionMenu';
import { useSessionFiles } from '@/lib/useSessionFiles';
import { PlanPill } from './PlanCard';
import { QueuedMessages } from './QueuedMessages';
import { ModelEffortPicker } from './ModelEffortPicker';
import { Button, buttonVariants } from './ui/button';
import { KeybindingPill } from './ui/kbd';
import { Notice, Tooltip } from './ui/misc';
import { Spinner } from './ui/spinner';

/** How tall the input may grow before it starts scrolling. */
const MAX_INPUT_HEIGHT = 220;

/** Typography and padding shared by the input, its measuring twin and the plates
 *  behind references: they have to wrap identically. */
const INPUT_TEXT = 'px-4 pt-3.5 pb-2.5 text-base leading-[1.3125rem]';

type SlashCommand = {
  name: string;
  description: string;
  takesText?: boolean;
};

const SLASH_COMMANDS: SlashCommand[] = [
  { name: 'btw', description: 'Ask a side question without changing the current task', takesText: true },
  { name: 'goal', description: 'Run autonomously until the goal is complete or blocked', takesText: true },
  { name: 'status', description: 'Show goal progress, next action, and blockers' },
  { name: 'compact', description: 'Summarize and persist older conversation context' },
  { name: 'pause', description: 'Pause the active goal after the current turn' },
  { name: 'resume', description: 'Resume a paused goal' },
  { name: 'cancel', description: 'Cancel the active goal and current run' },
  { name: 'attach', description: 'Choose local files to attach' },
  { name: 'summarize', description: 'Summarize text, attachments, or this conversation', takesText: true },
  { name: 'rewrite', description: 'Rewrite supplied or selected text', takesText: true },
  { name: 'extract', description: 'Extract structured facts and action items', takesText: true },
  { name: 'compare', description: 'Compare attached files or supplied passages', takesText: true },
  { name: 'decision', description: 'Analyze options, trade-offs, and recommend', takesText: true },
  { name: 'todos', description: 'Create an editable checklist', takesText: true },
  { name: 'export', description: 'Prepare the result as a local export', takesText: true },
  { name: 'skill', description: 'Create a reusable skill from a workflow or description', takesText: true },
];

/** How long the shortcut has to be down to count as held: then letting go ends
 *  the dictation, while a shorter tap leaves it listening. */
const HOLD_MS = 300;
/** Opening the microphone is only worth a word when it takes longer than this. */
const PREPARING_AFTER_MS = 250;

/** Dictate, left of the send button. It becomes a stop square the moment it is
 *  pressed and a spinner while the last words are written; nothing around it
 *  changes, and the text stays editable. What it has to say stands over it. */
function MicButton({ status, error, onClick }: {
  status: DictationStatus;
  error?: string;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  const keys = useKeybinds().dictate;
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (status !== 'starting') { setSlow(false); return; }
    const id = window.setTimeout(() => setSlow(true), PREPARING_AFTER_MS);
    return () => window.clearTimeout(id);
  }, [status]);
  const live = status === 'starting' || status === 'recording';
  const label = t(status === 'finalizing' ? 'composer.dictateFinishing' : live ? 'composer.dictateStop' : 'composer.dictate');
  const notice = error || (slow ? t('composer.dictatePreparing') : '');
  const button = (
    <button
      type="button"
      // The caret stays where it is in the text.
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      aria-disabled={status === 'finalizing'}
      aria-label={label}
      className={cn(
        buttonVariants({ size: 'icon', variant: 'ghost-muted' }),
        (live || status === 'finalizing') && 'bg-layer-2',
        status === 'finalizing' && 'pointer-events-none',
        error && '[&_svg]:text-destructive hover:[&_svg]:text-destructive',
      )}
    >
      {status === 'finalizing' ? <Spinner className="size-3.5" /> : live ? <span className="size-2.5 rounded-[2px] bg-foreground" /> : <MicIcon />}
    </button>
  );
  if (notice) {
    return (
      <Notice
        content={
          <span className={cn('flex items-center gap-2 text-xs leading-4', error ? 'text-center text-destructive' : 'text-muted-foreground')}>
            {!error && <Spinner className="size-3" />}
            {notice}
          </span>
        }
      >
        {button}
      </Notice>
    );
  }
  return (
    <Tooltip label={<span className="flex items-center gap-1.5">{label}{keys && <KeybindingPill value={keys} />}</span>} side="top">
      {button}
    </Tooltip>
  );
}

/** What is being heard, in one line over the text: the settled words, cut off
 *  at their start when they no longer fit, then the newest guess. */
function HeardLine({ heard }: { heard: Heard }) {
  const has = !!(heard.stable || heard.tentative);
  // Kept while the line folds away, so it does not empty first.
  const last = useRef(heard);
  if (has) last.current = heard;
  return (
    <div aria-live="polite" className={cn('grid overflow-hidden transition-[grid-template-rows] duration-400 ease-spring motion-reduce:transition-none', has ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]')}>
      <div className="min-h-0 min-w-0">
        <div className="flex min-w-0 px-4 pt-2 pb-1 text-base leading-[1.3125rem] whitespace-pre">
          {last.current.stable && (
            <span dir="rtl" className="min-w-0 truncate text-muted-foreground"><bdi dir="ltr">{last.current.stable}</bdi></span>
          )}
          {last.current.tentative && (
            <span className="max-w-[70%] shrink-0 truncate text-faint">{last.current.stable ? ' ' : ''}{last.current.tentative}</span>
          )}
        </div>
      </div>
    </div>
  );
}

/** The button at the box's end. Enter while there is something to send, a stop
 *  square while a turn runs on an empty box; otherwise it waits, dimmed. */
function PrimaryAction({
  kind,
  onStop,
  onSend,
}: {
  kind: 'stop' | 'send' | null;
  onStop: () => void;
  onSend: () => void;
}) {
  const { t } = useTranslation();
  const label = kind === 'stop' ? t('composer.stop') : t('composer.send');
  return (
    <Tooltip label={label} side="top">
      <Button
        size="icon"
        onClick={kind === 'stop' ? onStop : onSend}
        disabled={!kind}
        aria-label={label}
      >
        {kind === 'stop' ? (
          <svg viewBox="0 0 16 16" aria-hidden="true" className="size-4">
            <rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor" />
          </svg>
        ) : (
          <ArrowUpIcon />
        )}
      </Button>
    </Tooltip>
  );
}

const KEPT = 'talos:unsent';

/** What stood in the box, unsent, when the chat was left for another page or
 *  the page reloaded for a new version. */
type Unsent = { text: string; pending: UploadedFile[] };
let unsent: Unsent | null = null;
let shown: { current: Unsent } | null = null;
try {
  unsent = JSON.parse(sessionStorage.getItem(KEPT) ?? 'null');
  sessionStorage.removeItem(KEPT);
} catch { /* storage disabled: nothing was kept */ }
beforeReload.add(() => {
  const kept = shown?.current ?? unsent;
  try {
    if (kept && (kept.text || kept.pending.length > 0)) sessionStorage.setItem(KEPT, JSON.stringify(kept));
  } catch { /* storage disabled */ }
});

export function Composer() {
  const { t, i18n } = useTranslation();
  const [text, setText] = useState(() => unsent?.text ?? '');
  // Empty-state prompt: one of a handful, re-rolled whenever the box goes empty
  // (mount, send, clear) and held steady while there is text to type over.
  const placeholders = useMemo(() => {
    const list = t('composer.placeholders', { returnObjects: true });
    return Array.isArray(list) && list.length > 0 ? (list as string[]) : [t('composer.placeholder')];
    // Keyed on the language, not on `t`: `t` gets a new identity on unrelated
    // i18n activity, and a fresh array here used to re-roll the prompt.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [i18n.language]);
  const [placeholder, setPlaceholder] = useState(() => placeholders[Math.floor(Math.random() * placeholders.length)]);
  const empty = text.length === 0;
  // One roll per emptying, not one per render while empty — otherwise every
  // unrelated re-render (streaming ticks, menu opens) swaps the prompt, which
  // reads as the box changing its mind while you look at it.
  const wasEmpty = useRef(true);
  useEffect(() => {
    if (empty && !wasEmpty.current) {
      setPlaceholder(placeholders[Math.floor(Math.random() * placeholders.length)]);
    }
    wasEmpty.current = empty;
  }, [empty, placeholders]);
  const [pending, setPending] = useState<UploadedFile[]>(() => unsent?.pending ?? []);
  const held = useRef({ text, pending });
  useEffect(() => { held.current = { text, pending }; });
  useEffect(() => {
    unsent = null;
    shown = held;
    return () => { unsent = held.current; shown = null; };
  }, []);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [commandError, setCommandError] = useState('');
  const dragDepth = useRef(0);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const slashMenu = useRef<HTMLDivElement>(null);
  const previousSlashIndex = useRef(0);
  const streaming = useChat((s) => s.streaming);
  const sessionId = useChat((s) => s.sessionId);
  const send = useChat((s) => s.send);
  const stop = useChat((s) => s.stop);
  const enqueue = useChat((s) => s.enqueue);
  const goal = useChat((s) => s.goal);
  const startGoal = useChat((s) => s.startGoal);
  const pauseGoal = useChat((s) => s.pauseGoal);
  const resumeGoal = useChat((s) => s.resumeGoal);
  const cancelGoal = useChat((s) => s.cancelGoal);
  const compact = useChat((s) => s.compact);
  const artifactSelection = useUi((s) => s.artifactSelection);
  const setArtifactSelection = useUi((s) => s.setArtifactSelection);
  const prefs = usePrefs();
  const queryClient = useQueryClient();
  const { data: caps } = useQuery({ queryKey: ['capabilities'], queryFn: fetchCapabilities, staleTime: 60_000 });

  // Typing during a turn queues the message, so it reads as Enter then too; the
  // stop square only stands there while there is nothing to queue.
  const hasContent = !!text.trim() || pending.length > 0;

  // A message coming back from the chat (rewind, fork at a user message), to be
  // changed and sent again. Taken out of the store here, so it lands exactly once
  // even if the composer remounts as the chat empties.
  const prefill = useChat((s) => s.composerPrefill);
  useEffect(() => {
    if (!prefill) return;
    useChat.setState({ composerPrefill: null });
    setText(prefill.text);
    setPending(prefill.attachments as UploadedFile[]);
    if (prefill.artifactSelection) setArtifactSelection(prefill.artifactSelection);
    requestAnimationFrame(() => {
      const el = textarea.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
      autoresize();
    });
  }, [prefill, setArtifactSelection]);
  const primaryAction = hasContent ? 'send' : streaming ? 'stop' : null;

  const slashMatch = text.match(/^\/([^\s]*)$/);
  const slashItems = slashMatch
    ? SLASH_COMMANDS.filter((c) => c.name.startsWith(slashMatch[1].toLowerCase()))
    : [];

  // "@" reaches sources and this chat's files. Escape closes the list for the
  // text as it stands; typing on brings it back.
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionClosedFor, setMentionClosedFor] = useState<string | null>(null);
  const mentionText = mentionClosedFor === text ? null : mentionQuery(text);
  const mentionItems = useMentionItems(mentionText, sessionId);
  const mentionOpen = mentionText !== null;
  // References in the text get a tinted plate behind them (see the layer under
  // the textarea), so it shows that "@result.csv" is a pointer and not prose.
  const sessionFiles = useSessionFiles(sessionId);
  const mentionNames = useMemo(
    () => [
      ...(caps?.sql_databases ?? []),
      ...sessionFiles.outputs.map((f) => f.name),
      ...sessionFiles.inputs.map((f) => f.name ?? ''),
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [caps?.sql_databases, sessionFiles.outputs.length, sessionFiles.inputs.length],
  );
  const runs = useMemo(
    () => (text.includes('@') ? mentionRuns(text, mentionNames) : []),
    [text, mentionNames],
  );
  const hasMentions = runs.some((run) => run.mention);
  const highlight = useRef<HTMLDivElement>(null);

  const pickMention = (item: MentionItem) => {
    if (mentionText === null) return;
    // Everything up to the "@" being typed stays; the "@…" itself becomes the
    // file's name, or goes away once it has flipped a switch.
    const base = text.slice(0, text.length - mentionText.length - 1);
    item.run?.();
    setText(base + (item.insert ?? ''));
    requestAnimationFrame(() => {
      autoresize();
      textarea.current?.focus();
    });
  };

  useEffect(() => {
    setSlashIndex(0);
    previousSlashIndex.current = 0;
    setMentionIndex(0);
  }, [text]);
  useEffect(() => {
    const menu = slashMenu.current;
    const selected = menu?.querySelector<HTMLElement>(`[data-slash-index="${slashIndex}"]`);
    if (!menu || !selected) return;
    const previous = previousSlashIndex.current;
    previousSlashIndex.current = slashIndex;
    // Arrow navigation wraps. Follow that jump all the way so the newly
    // selected first/last command never remains outside the viewport.
    if (previous === slashItems.length - 1 && slashIndex === 0) {
      menu.scrollTop = 0;
      return;
    }
    if (previous === 0 && slashIndex === slashItems.length - 1) {
      menu.scrollTop = menu.scrollHeight;
      return;
    }
    const rowHeight = selected.offsetHeight;
    const rowTop = selected.offsetTop;
    const rowBottom = rowTop + rowHeight;
    const visibleTop = menu.scrollTop;
    const visibleBottom = visibleTop + menu.clientHeight;
    // Move exactly one row when keyboard selection crosses either edge. Using
    // scrollIntoView here can jump several rows depending on browser alignment.
    if (rowTop < visibleTop) menu.scrollTop = Math.max(0, visibleTop - rowHeight);
    else if (rowBottom > visibleBottom) menu.scrollTop = visibleTop + rowHeight;
  }, [slashIndex, slashItems.length]);

  const executeImmediate = async (name: string) => {
    setCommandError('');
    if (name === 'attach') { fileInput.current?.click(); return; }
    if (name === 'pause') { pauseGoal(); setText(''); return; }
    if (name === 'resume') { setText(''); await resumeGoal(); return; }
    if (name === 'cancel') { cancelGoal(); setText(''); return; }
    if (name === 'compact') {
      try { await compact(); setText(''); }
      catch (err) { setCommandError(err instanceof Error ? err.message : 'Compaction failed'); }
      return;
    }
    if (name === 'status') {
      setText('');
      await send('Report the current objective, completed work, current step, next action, and any blockers. Do not start new work.');
    }
  };

  // Dictation runs beside the text: the words appear in a line over it and land
  // at the caret when it ends. Enter or the send button ends it and sends.
  const sendWhenHeard = useRef(false);
  const dictation = useDictation(
    (spoken, partial) => {
      const el = textarea.current;
      const from = el?.selectionStart ?? text.length;
      const to = el?.selectionEnd ?? text.length;
      const before = text.slice(0, from);
      const after = text.slice(to);
      const words = spoken.trim();
      const put = words && `${before && !/\s$/.test(before) ? ' ' : ''}${words}${after && !/^\s/.test(after) ? ' ' : ''}`;
      const next = words ? before + put + after : text;
      const sends = sendWhenHeard.current && !partial;
      sendWhenHeard.current = false;
      if (sends) {
        void submitRef.current(false, next);
        return;
      }
      if (!words) return;
      setText(next);
      requestAnimationFrame(() => {
        const caret = (before + put).length;
        textarea.current?.focus();
        textarea.current?.setSelectionRange(caret, caret);
        autoresize();
      });
    },
    { streaming: caps?.voice_streaming, deviceId: prefs.micDeviceId },
  );
  const dictating = dictation.status !== 'idle';
  const dictationError = dictation.error && t(
    { 'mic-denied': 'composer.micDenied', 'insecure-context': 'composer.micInsecureContext' }[dictation.error] ?? 'composer.dictationFailed',
  );
  const startDictation = () => {
    sendWhenHeard.current = false;
    textarea.current?.focus();
    void dictation.start();
  };
  const toggleDictation = () => {
    if (dictation.status === 'idle') startDictation();
    else if (dictation.status === 'starting') dictation.cancel();
    else dictation.confirm();
  };
  const sendDictation = () => {
    if (dictation.status === 'starting') {
      dictation.cancel();
      void submit();
      return;
    }
    sendWhenHeard.current = true;
    dictation.confirm();
  };
  const dictateKey = useKeybinds().dictate;
  const dictateRef = useRef({ toggle: toggleDictation, dictation });
  useEffect(() => { dictateRef.current = { toggle: toggleDictation, dictation }; });
  useEffect(() => {
    if (!caps?.voice) return;
    let downAt = 0;
    let key = '';
    const onDown = (e: KeyboardEvent) => {
      if (matchesBinding(e, dictateKey)) {
        e.preventDefault();
        if (e.repeat) return;
        const starts = dictateRef.current.dictation.status === 'idle';
        downAt = starts ? performance.now() : 0;
        key = e.code;
        dictateRef.current.toggle();
      } else if (e.key === 'Escape' && dictateRef.current.dictation.status !== 'idle') {
        e.preventDefault();
        e.stopPropagation();
        dictateRef.current.dictation.cancel();
      }
    };
    const onUp = (e: KeyboardEvent) => {
      if (!downAt || e.code !== key) return;
      const held = performance.now() - downAt >= HOLD_MS;
      downAt = 0;
      if (!held) return;
      if (dictateRef.current.dictation.status === 'starting') dictateRef.current.dictation.cancel();
      else dictateRef.current.dictation.confirm();
    };
    document.addEventListener('keydown', onDown, true);
    document.addEventListener('keyup', onUp, true);
    return () => {
      document.removeEventListener('keydown', onDown, true);
      document.removeEventListener('keyup', onUp, true);
    };
  }, [caps?.voice, dictateKey]);

  // Height is measured on a hidden twin rather than by resetting the textarea
  // to `height:auto`: that reset forces a layout at the content height, which
  // becomes the transition's starting point and kills the growth animation.
  // The twin carries the same width, font and wrapping, so its height is the
  // one the textarea should animate to.
  const autoresize = () => {
    const el = textarea.current;
    const twin = mirror.current;
    if (!el) return;
    if (!twin) {
      el.style.height = 'auto';
      el.style.height = `${Math.min(el.scrollHeight, MAX_INPUT_HEIGHT)}px`;
      return;
    }
    // The trailing newline keeps a just-opened line from collapsing away.
    twin.textContent = `${el.value}\n`;
    const height = Math.min(twin.offsetHeight, MAX_INPUT_HEIGHT);
    el.style.height = `${height}px`;
    // A scrollbar while the box is still growing is just the animation lagging
    // the content; only a genuinely capped input scrolls.
    el.style.overflowY = height >= MAX_INPUT_HEIGHT ? 'auto' : 'hidden';
  };

  // The width changes without the text changing: mount, a resized window, the
  // card beside the chat opening.
  useEffect(() => {
    autoresize();
    const twin = mirror.current?.parentElement;
    if (!twin) return;
    const observer = new ResizeObserver(() => autoresize());
    observer.observe(twin);
    return () => observer.disconnect();
  }, []);

  const attach = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (!list.length) return;
    setUploading(true);
    try {
      const uploaded = await uploadFiles(list);
      setPending((p) => [...p, ...uploaded]);
    } catch (err) {
      console.error(err);
    } finally {
      setUploading(false);
    }
  };

  // Drag & drop covers the whole chat area — a file dropped anywhere over the
  // <main> chat column attaches to the composer, not just over the input box.
  // Scoped to <main> (not window) so the left sidebar and the right-side panels
  // are NOT drop targets. A depth counter balances the enter/leave events that
  // fire on every child boundary; `attach` is read through a ref so the listeners
  // can register once without going stale.
  const attachRef = useRef(attach);
  attachRef.current = attach;
  const [dropZone, setDropZone] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const main = textarea.current?.closest('main') ?? document.querySelector('main');
    if (!main) return;
    setDropZone(main);
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth.current += 1;
      setDragging(true);
    };
    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    };
    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      dragDepth.current -= 1;
      if (dragDepth.current <= 0) {
        dragDepth.current = 0;
        setDragging(false);
      }
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      if (e.dataTransfer) void attachRef.current(e.dataTransfer.files);
    };
    main.addEventListener('dragenter', onDragEnter);
    main.addEventListener('dragover', onDragOver);
    main.addEventListener('dragleave', onDragLeave);
    main.addEventListener('drop', onDrop);
    return () => {
      main.removeEventListener('dragenter', onDragEnter);
      main.removeEventListener('dragover', onDragOver);
      main.removeEventListener('dragleave', onDragLeave);
      main.removeEventListener('drop', onDrop);
    };
  }, []);

  const submit = async (later = false, whole = text) => {
    const value = whole.trim();
    const match = value.match(/^\/(\w+)(?:\s+([\s\S]*))?$/);
    if (streaming) {
      if (!value && pending.length === 0) return;
      const queuedText = match?.[1]?.toLowerCase() === 'btw'
        ? `Side question: ${(match[2] ?? '').trim()}\n\nAnswer this briefly without changing, replacing, or reprioritizing the current task or goal. Then return control to the existing task.`
        : value;
      if (match?.[1]?.toLowerCase() === 'btw' && !(match[2] ?? '').trim()) {
        setCommandError('Add a question after /btw.');
        return;
      }
      enqueue(queuedText, { attachments: pending, artifactSelection: artifactSelection ?? undefined, later });
      setText('');
      setPending([]);
      setArtifactSelection(null);
      requestAnimationFrame(autoresize);
      setCommandError('');
      return;
    }
    if ((!value && pending.length === 0) || uploading) return;

    if (match) {
      const command = match[1].toLowerCase();
      const arg = (match[2] ?? '').trim();
      setCommandError('');
      if (command === 'attach') { fileInput.current?.click(); return; }
      if (command === 'compact') {
        try { await compact(); setText(''); } catch (err) { setCommandError(err instanceof Error ? err.message : 'Compaction failed'); }
        return;
      }
      if (command === 'pause') { pauseGoal(); setText(''); return; }
      if (command === 'resume') { setText(''); await resumeGoal(); return; }
      if (command === 'cancel') { cancelGoal(); setText(''); return; }
      if (command === 'goal') {
        if (!arg) { setCommandError('Add an objective after /goal.'); return; }
        setText(''); setPending([]); requestAnimationFrame(autoresize);
        await startGoal(arg);
        return;
      }
      const prompts: Record<string, string> = {
        btw: `Side question: ${arg}\n\nAnswer this briefly without changing, replacing, or reprioritizing the current task or goal. Then return control to the existing task.`,
        status: 'Report the current objective, completed work, current step, next action, and any blockers. Do not start new work.',
        summarize: `Summarize ${arg || 'the attached material or current conversation'}. Preserve decisions, constraints, dates, and open questions.`,
        rewrite: `Rewrite the following clearly while preserving its meaning: ${arg || 'the attached or most recently discussed text'}`,
        extract: `Extract structured facts, decisions, dates, people, and action items from: ${arg || 'the attached material or current conversation'}`,
        compare: `Compare ${arg || 'the attached materials'}. Show meaningful similarities, differences, conflicts, and a concise conclusion.`,
        decision: `Analyze this decision: ${arg || 'the current decision'}. Give options, trade-offs, assumptions, risks, and a recommendation.`,
        todos: `Turn ${arg || 'the current conversation or attachments'} into an editable checklist with clear completion criteria.`,
        export: `Prepare ${arg || 'the current result'} as a clean, self-contained document suitable for saving locally.`,
        skill: `Create a reusable Talos skill for: ${arg || 'the workflow in the current conversation'}. Follow the skill-creator workflow — capture the intent (what it does, when it should trigger and when NOT, expected output), draft SKILL.md with a pushy description plus any needed references/scripts in a workspace folder, then save it with the create_skill tool. Ask me for anything you need before finalizing.`,
      };
      if (prompts[command]) {
        setText(''); setPending([]); requestAnimationFrame(autoresize);
        const selection = artifactSelection ?? undefined;
        setArtifactSelection(null);
        await send(prompts[command], { attachments: pending, artifactSelection: selection });
        return;
      }
    }
    const attachments = pending;
    const selection = artifactSelection ?? undefined;
    setText('');
    setPending([]);
    setArtifactSelection(null);
    requestAnimationFrame(autoresize);
    await send(value, {
      attachments,
      artifactSelection: selection,
      onSessionCreated: () => {
        void queryClient.refetchQueries({ queryKey: ['sessions'], type: 'active' });
      },
    });
    void queryClient.refetchQueries({ queryKey: ['sessions'], type: 'active' });
  };

  const submitRef = useRef(submit);
  submitRef.current = submit;

  return (
    <div className="mx-auto w-full max-w-[744px] px-3 pb-3">
      {/* Drop overlay — covers only the chat area (portaled into <main>, which is
          position:relative), so the sidebar and side panels stay clear. Shown
          while dragging files anywhere over the chat column. */}
      {dragging && dropZone && createPortal(
        <div className="drop-zone pointer-events-none absolute inset-0 z-50 flex flex-col items-center justify-center gap-3">
          <span className="flex size-10 items-center justify-center rounded-lg bg-contrast text-contrast-foreground shadow-contrast">
            <ArrowDownIcon className="size-5" />
          </span>
          <span className="text-lg leading-6 font-medium text-foreground">{t('composer.dropFiles')}</span>
        </div>,
        dropZone,
      )}
      <PlanPill />
      <QueuedMessages />
      <div
        className={cn(
          // Raised off the card. Focus changes nothing: the caret says it all.
          '@container/composer relative rounded-xl bg-(--composer) shadow-raised',
          dragging && 'outline-2 outline-ring',
        )}
      >
        {slashItems.length > 0 && (
          <div className="absolute inset-x-0 bottom-full z-40 mb-2 rounded-xl bg-(--composer) shadow-raised">
            <div ref={slashMenu} className="scroll-fade relative max-h-80 overflow-y-auto p-1.5 [--fade:8px]">
              {slashItems.map((command, index) => (
                <button
                  key={command.name}
                  data-slash-index={index}
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    if (command.takesText) {
                      setText(`/${command.name} `);
                      requestAnimationFrame(() => textarea.current?.focus());
                    } else {
                      void executeImmediate(command.name);
                    }
                  }}
                  onMouseEnter={() => setSlashIndex(index)}
                  className={cn(
                    'flex h-7 w-full cursor-default items-center gap-2 rounded-md px-2 text-start text-sm pointer-coarse:h-10',
                    index === slashIndex && 'bg-hover',
                  )}
                >
                  <span className="shrink-0 text-foreground">/{command.name}</span>
                  <span className="min-w-0 truncate text-muted-foreground">{command.description}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        {mentionOpen && (
          <ComposerMentionMenu items={mentionItems} searching={!!mentionText} index={mentionIndex} onHover={setMentionIndex} onPick={pickMention} />
        )}
        <ComposerAttachments
          files={pending}
          sessionId={sessionId}
          onRemove={(id) => setPending((p) => p.filter((x) => x.id !== id))}
        />
        {artifactSelection && (
          <div className="flex flex-wrap gap-1.5 px-3 pt-2.5">
            <span className="inline-flex h-6 items-center gap-1.5 rounded-md bg-layer-2 px-2 text-xs shadow-hairline">
              <ScanSearchIcon className="size-3.5 text-icon-muted" />
              <span className="max-w-64 truncate">{t('composer.selectionChip', { locator: artifactSelectionLocator(artifactSelection) ? ` ${artifactSelectionLocator(artifactSelection)}` : '' })}</span>
              <button type="button" aria-label={t('composer.removeArtifactSelection')} onClick={() => setArtifactSelection(null)} className="text-muted-foreground hover:text-foreground"><XIcon className="size-3" /></button>
            </span>
          </div>
        )}

        <HeardLine heard={dictation.interim} />
        <div className="relative">
          {/* Hidden twin the height animation measures against — see autoresize. */}
          <div
            ref={mirror}
            aria-hidden="true"
            className={cn(
              'pointer-events-none invisible absolute inset-x-0 top-0 min-h-[45px] break-words whitespace-pre-wrap',
              INPUT_TEXT,
            )}
          />
          {/* Reference plates: the same text, laid out the same way, invisible but
              for the tint behind each "@…". It sits under the textarea, whose
              own background is transparent, and follows its scrolling. */}
          {hasMentions && (
            <div
              ref={highlight}
              aria-hidden="true"
              className={cn(
                'scroll-fade scroll-bare pointer-events-none absolute inset-0 overflow-hidden break-words whitespace-pre-wrap text-transparent',
                INPUT_TEXT,
              )}
            >
              {runs.map((run, i) =>
                run.mention ? (
                  // The shadow widens the plate without moving a single glyph.
                  <mark key={i} className="rounded-sm bg-primary/20 text-transparent shadow-[0_0_0_2px_color-mix(in_srgb,var(--primary)_20%,transparent)]">
                    {run.text}
                  </mark>
                ) : (
                  <span key={i}>{run.text}</span>
                ),
              )}
              {'\n'}
            </div>
          )}
          <textarea
            ref={textarea}
            onScroll={(e) => { if (highlight.current) highlight.current.scrollTop = e.currentTarget.scrollTop; }}
            data-composer-input
            value={text}
            rows={1}
            autoFocus
            placeholder={streaming ? t('composer.placeholderRunning') : placeholder}
            aria-label={t('composer.messageInput')}
            onChange={(e) => { setText(e.target.value); autoresize(); if (dictation.error) dictation.clearError(); }}
            onKeyDown={(e) => {
              // Backspace right behind a file reference removes the reference.
              if (e.key === 'Backspace' && !e.ctrlKey && !e.metaKey && !e.altKey) {
                const el = e.currentTarget;
                const caret = el.selectionStart;
                const start = caret === el.selectionEnd ? mentionStartBefore(text, caret, mentionNames) : -1;
                if (start >= 0) {
                  e.preventDefault();
                  setText(text.slice(0, start) + text.slice(caret));
                  requestAnimationFrame(() => {
                    el.setSelectionRange(start, start);
                    autoresize();
                  });
                  return;
                }
              }
              if (mentionOpen) {
                const count = mentionItems.length;
                if (e.key === 'Escape') { e.preventDefault(); setMentionClosedFor(text); return; }
                if (count && e.key === 'ArrowDown') { e.preventDefault(); setMentionIndex((i) => (i + 1) % count); return; }
                if (count && e.key === 'ArrowUp') { e.preventDefault(); setMentionIndex((i) => (i - 1 + count) % count); return; }
                if (count && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey))) {
                  e.preventDefault();
                  pickMention(mentionItems[Math.min(mentionIndex, count - 1)]);
                  return;
                }
              }
              if (slashItems.length && e.key === 'ArrowDown') {
                e.preventDefault(); setSlashIndex((i) => (i + 1) % slashItems.length); return;
              }
              if (slashItems.length && e.key === 'ArrowUp') {
                e.preventDefault(); setSlashIndex((i) => (i - 1 + slashItems.length) % slashItems.length); return;
              }
              if (slashItems.length && (e.key === 'Tab' || e.key === 'Enter')) {
                e.preventDefault();
                const command = slashItems[slashIndex];
                if (command.takesText) setText(`/${command.name} `);
                else void executeImmediate(command.name);
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                if (dictating) sendDictation();
                else void submit(e.ctrlKey || e.metaKey);
              }
            }}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData.files);
              if (files.length) { e.preventDefault(); void attach(files); }
            }}
            className={cn(
              'scroll-fade relative block w-full resize-none bg-transparent text-foreground outline-none transition-[height] duration-120 ease-out placeholder:text-faint',
              INPUT_TEXT,
            )}
            style={{ maxHeight: MAX_INPUT_HEIGHT }}
          />
        </div>
        {/* The controls on a row of their own under the text. */}
        <div className="flex h-11 items-center gap-0.5 px-2 pb-2 pointer-coarse:h-12">
          {prefs.visibility.composerAttach && (
            <ComposerAddMenu
              onAttach={() => fileInput.current?.click()}
              // A lone slash is what opens the command list, as if typed.
              onSlash={() => {
                setText('/');
                requestAnimationFrame(() => {
                  const el = textarea.current;
                  if (!el) return;
                  el.focus();
                  el.setSelectionRange(1, 1);
                });
              }}
              uploading={uploading}
              showMic={!!caps?.voice}
            />
          )}
          <ModelEffortPicker visible={prefs.visibility.composerModelPicker} />
          <DeepResearchChip />
          <div className="ms-auto flex shrink-0 items-center gap-1.5">
            {caps?.voice && (
              <MicButton status={dictation.status} error={dictationError || undefined} onClick={toggleDictation} />
            )}
            <PrimaryAction
              kind={dictating ? 'send' : primaryAction}
              onStop={stop}
              onSend={() => { if (dictating) sendDictation(); else void submit(); }}
            />
          </div>
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            onChange={(e) => { if (e.target.files) void attach(e.target.files); e.target.value = ''; }}
          />
        </div>
      </div>

      {goal && !['completed', 'cancelled'].includes(goal.status) && (
        <div className="mt-2 flex h-8 items-center gap-2 rounded-lg bg-layer-1 px-3 text-xs">
          {goal.status === 'running' ? <Spinner className="size-3.5 shrink-0 text-icon-muted" /> : goal.status === 'blocked' ? <TriangleAlertIcon className="size-3.5 shrink-0 text-destructive" /> : <CirclePauseIcon className="size-3.5 shrink-0 text-icon-muted" />}
          <span className="min-w-0 flex-1 truncate" title={goal.status === 'blocked' && goal.reason ? goal.reason : goal.objective} data-goal-status={goal.status}>
            {t('composer.goal.label')} · {t(`composer.goal.${goal.status}`)} · {t('composer.goal.round', { round: goal.maxRounds ? `${goal.iteration}/${goal.maxRounds}` : String(goal.iteration) })} · {goal.status === 'blocked' && goal.reason ? goal.reason : goal.objective}
          </span>
          {goal.status === 'running' ? (
            <button type="button" onClick={pauseGoal} aria-label={t('composer.goal.pause')} className="text-muted-foreground hover:text-foreground"><CirclePauseIcon className="size-4" /></button>
          ) : (
            <button type="button" onClick={() => void resumeGoal()} aria-label={t('composer.goal.resume')} className="text-muted-foreground hover:text-foreground"><PlayIcon className="size-4" /></button>
          )}
          <button type="button" onClick={cancelGoal} aria-label={t('composer.goal.cancel')} className="text-muted-foreground hover:text-destructive"><CircleStopIcon className="size-4" /></button>
        </div>
      )}
      {commandError && <p className="mt-1 text-center text-xs text-destructive">{commandError}</p>}
    </div>
  );
}
