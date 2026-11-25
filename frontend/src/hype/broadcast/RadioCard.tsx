/** Broadcast-style team radio card: SURNAME RADIO with the car number in team colour, a waveform strip that fills as
 * the clip plays, and the exchange as quoted lines: driver lines in team colour, race engineer lines in white.
 * Driven only by the displayed race clock (pause / seek / speed safe). Stream safe shows no words, only the notice. */
import type {CSSProperties} from 'react';
import type {RadioEvent, RadioSegment} from './Broadcast3D';

const surname = (name: string) => (name.trim().split(/\s+/).pop() || name).toUpperCase();

/** Team colours that are too dark to read as text on the card are lifted towards white. */
function readable(hex: string) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return '#e6e9ec';
  const n = parseInt(m[1], 16), c = [n >> 16, (n >> 8) & 255, n & 255];
  const lum = (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;
  if (lum >= 0.2) return '#' + m[1];                 // reds, oranges, teals stay as they are
  const k = Math.min(0.6, (0.2 - lum) / 0.2 * 0.5 + 0.1);   // navy / black teams are lifted just enough to read
  return '#' + c.map(v => Math.round(v + (255 - v) * k).toString(16).padStart(2, '0')).join('');
}

export default function RadioCard({ev, clock, real, playing, color, name}: {ev: RadioEvent; clock: number | null; real: boolean;
  playing: boolean; color: string; name: string}) {
  const dur = ev.duration || 0;
  const el = clock == null ? 0 : Math.max(0, clock - ev.t);
  const prog = dur > 0 ? Math.min(1, el / dur) : 0;
  const segs: RadioSegment[] = ev.segments?.length ? ev.segments
    : ev.transcript ? [{start: 0, end: dur || 4, text: ev.transcript, speaker: 'driver'}] : [];
  // lines appear as they are said; once the clip is over (or its length is unknown) the whole exchange is shown
  const shown = dur > 0 && el < dur ? segs.filter(s => s.start <= el + 0.15) : segs;
  const last = shown.slice(-3);
  const bars = ev.waveform?.length ? ev.waveform : null;
  const team = readable(color);
  return <div className={'rhx-bradio' + (playing ? ' is-on' : '')} role="status" aria-live="polite"
    style={{'--team': color, '--team-text': team} as CSSProperties}>
    <header>
      <i className="stripe"/>
      <b className="nm">{surname(name)}</b><span className="rd">RADIO</span>
      {ev.num && <b className="no">{ev.num}</b>}
    </header>
    {bars && <div className="wave" aria-hidden="true">{bars.map((v, k) =>
      <i key={k} className={(k + 0.5) / bars.length <= prog ? 'done' : ''} style={{height: `${Math.max(8, v * 100)}%`}}/>)}</div>}
    {real && last.length
      ? <ul className="q">{last.map((s, k) => <li key={k + s.start} className={s.speaker === 'engineer' ? 'eng' : 'drv'}
          title={s.speaker === 'engineer' ? 'Race engineer (estimated)' : 'Driver (estimated)'}>“{s.text.replace(/^["“]|["”]$/g, '')}”</li>)}</ul>
      : <p className="q-safe">{real && ev.analysed === false ? 'Transcribing…' : 'On the radio to the team'}</p>}
  </div>;
}
