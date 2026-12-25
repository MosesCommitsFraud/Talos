import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  DatabaseIcon,
  CirclePauseIcon,
  CircleStopIcon,
  CornerDownLeftIcon,
  Loader2Icon,
  MicIcon,
  PaperclipIcon,
  PlayIcon,
  XIcon,
  ScanSearchIcon,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { fetchCapabilities, uploadFiles, type UploadedFile } from '@/api/client';
import { useChat } from '@/state/chat';
import { usePrefs } from '@/state/prefs';
import { useUi } from '@/state/ui';
import { cn } from '@/lib/utils';
import { useDictation } from '@/lib/useDictation';
import { artifactSelectionLocator } from '@/lib/artifactSelection';
import { ContextMeter } from './ContextMeter';
import { ComposerAddMenu, DeepResearchChip } from './ComposerAddMenu';
import { ComposerAttachments } from './ComposerAttachments';
import { ComposerMentionMenu, mentionQuery, mentionRuns, mentionStartBefore, useMentionItems, type MentionItem } from './ComposerMentionMenu';
import { useSessionFiles } from '@/lib/useSessionFiles';
import { QueuedMessages } from './QueuedMessages';
import { ModelEffortPicker } from './ModelEffortPicker';
import { Tooltip } from './ui/misc';

/** How tall the input may grow before it starts scrolling. */
const MAX_INPUT_HEIGHT = 220;

/** Plate size for the controls pinned inside the input box. The row's padding
 *  makes up the difference to the shorter text line, so a plate and the last
 *  line of text share one centre. The small radius keeps the hover plate a
 *  square: at this size `rounded-lg` reads as a circle. */
const INLINE_CONTROL = 'size-[1.625rem] rounded-full';

/** Icons in the box stand at the ends of the scale, a step past the text colour. */
const CONTROL_COLOR = 'text-neutral-700 dark:text-white';

/** One icon control inside the box: plate only on hover. */
const CONTROL = `flex shrink-0 cursor-pointer items-center justify-center transition-colors active:scale-95 [&_svg]:size-[18px] [&_svg]:stroke-[2.25] ${INLINE_CONTROL}`;

/** Gap the text keeps from the controls pinned inside the box. */
const CONTROL_GAP = 8;

/** Typography shared by the input and its measuring twin — they have to wrap
 *  identically or the animated height lands on the wrong line count. */
const INPUT_TEXT = 'text-[15px] leading-[1.25rem]';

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

/** Dictate button, the rightmost control in the input box. The microphone
 *  chooser that used to sit next to it moved into the add menu. */
function MicButton({
  status,
  onClick,
}: {
  status: 'idle' | 'recording' | 'finalizing';
  onClick: () => void;
}) {
  const { t } = useTranslation();
  const label = status === 'recording' ? t('composer.dictateStop') : t('composer.dictate');
  return (
    <Tooltip label={label} side="top">
      <button
        type="button"
        onClick={onClick}
        disabled={status === 'finalizing'}
        aria-label={label}
        className={cn(
          CONTROL,
          status === 'recording'
            ? 'animate-pulse bg-red-500/10 text-red-500 hover:bg-red-500/20'
            : `${CONTROL_COLOR} hover:bg-accent disabled:opacity-50`,
        )}
      >
        {status === 'finalizing' ? <Loader2Icon className="animate-spin" /> : <MicIcon />}
      </button>
    </Tooltip>
  );
}

/** The control left of the mic. While a turn runs on an empty box it is the
 *  filled rounded square that stops it; once there is something to send it is
 *  Enter; on an idle, empty box there is nothing to act on, so it isn't there. */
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
  if (!kind) return null;
  const label = kind === 'stop' ? t('composer.stop') : t('composer.send');
  return (
    <Tooltip label={label} side="top">
      <button
        // Keyed, so each swap plays the small entrance instead of morphing.
        key={kind}
        type="button"
        onClick={kind === 'stop' ? onStop : onSend}
        aria-label={label}
        className={cn(
          CONTROL,
          'composer-control-in hover:bg-accent',
          CONTROL_COLOR,
        )}
      >
        {kind === 'stop' ? (
          <svg viewBox="0 0 12 12" aria-hidden="true" className="!size-3">
            <rect width="12" height="12" rx="3" fill="currentColor" />
          </svg>
        ) : (
          <CornerDownLeftIcon aria-hidden="true" />
        )}
      </button>
    </Tooltip>
  );
}

export function Composer() {
  const { t, i18n } = useTranslation();
  const [text, setText] = useState('');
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
  const [pending, setPending] = useState<UploadedFile[]>([]);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [commandError, setCommandError] = useState('');
  const dragDepth = useRef(0);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const inputRow = useRef<HTMLDivElement>(null);
  const inputBox = useRef<HTMLDivElement>(null);
  const inputLead = useRef<HTMLDivElement>(null);
  const inputTrail = useRef<HTMLDivElement>(null);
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
  const databases = caps?.sql_databases ?? [];
  const [sqlTarget, setSqlTarget] = useState<string>();
  useEffect(() => { setSqlTarget(undefined); }, [sessionId, prefs.useDb]);
  const selectDatabase = (id: string) => {
    setSqlTarget(id || undefined);
    textarea.current?.focus();
  };
  const mentionItems = useMentionItems(mentionText, sessionId, sqlTarget, selectDatabase);
  const mentionOpen = mentionText !== null;
  // References in the text get a tinted plate behind them (see the layer under
  // the textarea), so it shows that "@result.csv" is a pointer and not prose.
  const sessionFiles = useSessionFiles(sessionId);
  const mentionNames = useMemo(
    () => [...sessionFiles.outputs.map((f) => f.name), ...sessionFiles.inputs.map((f) => f.name ?? '')],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessionFiles.outputs.length, sessionFiles.inputs.length],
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

  // Voice dictation (Claude-style): while recording, the live transcript is
  // shown italic in place of the textarea; the first Enter confirms it into
  // the (editable) input, the second Enter sends. Escape discards the clip.
  const dictation = useDictation(
    (spoken) => {
      setText((prev) => (prev.trim() ? prev.replace(/\s+$/, '') + ' ' : '') + spoken);
    },
    { streaming: caps?.voice_streaming, deviceId: prefs.micDeviceId },
  );
  const dictating = dictation.status !== 'idle';
  // Refocus once the textarea is visible again (it's hidden while dictating —
  // focusing it from the onFinal callback would silently fail), so the second
  // Enter submits.
  const wasDictating = useRef(false);
  useEffect(() => {
    if (wasDictating.current && !dictating) {
      autoresize();
      textarea.current?.focus();
      const el = textarea.current;
      el?.setSelectionRange(el.value.length, el.value.length);
    }
    wasDictating.current = dictating;
  });
  useEffect(() => {
    if (!dictating) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        if (dictation.status === 'recording') dictation.confirm();
        // While finalizing, Enter is swallowed so a fast double-Enter can't
        // send before the transcript has landed in the input.
      } else if (e.key === 'Escape') {
        e.preventDefault();
        dictation.cancel();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [dictating, dictation]);

  // Height is measured on a hidden twin rather than by resetting the textarea
  // to `height:auto`: that reset forces a layout at the content height, which
  // becomes the transition's starting point and kills the growth animation.
  // The twin carries the same width, font and wrapping, so its height is the
  // one the textarea should animate to.
  const autoresize = () => {
    const el = textarea.current;
    const twin = mirror.current;
    const row = inputRow.current;
    const box = inputBox.current;
    if (!el) return;
    if (!twin || !row || !box) {
      el.style.height = 'auto';
      el.style.height = `${Math.min(el.scrollHeight, MAX_INPUT_HEIGHT)}px`;
      return;
    }
    // The trailing newline keeps a just-opened line from collapsing away.
    twin.textContent = `${el.value}\n`;
    const pad = getComputedStyle(row);
    const inner = row.clientWidth - parseFloat(pad.paddingLeft) - parseFloat(pad.paddingRight);
    const lead = inputLead.current?.offsetWidth ?? 0;
    const trail = inputTrail.current?.offsetWidth ?? 0;
    // The text keeps to the lane between the pinned controls, also once it
    // wraps, so the box grows by exactly the lines it needs.
    const lanePad = (lead ? lead + CONTROL_GAP : 0) + (trail ? trail + CONTROL_GAP : 0);
    twin.style.width = `${Math.max(1, inner - lanePad)}px`;
    const height = Math.min(twin.scrollHeight, MAX_INPUT_HEIGHT);
    // Margins, not a re-render: this runs on every keystroke, and the controls
    // appearing or leaving moves the text by CSS transition for free.
    box.style.marginInlineStart = lead ? `${lead + CONTROL_GAP}px` : '0px';
    box.style.marginInlineEnd = trail ? `${trail + CONTROL_GAP}px` : '0px';
    el.style.height = `${height}px`;
    // A scrollbar while the box is still growing is just the animation lagging
    // the content; only a genuinely capped input scrolls.
    el.style.overflowY = height >= MAX_INPUT_HEIGHT ? 'auto' : 'hidden';
  };

  // Widths change without the text changing: mount, viewport resize, and the
  // control set itself (mic appearing once capabilities load, Enter ↔ stop ↔ none).
  useEffect(() => {
    autoresize();
    const onResize = () => autoresize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [caps?.voice, primaryAction, dictating, prefs.visibility.composerAttach, prefs.deepResearch]);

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

  const submit = async (later = false) => {
    const value = text.trim();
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
      setSqlTarget(undefined);
      enqueue(queuedText, { sqlTarget, attachments: pending, artifactSelection: artifactSelection ?? undefined, later });
      setText('');
      setPending([]);
      setArtifactSelection(null);
      requestAnimationFrame(autoresize);
      setCommandError('');
      return;
    }
    if ((!value && pending.length === 0) || uploading || dictating) return;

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
        setSqlTarget(undefined);
        await startGoal(arg, sqlTarget);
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
        setSqlTarget(undefined);
        await send(prompts[command], { sqlTarget, attachments: pending, artifactSelection: selection });
        return;
      }
    }
    const attachments = pending;
    const selection = artifactSelection ?? undefined;
    setText('');
    setPending([]);
    setArtifactSelection(null);
    requestAnimationFrame(autoresize);
    setSqlTarget(undefined);
    await send(value, {
      sqlTarget,
      attachments,
      artifactSelection: selection,
      onSessionCreated: () => {
        void queryClient.refetchQueries({ queryKey: ['sessions'], type: 'active' });
      },
    });
    void queryClient.refetchQueries({ queryKey: ['sessions'], type: 'active' });
  };

  // Enter, stop and mic: the same controls in the same order in both layouts.
  const trailingControls = (
    <div className="flex items-center gap-2.5">
      <PrimaryAction
        kind={primaryAction}
        onStop={stop}
        onSend={() => {
          // Mirrors the Enter key: confirm a running dictation, send otherwise.
          if (dictation.status === 'recording') dictation.confirm();
          else void submit();
        }}
      />
      {caps?.voice && (
        <MicButton
          status={dictation.status}
          onClick={() => {
            if (dictation.status === 'recording') dictation.confirm();
            else if (dictation.status === 'idle') void dictation.start();
          }}
        />
      )}
    </div>
  );

  return (
    <div className="mx-auto w-full max-w-[800px] px-4 pb-2">
      {/* Drop overlay — covers only the chat area (portaled into <main>, which is
          position:relative), so the sidebar and side panels stay clear. Shown
          while dragging files anywhere over the chat column. */}
      {dragging && dropZone && createPortal(
        <div className="pointer-events-none absolute inset-0 z-50 flex items-center justify-center bg-background/70 backdrop-blur-[2px]">
          <div className="flex flex-col items-center gap-3 rounded-md border-2 border-dashed border-primary/50 bg-card/90 px-12 py-9 shadow-lg">
            <PaperclipIcon className="size-7 text-primary" />
            <span className="text-base font-medium text-foreground">{t('composer.dropFiles')}</span>
          </div>
        </div>,
        dropZone,
      )}
      <QueuedMessages />
      <div
        className={cn(
          // Dark mode: a panel clearly lighter than the page, which is all that
          // sets it apart, so the frame is barely there. Light mode shares the page
          // background, so a faint frame and a whisper of shadow do that job. Focus
          // changes nothing: the caret says it all.
          '@container/composer relative rounded-xl border border-foreground/[0.08] bg-background shadow-[0_1px_2px_rgba(0,0,0,0.03),0_6px_16px_-8px_rgba(0,0,0,0.07)] transition-colors duration-200 dark:border-foreground/[0.05] dark:bg-[color-mix(in_srgb,var(--background)_90%,white)] dark:shadow-none',
          dragging && 'border-primary/60 ring-2 ring-primary/30',
        )}
      >
        {slashItems.length > 0 && (
          <div ref={slashMenu} className="dropdown-glass absolute inset-x-0 bottom-full z-40 mb-1.5 max-h-64 overflow-y-auto rounded-lg p-1 text-popover-foreground">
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
                  'flex min-h-8 w-full cursor-default items-center gap-2 rounded-sm px-2 text-left sm:min-h-7',
                  index === slashIndex && 'bg-accent text-accent-foreground',
                )}
              >
                <span className="w-20 shrink-0 font-mono text-xs font-medium text-primary">/{command.name}</span>
                <span className="min-w-0 truncate text-[11px] leading-none text-muted-foreground">{command.description}</span>
              </button>
            ))}
          </div>
        )}
        {mentionOpen && (
          <ComposerMentionMenu items={mentionItems} searching={!!mentionText} index={mentionIndex} onHover={setMentionIndex} onPick={pickMention} />
        )}
        {(sqlTarget || (caps?.sql && prefs.useDb && databases.length > 1)) && (
          <div className="flex items-center px-3 pt-2">
            <label className={cn(
              'inline-flex max-w-full items-center gap-1 rounded-lg px-2 py-1 text-xs focus-within:ring-2 focus-within:ring-ring',
              sqlTarget ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-accent',
            )}>
              <DatabaseIcon className="size-3.5 shrink-0" />
              <select
                aria-label={t('composer.sqlTarget')}
                title={t('composer.sqlTarget')}
                className="min-w-0 max-w-48 cursor-pointer truncate bg-transparent outline-none [&>option]:bg-background [&>option]:text-foreground"
                value={sqlTarget ?? ''}
                onChange={(e) => selectDatabase(e.target.value)}
              >
                <option value="">{t('composer.sqlAuto')}</option>
                {sqlTarget && !databases.some((db) => db.id === sqlTarget) && (
                  <option disabled value={sqlTarget}>{t('composer.sqlUnavailable')}</option>
                )}
                {databases.map((db) => <option key={db.id} value={db.id}>{db.name}</option>)}
              </select>
            </label>
            {sqlTarget && (
              <button type="button" aria-label={t('composer.sqlAuto')} onClick={() => selectDatabase('')} className="rounded p-1 text-muted-foreground hover:bg-accent">
                <XIcon className="size-3.5" />
              </button>
            )}
          </div>
        )}
        <ComposerAttachments
          files={pending}
          sessionId={sessionId}
          onRemove={(id) => setPending((p) => p.filter((x) => x.id !== id))}
        />
        {artifactSelection && (
          <div className="flex flex-wrap gap-1.5 px-3 pt-2.5">
            <span className="inline-flex items-center gap-1.5 rounded-lg border border-primary/25 bg-primary/5 px-2 py-1 text-xs">
              <ScanSearchIcon className="size-3.5 text-primary" />
              <span className="max-w-64 truncate">{t('composer.selectionChip', { locator: artifactSelectionLocator(artifactSelection) ? ` ${artifactSelectionLocator(artifactSelection)}` : '' })}</span>
              <button type="button" aria-label={t('composer.removeArtifactSelection')} onClick={() => setArtifactSelection(null)} className="text-muted-foreground hover:text-foreground"><XIcon className="size-3" /></button>
            </span>
          </div>
        )}

        <div ref={inputRow} className="relative px-2.5 py-[0.5625rem]">
          {/* Text block, inset between the pinned controls below (see autoresize).
              DM Sans sits high in its line box, so the 1px puts the capitals on
              the centre line the icons share. Offset only: layout stays put. */}
          <div ref={inputBox} className="relative top-px min-w-0 transition-[margin] duration-150 ease-out">
          {dictating && (
            <div
              aria-live="polite"
              className={cn('w-full overflow-y-auto break-words whitespace-pre-wrap', INPUT_TEXT)}
              style={{ maxHeight: MAX_INPUT_HEIGHT }}
            >
              {text.trim() && <span>{text.replace(/\s+$/, '')} </span>}
              <span className="text-muted-foreground italic">
                {dictation.interim ||
                  (dictation.status === 'finalizing'
                    ? t('composer.transcribing')
                    : t('composer.listening'))}
              </span>
              <span className="ml-0.5 inline-block h-[1em] w-[2px] translate-y-[0.15em] animate-pulse rounded-full bg-muted-foreground/70" />
            </div>
          )}
          {/* Hidden twin the height animation measures against — see autoresize. */}
          <div
            ref={mirror}
            aria-hidden="true"
            className={cn(
              'pointer-events-none invisible absolute left-0 top-0 break-words whitespace-pre-wrap',
              INPUT_TEXT,
            )}
          />
          {/* Reference plates: the same text, laid out the same way, invisible but
              for the tint behind each "@…". It sits under the textarea, whose
              own background is transparent, and follows its scrolling. */}
          {hasMentions && !dictating && (
            <div
              ref={highlight}
              aria-hidden="true"
              className={cn(
                'pointer-events-none absolute inset-0 overflow-hidden break-words whitespace-pre-wrap text-transparent',
                INPUT_TEXT,
              )}
            >
              {runs.map((run, i) =>
                run.mention ? (
                  // The shadow widens the plate without moving a single glyph.
                  <mark key={i} className="rounded-[5px] bg-primary/20 text-transparent shadow-[0_0_0_2px_color-mix(in_srgb,var(--primary)_20%,transparent)]">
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
            hidden={dictating}
            ref={textarea}
            onScroll={(e) => { if (highlight.current) highlight.current.scrollTop = e.currentTarget.scrollTop; }}
            data-composer-input
            value={text}
            rows={1}
            autoFocus
            placeholder={streaming ? t('composer.placeholderRunning') : placeholder}
            aria-label={t('composer.messageInput')}
            onChange={(e) => { setText(e.target.value); autoresize(); }}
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
                void submit(e.ctrlKey || e.metaKey);
              }
            }}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData.files);
              if (files.length) { e.preventDefault(); void attach(files); }
            }}
            className={cn(
              'relative block w-full resize-none bg-transparent text-strong outline-none transition-[height] duration-150 ease-out placeholder:text-muted-foreground/65 dark:placeholder:text-muted-foreground',
              INPUT_TEXT,
            )}
            style={{ maxHeight: MAX_INPUT_HEIGHT }}
          />
          </div>
          {/* The controls are pinned to the bottom of the box: add on the left,
              Enter/stop and mic on the right, on the last line of the text. */}
          {prefs.visibility.composerAttach && (
            <div ref={inputLead} className="absolute bottom-1.5 start-2.5 flex items-center gap-1">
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
                className={INLINE_CONTROL}
              />
              <DeepResearchChip />
            </div>
          )}
          <div ref={inputTrail} className="absolute bottom-1.5 end-2.5 flex items-center gap-1">
            {trailingControls}
          </div>
        </div>
      </div>

      {goal && !['completed', 'cancelled'].includes(goal.status) && (
        <div className="mt-2 flex items-center gap-2 rounded-md border bg-muted/40 px-3 py-2 text-xs">
          <span className={cn('size-2 shrink-0 rounded-full', goal.status === 'running' ? 'animate-pulse bg-emerald-500' : goal.status === 'blocked' ? 'bg-destructive' : 'bg-amber-500')} />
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

      {/* Control row under the box: the model+effort picker with the context meter. */}
      <div className="mt-2 flex min-w-0 flex-nowrap items-center justify-end gap-3">
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => { if (e.target.files) void attach(e.target.files); e.target.value = ''; }}
        />

        <div className="me-2 flex shrink-0 flex-nowrap items-center justify-end gap-1">
          <ModelEffortPicker visible={prefs.visibility.composerModelPicker} />

          {sessionId && prefs.visibility.contextMeter && <ContextMeter />}
        </div>
      </div>
      {dictation.error && !dictating && (
        <p className="mt-1 text-center text-[11px] leading-tight text-red-500">
          {dictation.error === 'mic-denied'
            ? t('composer.micDenied')
            : dictation.error === 'insecure-context'
              ? t('composer.micInsecureContext')
              : t('composer.dictationFailed')}
        </p>
      )}
    </div>
  );
}
