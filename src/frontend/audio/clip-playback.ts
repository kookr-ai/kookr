/**
 * Playback bookkeeping for Lucy's spoken clips, shared by the two ways a clip
 * can be played:
 *
 * - live: the speaker button on a task fetches a summary and plays it
 *   (`hooks/useSpeakAgent.ts`);
 * - replay: the avatar panel's Replay buttons play a clip remembered in
 *   `last-clip.ts` again (`replayClip` / `replayLastClip` below);
 * - ask: Lucy reads out a question a task just asked (`ask-announcement.ts`),
 *   through the same remembered-clip path, with no click behind it.
 *
 * All of them announce themselves on the speech bus, so the avatar lip-syncs and
 * shows the "speaking" state identically. All of them also go through
 * `beginClipPlayback`, which owns two things in one place: the rule for when a
 * clip counts as heard, and the `lucy_clip_started` / `lucy_clip_ended`
 * telemetry events.
 */
import { track } from '../telemetry.js';
import { getAvatarPanelPrefs, getAvatarRoom } from '../store/avatar-panel-prefs.js';
import { getSoundPreferenceState } from './sound-preference.js';
import { emitSpeechIdle, emitSpeechPlaying } from './speech-bus.js';
import { getClip, getLastClip, markClipHeard } from './last-clip.js';
import { clipStarted, rampClipVolume } from './playing-clips.js';

/** `ask`: played unprompted, because a task asked the operator a question. */
export type ClipTrigger = 'click' | 'replay' | 'ask';
/** `barge_in`: the operator started talking over it with Talk on (issue #3672). */
export type ClipEndedBy = 'finished' | 'user_stop' | 'superseded' | 'barge_in';
export type ClipUnheardReason = 'muted' | 'dnd' | 'audio_suspended' | 'error';

/**
 * Longest wait for the browser to let an audio context start. A page nobody has clicked in yet
 * may never be allowed to (autoplay policy), and in that case `resume()` neither resolves nor
 * rejects; waiting for it forever would leave replay stuck on "busy" for every later press.
 */
export const AUDIO_UNLOCK_TIMEOUT_MS = 1500;

/** A clip counts as heard when at least this share of it played while the tab was visible. */
export const HEARD_FRACTION = 0.8;

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function tabVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState === 'visible';
}

function panelState(): 'open' | 'minimized' | 'off' {
  const prefs = getAvatarPanelPrefs();
  if (!prefs.enabled) return 'off';
  // In her room she is open whatever the shared "minimised" choice says, as the dock shows her (AvatarDock.tsx).
  return prefs.minimized && !getAvatarRoom() ? 'minimized' : 'open';
}

/** Report that a clip arrived but the operator did not get to hear it. */
export function reportClipUnheard(clipId: string, reason: ClipUnheardReason): void {
  track({ type: 'lucy_clip_unheard', clipId, reason });
}

export interface ClipPlayback {
  /** Close the playback. Safe to call more than once; only the first call counts. */
  end(endedBy: ClipEndedBy): void;
}

/**
 * Call when a clip's audio has actually started. Emits `lucy_clip_started`,
 * watches how long the tab stays visible while the clip plays, and on `end()`
 * emits `lucy_clip_ended` and marks the clip heard when at least
 * {@link HEARD_FRACTION} of it played with the tab visible. Whether it finished
 * or was stopped does not matter: what counts is how much the operator could
 * have listened to.
 *
 * `totalMs` is the clip length; pass 0 when unknown, in which case only a clip
 * that finished (with some visible time) counts as heard.
 */
export function beginClipPlayback(opts: { clipId: string; totalMs: number; trigger: ClipTrigger }): ClipPlayback {
  const { clipId, trigger } = opts;
  const totalMs = Number.isFinite(opts.totalMs) && opts.totalMs > 0 ? Math.round(opts.totalMs) : 0;
  const startedAt = nowMs();
  let visibleSince: number | null = tabVisible() ? startedAt : null;
  let visibleMs = 0;
  let ended = false;

  const onVisibility = (): void => {
    const at = nowMs();
    if (tabVisible()) {
      if (visibleSince === null) visibleSince = at;
    } else if (visibleSince !== null) {
      visibleMs += at - visibleSince;
      visibleSince = null;
    }
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);

  track({ type: 'lucy_clip_started', clipId, trigger, panelState: panelState(), tabVisible: tabVisible() });

  return {
    end(endedBy) {
      if (ended) return;
      ended = true;
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
      const at = nowMs();
      if (visibleSince !== null) visibleMs += at - visibleSince;
      const wallMs = Math.max(0, at - startedAt);
      const playedMs = Math.round(totalMs > 0 ? Math.min(wallMs, totalMs) : wallMs);
      track({ type: 'lucy_clip_ended', clipId, endedBy, playedMs, totalMs: totalMs > 0 ? totalMs : playedMs });
      const heard = totalMs > 0
        ? visibleMs >= totalMs * HEARD_FRACTION
        : endedBy === 'finished' && visibleMs > 0;
      if (heard) markClipHeard(clipId);
    },
  };
}

// --- replay ---

export type ReplayResult =
  /** Playing now. */
  | 'started'
  | 'no-clip'
  /** Sound is switched off in Settings; replay respects that. */
  | 'muted'
  /** A replay is already starting or playing. */
  | 'busy'
  /** The browser has no audio, or the audio failed to decode/start. */
  | 'error'
  /** A live clip (or closing the panel) cancelled the replay while it was still preparing. */
  | 'cancelled'
  /** The browser refused to start audio (autoplay policy / suspended context). */
  | 'blocked';

interface ActiveReplay {
  clipId: string;
  ctx: AudioContext;
  source: AudioBufferSourceNode;
  playback: ClipPlayback;
  /** Takes the replay off the list of playing clips (see playing-clips.ts). */
  releaseFloor: () => void;
}

/** Identifies replay on the speech bus, so only replay can announce its own end (see speech-bus.ts). */
const replayOwner = { name: 'replay' };
let active: ActiveReplay | null = null;
/** Set while a replay is decoding its audio, before it is `active`. */
let starting = false;
/** Bumped by `stopReplay` while a replay is starting, so that replay knows it was cancelled. */
let startGeneration = 0;

function isReplaying(): boolean {
  return active !== null || starting;
}

/**
 * A replay that fails or is refused only counts as an unheard clip when the
 * clip really is still unheard; replaying a clip that was already heard must
 * not inflate the unheard rate.
 */
function reportReplayUnheard(clipId: string, reason: ClipUnheardReason): void {
  const current = getClip(clipId);
  if (current && !current.heard) reportClipUnheard(clipId, reason);
}

/** Best-effort close that ignores already-closed contexts and rejected close() promises. */
export function closeAudioContextQuietly(ctx: AudioContext | null | undefined): void {
  if (!ctx || ctx.state === 'closed') return;
  void ctx.close().catch(() => {});
}

function release(replay: ActiveReplay): void {
  try { replay.source.stop(); } catch {}
  try { replay.source.disconnect(); } catch {}
  closeAudioContextQuietly(replay.ctx);
}

function finishReplay(replay: ActiveReplay, endedBy: ClipEndedBy): void {
  if (active !== replay) return;
  active = null;
  replay.releaseFloor();
  replay.playback.end(endedBy);
  release(replay);
  emitSpeechIdle(replayOwner);
}

/**
 * Cut a replay short, e.g. because a live clip is about to start or the panel went away.
 * A replay that is still preparing is cancelled too (it resolves as 'cancelled' and never plays).
 * No-op when idle.
 */
export function stopReplay(endedBy: 'user_stop' | 'superseded'): void {
  if (starting) startGeneration += 1;
  if (active) finishReplay(active, endedBy);
}

/** The remembered clip that is playing right now through this path, or null. */
export function replayingClipId(): string | null {
  return active?.clipId ?? null;
}

/** Play the newest remembered clip again; see {@link replayClip}. */
export async function replayLastClip(): Promise<ReplayResult> {
  const clip = getLastClip();
  if (!clip) return 'no-clip';
  return replayClip(clip.clipId);
}

/**
 * Play a remembered clip again (any of the clips still in the history).
 * Normally called from a user gesture (a click):
 * the audio context is created and resumed right away so the browser lets it
 * play even if the original clip was blocked for lack of one. With `trigger`
 * `'ask'` there is no click; a browser that refuses to start audio then gives
 * 'blocked' and the clip stays in the list as unheard, ready for a real Replay.
 *
 * Respects an explicit "sound off" in Settings, like the speaker buttons do. It
 * deliberately does not look at Do Not Disturb: that silences unprompted alerts,
 * and a replay is the operator asking to hear something right now. The unprompted
 * caller (`ask-announcement.ts`) checks Do Not Disturb itself before calling this.
 */
export async function replayClip(clipId: string, trigger: Extract<ClipTrigger, 'replay' | 'ask'> = 'replay'): Promise<ReplayResult> {
  const clip = getClip(clipId);
  if (!clip) return 'no-clip';
  if (!getSoundPreferenceState().enabled) return 'muted';
  if (isReplaying()) return 'busy';
  if (typeof AudioContext === 'undefined') {
    reportReplayUnheard(clip.clipId, 'error');
    return 'error';
  }

  starting = true;
  const generation = startGeneration;
  let ctx: AudioContext | null = null;
  try {
    ctx = new AudioContext();
    // Started inside the click so it counts as user activation; awaited after decoding.
    const unlock = ctx.state === 'suspended' && typeof ctx.resume === 'function' ? ctx.resume() : Promise.resolve();
    // decodeAudioData takes ownership of the bytes it is given, so hand it a copy and keep ours for the next replay.
    const buffer = await ctx.decodeAudioData(clip.audio.slice(0));
    // Bounded: if the browser never unlocks, carry on; the context is then still suspended and the
    // check after `start()` below reports 'blocked'.
    let unlockTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      unlock,
      new Promise<void>((resolve) => { unlockTimer = setTimeout(resolve, AUDIO_UNLOCK_TIMEOUT_MS); }),
    ]).finally(() => clearTimeout(unlockTimer));
    // A live clip started, or the panel closed, while this was preparing: do not play over it.
    if (generation !== startGeneration) {
      closeAudioContextQuietly(ctx);
      return 'cancelled';
    }

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    // Through a volume control, so the hands-free conversation can turn the replay down while it checks a sound.
    const volume = ctx.createGain();
    volume.connect(ctx.destination);
    source.connect(volume);
    const durationMs = clip.durationMs > 0 ? clip.durationMs : buffer.duration * 1000;
    const replay: ActiveReplay = {
      clipId: clip.clipId,
      ctx,
      source,
      playback: { end() {} },
      releaseFloor: () => undefined,
    };
    source.onended = () => finishReplay(replay, 'finished');
    source.start();

    if (ctx.state !== 'running') {
      release(replay);
      reportReplayUnheard(clip.clipId, 'audio_suspended');
      return 'blocked';
    }

    replay.playback = beginClipPlayback({ clipId: clip.clipId, totalMs: durationMs, trigger });
    active = replay;
    emitSpeechPlaying(replayOwner, ctx, source);
    // After the bus announcement, so a hands-free answer this stops cannot flash the bus to idle in between.
    const playContext = ctx;
    replay.releaseFloor = clipStarted({
      setVolume: (gain) => rampClipVolume(volume, playContext, gain),
      stop: (reason) => finishReplay(replay, reason),
    });
    return 'started';
  } catch {
    closeAudioContextQuietly(ctx);
    // Cancelled by a newer clip or by closing the panel: that is not a failure to report.
    if (generation !== startGeneration) return 'cancelled';
    reportReplayUnheard(clip.clipId, 'error');
    return 'error';
  } finally {
    starting = false;
  }
}

export function __resetClipPlaybackForTests(): void {
  active = null;
  starting = false;
  startGeneration = 0;
}
