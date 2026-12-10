import { useState, useRef, useEffect, useMemo, useCallback, Fragment } from 'react';
import { AudioLines, ChevronDown, Play, Pause, Scissors, RotateCcw, Crosshair, Undo2, Hourglass, MapPin, Pencil, X, ZoomIn, ZoomOut, MessageSquareText } from 'lucide-react';
import { decodeAudioFile, encodeAudio, waveformPeaks, formatClock, playbackUrl } from '../utils/audio';
import type { AudioFormat } from '../utils/audio';
import { recordingStartOf } from '../utils/recordingStore';
import { soundActivity } from '../utils/audioSync';
import { findSilences } from '../utils/silence';
import type { AudioInfo, SessionOffset } from '../utils/audioSync';

/** A note a rater pinned to a moment in the recording. */
export interface AudioMarker {
  id: string;
  /** Seconds into the recording. */
  at: number;
  text: string;
}

/** A line of the conversation, shown beside the wave. */
export interface AudioLine {
  id: string;
  role: string;
  user: boolean;
  text: string;
  /** Where it starts in the recording, in seconds, or null when it is not in it. */
  at: number | null;
  /** The turn it belongs to, labelled where each turn begins. Left out to hide turns. */
  turn?: number;
}

interface AudioToolProps {
  /** Recording attached on the upload page, loaded automatically when present. */
  initialFile?: File | null;
  format: AudioFormat;
  onFormatChange: (format: AudioFormat) => void;
  /** Hands up an encoder for the current file and trim, or null when no file is loaded. */
  onEncoderChange: (encode: ((onProgress?: (f: number) => void) => Promise<Blob>) | null) => void;
  /** A moment, in seconds, to put the play cursor on: a timestamp clicked on the
   *  timeline. The nonce lets the same moment be asked for twice in a row. */
  seekTo?: { seconds: number; nonce: number } | null;
  /** The loaded recording's length and start time, or null when nothing is loaded. */
  onAudioInfo?: (info: AudioInfo | null) => void;
  /** Where the session sits in the recording, to say how timestamps were lined up. */
  sessionOffset?: SessionOffset | null;
  /** Lines know when they start being said, so their timestamps jump there. */
  linesStartJumps?: boolean;
  /** No session yet: list the recording's silences, since there are no turns to show them on. */
  listSilences?: boolean;
  /** Told whenever the markers change, so the timeline can show them too. */
  onMarkersChange?: (markers: AudioMarker[]) => void;
  /** The last timestamp clicked on the timeline, which the rater can line up by hand. */
  lineUpLabel?: string | null;
  /** That timestamp really happens at this many seconds into the recording. */
  onLineUp?: (seconds: number) => void;
  onUndoLineUp?: () => void;
  /** The conversation, to read along with the recording. */
  lines?: AudioLine[];
  /** The lines are pasted text with no times: shown to read, not to follow the audio. */
  linesUntimed?: boolean;
  onLineJump?: (id: string) => void;
}

const BUCKETS = 700;
const ZOOMS = [1, 2, 4, 8];
const PAUSE_KEY = 'ai-json-organizer:pause-stays';
type Drag = 'start' | 'end' | 'cursor' | null;

/** mm:ss.s — precise enough to trim on, still readable. */
function preciseClock(seconds: number): string {
  const s = Math.max(0, seconds);
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
}

export function AudioTool({ initialFile, format, onFormatChange, onEncoderChange, seekTo, onAudioInfo, sessionOffset, linesStartJumps, listSilences, onMarkersChange, lineUpLabel, onLineUp, onUndoLineUp, lines, linesUntimed, onLineJump }: AudioToolProps) {
  const [open, setOpen] = useState(!!initialFile);
  const [buffer, setBuffer] = useState<AudioBuffer | null>(null);
  const [sourceName, setSourceName] = useState('');
  const [markers, setMarkers] = useState<AudioMarker[]>([]);
  const [draft, setDraft] = useState<{ id?: string; at: number; text: string } | null>(null);
  // The marker last clicked on the wave, picked out in the list below.
  const [picked, setPicked] = useState<string | null>(null);
  const markerListRef = useRef<HTMLUListElement>(null);
  // Markers are kept per recording in this browser, so a reload does not lose them.
  const markerKeyRef = useRef<string | null>(null);
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(0);
  const [cursor, setCursor] = useState(0);
  const [rate, setRate] = useState(1);
  const [zoom, setZoom] = useState(1);
  // Pause can leave the cursor where it stopped, or put it back where play began.
  const [pauseStays, setPauseStays] = useState(() => {
    try {
      return localStorage.getItem(PAUSE_KEY) !== '0';
    } catch {
      return true;
    }
  });
  const [status, setStatus] = useState<'idle' | 'decoding'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [playhead, setPlayhead] = useState<number | null>(null);
  /** When the loaded recording started, in ms since the epoch. */
  const [startedAt, setStartedAt] = useState<number | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const lineListRef = useRef<HTMLOListElement>(null);
  const shownZoomRef = useRef(1);
  const zoomAnchorRef = useRef<{ time: number; x: number } | null>(null);
  /** Plays through the page's own audio player, which keeps the pitch when sped up. */
  const playerRef = useRef<HTMLAudioElement | null>(null);
  const [playable, setPlayable] = useState<string | null>(null);
  const rafRef = useRef<number | null>(null);
  const dragRef = useRef<Drag>(null);
  const rateRef = useRef(1);
  /** The last seek request already acted on, so a new file never replays an old one. */
  const handledSeekRef = useRef<number | null>(null);
  const [revealed, setRevealed] = useState(0);

  const peaks = useMemo(() => (buffer ? waveformPeaks(buffer, BUCKETS * zoom) : []), [buffer, zoom]);
  const duration = buffer?.duration ?? 0;
  const trimmed = Math.max(0, end - start);
  const pct = (t: number) => (duration ? (t / duration) * 100 : 0);

  const stopPlayback = useCallback(() => {
    playerRef.current?.pause();
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    setPlaying(false);
    setPlayhead(null);
  }, []);

  useEffect(() => stopPlayback, [stopPlayback]);

  // A copy of each recording the player can speed up without changing its pitch.
  useEffect(() => {
    if (!buffer) return;
    let url: string | null = null;
    let cancelled = false;
    void playbackUrl(buffer).then(made => {
      if (cancelled) URL.revokeObjectURL(made);
      else {
        url = made;
        setPlayable(made);
      }
    });
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [buffer]);

  useEffect(() => {
    if (!playable) return;
    const player = playerRef.current ?? new Audio();
    playerRef.current = player;
    // Faster without sounding higher: on by default, but said outright for older browsers.
    const keep = player as HTMLAudioElement & { webkitPreservesPitch?: boolean; mozPreservesPitch?: boolean };
    keep.preservesPitch = true;
    keep.webkitPreservesPitch = true;
    keep.mozPreservesPitch = true;
    player.preload = 'auto';
    player.src = playable;
    player.onended = () => stopPlayback();
  }, [playable, stopPlayback]);

  const loadFile = useCallback(async (file: File) => {
    stopPlayback();
    setError(null);
    setStatus('decoding');
    try {
      const decoded = await decodeAudioFile(file);
      setBuffer(decoded);
      // A file's modified time is when recording stopped (the in-app recorder
      // creates it at Stop, and OBS last writes it at Stop), so the start is that
      // minus the length. A recovered take carries its real start instead.
      setStartedAt(recordingStartOf(file) ?? file.lastModified - decoded.duration * 1000);
      setSourceName(file.name);
      markerKeyRef.current = `ai-json-organizer:markers:${file.name}:${file.size}`;
      let saved: AudioMarker[] = [];
      try {
        saved = JSON.parse(localStorage.getItem(markerKeyRef.current) ?? '[]');
      } catch {
        // Unreadable or blocked storage: start with none.
      }
      setMarkers(Array.isArray(saved) ? saved : []);
      setDraft(null);
      setStart(0);
      setEnd(decoded.duration);
      setCursor(0);
    } catch {
      setError('Could not read audio from that file. Try an .mp4, .mov, .m4a, .mp3 or .wav.');
      setBuffer(null);
    } finally {
      setStatus('idle');
    }
  }, [stopPlayback]);

  // A recording attached on the upload page lands here ready to trim.
  useEffect(() => {
    if (initialFile) loadFile(initialFile);
  }, [initialFile, loadFile]);

  // Where the recording has sound, so the session's speech can be found in it.
  const activity = useMemo(
    () => (buffer
      ? soundActivity(Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i)), buffer.sampleRate)
      : null),
    [buffer],
  );

  useEffect(() => {
    onAudioInfo?.(buffer && activity && startedAt !== null ? { duration: buffer.duration, startedAt, activity } : null);
  }, [buffer, activity, startedAt, onAudioInfo]);

  const silences = useMemo(() => (listSilences && activity ? findSilences(activity) : []), [listSilences, activity]);
  const longest = silences.reduce<{ from: number; to: number } | null>(
    (best, s) => (!best || s.to - s.from > best.to - best.from ? s : best),
    null,
  );
  /** Puts the cursor a second before a silence, so the end of what came before is heard too. */
  const hearSilence = (from: number) => {
    stopPlayback();
    setCursor(Math.max(0, from - 1));
    trackRef.current?.focus({ preventScroll: true });
  };

  useEffect(() => {
    onMarkersChange?.(markers);
    if (!markerKeyRef.current) return;
    try {
      if (markers.length) localStorage.setItem(markerKeyRef.current, JSON.stringify(markers));
      else localStorage.removeItem(markerKeyRef.current);
    } catch {
      // Storage refused: the markers still work until the page is closed.
    }
  }, [markers, onMarkersChange]);

  const goTo = (at: number) => {
    stopPlayback();
    setCursor(at);
    trackRef.current?.focus({ preventScroll: true });
  };
  const saveDraft = () => {
    if (!draft) return;
    const text = draft.text.trim();
    if (text) {
      setMarkers(list =>
        (draft.id
          ? list.map(m => (m.id === draft.id ? { ...m, text } : m))
          : [...list, { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, at: draft.at, text }]
        ).sort((a, b) => a.at - b.at),
      );
    }
    setDraft(null);
    trackRef.current?.focus({ preventScroll: true });
  };

  // A timestamp clicked on the timeline moves the cursor exactly as a click on
  // the wave does: playback stops, the cursor moves, the trim edges stay put.
  useEffect(() => {
    if (!seekTo || !buffer || handledSeekRef.current === seekTo.nonce) return;
    handledSeekRef.current = seekTo.nonce;
    stopPlayback();
    setCursor(Math.min(Math.max(seekTo.seconds, 0), buffer.duration));
    setOpen(true);
    setRevealed(seekTo.nonce);
  }, [seekTo, buffer, stopPlayback]);

  // Then the page goes to the wave, opened if it was collapsed, with focus on
  // it so Space plays from the new spot straight away.
  useEffect(() => {
    const track = trackRef.current;
    if (!revealed || !track) return;
    track.scrollIntoView({ block: 'center' });
    track.focus({ preventScroll: true });
  }, [revealed]);

  const playFrom = useCallback((from: number) => {
    const player = playerRef.current;
    if (!buffer || !player || !playable) return;
    if (rafRef.current) cancelAnimationFrame(rafRef.current);

    const begin = Math.min(Math.max(from, 0), Math.max(0, end - 0.05));
    player.playbackRate = rateRef.current;
    player.currentTime = begin;
    void player.play().catch(() => stopPlayback());
    setPlaying(true);
    setPlayhead(begin);

    // Follows the player, and stops it at the end edge of the selection.
    const tick = () => {
      const now = player.currentTime;
      if (now >= end) {
        stopPlayback();
        return;
      }
      setPlayhead(now);
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }, [buffer, playable, end, stopPlayback]);

  /** Plays from the cursor to the end edge, restarting at the start when spent. */
  const playSelection = () => {
    if (playing) {
      const at = playerRef.current?.currentTime;
      stopPlayback();
      if (pauseStays && at !== undefined) setCursor(Math.min(at, end));
      return;
    }
    playFrom(cursor >= end - 0.05 ? start : cursor);
  };

  /** Changes speed, even mid-play, keeping the voices at their own pitch. */
  const changeRate = (next: number) => {
    if (playerRef.current) playerRef.current.playbackRate = next;
    rateRef.current = next;
    setRate(next);
  };

  const changePauseStays = (stays: boolean) => {
    setPauseStays(stays);
    try {
      localStorage.setItem(PAUSE_KEY, stays ? '1' : '0');
    } catch {
      // Storage refused: the choice still holds until the page is closed.
    }
  };

  // Zoomed in, the wave scrolls to keep the cursor in view: centred after a
  // zoom or a jump, a page at a time while playing.
  const position = playhead ?? cursor;
  useEffect(() => {
    const box = scrollRef.current;
    const track = trackRef.current;
    if (!box || !track || !duration) return;
    const x = (position / duration) * track.clientWidth;
    const view = box.clientWidth;
    if (shownZoomRef.current !== zoom) {
      shownZoomRef.current = zoom;
      // Zoomed with the wheel, the moment under the pointer stays under it.
      const anchor = zoomAnchorRef.current;
      zoomAnchorRef.current = null;
      const pad = parseFloat(getComputedStyle(box).paddingLeft) || 0;
      box.scrollLeft = anchor ? (anchor.time / duration) * track.clientWidth + pad - anchor.x : x - view / 2;
    } else if (zoom > 1 && !dragRef.current && (x < box.scrollLeft + 24 || x > box.scrollLeft + view - 24)) {
      box.scrollLeft = playing ? x - view * 0.1 : x - view / 2;
    }
  }, [position, zoom, duration, playing]);

  // Ctrl or ⌘ with the wheel zooms the wave, as does a pinch on a trackpad.
  const hasWave = !!buffer && open;
  useEffect(() => {
    const box = scrollRef.current;
    const track = trackRef.current;
    if (!hasWave || !box || !track) return;
    let pulled = 0;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      pulled += e.deltaY;
      if (Math.abs(pulled) < 40) return;
      const step = pulled < 0 ? 1 : -1;
      pulled = 0;
      const rect = track.getBoundingClientRect();
      const time = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)) * duration;
      setZoom(z => {
        const next = ZOOMS[Math.min(ZOOMS.length - 1, Math.max(0, ZOOMS.indexOf(z) + step))];
        if (next !== z) zoomAnchorRef.current = { time, x: e.clientX - box.getBoundingClientRect().left };
        return next;
      });
    };
    // Not passive, so the page itself does not zoom.
    box.addEventListener('wheel', onWheel, { passive: false });
    return () => box.removeEventListener('wheel', onWheel);
  }, [hasWave, duration]);

  // The line being said at the cursor: the last one begun by then.
  const activeLine = useMemo(() => {
    let found: string | null = null;
    lines?.forEach(line => {
      if (line.at !== null && line.at <= position + 0.05) found = line.id;
    });
    return found;
  }, [lines, position]);
  // Keeps it in view inside its own list, without moving the page.
  useEffect(() => {
    const list = lineListRef.current;
    const item = activeLine !== null ? list?.querySelector<HTMLElement>(`[data-line="${activeLine}"]`) : null;
    if (!list || !item) return;
    const top = item.offsetTop - list.offsetTop;
    if (top < list.scrollTop || top + item.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = top - list.clientHeight / 3;
    }
  }, [activeLine]);

  const resetTrim = () => {
    setStart(0);
    setEnd(duration);
    setCursor(0);
    stopPlayback();
  };

  // The last clicked timestamp really happens here: the playhead while playing, else the cursor.
  const lineUpHere = () => {
    const at = playhead ?? cursor;
    stopPlayback();
    setCursor(at);
    onLineUp?.(at);
  };

  const onKeys = (e: React.KeyboardEvent) => {
    if (e.key === ' ' || e.key === 'Spacebar') {
      e.preventDefault();
      playSelection();
    }
  };

  // Space plays and pauses from anywhere on the page, not only on the wave,
  // unless the rater is typing or on a control that Space already works.
  const playSelectionRef = useRef(playSelection);
  useEffect(() => {
    playSelectionRef.current = playSelection;
  });
  const loaded = !!buffer;
  useEffect(() => {
    if (!loaded) return;
    const onSpace = (e: KeyboardEvent) => {
      if (e.key !== ' ' || e.defaultPrevented || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      const on = e.target as HTMLElement | null;
      if (on?.closest('input, textarea, select, button, a, summary, [contenteditable=""], [contenteditable="true"], [role="button"]')) return;
      e.preventDefault();
      playSelectionRef.current();
    };
    window.addEventListener('keydown', onSpace);
    return () => window.removeEventListener('keydown', onSpace);
  }, [loaded]);

  // Publish an encoder that always reflects the current file, trim and format,
  // so downloading can never hand back a stale clip.
  useEffect(() => {
    if (!buffer) return onEncoderChange(null);
    onEncoderChange((onProgress) => encodeAudio(format, buffer, start, end, onProgress));
  }, [buffer, start, end, format, onEncoderChange]);

  // ---- Dragging: each control owns its own pointer, so nothing is ambiguous ----
  const timeAt = (clientX: number) => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || !duration) return 0;
    return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) * duration;
  };

  /** Capture can throw if the pointer is already gone; never let that kill the drag. */
  const capture = (pointerId: number) => {
    try {
      trackRef.current?.setPointerCapture(pointerId);
    } catch {
      // Dragging still works through the track's own handlers.
    }
  };

  const beginDrag = (kind: Drag) => (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragRef.current = kind;
    // Capture on the track, which owns the move/up handlers.
    capture(e.pointerId);
  };

  const onTrackMove = (e: React.PointerEvent) => {
    if (!dragRef.current || !buffer) return;
    const t = timeAt(e.clientX);
    if (dragRef.current === 'start') setStart(Math.min(t, end - 0.2));
    else if (dragRef.current === 'end') setEnd(Math.max(t, start + 0.2));
    else setCursor(t);
  };

  const endDrag = () => {
    dragRef.current = null;
  };

  /** Clicking or dragging the wave moves the play cursor and nothing else. The
   *  two edges only move when their own handles are dragged. */
  const seekCursor = (e: React.PointerEvent) => {
    // A right-click adds a marker instead.
    if (!buffer || e.button !== 0) return;
    setCursor(timeAt(e.clientX));
    if (playing) stopPlayback();
    dragRef.current = 'cursor';
    capture(e.pointerId);
  };

  const nudge = (which: 'start' | 'end', delta: number) => {
    if (which === 'start') setStart(s => Math.max(0, Math.min(s + delta, end - 0.2)));
    else setEnd(en => Math.min(duration, Math.max(en + delta, start + 0.2)));
  };

  // ---- Waveform (bars only; overlays are real elements) ----
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !buffer) return;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    // Zoomed in, the wave is wide: stay under the widest canvas a browser will paint.
    const scale = Math.min(dpr, 16000 / Math.max(1, w));
    canvas.width = w * scale;
    canvas.height = h * dpr;
    const g = canvas.getContext('2d');
    if (!g) return;
    g.setTransform(scale, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);

    // Painted, not styled, so the colours have to be read off the theme. They
    // are derived with relative colour syntax, which a custom property holds as
    // unevaluated text, so each one is resolved through a probe element first.
    const resolve = (token: string) => {
      const probe = document.createElement('span');
      probe.style.color = `var(${token})`;
      canvas.parentElement?.appendChild(probe);
      const value = getComputedStyle(probe).color;
      probe.remove();
      return value;
    };
    const waveColours = { lit: resolve('--wave-lit'), dim: resolve('--wave-dim') };

    const x0 = (start / buffer.duration) * w;
    const x1 = (end / buffer.duration) * w;
    const barW = w / peaks.length;
    peaks.forEach((peak, i) => {
      const x = i * barW;
      const inRange = x >= x0 && x <= x1;
      const barH = Math.max(1, peak * (h - 12));
      g.fillStyle = inRange ? waveColours.lit : waveColours.dim;
      g.fillRect(x, (h - barH) / 2, Math.max(0.8, barW - 0.4), barH);
    });
    // `open` matters: the canvas is unmounted while collapsed, so re-expanding needs a redraw.
  }, [peaks, buffer, start, end, open, zoom]);

  const hasLines = !!lines && lines.length > 0;

  return (
    <div className={`audio-panel glass ${open ? '' : 'collapsed'}`}>
      <button className="reference-header" onClick={() => setOpen(o => !o)}>
        <AudioLines className="reference-icon" />
        <div className="reference-title-group">
          <h3 className="panel-title">Audio</h3>
          <span className="reference-subtitle">
            {buffer
              ? `${sourceName}, ${formatClock(trimmed)} selected`
              : 'Trim the recording and save it as .m4a or .mp3'}
          </span>
        </div>
        <ChevronDown className={`reference-chevron ${open ? 'open' : ''}`} />
      </button>

      {open && (
        <div className="reference-body animate-fade-in">
          <div className="audio-actions">
            <button className="btn-secondary" onClick={() => inputRef.current?.click()}>
              {buffer ? 'Choose a different file' : 'Select video or audio file'}
            </button>
            <input
              ref={inputRef}
              type="file"
              accept="video/*,audio/*,.mp4,.mov,.m4v,.webm,.m4a,.mp3,.wav,.aac,.ogg"
              style={{ display: 'none' }}
              onChange={e => e.target.files?.[0] && loadFile(e.target.files[0])}
            />
            <div className="audio-format">
              <span className="export-option-label">Format:</span>
              <div className="segmented-control compact">
                {(['m4a', 'mp3'] as const).map(f => (
                  <button key={f} className={`segment-btn ${format === f ? 'active' : ''}`} onClick={() => onFormatChange(f)}>
                    .{f}
                  </button>
                ))}
              </div>
            </div>
            {status === 'decoding' && <span className="audio-note">Reading audio…</span>}
            {error && <span className="audio-error">{error}</span>}
          </div>


          {buffer && (
            <>
              <div className="audio-transport">
                <button className="btn-primary transport-play" onClick={playSelection}>
                  {playing ? <Pause className="btn-icon" /> : <Play className="btn-icon" />}
                  {playing ? 'Pause' : 'Play'}
                </button>
                <span className="transport-time">{preciseClock(playhead ?? cursor)}</span>
                <div className="segmented-control compact speed-control" title="Playback speed. The saved file is always normal speed.">
                  {[1, 1.5, 2].map(r => (
                    <button
                      key={r}
                      className={`segment-btn ${rate === r ? 'active' : ''}`}
                      onClick={() => changeRate(r)}
                    >
                      {r}x
                    </button>
                  ))}
                </div>
                <div className="wave-zoom" title="Zoom the wave in to place the cursor more exactly. Ctrl + scroll over the wave does the same.">
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="Zoom out"
                    disabled={zoom === ZOOMS[0]}
                    onClick={() => setZoom(z => ZOOMS[Math.max(0, ZOOMS.indexOf(z) - 1)])}
                  >
                    <ZoomOut />
                  </button>
                  <span className="wave-zoom-level">Zoom {zoom}x</span>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="Zoom in"
                    disabled={zoom === ZOOMS[ZOOMS.length - 1]}
                    onClick={() => setZoom(z => ZOOMS[Math.min(ZOOMS.length - 1, ZOOMS.indexOf(z) + 1)])}
                  >
                    <ZoomIn />
                  </button>
                </div>
                <label
                  className="recorder-toggle"
                  title="On: pausing leaves the cursor where you stopped. Off: it goes back to where play began."
                >
                  <input type="checkbox" checked={pauseStays} onChange={e => changePauseStays(e.target.checked)} />
                  Pause stays in place
                </label>
                <span className="transport-keep">
                  <Scissors className="btn-icon-sm" />
                  Keeping <strong>{formatClock(trimmed)}</strong> of {formatClock(duration)}
                </span>
                <button className="btn-secondary" onClick={resetTrim}>
                  <RotateCcw className="btn-icon-sm" /> Reset
                </button>
              </div>

              <div className="audio-scroll" ref={scrollRef}>
              <div
                className="audio-track"
                style={{ width: `${zoom * 100}%` }}
                ref={trackRef}
                tabIndex={0}
                role="group"
                aria-label="Audio wave. Space plays and pauses from the cursor."
                onKeyDown={onKeys}
                onPointerMove={onTrackMove}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                onContextMenu={e => {
                  e.preventDefault();
                  if (buffer) setDraft({ at: timeAt(e.clientX), text: '' });
                }}
              >
                <canvas ref={canvasRef} className="audio-wave" onPointerDown={seekCursor} />

                {/* Everything outside the selection is dimmed */}
                <div className="audio-dim" style={{ left: 0, width: `${pct(start)}%` }} />
                <div className="audio-dim" style={{ left: `${pct(end)}%`, right: 0 }} />

                <div className="audio-cursor" style={{ left: `${pct(playhead ?? cursor)}%` }}>
                  <span className="audio-cursor-grip" />
                </div>

                {markers.map(m => (
                  <button
                    type="button"
                    key={m.id}
                    className={`audio-marker ${picked === m.id ? 'picked' : ''} ${pct(m.at) > 70 ? 'flip' : ''}`}
                    style={{ left: `${pct(m.at)}%` }}
                    aria-label={`Marker at ${preciseClock(m.at)}: ${m.text}`}
                    onPointerDown={e => {
                      if (e.button !== 0) return;
                      e.stopPropagation();
                      goTo(m.at);
                      setPicked(m.id);
                      markerListRef.current
                        ?.querySelector(`[data-marker="${m.id}"]`)
                        ?.scrollIntoView({ block: 'nearest' });
                    }}
                  >
                    <span className="audio-marker-flag" />
                    <span className="audio-marker-label">
                      {preciseClock(m.at)} · {m.text}
                    </span>
                  </button>
                ))}
                {draft && !draft.id && (
                  <div className="audio-marker draft" style={{ left: `${pct(draft.at)}%` }}>
                    <span className="audio-marker-flag" />
                  </div>
                )}

                <div
                  className="audio-handle start"
                  style={{ left: `${pct(start)}%` }}
                  onPointerDown={beginDrag('start')}
                  title="Drag to move the start"
                >
                  <span className="audio-handle-bar" />
                </div>
                <div
                  className="audio-handle end"
                  style={{ left: `${pct(end)}%` }}
                  onPointerDown={beginDrag('end')}
                  title="Drag to move the end"
                >
                  <span className="audio-handle-bar" />
                </div>
              </div>
              </div>

              <p className="trim-help">
                Click anywhere on the wave to listen from there. Drag the two blue edges to set what
                you keep: the lit part is what gets saved. Space plays and pauses, anywhere on the page. Right-click the wave
                to add a marker. Ctrl + scroll over the wave zooms in to place the cursor more exactly.
              </p>

              {draft && (
                <form
                  className="marker-editor"
                  onSubmit={e => {
                    e.preventDefault();
                    saveDraft();
                  }}
                >
                  <MapPin className="btn-icon-sm" />
                  <span className="marker-editor-at">
                    {draft.id ? 'Edit marker' : 'New marker'} at {preciseClock(draft.at)}
                  </span>
                  <input
                    className="text-input"
                    autoFocus
                    value={draft.text}
                    placeholder="What happens here?"
                    onChange={e => setDraft({ ...draft, text: e.target.value })}
                    onKeyDown={e => {
                      if (e.key === 'Escape') setDraft(null);
                    }}
                  />
                  <button type="submit" className="btn-primary" disabled={!draft.text.trim()}>
                    Save
                  </button>
                  <button type="button" className="btn-secondary" onClick={() => setDraft(null)}>
                    Cancel
                  </button>
                </form>
              )}

              {(markers.length > 0 || hasLines) && (
              <div className={`audio-together ${markers.length > 0 && hasLines ? 'split' : ''}`}>
              {markers.length > 0 && (
                <div className="audio-markers">
                  <p className="trim-help audio-markers-summary">
                    <MapPin className="btn-icon-sm" />
                    {markers.length} {markers.length === 1 ? 'marker' : 'markers'}. Click one to go there.
                  </p>
                  <ul className="audio-marker-list" ref={markerListRef}>
                    {markers.map(m => (
                      <li key={m.id} data-marker={m.id}>
                        <button
                          type="button"
                          className={`audio-marker-item ${picked === m.id ? 'picked' : ''}`}
                          onClick={() => {
                            goTo(m.at);
                            setPicked(m.id);
                          }}
                        >
                          <span className="audio-marker-at">{preciseClock(m.at)}</span>
                          <span className="audio-marker-text">{m.text}</span>
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          title="Edit"
                          onClick={() => setDraft({ id: m.id, at: m.at, text: m.text })}
                        >
                          <Pencil />
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          title="Delete"
                          onClick={() => setMarkers(list => list.filter(x => x.id !== m.id))}
                        >
                          <X />
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {hasLines && (
                <div className="audio-lines">
                  <p className="trim-help audio-lines-summary">
                    <MessageSquareText className="btn-icon-sm" />
                    {linesUntimed
                      ? "Transcript, as added. It isn't lined up with the recording, so lines don't follow the cursor. Select text to copy it."
                      : 'Transcript. Click a line to go there, or select its text to copy it. The line at the cursor is lit.'}
                  </p>
                  <ol className="audio-line-list" ref={lineListRef}>
                    {lines!.map((line, i) => (
                      <Fragment key={line.id}>
                      {!!line.turn && line.turn !== lines![i - 1]?.turn && (
                        <li className="audio-turn">
                          <span className="turn-divider-label">Turn {line.turn}</span>
                        </li>
                      )}
                      <li data-line={line.id}>
                        {/* Not a button, so the words can be selected and copied. A click
                            jumps there, unless it ended a selection. The time is the
                            keyboard way in. */}
                        <div
                          className={`audio-line ${line.user ? 'user' : ''} ${activeLine === line.id ? 'active' : ''} ${line.at === null ? 'off' : ''} ${linesUntimed ? 'untimed' : ''}`}
                          title={line.at === null && !linesUntimed ? 'Not in the recording' : undefined}
                          onClick={() => {
                            if (line.at === null || window.getSelection()?.toString()) return;
                            onLineJump?.(line.id);
                          }}
                        >
                          {!linesUntimed && <button
                            type="button"
                            className="audio-line-at"
                            disabled={line.at === null}
                            title={line.at === null ? 'Not in the recording' : `Move the audio cursor to ${preciseClock(line.at)}`}
                            onClick={e => {
                              e.stopPropagation();
                              onLineJump?.(line.id);
                            }}
                          >
                            {line.at !== null ? preciseClock(line.at) : '–'}
                          </button>}
                          <span className="audio-line-body">
                            <span className="audio-line-role">{line.role}</span>
                            <span className="audio-line-text">{line.text}</span>
                          </span>
                        </div>
                      </li>
                      </Fragment>
                    ))}
                  </ol>
                </div>
              )}
              </div>
              )}

              {sessionOffset && (
                <p className="trim-help audio-sync-note">
                  Timestamps on the timeline jump to the matching moment here.{' '}
                  {sessionOffset.seconds >= 0 ? (
                    <>The session starts <strong>{preciseClock(sessionOffset.seconds)}</strong> into this recording</>
                  ) : (
                    <>This recording starts <strong>{preciseClock(-sessionOffset.seconds)}</strong> after the session began</>
                  )}
                  {sessionOffset.method === 'speech' && ', found by matching who spoke when in the session to the sound in this recording.'}
                  {sessionOffset.method === 'clock' && ', worked out from when it was recorded.'}
                  {sessionOffset.method === 'length' &&
                    ". The file's date didn't match the call, so this is estimated from how much longer the recording is than the session."}
                  {sessionOffset.method === 'manual' && (
                    <>
                      , lined up by hand on <strong>{sessionOffset.linedUpOn}</strong>: every jump is{' '}
                      {Math.abs(sessionOffset.correction ?? 0).toFixed(1)} s{' '}
                      {(sessionOffset.correction ?? 0) >= 0 ? 'later' : 'earlier'} than worked out.
                    </>
                  )}
                  {linesStartJumps && ' Each line jumps to where it starts being said: its timestamp marks when it finished.'}
                </p>
              )}

              {sessionOffset && (lineUpLabel || sessionOffset.method === 'manual') && (
                <div className="audio-lineup">
                  {lineUpLabel && (
                    <button className="btn-secondary" onClick={lineUpHere}>
                      <Crosshair className="btn-icon-sm" /> Line up {lineUpLabel} here
                    </button>
                  )}
                  {sessionOffset.method === 'manual' && (
                    <button className="btn-secondary" onClick={onUndoLineUp}>
                      <Undo2 className="btn-icon-sm" /> Undo line-up
                    </button>
                  )}
                  {lineUpLabel && (
                    <span className="audio-lineup-hint">
                      Line not here? Click the wave where it really starts, or press this while it plays.
                    </span>
                  )}
                </div>
              )}

              {listSilences && (
                <div className="audio-silences">
                  <p className="trim-help audio-silences-summary">
                    <Hourglass className="btn-icon-sm" />
                    {silences.length === 0 ? (
                      'No silences of a second or more in this recording.'
                    ) : (
                      <>
                        {silences.length} {silences.length === 1 ? 'silence' : 'silences'} of a second or more
                        {longest && (
                          <>
                            , the longest <strong>{(longest.to - longest.from).toFixed(1)} s</strong> at{' '}
                            {preciseClock(longest.from)}
                          </>
                        )}
                        . Click one to hear it. Without the JSON the tool can't tell who broke each silence, so
                        listen to each one to judge it.
                      </>
                    )}
                  </p>
                  {silences.length > 0 && (
                    <div className="audio-silence-list">
                      {silences.map(silence => (
                        <button
                          key={silence.from}
                          type="button"
                          className="audio-silence"
                          title={`Quiet from ${preciseClock(silence.from)} to ${preciseClock(silence.to)}. Click to hear it.`}
                          onClick={() => hearSilence(silence.from)}
                        >
                          <span className="audio-silence-at">{preciseClock(silence.from)}</span>
                          <span className="audio-silence-length">{(silence.to - silence.from).toFixed(1)} s</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className="trim-rows">
                <div className="trim-side">
                  <span className="field-label">Starts at</span>
                  <span className="trim-time">{preciseClock(start)}</span>
                  <button className="btn-secondary" onClick={() => nudge('start', -1)} title="One second earlier">−1s</button>
                  <button className="btn-secondary" onClick={() => nudge('start', 1)} title="One second later">+1s</button>
                </div>
                <div className="trim-side">
                  <span className="field-label">Ends at</span>
                  <span className="trim-time">{preciseClock(end)}</span>
                  <button className="btn-secondary" onClick={() => nudge('end', -1)} title="One second earlier">−1s</button>
                  <button className="btn-secondary" onClick={() => nudge('end', 1)} title="One second later">+1s</button>
                </div>
              </div>

              <p className="audio-note">When you download the files, it applies the cut.</p>
            </>
          )}
        </div>
      )}
    </div>
  );
}
