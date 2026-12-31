import { useCallback, useEffect, useRef, useState } from 'react';
import { transcribeVoice } from '@/api/client';

export type DictationStatus = 'idle' | 'starting' | 'recording' | 'finalizing';

/** The words heard so far. `stable` ones have stood through two passes and will
 *  hardly change; `tentative` ones are the newest guess. */
export interface Heard { stable: string; tentative: string }
const NOTHING: Heard = { stable: '', tentative: '' };

/** Push-to-talk dictation for the composer.
 *
 *  Two transports behind one interface:
 *
 *  - **batch** (the speech model): while recording, what was said since the
 *    last pause goes to `/api/voice/transcribe` again and again, and `interim`
 *    runs along. The definitive transcript is made from the whole recording.
 *  - **streaming** (`voice_streaming` capability, while no speech server
 *    answers): raw PCM goes to the RealtimeSTT sidecar over
 *    `/api/voice/stream`; `interim` updates word by word.
 *
 *  Lifecycle is identical either way: `start()` opens the mic; `confirm()`
 *  stops it, produces the definitive transcript and delivers it via `onFinal`
 *  (empty when nothing was said); `cancel()` discards everything.
 */

/** Batch: minimum gap between preview transcription requests. */
const PREVIEW_INTERVAL_MS = 400;
/** Batch: after this much speech the next pause closes a section, whose text
 *  then stands; without a pause the longer limit does. Keeps every preview
 *  short, so the text does not fall behind in a long dictation. */
const SECTION_S = 6;
const SECTION_MAX_S = 15;
const PAUSE_S = 0.35;
/** Batch: the new words of a preview appear one by one within this time. */
const REVEAL_MS = 350;
/** Streaming: hard cap on waiting for the sidecar's final pass. */
const FINALIZE_TIMEOUT_MS = 25_000;
/** Streaming: target sample rate the sidecar expects (PCM16 mono). */
const TARGET_RATE = 16_000;

/** 16 kHz mono PCM16 as a WAV file. */
function wavBlob(parts: Int16Array<ArrayBuffer>[]): Blob {
  const bytes = parts.reduce((n, part) => n + part.byteLength, 0);
  const head = new DataView(new ArrayBuffer(44));
  const tag = (at: number, text: string) => [...text].forEach((c, i) => head.setUint8(at + i, c.charCodeAt(0)));
  tag(0, 'RIFF');
  head.setUint32(4, 36 + bytes, true);
  tag(8, 'WAVEfmt ');
  head.setUint32(16, 16, true);
  head.setUint16(20, 1, true);
  head.setUint16(22, 1, true);
  head.setUint32(24, TARGET_RATE, true);
  head.setUint32(28, TARGET_RATE * 2, true);
  head.setUint16(32, 2, true);
  head.setUint16(34, 16, true);
  tag(36, 'data');
  head.setUint32(40, bytes, true);
  return new Blob([head.buffer, ...parts], { type: 'audio/wav' });
}

function loudness(part: Int16Array): number {
  let sum = 0;
  for (const v of part) sum += v * v;
  return Math.sqrt(sum / Math.max(1, part.length));
}

/** AudioWorklet that batches mic samples (~2048 frames) to the main thread.
 *  A real static asset (web/public/), NOT an inlined Blob URL: the app's CSP
 *  is `default-src 'self'`, which blocks blob: worklet modules. */
const WORKLET_URL = '/pcm-capture.worklet.js';

/** Linear-interpolation downsample to 16 kHz, then PCM16. Dictation audio —
 *  fidelity beyond what the ASR consumes doesn't matter. */
function toPcm16k(input: Float32Array, fromRate: number): Int16Array<ArrayBuffer> {
  const ratio = fromRate / TARGET_RATE;
  const outLen = Math.floor(input.length / ratio);
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, input.length - 1);
    const s = input[i0] + (input[i1] - input[i0]) * (pos - i0);
    out[i] = Math.max(-32768, Math.min(32767, Math.round(s * 32767)));
  }
  return out;
}

export function useDictation(
  /** `partial`: it broke off, and these are only the words heard until then. */
  onFinal: (text: string, partial: boolean) => void,
  opts?: { streaming?: boolean; deviceId?: string | null },
) {
  const streaming = !!opts?.streaming;
  const deviceId = opts?.deviceId ?? null;
  const [status, setStatus] = useState<DictationStatus>('idle');
  const [interim, setInterim] = useState<Heard>(NOTHING);
  const [error, setError] = useState<string | null>(null);

  const onFinalRef = useRef(onFinal);
  onFinalRef.current = onFinal;
  const statusRef = useRef<DictationStatus>('idle');
  statusRef.current = status;

  // --- shared ---
  const stream = useRef<MediaStream | null>(null);

  // --- streaming transport ---
  const ws = useRef<WebSocket | null>(null);
  const audioCtx = useRef<AudioContext | null>(null);
  const committed = useRef<string[]>([]);
  const lastInterim = useRef('');
  const finalizeTimer = useRef<number | null>(null);

  // --- batch transport ---
  const recording = useRef(false);
  const chunks = useRef<Int16Array<ArrayBuffer>[]>([]);
  /** First chunk of the open section, and the text of the closed ones. */
  const sectionStart = useRef(0);
  const sections = useRef<string[]>([]);
  const peak = useRef(0);
  const quietSamples = useRef(0);
  const previewBusy = useRef(false);
  const lastPreviewAt = useRef(0);
  const previewAbort = useRef<AbortController | null>(null);
  const shown = useRef<string[]>([]);
  /** The last preview in full, to see which words the next one confirms. */
  const lastHeard = useRef<string[]>([]);
  /** Counts the starts, so a mic that opens after Escape is let go again. */
  const attempt = useRef(0);
  const revealTimer = useRef<number | null>(null);

  const teardown = useCallback(() => {
    if (finalizeTimer.current) window.clearTimeout(finalizeTimer.current);
    finalizeTimer.current = null;
    const sock = ws.current;
    ws.current = null;
    if (sock) {
      sock.onmessage = null;
      sock.onclose = null;
      sock.onerror = null;
      try {
        sock.close();
      } catch {
        /* already closed */
      }
    }
    void audioCtx.current?.close().catch(() => undefined);
    audioCtx.current = null;
    committed.current = [];
    lastInterim.current = '';
    previewAbort.current?.abort();
    previewAbort.current = null;
    if (revealTimer.current) window.clearInterval(revealTimer.current);
    revealTimer.current = null;
    shown.current = [];
    lastHeard.current = [];
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
    recording.current = false;
    chunks.current = [];
    sectionStart.current = 0;
    sections.current = [];
    peak.current = 0;
    quietSamples.current = 0;
    previewBusy.current = false;
    lastPreviewAt.current = 0;
  }, []);

  useEffect(() => teardown, [teardown]);

  // Errors are transient hints, not persistent state — fade them out on their
  // own so a failed attempt doesn't leave a red line under the composer.
  useEffect(() => {
    if (!error) return;
    const id = window.setTimeout(() => setError(null), 5000);
    return () => window.clearTimeout(id);
  }, [error]);

  const finish = useCallback(
    (text: string, failed = false) => {
      teardown();
      if (text || !failed) onFinalRef.current(text, failed);
      setStatus('idle');
      setInterim(NOTHING);
    },
    [teardown],
  );

  /** Hand the mic over as 16 kHz PCM, a few hundredths of a second at a time. */
  const capture = useCallback(async (media: MediaStream, onPcm: (pcm: Int16Array<ArrayBuffer>) => void) => {
    const ctx = new AudioContext();
    audioCtx.current = ctx;
    // Chrome can create the context 'suspended' when the user-gesture
    // activation expired during the mic-permission prompt — a suspended
    // context pulls no samples and dictation hears only silence.
    if (ctx.state === 'suspended') await ctx.resume();
    await ctx.audioWorklet.addModule(WORKLET_URL);
    const source = ctx.createMediaStreamSource(media);
    const node = new AudioWorkletNode(ctx, 'pcm-capture');
    node.port.onmessage = (e: MessageEvent<Float32Array>) => onPcm(toPcm16k(e.data, ctx.sampleRate));
    source.connect(node);
    // Worklets need a destination to be pulled; route through zero gain so
    // the mic is never audible.
    const mute = ctx.createGain();
    mute.gain.value = 0;
    node.connect(mute).connect(ctx.destination);
  }, []);

  // ---------- streaming path ----------

  const startStreaming = useCallback(
    async (media: MediaStream) => {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const sock = new WebSocket(`${proto}//${window.location.host}/api/voice/stream`);
      sock.binaryType = 'arraybuffer';
      ws.current = sock;
      committed.current = [];
      lastInterim.current = '';

      sock.onmessage = (ev) => {
        let msg: { type?: string; text?: string; error?: string };
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (msg.type === 'partial') {
          lastInterim.current = [...committed.current, msg.text ?? ''].join(' ').trim();
          setInterim({ stable: committed.current.join(' '), tentative: msg.text ?? '' });
        } else if (msg.type === 'sentence') {
          if (msg.text) committed.current.push(msg.text);
          lastInterim.current = committed.current.join(' ');
          setInterim({ stable: lastInterim.current, tentative: '' });
        } else if (msg.type === 'final') {
          finish((msg.text ?? '').trim() || lastInterim.current.trim());
        } else if (msg.type === 'error') {
          setError('transcribe-failed');
          finish('', true);
        }
      };
      // A drop mid-dictation salvages whatever text already arrived rather
      // than throwing the user's words away.
      sock.onclose = () => {
        if (ws.current !== sock) return; // deliberate teardown
        const salvage = lastInterim.current.trim();
        if (!salvage) setError('transcribe-failed');
        finish(salvage, true);
      };
      sock.onerror = () => {
        /* onclose follows and handles it */
      };

      await capture(media, (pcm) => {
        if (sock.readyState === WebSocket.OPEN && statusRef.current === 'recording') sock.send(pcm.buffer);
      });
      if (stream.current === media) setStatus('recording');
    },
    [finish, capture],
  );

  const confirmStreaming = useCallback(() => {
    const sock = ws.current;
    if (!sock) return;
    setStatus('finalizing');
    // Stop capturing but keep the socket for the final transcript.
    stream.current?.getTracks().forEach((t) => t.stop());
    try {
      sock.send(JSON.stringify({ type: 'stop' }));
    } catch {
      finish(lastInterim.current.trim(), true);
      return;
    }
    finalizeTimer.current = window.setTimeout(() => {
      finish(lastInterim.current.trim(), true);
    }, FINALIZE_TIMEOUT_MS);
  }, [finish]);

  // ---------- batch (HTTP polling) path ----------

  /** Show what a preview heard. Words already on screen stay or are corrected in
   *  place; the new ones follow one by one, so the text runs along with the
   *  speech instead of jumping. */
  const reveal = useCallback((text: string) => {
    // Each preview closes with a full stop, though the sentence goes on.
    const words = text.replace(/[.…\s]+$/, '').split(/\s+/).filter(Boolean);
    if (!words.length) return;
    if (revealTimer.current) window.clearInterval(revealTimer.current);
    revealTimer.current = null;
    let count = Math.min(Math.max(shown.current.length, 1), words.length);
    let agreed = 0;
    while (agreed < words.length && words[agreed] === lastHeard.current[agreed]) agreed += 1;
    lastHeard.current = words;
    const show = () => {
      shown.current = words.slice(0, count);
      setInterim({
        stable: shown.current.slice(0, agreed).join(' '),
        tentative: shown.current.slice(agreed).join(' '),
      });
    };
    show();
    const missing = words.length - count;
    if (!missing) return;
    revealTimer.current = window.setInterval(() => {
      count += 1;
      show();
      if (count >= words.length && revealTimer.current) {
        window.clearInterval(revealTimer.current);
        revealTimer.current = null;
      }
    }, Math.min(80, REVEAL_MS / missing));
  }, []);

  const runPreview = useCallback(async () => {
    if (previewBusy.current || Date.now() - lastPreviewAt.current < PREVIEW_INTERVAL_MS) return;
    const open = chunks.current.slice(sectionStart.current);
    const seconds = open.reduce((n, part) => n + part.length, 0) / TARGET_RATE;
    if (!seconds) return;
    const end = chunks.current.length;
    const paused = quietSamples.current >= PAUSE_S * TARGET_RATE;
    const closes = seconds >= SECTION_MAX_S || (seconds >= SECTION_S && paused);
    previewBusy.current = true;
    lastPreviewAt.current = Date.now();
    const ctrl = new AbortController();
    previewAbort.current = ctrl;
    try {
      const text = await transcribeVoice(wavBlob(open), ctrl.signal);
      // A finalize/cancel may have landed while we were waiting — don't revive.
      if (!recording.current || ctrl.signal.aborted) return;
      reveal([...sections.current, text].join(' '));
      if (closes) {
        if (text) sections.current.push(text);
        sectionStart.current = end;
      }
    } catch {
      // Preview failures are cosmetic; the finalize pass is the one that counts.
    } finally {
      if (previewAbort.current === ctrl) {
        previewAbort.current = null;
        previewBusy.current = false;
      }
    }
  }, [reveal]);

  const startBatch = useCallback(
    async (media: MediaStream) => {
      await capture(media, (pcm) => {
        if (!recording.current) return;
        chunks.current.push(pcm);
        // Quiet is relative: microphones differ, and so do rooms.
        const level = loudness(pcm);
        peak.current = Math.max(peak.current * 0.999, level);
        quietSamples.current = level < peak.current * 0.1 ? quietSamples.current + pcm.length : 0;
        void runPreview();
      });
      if (stream.current !== media) return;
      recording.current = true;
      setStatus('recording');
    },
    [capture, runPreview],
  );

  const confirmBatch = useCallback(() => {
    if (!recording.current) return;
    const clip = chunks.current;
    const heard = shown.current.join(' ');
    teardown();
    if (!clip.length) {
      setStatus('idle');
      setInterim(NOTHING);
      return;
    }
    setStatus('finalizing');
    void (async () => {
      try {
        const text = await transcribeVoice(wavBlob(clip));
        onFinalRef.current(text, false);
      } catch {
        // What is on screen beats losing the words.
        if (heard) onFinalRef.current(heard, true);
        else setError('transcribe-failed');
      } finally {
        setStatus('idle');
        setInterim(NOTHING);
      }
    })();
  }, [teardown]);

  // ---------- public API ----------

  const start = useCallback(async () => {
    if (statusRef.current !== 'idle') return;
    const mine = ++attempt.current;
    setError(null);
    setInterim(NOTHING);
    // getUserMedia only exists in secure contexts (https or localhost). Over
    // plain http on a LAN IP the browser never even asks — surface that as
    // its own error instead of pretending the user denied permission.
    if (!navigator.mediaDevices?.getUserMedia) {
      setError('insecure-context');
      return;
    }
    statusRef.current = 'starting';
    setStatus('starting');
    const refuse = () => {
      if (mine !== attempt.current) return;
      setStatus('idle');
      setError('mic-denied');
    };
    let media: MediaStream;
    try {
      media = await navigator.mediaDevices.getUserMedia({
        audio: deviceId ? { deviceId: { exact: deviceId } } : true,
      });
    } catch {
      // The picked mic may have been unplugged — retry with the default
      // before giving up (a plain failure there really is a permission issue).
      if (!deviceId) {
        refuse();
        return;
      }
      try {
        media = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch {
        refuse();
        return;
      }
    }
    if (mine !== attempt.current) {
      media.getTracks().forEach((t) => t.stop());
      return;
    }
    stream.current = media;
    try {
      if (streaming) await startStreaming(media);
      else await startBatch(media);
    } catch {
      if (mine !== attempt.current) return;
      teardown();
      setError('transcribe-failed');
      setStatus('idle');
    }
  }, [streaming, deviceId, startStreaming, startBatch, teardown]);

  /** Stop listening and turn the speech into committed text. The hook reports 'finalizing' until `onFinal` has fired. */
  const confirm = useCallback(() => {
    if (statusRef.current !== 'recording') return;
    if (ws.current) confirmStreaming();
    else confirmBatch();
  }, [confirmStreaming, confirmBatch]);

  const cancel = useCallback(() => {
    attempt.current += 1;
    teardown();
    setStatus('idle');
    setInterim(NOTHING);
  }, [teardown]);

  const clearError = useCallback(() => setError(null), []);

  return { status, interim, error, start, confirm, cancel, clearError };
}
