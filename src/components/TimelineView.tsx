import { useState, useMemo, useEffect, useRef, useCallback, Fragment } from 'react';
import type { CSSProperties } from 'react';
import { endSessionIssue } from '../utils/parser';
import { agentOffset } from '../utils/agentColour';
import { computeTurns } from '../utils/turns';
import { turnSilences } from '../utils/silence';
import { alignAudio } from '../utils/audioSync';
import type { AudioInfo, SessionOffset } from '../utils/audioSync';
import type { OrganizedTimeline, ParsedEvent, EnvironmentMode, ParserConfig } from '../utils/parser';
import { ReferenceDataPanel } from './ReferenceDataPanel';
import { ScenarioCheck } from './ScenarioCheck';
import { AddSessionCard } from './AddSessionCard';
import { CnTimingCard } from './CnTimingCard';
import { suggestCnTiming } from '../utils/cnTiming';
import type { PastedLine } from '../utils/pastedTranscript';
import { AudioTool } from './AudioTool';
import type { AudioMarker } from './AudioTool';
import type { AudioFormat } from '../utils/audio';
import { clearStoredRecording } from '../utils/recordingStore';
import { findFixtureMatch } from '../utils/referenceData';
import type { FixtureFocus } from '../utils/referenceData';
import {
  Activity, Copy, Download, AlertTriangle, Search, MessageSquare, MessagesSquare, Braces,
  ArrowLeftRight, ArrowRight, ChevronsUpDown, ChevronsDownUp, Check, X, StickyNote, Hourglass, MapPin,
} from 'lucide-react';

interface TimelineViewProps {
  data: OrganizedTimeline;
  onReset: () => void;
  /** Re-reads the loaded file as a different environment. */
  onModeChange?: (mode: EnvironmentMode) => void;
  /** The keywords the file was read with, and a way to read it again with others. */
  config?: ParserConfig;
  onConfigChange?: (config: ParserConfig) => void;
  scenario?: { num: number; gender: 'male' | 'female' };
  /** Recording picked on the upload page, if the user attached one there. */
  mediaFile?: File | null;
  /**
   * Only the recording is loaded so far: the page shows the audio tools and asks
   * for the JSON, then becomes the full session view in place once it is added.
   */
  audioOnly?: boolean;
  /** Reads the JSON added later; returns a reason it was not opened, or null when it was. */
  onAddJson?: (json: unknown) => string | null;
}

const MODE_LABELS: Record<string, string> = {
  'prod multi agent': 'Prod Multi Agent',
  'prod single agent': 'Prod Single Agent',
  'pre-prod': 'Pre-Prod',
};

function useCopyToClipboard(idleLabel: string): [string, (text: string | undefined) => void] {
  const [label, setLabel] = useState(idleLabel);

  const copy = (text: string | undefined) => {
    if (!text) return;
    navigator.clipboard.writeText(text);
    setLabel('Copied!');
    setTimeout(() => setLabel(idleLabel), 2000);
  };

  return [label, copy];
}

function getTransferTarget(event: ParsedEvent): string {
  const args = event.arguments;
  return args?.displayName || args?.targetAgent || args?.agent_name || args?.target || args?.destination || args?.agent || 'Unknown Agent';
}

// Gather primitive leaf values from a tool call's arguments (recursively) for fixture lookup.
function collectLeafValues(value: unknown, acc = new Set<string>()): Set<string> {
  if (value === null || value === undefined) return acc;
  if (Array.isArray(value)) {
    value.forEach(v => collectLeafValues(v, acc));
  } else if (typeof value === 'object') {
    Object.values(value).forEach(v => collectLeafValues(v, acc));
  } else {
    const s = String(value).trim();
    if (s.length >= 3 && !/^(true|false)$/i.test(s)) acc.add(s);
  }
  return acc;
}

interface FlowSegment {
  agent: string;
  count: number;
  startIndex: number;
}

// Collapse the event list into "who owned the conversation between handoffs".
// Only transfers start a new segment, so a call whose timestamp lands on the wrong
// side of a handoff doesn't split the map into phantom segments.
function buildFlowSegments(events: ParsedEvent[]): FlowSegment[] {
  const segments: FlowSegment[] = [];
  let nextAgent: string | null = null;

  const agentHint = (event: ParsedEvent): string | null => {
    if (event.type === 'message') {
      const role = (event.messageRole || '').toLowerCase();
      if (role && role !== 'user' && role !== 'system' && role !== 'agent') return event.messageRole!;
      return null;
    }
    return event.raw?.agent || null;
  };

  events.forEach((event, i) => {
    let seg = segments[segments.length - 1];
    if (!seg) {
      seg = { agent: nextAgent || 'Session Start', count: 0, startIndex: i };
      segments.push(seg);
    }
    seg.count++;

    // Name the opening segment from the first agent we can actually see.
    if (seg.agent === 'Session Start') {
      const hint = agentHint(event);
      if (hint) seg.agent = hint;
    }

    // The transfer belongs to the agent handing off; the target owns what follows.
    if (event.type === 'transfer') {
      nextAgent = getTransferTarget(event);
      segments.push({ agent: nextAgent, count: 0, startIndex: i + 1 });
    }
  });

  // Drop a trailing segment when the session ends on a transfer.
  if (segments.length > 0 && segments[segments.length - 1].count === 0) segments.pop();

  return segments;
}

function jumpToEvent(globalIndex: number) {
  const el = document.getElementById(`event-row-${globalIndex}`);
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.classList.remove('flash');
  // Restart the flash animation even when jumping to the same row twice
  void el.offsetWidth;
  el.classList.add('flash');
}

/** Whose voice a line is in: the two reach a recording at slightly different times. */
type Voice = 'user' | 'agent';

/** m:ss.s, the audio player's own clock format. */
function audioClock(seconds: number): string {
  const s = Math.max(0, seconds);
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
}

function formatOffset(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `+${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
}

// Ensure sections are separated by a blank line before appending.
function withSectionBreak(text: string): string {
  if (text.length === 0 || text.endsWith('\n\n')) return text;
  return text + (text.endsWith('\n') ? '\n' : '\n\n');
}

export type ReviewStatus = 'correct' | 'incorrect';
export type ReviewKind = 'function' | 'transfer';

type SummaryLine =
  | { kind: 'blank' }
  | { kind: 'text'; text: string }
  | { kind: 'function'; key: string; num: number; name: string }
  | { kind: 'transfer'; key: string; text: string };

// Every event is keyed by its index in data.events, so the timeline rows, the
// summary lines, review status, and per-turn notes all reference the same event.
const eventKeyFor = (index: number) => `ev-${index}`;

function statusSuffix(status: ReviewStatus | undefined, kind: ReviewKind): string {
  if (status === 'correct') return kind === 'transfer' ? '(correct)' : '(correct parameters)';
  if (status === 'incorrect') return '(incorrect)';
  return ''; // unreviewed: no suffix, just the name
}

// Flatten the structured summary into copyable text, applying review statuses.
function summaryLinesToText(lines: SummaryLine[], statuses: Record<string, ReviewStatus>): string {
  return lines
    .map(line => {
      if (line.kind === 'blank') return '';
      if (line.kind === 'text') return line.text;
      if (line.kind === 'transfer') return `${line.text} ${statusSuffix(statuses[line.key], 'transfer')}`.trim();
      return `${line.num}. ${line.name} ${statusSuffix(statuses[line.key], 'function')}`.trim();
    })
    .join('\n')
    .trim();
}

function buildOutputs(data: OrganizedTimeline, dropped: Record<string, boolean>) {
  const summaryLines: SummaryLine[] = [];
  let displayTranscript = '';
  let downloadTranscript = '';
  let counter = 1;
  let currentAgent: string | null = null; // null = single-agent mode, no agent headers

  const isMultiAgent = data.agentType === 'prod multi agent';
  if (isMultiAgent) currentAgent = '';

  // Add a blank separator line unless one is already there or the list is empty.
  const ensureBlank = () => {
    const last = summaryLines[summaryLines.length - 1];
    if (last && last.kind !== 'blank') summaryLines.push({ kind: 'blank' });
  };

  const appendMessage = (event: ParsedEvent) => {
    displayTranscript = withSectionBreak(displayTranscript);
    downloadTranscript = withSectionBreak(downloadTranscript);

    const displayRole = event.messageRole
      ? event.messageRole.charAt(0).toUpperCase() + event.messageRole.slice(1)
      : 'System';
    const roleLower = displayRole.toLowerCase();
    // Downloads keep generic roles so agent names never leak into exported transcripts
    const downloadRole = roleLower === 'user' || roleLower === 'system' ? displayRole : 'Agent';

    displayTranscript += `${displayRole}: ${event.messageContent}\n`;
    downloadTranscript += `${downloadRole}: ${event.messageContent}\n`;
  };

  data.events.forEach((event, idx) => {
    // A call the reviewer marked as not counting leaves the list entirely, so the
    // numbering closes up behind it.
    if (event.type !== 'message' && dropped[eventKeyFor(idx)]) return;

    if (event.type === 'message') {
      appendMessage(event);
    } else if (event.type === 'transfer' && isMultiAgent) {
      const from = event.raw?.agent || 'Unknown Agent';
      // Keep back-to-back transfers grouped: only separate from a preceding non-transfer line.
      if (summaryLines[summaryLines.length - 1]?.kind !== 'transfer') ensureBlank();
      summaryLines.push({ kind: 'transfer', key: eventKeyFor(idx), text: `transfer_to_agent (${from} to ${getTransferTarget(event)})` });
      currentAgent = ''; // Force the next function to print its agent header
    } else if (event.type === 'function' || event.type === 'endsession') {
      if (isMultiAgent) {
        const agent = event.raw?.agent || 'Unknown Agent';
        if (agent !== currentAgent) {
          ensureBlank();
          summaryLines.push({ kind: 'text', text: `${agent}:` });
          summaryLines.push({ kind: 'blank' });
          currentAgent = agent;
        }
      }
      summaryLines.push({
        kind: 'function',
        key: eventKeyFor(idx),
        num: counter,
        name: event.toolName || 'Unknown Function',
      });
      counter++;
    }
  });

  return {
    summaryLines,
    displayTranscriptText: displayTranscript.trim(),
    downloadTranscriptText: downloadTranscript.trim(),
  };
}

function downloadFile(content: string, filename: string) {
  const blob = new Blob([content], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/** A keyword the parser hunts for. Chips cover the usual pair; typing covers the rest. */
function KeywordField({ label, value, options, onApply }: {
  label: string;
  value: string;
  options: string[];
  onApply: (value: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  // Follow the value when the file is re-read under different settings.
  useEffect(() => setDraft(value), [value]);

  const commit = () => {
    const next = draft.trim();
    if (next && next !== value) onApply(next);
    else setDraft(value);
  };

  return (
    <div className="keyword-field">
      <label className="field-label">{label}</label>
      <input
        className="text-input"
        value={draft}
        onChange={e => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={e => {
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') setDraft(value);
        }}
      />
      <div className="chip-row">
        {options.map(option => (
          <button
            key={option}
            className={`keyword-chip ${value === option ? 'active' : ''}`}
            onClick={() => onApply(option)}
          >
            {option}
          </button>
        ))}
      </div>
    </div>
  );
}

export function TimelineView({
  data,
  onReset,
  onModeChange,
  config,
  onConfigChange,
  scenario,
  mediaFile,
  audioOnly = false,
  onAddJson,
}: TimelineViewProps) {
  const [showKeywords, setShowKeywords] = useState(false);
  const [copySummaryLabel, copySummary] = useCopyToClipboard('Copy summary');
  const [copyTranscriptLabel, copyTranscript] = useCopyToClipboard('Copy transcript');
  const [copySessionLabel, copySession] = useCopyToClipboard('Copy');
  const [copyDurationLabel, copyDuration] = useCopyToClipboard('Copy');

  const [selectedAgent, setSelectedAgent] = useState<'A' | 'B'>('A');
  const [taskNumber, setTaskNumber] = useState('');
  const [clarity, setClarity] = useState<'Clear' | 'Noisy'>('Clear');

  const [showTranscripts, setShowTranscripts] = useState(true);
  const [showFunctions, setShowFunctions] = useState(true);
  const [showTransfers, setShowTransfers] = useState(true);
  const [showTurns, setShowTurns] = useState(true);
  // With only the recording: a transcript added as text, to read along.
  const [pasted, setPasted] = useState<{ name: string; lines: PastedLine[] } | null>(null);
  const pastedTurns = pasted ? Math.max(0, ...pasted.lines.map(line => line.turn)) : 0;
  const [searchQuery, setSearchQuery] = useState('');
  const [expandSignal, setExpandSignal] = useState({ version: 0, open: false });
  const [reviewStatus, setReviewStatus] = useState<Record<string, ReviewStatus>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  // Calls the reviewer has taken out of the summary, keyed the same as reviews.
  const [dropped, setDropped] = useState<Record<string, boolean>>({});
  const [fixtureFocus, setFixtureFocus] = useState<FixtureFocus | undefined>();
  const audioEncoderRef = useRef<((onProgress?: (f: number) => void) => Promise<Blob>) | null>(null);
  const [audioReady, setAudioReady] = useState(false);
  const [audioProgress, setAudioProgress] = useState<number | null>(null);

  const setAudioEncoder = useCallback((fn: ((onProgress?: (f: number) => void) => Promise<Blob>) | null) => {
    audioEncoderRef.current = fn;
    setAudioReady(!!fn);
  }, []);
  const [audioFormat, setAudioFormat] = useState<AudioFormat>('m4a');
  // The loaded recording's length and start, so timestamps can be found in it.
  const [audioInfo, setAudioInfo] = useState<AudioInfo | null>(null);
  const [seekRequest, setSeekRequest] = useState<{ seconds: number; nonce: number } | null>(null);
  const [seekAnnouncement, setSeekAnnouncement] = useState('');
  // The last timestamp clicked, and a hand-made line-up; both belong to the recording they were made on.
  const [lastSeek, setLastSeek] = useState<{ info: AudioInfo; offset: number; voice: Voice; label: string } | null>(null);
  const [lineUp, setLineUp] = useState<{ info: AudioInfo; correction: number; label: string } | null>(null);

  // A fresh upload clears any prior review marks and notes.
  useEffect(() => {
    setReviewStatus({});
    setNotes({});
    setDropped({});
    setFixtureFocus(undefined);
  }, [data]);

  const toggleDrop = (key: string) =>
    setDropped(prev => ({ ...prev, [key]: !prev[key] }));

  const focusFixture = (match: { block: string; tableIndex: number; rowIndex: number }) => {
    setFixtureFocus({ ...match, nonce: Date.now() });
  };

  const toggleReview = (key: string, status: ReviewStatus) => {
    setReviewStatus(prev => {
      const next = { ...prev };
      if (next[key] === status) delete next[key]; // clicking the active state again clears it
      else next[key] = status;
      return next;
    });
  };

  const setNote = (key: string, value: string) => {
    setNotes(prev => {
      const next = { ...prev };
      if (value.trim()) next[key] = value;
      else delete next[key];
      return next;
    });
  };

  const taskStr = taskNumber.trim() || '(task number)';
  const summaryFileName = `Telco-AM-${taskStr}-${clarity}-JSON-${selectedAgent}.txt`;
  const transcriptFileName = `Telco-AM-${taskStr}-${clarity}-Transcript-${selectedAgent}.txt`;
  const audioBaseName = `Telco-AM-${taskStr}-${clarity}-Audio-${selectedAgent}`;
  const audioFileName = `${audioBaseName}.${audioFormat}`;

  const stats = useMemo(() => {
    const counts = { functions: 0, transfers: 0, messages: 0 };
    data.events.forEach(e => {
      if (e.type === 'function') counts.functions++;
      else if (e.type === 'transfer') counts.transfers++;
      else if (e.type === 'message') counts.messages++;
    });
    return counts;
  }, [data.events]);

  const turns = useMemo(() => computeTurns(data.events), [data.events]);

  const { summaryLines, displayTranscriptText, downloadTranscriptText } = useMemo(
    () => buildOutputs(data, dropped),
    [data, dropped]
  );

  const summaryText = useMemo(
    () => summaryLinesToText(summaryLines, reviewStatus),
    [summaryLines, reviewStatus]
  );

  const reviewableCount = useMemo(
    () => summaryLines.filter(l => l.kind === 'function' || l.kind === 'transfer').length,
    [summaryLines]
  );
  const reviewedCount = summaryLines.filter(
    line => (line.kind === 'function' || line.kind === 'transfer') && reviewStatus[line.key],
  ).length;

  const flowSegments = useMemo(() => buildFlowSegments(data.events), [data.events]);

  const sessionStartMs = useMemo(() => {
    const times = data.events
      .map(e => (e.timestamp ? new Date(e.timestamp).getTime() : NaN))
      .filter(t => !isNaN(t));
    return times.length > 0 ? Math.min(...times) : null;
  }, [data.events]);

  // The whole call, the span the Duration in the header measures. Without one,
  // the timeline's first and last events stand in for it.
  const sessionClock = useMemo(() => {
    const times = data.events
      .map(e => (e.timestamp ? new Date(e.timestamp).getTime() : NaN))
      .filter(t => !isNaN(t));
    if (times.length === 0) return null;
    const zero = Math.min(...times);
    const span = data.sessionSpan;
    return { zero, start: Math.min(zero, span?.start ?? zero), end: span?.end ?? Math.max(...times) };
  }, [data.events, data.sessionSpan]);

  const audioAlignment = useMemo((): SessionOffset | null => {
    if (!audioInfo || !sessionClock) return null;
    const auto = alignAudio(audioInfo, sessionClock, data.speech);
    if (lineUp?.info !== audioInfo) return auto;
    const c = lineUp.correction;
    return {
      seconds: auto.seconds + c,
      userSeconds: (auto.userSeconds ?? auto.seconds) + c,
      method: 'manual',
      linedUpOn: lineUp.label,
      correction: c,
    };
  }, [audioInfo, sessionClock, data.speech, lineUp]);
  const audioSync = useMemo(
    () => (audioInfo && audioAlignment
      ? { lead: audioAlignment.seconds, userLead: audioAlignment.userSeconds ?? audioAlignment.seconds, duration: audioInfo.duration }
      : null),
    [audioInfo, audioAlignment],
  );

  const seekAudio = useCallback((offset: number, voice: Voice, label: string) => {
    if (!audioInfo || !audioSync) return;
    const seconds = offset + (voice === 'user' ? audioSync.userLead : audioSync.lead);
    setSeekRequest(prev => ({ seconds, nonce: (prev?.nonce ?? 0) + 1 }));
    setLastSeek({ info: audioInfo, offset, voice, label });
    setSeekAnnouncement(`Audio cursor moved to ${audioClock(seconds)}`);
  }, [audioInfo, audioSync]);

  // The rater found where the last clicked line really is: every timestamp moves with it.
  const seekTarget = lastSeek?.info === audioInfo ? lastSeek : null;
  const lineUpHere = useCallback((at: number) => {
    if (!audioInfo || !audioSync || !seekTarget) return;
    const landed = seekTarget.offset + (seekTarget.voice === 'user' ? audioSync.userLead : audioSync.lead);
    const before = lineUp?.info === audioInfo ? lineUp.correction : 0;
    setLineUp({ info: audioInfo, correction: before + (at - landed), label: seekTarget.label });
    setSeekAnnouncement(`${seekTarget.label} lined up at ${audioClock(at)}`);
  }, [audioInfo, audioSync, seekTarget, lineUp]);
  const undoLineUp = useCallback(() => {
    setLineUp(null);
    setSeekAnnouncement('Back to the automatic line-up');
  }, []);

  // How long each turn's reply took to start, measured in the recording's sound.
  // Only once the recording is truly lined up: on a guess, the gaps found would be
  // wherever the guess happened to land.
  const linedUp = audioAlignment?.method === 'speech' || audioAlignment?.method === 'manual';
  const silences = useMemo(
    () => (linedUp && audioInfo?.activity && audioSync && sessionStartMs !== null
      ? turnSilences(data.events, turns.turnOf, sessionStartMs, audioInfo.activity, { agent: audioSync.lead, user: audioSync.userLead }, data.speech)
      : null),
    [linedUp, audioInfo, audioSync, sessionStartMs, data.events, data.speech, turns],
  );
  /** The turn of the timeline row a line starting at `ms` falls in: the last row begun by then. */
  const turnAt = useCallback((ms: number) => {
    let found: number | null = null;
    data.events.forEach((event, i) => {
      if (event.type !== 'message') return;
      const start = event.spokenAt ?? (event.timestamp ? new Date(event.timestamp).getTime() : NaN);
      if (start <= ms + 50 && turns.turnOf[i] > 0) found = turns.turnOf[i];
    });
    return found;
  }, [data.events, turns]);

  // A CN-Timing rating suggested from the agent's silences, once the recording is lined up.
  const cnTiming = useMemo(
    () => (linedUp && audioInfo?.activity && audioSync && sessionStartMs !== null && data.speech && data.spokenLines?.length
      ? suggestCnTiming(data.spokenLines, data.speech, sessionStartMs, audioInfo.activity, { agent: audioSync.lead, user: audioSync.userLead })
      : null),
    [linedUp, audioInfo, audioSync, sessionStartMs, data.speech, data.spokenLines],
  );
  // Markers pinned on the wave, shown in the timeline where they fall in the call.
  const [markers, setMarkers] = useState<AudioMarker[]>([]);
  /** Moves the audio cursor to a moment in the recording itself. */
  const seekRecording = useCallback((seconds: number) => {
    setSeekRequest(prev => ({ seconds, nonce: (prev?.nonce ?? 0) + 1 }));
    setSeekAnnouncement(`Audio cursor moved to ${audioClock(seconds)}`);
  }, []);

  // The conversation beside the wave, each line where it starts in the recording.
  const audioLines = useMemo(() => {
    // A transcript added as text has no times: it is there to read along.
    if (audioOnly) {
      return (pasted?.lines ?? []).map((line, i) => ({
        id: `p${i}`,
        role: line.role,
        user: line.user,
        text: line.text,
        at: null,
        turn: showTurns ? line.turn : undefined,
        offset: null,
        label: '',
      }));
    }
    if (!audioSync || sessionStartMs === null) return [];
    return data.events.flatMap((event, i) => {
      const text = event.type === 'message' ? (event.messageContent ?? '').trim() : '';
      if (!text) return [];
      const user = (event.messageRole ?? '').toLowerCase() === 'user';
      const stamped = event.timestamp ? new Date(event.timestamp).getTime() : NaN;
      const ms = event.spokenAt ?? stamped;
      const offset = isNaN(ms) ? null : (ms - sessionStartMs) / 1000;
      const at = offset === null ? null : offset + (user ? audioSync.userLead : audioSync.lead);
      return [{
        id: String(i),
        role: event.messageRole ?? 'agent',
        user,
        text,
        at: at !== null && at >= 0 && at <= audioSync.duration ? at : null,
        turn: showTurns ? turns.turnOf[i] : undefined,
        offset,
        label: isNaN(stamped) ? '' : formatOffset(stamped - sessionStartMs),
      }];
    });
  }, [data.events, audioSync, sessionStartMs, showTurns, turns, audioOnly, pasted]);
  const jumpToLine = useCallback((id: string) => {
    const line = audioLines.find(l => l.id === id);
    if (line && line.offset !== null) seekAudio(line.offset, line.user ? 'user' : 'agent', line.label);
  }, [audioLines, seekAudio]);

  const handleDownloadJson = () => {
    if (data.rawJsonText) downloadFile(data.rawJsonText, summaryFileName);
  };

  /** Encodes on demand so the download always matches the current trim. */
  const handleDownloadAudio = async () => {
    const encode = audioEncoderRef.current;
    if (!encode || audioProgress !== null) return;
    setAudioProgress(0);
    try {
      const blob = await encode(setAudioProgress);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = audioFileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      // The take is on disk as a real file now, so the safety copy can go.
      void clearStoredRecording().catch(() => {});
    } finally {
      setAudioProgress(null);
    }
  };

  const handleDownloadTranscript = () => {
    if (downloadTranscriptText) downloadFile(downloadTranscriptText, transcriptFileName);
  };

  const query = searchQuery.trim().toLowerCase();
  const matchesQuery = (event: ParsedEvent) =>
    !query ||
    (event.toolName || '').toLowerCase().includes(query) ||
    (event.messageContent || '').toLowerCase().includes(query) ||
    String(event.raw?.agent || '').toLowerCase().includes(query) ||
    (event.type === 'transfer' && getTransferTarget(event).toLowerCase().includes(query));

  /** Where an event is heard in the recording, in seconds, or null without a line-up. */
  const heardAt = (event: ParsedEvent): number | null => {
    if (!linedUp || !audioSync || sessionStartMs === null || !event.timestamp) return null;
    const isUserLine = event.type === 'message' && (event.messageRole ?? '').toLowerCase() === 'user';
    const ms = event.spokenAt ?? new Date(event.timestamp).getTime();
    return (ms - sessionStartMs) / 1000 + (isUserLine ? audioSync.userLead : audioSync.lead);
  };

  const visibleEvents = data.events
    .map((event, globalIndex) => ({ event, globalIndex }))
    .filter(({ event }) => {
      if (event.type === 'message' && !showTranscripts) return false;
      if (event.type === 'transfer' && !showTransfers) return false;
      if (event.type !== 'message' && event.type !== 'transfer' && !showFunctions) return false;
      return matchesQuery(event);
    });

  return (
    <div className="animate-fade-in" style={{ width: '100%' }}>
      {/* One slot either way, so the Audio panel below keeps its place, and with it
          the loaded recording and its trim, when the JSON arrives. */}
      {audioOnly ? (
        <AddSessionCard
          readAs={`${MODE_LABELS[data.agentType] ?? data.agentType}${scenario ? `, scenario ${scenario.num} (${scenario.gender})` : ''}`}
          onAddJson={json => onAddJson?.(json) ?? null}
          onAddTranscript={(lines, name) => setPasted({ name, lines })}
          transcript={pasted && { name: pasted.name, lines: pasted.lines.length, turns: pastedTurns }}
          onRemoveTranscript={() => setPasted(null)}
          onReset={onReset}
        />
      ) : (
      <div className="session-header glass">
        <div className="session-header-top">
          <h2 className="timeline-title">
            <Activity className="timeline-title-icon" />
            Session analysis
          </h2>
          {onModeChange ? (
            <select
              className={`header-mode ${data.agentType === 'prod multi agent' ? 'accent' : ''}`}
              value={data.agentType}
              title="Read this file again as a different environment"
              onChange={e => onModeChange(e.target.value as EnvironmentMode)}
            >
              {Object.entries(MODE_LABELS).map(([value, label]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </select>
          ) : (
            <span className={`badge ${data.agentType === 'prod multi agent' ? 'accent' : 'primary'}`}>
              {MODE_LABELS[data.agentType] || 'Unknown'}
            </span>
          )}
          <span className="header-events">{data.events.length} events</span>
          {config && onConfigChange && (
            <button className="link-btn" onClick={() => setShowKeywords(v => !v)}>
              {showKeywords ? 'Hide tool keywords' : 'Tool keywords'}
            </button>
          )}
          <button onClick={onReset} className="btn-secondary header-reset">
            Upload a new file
          </button>
        </div>

        {showKeywords && config && onConfigChange && (
          <div className="header-keywords animate-fade-in">
            <KeywordField
              label="Function tool"
              value={config.functionKeyword}
              options={['toolCall', 'PythonFunctionTool']}
              onApply={v => onConfigChange({ ...config, functionKeyword: v })}
            />
            {data.agentType === 'prod multi agent' && (
              <KeywordField
                label="Transfer tool"
                value={config.transferKeyword}
                options={['agentTransfer', 'TransferToAgentTool']}
                onApply={v => onConfigChange({ ...config, transferKeyword: v })}
              />
            )}
            {data.agentType !== 'pre-prod' && (
              <KeywordField
                label="End session tool"
                value={config.endSessionKeyword}
                options={['toolCall', 'EndSessionTool']}
                onApply={v => onConfigChange({ ...config, endSessionKeyword: v })}
              />
            )}
            <p className="header-keywords-note">
              Changing these reads the file again and clears any review marks.
            </p>
          </div>
        )}

        {(data.sessionId || data.duration) && (
          <div className="facts-primary">
            {data.sessionId && (
              <div className="fact meta">
                <span className="fact-label">Session ID</span>
                <button className="fact-mono copyable" onClick={() => copySession(data.sessionId)} title="Click to copy">
                  {data.sessionId}
                </button>
                <button onClick={() => copySession(data.sessionId)} className="btn-secondary fact-copy">
                  <Copy className="btn-icon-sm" /> {copySessionLabel}
                </button>
              </div>
            )}
            {data.duration && (
              <div className="fact meta">
                <span className="fact-label">Duration</span>
                <button className="fact-mono copyable" onClick={() => copyDuration(data.duration)} title="Click to copy">
                  {data.duration}
                </button>
                <button onClick={() => copyDuration(data.duration)} className="btn-secondary fact-copy">
                  <Copy className="btn-icon-sm" /> {copyDurationLabel}
                </button>
              </div>
            )}
          </div>
        )}

        <div className="facts-secondary">
        <div className="fact">
          <MessagesSquare className="fact-icon" />
          <span className="fact-value">{turns.count}</span>
          <span className="fact-label">Turns</span>
        </div>
        <div className="fact">
          <MessageSquare className="fact-icon" />
          <span className="fact-value">{stats.messages}</span>
          <span className="fact-label">Messages</span>
        </div>
        <div className="fact">
          <Braces className="fact-icon" />
          <span className="fact-value">{stats.functions}</span>
          <span className="fact-label">Functions</span>
        </div>
        {data.agentType === 'prod multi agent' && (
          <div className="fact">
            <ArrowLeftRight className="fact-icon" />
            <span className="fact-value">{stats.transfers}</span>
            <span className="fact-label">Transfers</span>
          </div>
        )}

        </div>
      </div>
      )}

      {data.transcriptNotes && data.transcriptNotes.length > 0 && (
        <div className="glass warning-banner info">
          <AlertTriangle className="icon" />
          <div>
            <h3>Check this transcript</h3>
            {data.transcriptNotes.map(note => (
              <p key={note}>{note}</p>
            ))}
          </div>
        </div>
      )}

      {audioAlignment?.unmatched && (
        <div className="glass warning-banner">
          <AlertTriangle className="icon" />
          <div>
            <h3>This recording doesn't seem to match this session</h3>
            <p>
              The session says who spoke when, and none of it lines up with the sound in this
              recording, so it is probably from a different call. Check you loaded the right
              recording and JSON. Until they match, timestamps only jump to an estimate and turns
              show no silences.
            </p>
          </div>
        </div>
      )}

      {data.hasEnvironmentMismatch && (
        <div className="glass warning-banner">
          <AlertTriangle className="icon" />
          <div>
            <h3>Environment Mismatch</h3>
            <p>
              This file has agent transfers in it, so it is a multi-agent session, but it was read
              as single agent. Switch the environment at the top of this card to fix it, no need to
              upload anything again.
            </p>
          </div>
        </div>
      )}

      <AudioTool
        initialFile={mediaFile}
        format={audioFormat}
        onFormatChange={setAudioFormat}
        onEncoderChange={setAudioEncoder}
        seekTo={seekRequest}
        onAudioInfo={setAudioInfo}
        sessionOffset={audioAlignment}
        linesStartJumps={data.events.some(e => e.spokenAt !== undefined)}
        listSilences={audioOnly}
        onMarkersChange={setMarkers}
        lineUpLabel={seekTarget?.label ?? null}
        onLineUp={lineUpHere}
        onUndoLineUp={undoLineUp}
        lines={audioLines}
        linesUntimed={audioOnly}
        onLineJump={jumpToLine}
      />

      {cnTiming && <CnTimingCard suggestion={cnTiming} onHear={seekRecording} turnAt={turnAt} />}

      <div className="export-section glass">
        <div className="export-header">
          <div className="export-controls">
            <h3 className="panel-title">
              <Download className="icon" />
              Export options
            </h3>

            <div className="export-options-row">
              <div className="export-option">
                <span className="export-option-label">Agent target:</span>
                <div className="segmented-control compact">
                  {(['A', 'B'] as const).map(agent => (
                    <button
                      key={agent}
                      className={`segment-btn ${selectedAgent === agent ? 'active' : ''}`}
                      onClick={() => setSelectedAgent(agent)}
                    >
                      {agent}
                    </button>
                  ))}
                </div>
              </div>

              <div className="export-option">
                <span className="export-option-label">Task number:</span>
                <input
                  type="text"
                  value={taskNumber}
                  onChange={(e) => setTaskNumber(e.target.value)}
                  placeholder="e.g. 12"
                  /* Without it every file is named "(task number)", which is easy to miss. */
                  className={`text-input ${taskNumber.trim() ? '' : 'needed'}`}
                />
              </div>

              <div className="export-option">
                <span className="export-option-label">Task type:</span>
                <select
                  value={clarity}
                  onChange={(e) => setClarity(e.target.value as 'Clear' | 'Noisy')}
                  className="select-input"
                >
                  <option value="Clear">Clear</option>
                  <option value="Noisy">Noisy</option>
                </select>
              </div>
            </div>
          </div>

          <button
            onClick={async () => {
              // With only the recording loaded, the audio is all there is to download.
              if (!audioOnly) {
                handleDownloadJson();
                handleDownloadTranscript();
              }
              await handleDownloadAudio();
            }}
            className="btn-primary"
          >
            <Download className="btn-icon" />
            {audioOnly ? 'Download audio' : 'Download all'}
          </button>
        </div>

        <div className="export-cards">
          <div className="export-card">
            <span className="export-card-title">Raw JSON file</span>
            <span className="export-card-filename">{summaryFileName}</span>
            <button onClick={handleDownloadJson} className="btn-secondary" disabled={audioOnly}>
              <Download className="btn-icon" />
              {audioOnly ? 'Add the JSON first' : 'Download JSON'}
            </button>
          </div>

          <div className="export-card">
            <span className="export-card-title">Transcript text</span>
            <span className="export-card-filename">{transcriptFileName}</span>
            <button onClick={handleDownloadTranscript} className="btn-secondary" disabled={audioOnly}>
              <Download className="btn-icon" />
              {audioOnly ? 'Add the JSON first' : 'Download transcript'}
            </button>
          </div>

          <div className="export-card">
            <span className="export-card-title">Audio file</span>
            <span className="export-card-filename">
              {audioReady ? audioFileName : 'Load a recording in the Audio panel above'}
            </span>
            <button onClick={handleDownloadAudio} className="btn-secondary" disabled={!audioReady || audioProgress !== null}>
              <Download className="btn-icon" />
              {audioProgress !== null ? `Converting ${Math.round(audioProgress * 100)}%` : 'Download audio'}
            </button>
          </div>
        </div>
      </div>

      {!audioOnly && (<>
      <div className="output-grid">
        <div className="summary-box glass">
          <div className="summary-box-header">
            <h3 className="panel-title">Function &amp; transfer summary</h3>
            <button onClick={() => copySummary(summaryText)} className="btn-secondary">
              <Copy className="btn-icon-sm" />
              {copySummaryLabel}
            </button>
          </div>
          {reviewableCount > 0 && (
            <div className="review-hint">
              <span>Mark each call <Check className="review-hint-icon ok" /> or <X className="review-hint-icon bad" /> in the timeline below.</span>
              <span className="review-progress">{reviewedCount}/{reviewableCount} reviewed</span>
            </div>
          )}
          <div className="summary-review">
            {summaryLines.map((line, i) => {
              if (line.kind === 'blank') return <div key={i} className="review-blank" />;
              if (line.kind === 'text') {
                return <div key={i} className="review-text agent-header">{line.text}</div>;
              }
              if (line.kind === 'transfer') {
                const status = reviewStatus[line.key];
                return (
                  <div key={i} className={`review-text transfer ${status || ''}`}>
                    {line.text}{status && <> <span className="review-fn-suffix">{statusSuffix(status, 'transfer')}</span></>}
                  </div>
                );
              }
              const status = reviewStatus[line.key];
              return (
                <div key={i} className={`review-fn ${status || ''}`}>
                  <span className="review-fn-num">{line.num}.</span>
                  <span className="review-fn-name">{line.name}</span>
                  {status && <span className="review-fn-suffix">{statusSuffix(status, 'function')}</span>}
                </div>
              );
            })}
          </div>
        </div>

        <div className="summary-box glass">
          <div className="summary-box-header">
            <h3 className="panel-title">Transcript</h3>
            <button onClick={() => copyTranscript(downloadTranscriptText)} className="btn-secondary">
              <Copy className="btn-icon-sm" />
              {copyTranscriptLabel}
            </button>
          </div>
          <textarea readOnly value={displayTranscriptText} className="output-textarea" />
        </div>
      </div>
      {data.agentType === 'prod multi agent' && flowSegments.length > 1 && (
        <div className="flow-map glass">
          <span className="flow-map-label">Session Flow</span>
          <div className="flow-track">
            {flowSegments.map((segment, i) => (
              <Fragment key={i}>
                {i > 0 && <ArrowRight className="flow-arrow" />}
                <button
                  className="flow-segment"
                  style={{ '--agent-offset': agentOffset(data.events, segment.agent.toLowerCase()), flexGrow: segment.count } as CSSProperties}
                  onClick={() => jumpToEvent(segment.startIndex)}
                  title={`${segment.agent}, ${segment.count} event${segment.count > 1 ? 's' : ''} (click to jump)`}
                >
                  {segment.agent} <span className="flow-count">({segment.count})</span>
                </button>
              </Fragment>
            ))}
          </div>
        </div>
      )}

      <ScenarioCheck agentType={data.agentType} events={data.events} scenario={scenario} />

      {data.referenceData && <ReferenceDataPanel data={data.referenceData} focus={fixtureFocus} />}

      <div className="filter-bar glass">
        <span className="filter-bar-label">Filters:</span>
        <label className="checkbox-label">
          <input type="checkbox" checked={showTranscripts} onChange={e => setShowTranscripts(e.target.checked)} />
          Show transcripts
        </label>
        <label className="checkbox-label">
          <input type="checkbox" checked={showFunctions} onChange={e => setShowFunctions(e.target.checked)} />
          Show functions &amp; tools
        </label>
        {data.agentType === 'prod multi agent' && (
          <label className="checkbox-label">
            <input type="checkbox" checked={showTransfers} onChange={e => setShowTransfers(e.target.checked)} />
            Show transfers
          </label>
        )}
        <label className="checkbox-label">
          <input type="checkbox" checked={showTurns} onChange={e => setShowTurns(e.target.checked)} />
          Show turns
        </label>
        {/* Search and the expand buttons wrap as one group, so the buttons never end up
            on a line of their own when the filters run out of room. */}
        <div className="filter-tools">
          <div className="filter-search">
            <Search className="filter-search-icon" />
            <input
              type="text"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              placeholder="Search events..."
              className="text-input"
            />
            <span className="filter-count">{visibleEvents.length}/{data.events.length}</span>
          </div>
          <div className="filter-expand-btns">
            <button
              className="btn-secondary"
              title="Expand all details"
              onClick={() => setExpandSignal(s => ({ version: s.version + 1, open: true }))}
            >
              <ChevronsUpDown className="btn-icon-sm" />
            </button>
            <button
              className="btn-secondary"
              title="Collapse all details"
              onClick={() => setExpandSignal(s => ({ version: s.version + 1, open: false }))}
            >
              <ChevronsDownUp className="btn-icon-sm" />
            </button>
          </div>
        </div>
      </div>

      </>)}

      {/* Says where the audio cursor went, since the player is usually off-screen. */}
      <p className="sr-only" aria-live="polite">{seekAnnouncement}</p>

      {!audioOnly && (() => {
      // Each marker goes before the first visible row heard after it; the rest at the end.
      const markersBefore = new Map<number, AudioMarker[]>();
      const trailing: AudioMarker[] = [];
      if (linedUp) {
        const times = visibleEvents.map(({ event }) => heardAt(event));
        for (const m of markers) {
          const idx = times.findIndex(t => t !== null && t > m.at);
          if (idx < 0) trailing.push(m);
          else markersBefore.set(idx, [...(markersBefore.get(idx) ?? []), m]);
        }
      }
      const markerRow = (m: AudioMarker) => (
        <button
          key={`marker-${m.id}`}
          type="button"
          className="timeline-marker"
          title="Marker on the audio. Click to hear it."
          onClick={() => seekRecording(m.at)}
        >
          <MapPin className="btn-icon-sm" />
          <span className="timeline-marker-at">{audioClock(m.at)}</span>
          <span className="timeline-marker-text">{m.text}</span>
        </button>
      );
      return (
      <div className="timeline-list">
        {visibleEvents.map(({ event, globalIndex }, idx) => {
          // A turn label goes in front of the first visible row of each turn. It
          // compares against the previous visible row, not the previous event, so
          // it still marks turns when transcripts are filtered out or a search is on.
          const turn = turns.turnOf[globalIndex];
          const startsTurn = turn > 0 && (idx === 0 || turns.turnOf[visibleEvents[idx - 1].globalIndex] !== turn);
          const silence = startsTurn ? silences?.get(turn) : undefined;
          const replier = silence?.replier === 'user' ? 'the user' : silence?.replier;
          return (
          <Fragment key={event.id || globalIndex}>
          {markersBefore.get(idx)?.map(markerRow)}
          {showTurns && startsTurn && (
            <div className="turn-divider">
              <span className="turn-divider-label">Turn {turn}</span>
              {silence && (
                // Starts a second early, so the end of what came before is heard too.
                <button
                  type="button"
                  className="turn-silence"
                  title={`Quiet in the recording from ${audioClock(silence.from)} to ${audioClock(silence.to)}, when ${replier} started. Click to hear it.`}
                  onClick={() => seekRecording(Math.max(0, silence.from - 1))}
                >
                  <Hourglass className="btn-icon-sm" />
                  {silence.seconds.toFixed(1)} s silence before {replier} replied
                </button>
              )}
            </div>
          )}
          <TimelineItem
            event={event}
            index={idx}
            globalIndex={globalIndex}
            expandSignal={expandSignal}
            reviewStatus={reviewStatus[eventKeyFor(globalIndex)]}
            onReview={toggleReview}
            note={notes[eventKeyFor(globalIndex)]}
            onNote={setNote}
            counted={!dropped[eventKeyFor(globalIndex)]}
            onToggleCount={toggleDrop}
            allEvents={data.events}
            referenceData={data.referenceData}
            onFixtureFocus={focusFixture}
            offsetMs={
              sessionStartMs !== null && event.timestamp
                ? new Date(event.timestamp).getTime() - sessionStartMs
                : undefined
            }
            spokenOffsetMs={
              sessionStartMs !== null && event.spokenAt !== undefined ? event.spokenAt - sessionStartMs : undefined
            }
            audioSync={audioSync}
            onSeek={seekAudio}
          />
          </Fragment>
          );
        })}
        {data.events.length === 0 && (
          <div className="timeline-empty glass">
            No supported tools or events found in this JSON file.
          </div>
        )}
        {trailing.map(markerRow)}
        {data.events.length > 0 && visibleEvents.length === 0 && (
          <div className="timeline-empty glass">
            No events match the current filters.
          </div>
        )}
      </div>
      );
      })()}
    </div>
  );
}

const EVENT_BADGES: Record<string, { label: string; variant: string }> = {
  function: { label: 'TOOL', variant: 'diag' },
  transfer: { label: 'TRANSFER', variant: 'accent' },
  endsession: { label: 'END', variant: 'destructive' },
  tool_response: { label: 'RESPONSE', variant: 'success' },
};

interface TimelineItemProps {
  event: ParsedEvent;
  index: number;
  globalIndex: number;
  expandSignal: { version: number; open: boolean };
  reviewStatus?: ReviewStatus;
  onReview: (key: string, status: ReviewStatus) => void;
  note?: string;
  onNote: (key: string, value: string) => void;
  counted: boolean;
  onToggleCount: (key: string) => void;
  /** Needed to tell a lone end_session apart from one of several. */
  allEvents: ParsedEvent[];
  referenceData?: Record<string, unknown>;
  onFixtureFocus: (match: { block: string; tableIndex: number; rowIndex: number }) => void;
  /** Time since the session started; shown as +mm:ss. */
  offsetMs?: number;
  /** When the line starts being said, from the same zero as offsetMs. */
  spokenOffsetMs?: number;
  /** How the recording lines up with the session, or null when there is none to jump in. */
  audioSync: { lead: number; userLead: number; duration: number } | null;
  /** Seconds into the session, whose voice it is, and the +mm:ss it shows as. */
  onSeek: (offset: number, voice: Voice, label: string) => void;
}

function TimelineItem({ event, index, globalIndex, expandSignal, reviewStatus, onReview, note, onNote, counted, onToggleCount, allEvents, referenceData, onFixtureFocus, offsetMs, spokenOffsetMs, audioSync, onSeek }: TimelineItemProps) {
  const offsetLabel = offsetMs !== undefined ? formatOffset(offsetMs) : undefined;
  // A line is stamped when it was finished; jump to where it starts being said
  // when the session records that, in that voice's place in the recording.
  const voice: Voice = event.type === 'message' && (event.messageRole ?? '').toLowerCase() === 'user' ? 'user' : 'agent';
  const spokenOffset = offsetMs !== undefined && spokenOffsetMs !== undefined ? spokenOffsetMs / 1000 : undefined;
  const jumpOffset = spokenOffset ?? (offsetMs !== undefined ? offsetMs / 1000 : undefined);
  const audioTarget = jumpOffset !== undefined && audioSync
    ? jumpOffset + (voice === 'user' ? audioSync.userLead : audioSync.lead)
    : null;
  const inRecording = audioTarget !== null && audioSync !== null && audioTarget >= 0 && audioTarget <= audioSync.duration;
  const [expanded, setExpanded] = useState(false);
  // Open by default if this row already has a note; can be collapsed without losing it.
  const [noteOpen, setNoteOpen] = useState(!!note);

  const isMessage = event.type === 'message';
  const hasDetails = !isMessage && !!(event.arguments || event.response || event.raw);

  // Argument values that map to a fixture record, for one-click lookup.
  const fixtureLookups = useMemo(() => {
    if (!referenceData || !event.arguments) return [];
    const out: { value: string; block: string; tableIndex: number; rowIndex: number; blockLabel: string }[] = [];
    for (const value of collectLeafValues(event.arguments)) {
      const match = findFixtureMatch(referenceData, value);
      if (match) out.push({ value, ...match });
    }
    return out.slice(0, 8);
  }, [referenceData, event.arguments]);

  // Functions, end-session and transfers can be marked correct/incorrect inline.
  const isReviewable = event.type === 'function' || event.type === 'endsession' || event.type === 'transfer';
  const reviewKind: ReviewKind = event.type === 'transfer' ? 'transfer' : 'function';
  const eventKey = eventKeyFor(globalIndex);
  const hasNote = !!note;

  useEffect(() => {
    if (expandSignal.version > 0 && hasDetails) {
      setExpanded(expandSignal.open);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expandSignal]);

  const eventBadge = EVENT_BADGES[event.type] || { label: 'UNKNOWN', variant: 'diag' };
  const role = (event.messageRole || 'system').toLowerCase();

  let badgeVariant = eventBadge.variant;
  let badgeStyle: CSSProperties | undefined;
  if (isMessage) {
    if (role === 'user') {
      badgeVariant = 'primary';
    } else if (role === 'system' || role === 'agent') {
      badgeVariant = 'accent';
    } else {
      // Named agents each get a colour slot of their own
      badgeVariant = 'agent';
      badgeStyle = { '--agent-offset': agentOffset(allEvents, role) } as CSSProperties;
    }
  }
  const badgeText = isMessage
    ? (event.messageRole ? event.messageRole.toUpperCase() : 'SYSTEM')
    : eventBadge.label;

  const toggleDetails = () => {
    if (hasDetails) setExpanded(prev => !prev);
  };

  return (
    <div
      id={`event-row-${globalIndex}`}
      className={`${counted ? '' : 'not-counted '}timeline-row type-${event.type} animate-slide-up ${reviewStatus ? `review-${reviewStatus}` : ''}`}
      style={{ animationDelay: `${Math.min(index * 40, 800)}ms` }}
    >
      <div className="timeline-row-main">
        <span className="badge-col">
          <span
            className={`badge ${badgeVariant} ${hasDetails ? 'clickable' : ''}`}
            style={badgeStyle}
            onClick={toggleDetails}
          >
            {badgeText}
          </span>
        </span>

        {!isMessage && (
          <div className="tool-line" onClick={toggleDetails}>
            <span className={`tool-line-caret ${expanded ? 'expanded' : ''}`}>&#9656;</span>
            <span className="tool-line-name">
              {event.toolName || (event.type === 'tool_response' ? 'Tool Response Output' : 'Unknown Tool')}
            </span>
            {event.type === 'transfer' && (
              <span className="tool-line-detail">
                (From {event.raw?.agent || 'Unknown'} to {getTransferTarget(event)})
              </span>
            )}
            {event.duplicateCount && event.duplicateCount > 1 && (
              <span className="tool-line-count">({event.duplicateCount}x)</span>
            )}
            {endSessionIssue(event, allEvents) && (
              <>
                <span className="tool-line-warn" title={`end_session ${endSessionIssue(event, allEvents)}`}>
                  <AlertTriangle className="btn-icon-sm" />
                  executed without a valid response
                </span>
                <label
                  className="count-toggle"
                  title="Untick to leave this call out of the Function and Transfer Summary you copy"
                  onClick={e => e.stopPropagation()}
                >
                  <input
                    type="checkbox"
                    checked={counted}
                    onChange={() => onToggleCount(eventKeyFor(globalIndex))}
                  />
                  Include in summary
                </label>
              </>
            )}
            {reviewStatus && (
              <span className={`tool-review-suffix ${reviewStatus}`}>
                {statusSuffix(reviewStatus, reviewKind)}
              </span>
            )}
          </div>
        )}
        {isReviewable && (
          <div className="row-review">
            <button
              className={`review-btn ok ${reviewStatus === 'correct' ? 'active' : ''}`}
              title={reviewKind === 'transfer' ? 'Correct' : 'Correct parameters'}
              onClick={(e) => { e.stopPropagation(); onReview(eventKey, 'correct'); }}
            >
              <Check className="btn-icon-sm" />
            </button>
            <button
              className={`review-btn bad ${reviewStatus === 'incorrect' ? 'active' : ''}`}
              title="Incorrect"
              onClick={(e) => { e.stopPropagation(); onReview(eventKey, 'incorrect'); }}
            >
              <X className="btn-icon-sm" />
            </button>
          </div>
        )}
        <button
          className={`note-btn ${hasNote ? 'has-note' : ''}`}
          title={noteOpen ? 'Hide note' : hasNote ? 'Show note' : 'Add note'}
          onClick={(e) => { e.stopPropagation(); setNoteOpen(o => !o); }}
        >
          <StickyNote className="btn-icon-sm" />
        </button>
        {offsetLabel && audioTarget !== null ? (
          // With a recording loaded, the timestamp moves the audio cursor to this moment.
          <button
            type="button"
            className="event-offset seekable"
            disabled={!inRecording}
            title={inRecording
              ? `Move the audio cursor to ${audioClock(audioTarget)}${spokenOffset !== undefined ? ', where this line starts' : ''}`
              : 'Not in the recording'}
            onClick={(e) => {
              e.stopPropagation();
              onSeek(jumpOffset ?? 0, voice, offsetLabel);
              const el = e.currentTarget;
              el.classList.remove('seeked');
              void el.offsetWidth; // restart the confirmation even on a repeat click
              el.classList.add('seeked');
            }}
          >
            {offsetLabel}
          </button>
        ) : (
          offsetLabel && <span className="event-offset">{offsetLabel}</span>
        )}
      </div>

      {isMessage && <div className="message-content">{event.messageContent}</div>}
      {isMessage && event.droppedTags && event.droppedTags.length > 0 && (
        <div className="dropped-tags" title="The log's copy of this line had these tags. They are not in the text the call sent out.">
          Tag{event.droppedTags.length > 1 ? 's' : ''} in log, not sent: {event.droppedTags.join(' ')}
        </div>
      )}

      {noteOpen && (
        <div className="note-editor animate-fade-in">
          <StickyNote className="note-editor-icon" />
          <textarea
            className="note-textarea"
            placeholder="Add a note about this turn..."
            value={note || ''}
            autoFocus={!hasNote}
            onChange={(e) => onNote(eventKey, e.target.value)}
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}

      {expanded && hasDetails && (
        <div className="event-details animate-fade-in">
          {event.arguments && (
            <div className="data-block args">
              <div className="data-label">Arguments</div>
              <pre>{typeof event.arguments === 'string' ? event.arguments : JSON.stringify(event.arguments, null, 2)}</pre>
            </div>
          )}
          {fixtureLookups.length > 0 && (
            <div className="fixture-lookups">
              <span className="fixture-lookups-label">Look up in fixture:</span>
              {fixtureLookups.map((lookup, i) => (
                <button
                  key={i}
                  className="fixture-chip"
                  title={`Show ${lookup.value} in ${lookup.blockLabel}`}
                  onClick={(e) => { e.stopPropagation(); onFixtureFocus(lookup); }}
                >
                  {lookup.value}
                  <span className="fixture-chip-block">{lookup.blockLabel}</span>
                </button>
              ))}
            </div>
          )}
          {event.response && (
            <div className="data-block resp">
              <div className="data-label">Response</div>
              <pre>{typeof event.response === 'string' ? event.response : JSON.stringify(event.response, null, 2)}</pre>
            </div>
          )}

          <details>
            <summary className="raw-data-summary">View Raw Event JSON</summary>
            <div className="raw-data-block">
              <pre>{JSON.stringify(event.raw, null, 2)}</pre>
            </div>
          </details>
        </div>
      )}
    </div>
  );
}
