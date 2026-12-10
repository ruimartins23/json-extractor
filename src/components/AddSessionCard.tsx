import { useEffect, useRef, useState } from 'react';
import { ClipboardPaste, FileJson, MessageSquareText, Upload, X } from 'lucide-react';
import { isMac } from '../utils/platform';
import { parsePastedTranscript } from '../utils/pastedTranscript';
import type { PastedLine } from '../utils/pastedTranscript';

interface AddSessionCardProps {
  /** How the JSON will be read, as chosen on the first page. */
  readAs: string;
  /** Reads the parsed JSON; returns a reason it was not opened, or null when it was. */
  onAddJson: (json: unknown) => string | null;
  /** A transcript as text, one speaker per line, shown with the recording until the JSON comes. */
  onAddTranscript: (lines: PastedLine[], name: string) => void;
  /** The transcript added so far, if any. */
  transcript: { name: string; lines: number; turns: number } | null;
  onRemoveTranscript: () => void;
  onReset: () => void;
}

const shortcutHint = isMac ? '⌘ + Enter' : 'Ctrl + Enter';

/**
 * Stands in for the session header while only a recording is loaded. The JSON
 * can be added here at any point; the page then becomes the full session view,
 * with the recording, its trim and the export fields left as they are.
 */
export function AddSessionCard({ readAs, onAddJson, onAddTranscript, transcript, onRemoveTranscript, onReset }: AddSessionCardProps) {
  const [pasted, setPasted] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  /** The JSON if it reads as JSON, otherwise a transcript with a speaker on each line. */
  const readText = (text: string, name = 'Pasted transcript') => {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (err) {
      if (/^\s*[[{]/.test(text)) {
        setError(`That is not valid JSON. ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      const lines = parsePastedTranscript(text);
      if (!lines) {
        setError('That is neither the JSON nor a transcript. A transcript needs who spoke at the start of each line, like "User: Hi" and "Agent: Hello".');
        return;
      }
      setError(null);
      setPasted('');
      onAddTranscript(lines, name);
      return;
    }
    setError(onAddJson(json));
  };

  const readFile = (file: File) => {
    if (!/\.(txt|json)$/i.test(file.name)) {
      setError(
        file.type.startsWith('audio/') || file.type.startsWith('video/')
          ? 'That is a recording. To use a different one, choose it in the Audio panel below.'
          : 'Please add a .txt or .json file.',
      );
      return;
    }
    file.text().then(text => readText(text, file.name), () => setError('That file could not be read.'));
  };

  // Like the first page, a JSON file can be dropped anywhere.
  const readFileRef = useRef(readFile);
  readFileRef.current = readFile;
  useEffect(() => {
    let depth = 0;
    const enter = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes('Files')) return;
      depth++;
      setDragging(true);
    };
    const leave = () => {
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragging(false);
    };
    const over = (e: DragEvent) => e.preventDefault();
    const drop = (e: DragEvent) => {
      e.preventDefault();
      depth = 0;
      setDragging(false);
      const file = e.dataTransfer?.files?.[0];
      if (file) readFileRef.current(file);
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragleave', leave);
    window.addEventListener('dragover', over);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('dragover', over);
      window.removeEventListener('drop', drop);
    };
  }, []);

  const submitPasted = () => {
    if (pasted.trim()) readText(pasted);
  };

  return (
    <div className="session-header add-session glass">
      <div className="session-header-top">
        <h2 className="timeline-title">
          <FileJson className="timeline-title-icon" />
          Add the session JSON or transcript
        </h2>
        <button onClick={onReset} className="btn-secondary header-reset">
          Start over
        </button>
      </div>

      <p className="add-session-hint">
        The recording is loaded below, so you can trim and download it now. Add the JSON whenever
        you have it and the timeline opens here, with the recording kept just as it is. It will be
        read as <strong>{readAs}</strong>, as chosen on the first page.
      </p>
      <p className="add-session-hint">
        No JSON? Add the transcript instead, as a .txt file or pasted, with who spoke at the start of
        each line (<code>User: …</code>, <code>Agent: …</code>). It shows under the audio with its turns,
        next to the recording's silences.
      </p>

      {transcript && (
        <div className="add-session-transcript">
          <MessageSquareText className="btn-icon-sm" />
          <span>
            <strong>{transcript.name}</strong>: {transcript.lines} lines, {transcript.turns}{' '}
            {transcript.turns === 1 ? 'turn' : 'turns'}. Adding another replaces it.
          </span>
          <button className="link-btn" onClick={onRemoveTranscript}>
            <X className="btn-icon-sm" /> Remove
          </button>
        </div>
      )}

      <div className="add-session-pick">
        <button className="btn-primary" onClick={() => inputRef.current?.click()}>
          <Upload className="btn-icon" />
          Select file
        </button>
        <span className="add-session-or">or drop it anywhere on this page, or paste it below</span>
        <input
          ref={inputRef}
          type="file"
          accept=".txt,.json"
          style={{ display: 'none' }}
          onChange={e => {
            const file = e.target.files?.[0];
            if (file) readFile(file);
            e.target.value = '';
          }}
        />
      </div>

      <textarea
        className="paste-textarea add-session-paste"
        placeholder="Paste the raw JSON or the transcript here..."
        value={pasted}
        onChange={e => setPasted(e.target.value)}
        onKeyDown={e => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') submitPasted();
        }}
      />
      <div className="paste-actions">
        <span className="paste-shortcut">{shortcutHint} to process</span>
        <button className="btn-secondary" onClick={submitPasted} disabled={!pasted.trim()}>
          <ClipboardPaste className="btn-icon" />
          Process pasted text
        </button>
      </div>

      {error && <div className="error-message add-session-error">{error}</div>}

      {dragging && (
        <div className="drop-overlay">
          <div className="drop-overlay-inner">
            <Upload className="drop-overlay-icon" />
            <span>Drop the JSON or transcript anywhere</span>
          </div>
        </div>
      )}
    </div>
  );
}
