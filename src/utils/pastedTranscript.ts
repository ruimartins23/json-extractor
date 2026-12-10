import type { ParsedEvent } from './parser';
import { computeTurns } from './turns';

/** A line of a transcript pasted as text, with who said it. */
export interface PastedLine {
  role: string;
  text: string;
  user: boolean;
  /** The turn it belongs to, counted the same way as on the timeline. */
  turn: number;
}

/**
 * "Speaker: what they said", with an optional time in front ("0:12", "[00:01:05]",
 * "0:12 -"). The speaker is a short name that starts with a letter, so a time or a
 * sentence with a colon in it is not taken for one.
 */
const LINE = /^\s*(?:[[(]?\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?[\])]?\s*[-–—]?\s*)?([A-Za-z][\w .'&/()-]{0,39}?)\s*:\s*(.*)$/;
const USER = /^(user|customer|caller|client|human|cx)\b/i;

/**
 * Reads a transcript pasted as text: one line per speaker, each starting with who
 * spoke. A line with no speaker carries on the one before it. Null when it does
 * not read as a conversation, at least two lines with a speaker.
 */
export function parsePastedTranscript(text: string): PastedLine[] | null {
  const lines: Omit<PastedLine, 'turn'>[] = [];
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const match = raw.match(LINE);
    const role = match?.[1].trim();
    if (match && role && role.split(/\s+/).length <= 4) {
      lines.push({ role, text: match[2].trim(), user: USER.test(role) });
    } else if (lines.length > 0) {
      const last = lines[lines.length - 1];
      last.text = `${last.text} ${raw.trim()}`.trim();
    }
  }
  if (lines.length < 2) return null;
  const { turnOf } = computeTurns(
    lines.map(line => ({ type: 'message', messageRole: line.user ? 'user' : 'agent' }) as ParsedEvent),
  );
  return lines.map((line, i) => ({ ...line, turn: turnOf[i] }));
}
