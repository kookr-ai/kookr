import { useCallback, useEffect, useRef, useState } from 'react';
import {
  recordAudioAlertDecision,
  redactAudioAlertDecision,
  updateAudioAlertDecision,
  getClientAudioIdentity,
  type AudioAlertContext,
  type AudioAlertOutcome,
  type LocalAudioAlertDecision,
  type SpeakStatus,
} from '../audio/audio-alert-log.js';
import { getSoundPreferenceState } from '../audio/sound-preference.js';
import { getDndState } from './useDnd.js';
import { emitSpeechGenerating, emitSpeechIdle, emitSpeechPlaying } from '../audio/speech-bus.js';
import { captureLastClip, discardLastClip } from '../audio/last-clip.js';
import { beginClipPlayback, reportClipUnheard, stopReplay, type ClipEndedBy, type ClipPlayback } from '../audio/clip-playback.js';
import { clipStarted, rampClipVolume } from '../audio/playing-clips.js';
import type {
  SpeakAgentErrorResponse,
  SpeakAgentRequest,
  SpeakAgentResponse,
  VerbosityScale,
} from '../../shared/contracts/speech.js';
import type { SpeakFindingTimings } from '../speech-presentation.js';

export type { SpeakStatus };

export interface SpeakAgentHookState {
  status: SpeakStatus;
  errorReason?: string;
  cached?: boolean;
  timings?: SpeakFindingTimings;
}

interface SpeakAgentDeps {
  /** Test seam. */
  fetcher?: typeof fetch;
}

const DEFAULT_VERBOSITY: VerbosityScale = 'medium';
const CLIENT_TIMEOUT_MS = 20_000;
/** Shared so resetting an already idle hook is a no-op render. */
const IDLE_STATE: SpeakAgentHookState = Object.freeze({ status: 'idle' });

// Module-level snapshot of the user's effective verbosity preference.
// App.tsx loads it from /api/settings at startup; the SettingsDialog
// refreshes it via onSettingsSaved. Falls back to DEFAULT_VERBOSITY before
// the first load completes.
let currentSpeakVerbosity: VerbosityScale | null = null;

export function setSpeakVerbositySnapshot(value: VerbosityScale | undefined | null): void {
  currentSpeakVerbosity = value ?? null;
}

export function getSpeakVerbositySnapshot(): VerbosityScale {
  return currentSpeakVerbosity ?? DEFAULT_VERBOSITY;
}

let decisionSeq = 0;
function nextDecisionId(): string {
  decisionSeq += 1;
  return `finding-speak-${Date.now().toString(36)}-${decisionSeq}`;
}

function getPageVisibility(): DocumentVisibilityState {
  if (typeof document === 'undefined') return 'visible';
  return document.visibilityState;
}

function getDocumentHasFocus(): boolean {
  if (typeof document === 'undefined' || typeof document.hasFocus !== 'function') return false;
  return document.hasFocus();
}

function logDecision(
  context: AudioAlertContext,
  outcome: AudioAlertOutcome,
  reason: string,
  extra: Partial<LocalAudioAlertDecision> = {},
): LocalAudioAlertDecision {
  const soundState = getSoundPreferenceState();
  const dndState = getDndState();
  const identity = getClientAudioIdentity();
  const decision: LocalAudioAlertDecision = {
    ...context,
    id: nextDecisionId(),
    timestamp: new Date().toISOString(),
    outcome,
    reason,
    soundEnabled: soundState.enabled,
    audioVolume: soundState.volume,
    chimeSound: soundState.chimeSound,
    soundStateSource: soundState.source,
    soundStorageAvailable: soundState.storageAvailable,
    dndEnabled: dndState.enabled,
    dndExpiresAt: dndState.expiresAt,
    pageVisibility: getPageVisibility(),
    documentHasFocus: getDocumentHasFocus(),
    clientSessionId: identity.clientSessionId,
    clientTabId: identity.clientTabId,
    ...extra,
  };
  const isNewEntry = recordAudioAlertDecision(decision);
  if (isNewEntry) {
    console.debug('[kookr.audio]', redactAudioAlertDecision(decision));
  }
  return decision;
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const len = binary.length;
  const buf = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) buf[i] = binary.charCodeAt(i);
  return buf.buffer;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

interface UseSpeakAgentArgs {
  agentId: string | null;
  /** Anomaly type for telemetry/log context. */
  anomalyType: string | null;
  /** Whether the server advertises ttsUrl. Drives the toast vs. fetch decision. */
  ttsAvailable: boolean;
  endpoint?: string | null;
}

export interface UseSpeakAgentReturn {
  state: SpeakAgentHookState;
  /** Toggles: starts if idle, stops if playing/generating. */
  speak: () => void;
  /** Force-stop and reset to idle. */
  stop: () => void;
}

/**
 * Owns the speak-agent lifecycle for the currently-selected agent.
 *
 * Fetch + audio decode + playback live here. Suppression + decision logging go
 * through audio-alert-log (same channel as `maybePlayChime` — search for
 * source: 'finding_speak' to find this hook's records). The literal stays
 * `'finding_speak'` per RFC D12 to keep historical telemetry coherent.
 */
export function useSpeakAgent(
  args: UseSpeakAgentArgs,
  deps: SpeakAgentDeps = {},
): UseSpeakAgentReturn {
  const { agentId, anomalyType, ttsAvailable, endpoint } = args;
  const fetcher = deps.fetcher ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));

  const [state, setState] = useState<SpeakAgentHookState>(IDLE_STATE);
  const abortRef = useRef<AbortController | null>(null);
  const sourceRef = useRef<AudioBufferSourceNode | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Identifies this speaker button on the speech bus, so only the button that is speaking can announce the end.
  const busOwnerRef = useRef<object>({});
  // The clip currently playing from this button, so telemetry and "heard" bookkeeping close exactly once.
  const playbackRef = useRef<ClipPlayback | null>(null);
  // Takes the playing clip off the list the hands-free conversation reads (see playing-clips.ts).
  const releaseFloorRef = useRef<(() => void) | null>(null);

  const clearClientTimeout = useCallback(() => {
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  const cleanup = useCallback((endedBy: Exclude<ClipEndedBy, 'finished'> = 'superseded') => {
    clearClientTimeout();
    releaseFloorRef.current?.();
    releaseFloorRef.current = null;
    // A clip still playing when we get here was cut short. Only an explicit stop or cancel press is
    // 'user_stop'; another agent being selected or the component unmounting is 'superseded'; the operator
    // talking over it with Talk on is 'barge_in'.
    // The normal end of a clip clears the ref first, so this does not double-count.
    playbackRef.current?.end(endedBy);
    playbackRef.current = null;
    // Tell observers (the optional avatar panel) that this button is no longer speaking.
    // The bus ignores this when another button has spoken since.
    emitSpeechIdle(busOwnerRef.current);
    if (sourceRef.current) {
      try { sourceRef.current.stop(); } catch {}
      sourceRef.current.disconnect();
      sourceRef.current = null;
    }
    if (ctxRef.current && ctxRef.current.state !== 'closed') {
      void ctxRef.current.close();
      ctxRef.current = null;
    }
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
  }, [clearClientTimeout]);

  const stop = useCallback(() => {
    cleanup('user_stop');
    setState({ status: 'idle' });
  }, [cleanup]);

  // Cancel any in-flight work when the selected agent changes, and forget the
  // previous agent's status so its error or "playing" does not show on the new one.
  useEffect(() => {
    return () => {
      cleanup();
      setState(IDLE_STATE);
    };
  }, [agentId, cleanup]);

  const speak = useCallback(() => {
    if (!agentId) return;
    const context: AudioAlertContext = {
      source: 'finding_speak',
      reason: 'speak_requested',
      agentId,
      anomalyType: anomalyType ?? undefined,
    };

    if (state.status === 'generating' || state.status === 'playing') {
      const abortedAtPhase: SpeakStatus = state.status;
      logDecision(context, 'audio_context_error', 'user_canceled', { abortedAtPhase });
      stop();
      return;
    }

    if (!ttsAvailable) {
      logDecision(context, 'audio_context_unavailable', 'tts_not_configured');
      setState({ status: 'error', errorReason: 'tts-not-configured' });
      return;
    }

    const soundState = getSoundPreferenceState();
    if (!soundState.enabled) {
      logDecision(context, 'suppressed_muted', 'sound disabled');
      setState({ status: 'suppressed', errorReason: 'sound-muted' });
      return;
    }
    const dnd = getDndState();
    if (dnd.enabled) {
      logDecision(context, 'suppressed_dnd', 'do not disturb enabled');
      setState({ status: 'suppressed', errorReason: 'dnd' });
      return;
    }
    if (typeof AudioContext === 'undefined') {
      logDecision(context, 'audio_context_unavailable', 'AudioContext unavailable');
      setState({ status: 'error', errorReason: 'audio-context-unavailable' });
      return;
    }

    // A replay from the avatar panel would play over the new clip.
    stopReplay('superseded');

    // Retry paths from `suspended` / `error` leave the previous AudioContext
    // and any armed client timeout in place. Dispose them before starting a
    // new attempt so we never stack two AudioContexts or have a stale timer
    // fire against the new request.
    cleanup();

    let ctx: AudioContext;
    try {
      ctx = new AudioContext();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logDecision(context, 'audio_context_error', `context_failed:${reason.slice(0, 80)}`);
      setState({ status: 'error', errorReason: 'audio-context-error' });
      return;
    }

    ctxRef.current = ctx;
    const audioContextInitialState = ctx.state;
    let resumeAttempted = false;
    let resumeFailed = false;
    let resumeError: unknown = null;
    let unlockPromise: Promise<void> | undefined;
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      // Browser autoplay policy ties resume() to the click's transient user
      // activation, so start unlocking before the slow TTS request.
      resumeAttempted = true;
      unlockPromise = ctx.resume().catch((err: unknown) => {
        resumeFailed = true;
        resumeError = err;
      });
    }

    const ac = new AbortController();
    abortRef.current = ac;
    const requestStartedAt = nowMs();
    setState({ status: 'generating' });
    emitSpeechGenerating(busOwnerRef.current);

    // Guard the client timeout: if the user kicks off a new speak (or stops
    // the hook), `cleanup()` aborts the old `ac` and the next `speak()` clears
    // `timeoutRef.current`. The callback below verifies the timer is still
    // the active one *and* the AbortController hasn't been retired before
    // taking action — that way a stale 20s timer can never sabotage a
    // subsequent request.
    const ownTimer = setTimeout(() => {
      if (timeoutRef.current !== ownTimer || abortRef.current !== ac) return;
      timeoutRef.current = null;
      if (ac.signal.aborted) return;
      logDecision(context, 'audio_context_error', 'timeout_client', { abortedAtPhase: 'generating' });
      cleanup();
      setState({ status: 'error', errorReason: 'timeout-client' });
    }, CLIENT_TIMEOUT_MS);
    timeoutRef.current = ownTimer;

    const verbosity = getSpeakVerbositySnapshot();
    const requestUrl = endpoint ?? `/api/agents/${encodeURIComponent(agentId)}/speak`;
    const requestBody: SpeakAgentRequest = { verbosity };

    void (async () => {
      let response: Response;
      try {
        response = await fetcher(requestUrl, {
          method: 'POST',
          signal: ac.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(requestBody),
        });
      } catch (err) {
        if (ac.signal.aborted) return;
        const reason = err instanceof Error ? err.message : String(err);
        logDecision(context, 'audio_context_error', `fetch_failed:${reason.slice(0, 80)}`);
        cleanup();
        setState({ status: 'error', errorReason: 'fetch-failed' });
        return;
      }

      if (ac.signal.aborted) return;

      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as SpeakAgentErrorResponse;
        // Stopped or superseded while the error body was read: a newer request may own the shared refs now.
        if (ac.signal.aborted) return;
        const errorReason = body.error ?? 'http-error';
        logDecision(context, 'audio_context_error', `http_${response.status}:${errorReason}`);
        cleanup();
        setState({ status: 'error', errorReason });
        return;
      }

      const payload = (await response.json().catch(() => null)) as SpeakAgentResponse | null;
      const payloadReceivedAt = nowMs();
      if (ac.signal.aborted) return;
      if (!payload || typeof payload.audioBase64 !== 'string') {
        logDecision(context, 'audio_context_error', 'bad_response');
        cleanup();
        setState({ status: 'error', errorReason: 'bad-response' });
        return;
      }

      // Remember the clip before any playback or suppression decision, so one that never played
      // (tab in the background, browser blocked audio, sound muted meanwhile) can still be replayed.
      let audioBytes: ArrayBuffer;
      try {
        audioBytes = base64ToArrayBuffer(payload.audioBase64);
      } catch (err) {
        // Malformed base64 (atob throws): nothing was captured, so there is nothing to discard or report.
        const reason = err instanceof Error ? err.message : String(err);
        logDecision(context, 'audio_context_error', `decode_failed:${reason.slice(0, 80)}`);
        cleanup();
        setState({ status: 'error', errorReason: 'decode-failed', cached: payload.cached });
        return;
      }
      const clip = captureLastClip({
        clipId: payload.clipId,
        text: payload.text,
        subject: payload.subject,
        usedFallback: payload.usedFallback,
        audio: audioBytes,
        durationMs: payload.durationMs,
      });

      if (payload.effectiveVerbosity) {
        console.debug('[kookr.speak] effectiveVerbosity', {
          requested: verbosity,
          effective: payload.effectiveVerbosity,
          requestId: payload.requestId,
        });
      }

      const baseTimings: SpeakFindingTimings = {
        requestMs: payloadReceivedAt - requestStartedAt,
        llmMs: payload.llmMs,
        ttsMs: payload.ttsMs,
        audioMs: payload.durationMs,
        cached: payload.cached,
        usedFallback: payload.usedFallback,
      };
      setState({ status: 'generating', cached: payload.cached, timings: baseTimings });

      // Sound was switched off, or Do Not Disturb turned on, while the summary was being prepared.
      const mutedNow = !getSoundPreferenceState().enabled;
      if (mutedNow || getDndState().enabled) {
        logDecision(context, mutedNow ? 'suppressed_muted' : 'suppressed_dnd', 'changed while generating');
        reportClipUnheard(clip.clipId, mutedNow ? 'muted' : 'dnd');
        cleanup();
        setState({
          status: 'suppressed',
          errorReason: mutedNow ? 'sound-muted' : 'dnd',
          cached: payload.cached,
          timings: baseTimings,
        });
        return;
      }

      let buffer: AudioBuffer;
      const decodeStartedAt = nowMs();
      try {
        // decodeAudioData takes ownership of the bytes, so give it a copy; the original stays for replay.
        buffer = await ctx.decodeAudioData(audioBytes.slice(0));
      } catch (err) {
        // Stopped or superseded while decoding (decodeAudioData rejects once its context is closed):
        // cleanup() here would tear down the newer request's playback.
        if (ac.signal.aborted) {
          try { void ctx.close(); } catch {}
          return;
        }
        const reason = err instanceof Error ? err.message : String(err);
        // Undecodable audio cannot be replayed either.
        discardLastClip(clip.clipId);
        reportClipUnheard(clip.clipId, 'error');
        logDecision(context, 'audio_context_error', `decode_failed:${reason.slice(0, 80)}`);
        cleanup();
        setState({ status: 'error', errorReason: 'decode-failed', cached: payload.cached, timings: baseTimings });
        return;
      }
      const decodedAt = nowMs();
      const decodedTimings: SpeakFindingTimings = {
        ...baseTimings,
        decodeMs: decodedAt - decodeStartedAt,
      };
      // Abort can fire between fetch resolution and decodeAudioData completion;
      // a stale agentId means this audio belongs to a previous agent and
      // playing it now would mismatch the visible detail panel.
      if (ac.signal.aborted) {
        try { void ctx.close(); } catch {}
        return;
      }

      if (unlockPromise) {
        await unlockPromise;
      }
      if (ac.signal.aborted) {
        try { void ctx.close(); } catch {}
        return;
      }
      if (resumeError) {
        const reason = resumeError instanceof Error ? resumeError.message : String(resumeError);
        logDecision(context, 'audio_context_error', `resume_failed:${reason.slice(0, 80)}`, {
          audioContextInitialState,
          audioContextFinalState: ctx.state,
          resumeAttempted,
          resumeFailed,
        });
        reportClipUnheard(clip.clipId, 'audio_suspended');
        cleanup();
        setState({ status: 'error', errorReason: 'audio-context-resume-failed', cached: payload.cached, timings: decodedTimings });
        return;
      }

      const source = ctx.createBufferSource();
      source.buffer = buffer;
      // Through a volume control, so the hands-free conversation can turn the clip down while it checks a sound.
      const volume = ctx.createGain();
      volume.connect(ctx.destination);
      source.connect(volume);
      sourceRef.current = source;
      let playbackStartedAt = decodedAt;
      let currentTimings = decodedTimings;

      source.onended = () => {
        if (sourceRef.current === source) {
          sourceRef.current = null;
          playbackRef.current?.end('finished');
          playbackRef.current = null;
          const endedTimings: SpeakFindingTimings = {
            ...currentTimings,
            playedMs: nowMs() - playbackStartedAt,
          };
          cleanup();
          setState({ status: 'idle', cached: payload.cached, timings: endedTimings });
        }
      };

      try {
        source.start();
        playbackStartedAt = nowMs();
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        logDecision(context, 'audio_context_error', `start_failed:${reason.slice(0, 80)}`);
        reportClipUnheard(clip.clipId, 'error');
        cleanup();
        setState({ status: 'error', errorReason: 'start-failed', cached: payload.cached, timings: decodedTimings });
        return;
      }

      const playTimings: SpeakFindingTimings = {
        ...decodedTimings,
        timeToStartMs: playbackStartedAt - requestStartedAt,
      };
      currentTimings = playTimings;

      // Detect the case where the tab is backgrounded so AudioContext stays
      // 'suspended' after start() — audio would silently never play. Clear
      // the client timeout here so the stale timer can't fire 20s later and
      // wrongly mark the recovered/retried attempt as a timeout-client
      // failure (see #624 review Finding 1).
      if (ctx.state !== 'running') {
        clearClientTimeout();
        const decision = logDecision(context, 'audio_context_suspended', 'audio_context_suspended', {
          audioContextInitialState,
          audioContextFinalState: ctx.state,
          resumeAttempted,
          resumeFailed,
        });
        updateAudioAlertDecision(decision.id, { audioContextFinalState: ctx.state });
        reportClipUnheard(clip.clipId, 'audio_suspended');
        // Nothing is audible, so observers must not stay on "generating". The source and context are
        // deliberately left in place for a retry, which is why this does not go through cleanup().
        emitSpeechIdle(busOwnerRef.current);
        setState({ status: 'suppressed', errorReason: 'audio-context-suspended', cached: payload.cached, timings: playTimings });
        return;
      }

      logDecision(context, 'scheduled', 'speak_playing', {
        audioContextInitialState,
        audioContextFinalState: ctx.state,
        resumeAttempted,
        resumeFailed,
      });
      clearClientTimeout();
      const totalMs = payload.durationMs > 0 ? payload.durationMs : buffer.duration * 1000;
      playbackRef.current = beginClipPlayback({ clipId: clip.clipId, totalMs, trigger: 'click' });
      setState({ status: 'playing', cached: payload.cached, timings: playTimings });
      // The clip is audibly playing: let observers follow its loudness and show its text.
      emitSpeechPlaying(busOwnerRef.current, ctx, source);
      // With Talk on, the hands-free conversation now counts this clip as Lucy talking.
      releaseFloorRef.current = clipStarted({
        setVolume: (gain) => rampClipVolume(volume, ctx, gain),
        stop: (reason) => {
          if (sourceRef.current !== source) return;
          cleanup(reason);
          setState({ status: 'idle', cached: payload.cached, timings: playTimings });
        },
      });
    })();
  }, [agentId, anomalyType, ttsAvailable, endpoint, state.status, stop, fetcher, cleanup, clearClientTimeout]);

  return { state, speak, stop };
}
