/** One owner for team-radio audio across the page: the Live commentary panel and the 3D broadcast's radio card both
 * go through here, so a clip plays at most once and never twice at the same time.
 *
 * Radio has priority over the AI commentator's voice: when a clip starts, a voice line that is playing is paused and
 * resumes after the clip; a new voice line waits until the radio has finished (`whenRadioIdle`). */
let current: HTMLAudioElement | null = null;
let currentKey = '';
const played = new Map<string, number>();
let voice: HTMLAudioElement | null = null;
let voicePausedByRadio = false;
let speechPausedByRadio = false;
const idleWaiters: (() => void)[] = [];

const keyOf = (url: string) => { try { return decodeURIComponent(new URL(url, location.href).pathname.split('/').pop() || url); } catch { return url; } };

/** True (and marks it) if this clip has not been played in the last 10 minutes; false if someone already played it. */
export function claimRadio(url: string) {
  const k = keyOf(url), now = Date.now();
  for (const [x, t] of played) if (now - t > 600e3) played.delete(x);
  if (played.has(k)) return false;
  played.set(k, now);
  return true;
}

/** The commentator registers the element it is speaking with (null when it stops). */
export function registerVoice(a: HTMLAudioElement | null) { voice = a; if (!a) voicePausedByRadio = false; }

function radioEnded(a: HTMLAudioElement) {
  if (current !== a) return;
  current = null; currentKey = '';
  if (voicePausedByRadio && voice) { voice.play().catch(() => {}); }
  voicePausedByRadio = false;
  if (speechPausedByRadio && typeof speechSynthesis !== 'undefined') speechSynthesis.resume();
  speechPausedByRadio = false;
  while (idleWaiters.length) idleWaiters.shift()!();
}

/** Plays a clip (stopping any other radio, pausing the commentator). Resolves when it ends or fails. */
export function playRadio(url: string): Promise<void> {
  stopRadio();
  if (voice && !voice.paused) { voice.pause(); voicePausedByRadio = true; }
  if (typeof speechSynthesis !== 'undefined' && speechSynthesis.speaking && !speechSynthesis.paused) { speechSynthesis.pause(); speechPausedByRadio = true; }
  const a = new Audio(url);
  current = a; currentKey = keyOf(url);
  return new Promise(res => {
    const done = () => { radioEnded(a); res(); };
    a.onended = done; a.onerror = done;
    a.play().catch(done);
  });
}
export function stopRadio() { const a = current; if (a) { try { a.pause(); } catch { /* already stopped */ } radioEnded(a); } }
export function pauseRadio(on: boolean) { if (current) { if (on) current.pause(); else current.play().catch(() => {}); } }
export function radioPlaying(url?: string) { return !!current && (!url || keyOf(url) === currentKey); }
export function radioTime() { return current ? current.currentTime : null; }
export function radioDuration() { return current && Number.isFinite(current.duration) ? current.duration : null; }
/** Resolves at once when no radio is playing, else when the clip ends (the commentator waits for it). */
export function whenRadioIdle(): Promise<void> { return current ? new Promise(r => idleWaiters.push(r)) : Promise.resolve(); }
