/**
 * Pure `@` mention search/serialization and `/` slash-command matching for the Phone Companion.
 * Mirrors desktop's `src/shell/mentions.ts` semantics without importing from `src/shell/` or `src/agent/`.
 */
import type { CompanionCommandInfo, CompanionMention, CompanionPromptPart, CompanionSnapshot } from '../../shared/companion';
import { isPhoneCommand } from '../../shared/companionSurface';
import { rosterOf, type DriverEntry } from '../../shared/sessionData';
import { codeOf, tileTitle } from './hostShim';

export interface CompanionMentionOption extends CompanionMention {
  group: 'On screen' | 'Drivers' | 'Teams';
  label: string;
  detail: string;
  colour?: string;
  rank: number;
}

const MAX_QUERY = 30;
const BARE = { tile: 4, driver: 5, team: 6 } as const;

function normalize(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function wordRank(text: string, q: string): number | null {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.includes(q) || text === q) return 1;
  if (words.some((w) => w.startsWith(q)) || text.startsWith(q)) return 3;
  return null;
}

export function shortTeamName(name: string): string {
  const short = name.replace(/\s+(F1 Team|Racing|Team)$/i, '').trim();
  return short || name;
}

export function mentionQueryAtCursor(text: string, cursor: number): { query: string; start: number } | null {
  const before = text.slice(0, cursor);
  const at = before.lastIndexOf('@');
  if (at < 0) return null;
  if (at > 0 && !/[\s([{"'/]/.test(before[at - 1])) return null;
  const query = before.slice(at + 1);
  if (query.length > MAX_QUERY || /[\n@]/.test(query) || /^\s/.test(query)) return null;
  return { query, start: at };
}

function fullName(d: DriverEntry): string {
  return d.first_name && d.last_name ? `${d.first_name} ${d.last_name}` : (d.full_name ?? d.broadcast_name ?? '');
}

function teamColourHex(colour: string | null | undefined): string {
  const hex = colour?.replace(/^#/, '');
  return hex && /^[0-9a-f]{6}$/i.test(hex) ? `#${hex}` : '#8a8a8a';
}

export function searchCompanionMentions(snapshot: CompanionSnapshot, query: string): CompanionMentionOption[] {
  const q = normalize(query).replace(/\s+/g, ' ');
  const qNum = q.replace(/^#/, '');
  const out: CompanionMentionOption[] = [];

  // 1. Tiles on screen
  if (snapshot.session != null) {
    for (const tile of snapshot.layout.tiles) {
      const label = tileTitle(tile.component, snapshot.headers[tile.id]).label;
      const rank = q ? wordRank(normalize(label), q) : BARE.tile;
      if (rank == null) continue;
      out.push({
        kind: 'tile',
        id: tile.id,
        group: 'On screen',
        label,
        detail: q ? 'on screen' : '',
        rank,
      });
    }
  }

  // 2. Drivers from roster
  const drivers = rosterOf(snapshot.sessionData);
  for (const d of drivers) {
    const number = String(d.driver_number);
    const code = normalize(d.name_acronym ?? '');
    const name = normalize(fullName(d));
    const words = name.split(' ').filter(Boolean);
    let rank: number | null = null;
    if (!qNum) rank = BARE.driver;
    else if (/^\d+$/.test(qNum)) rank = number === qNum ? 0 : number.startsWith(qNum) ? 2 : null;
    else if (code === qNum) rank = 0;
    else if (words.includes(qNum) || name === qNum) rank = 1;
    else if (code.startsWith(qNum)) rank = 2;
    else if (words.some((w) => w.startsWith(qNum)) || name.startsWith(qNum)) rank = 3;
    if (rank == null) continue;
    out.push({
      kind: 'driver',
      id: number,
      group: 'Drivers',
      label: d.name_acronym ?? `#${number}`,
      detail: `${fullName(d)}  #${number}`.trim(),
      colour: teamColourHex(d.team_colour),
      rank,
    });
  }

  // 3. Teams from roster
  const teamMap = new Map<string, { name: string; colour: string; drivers: number[] }>();
  for (const d of drivers) {
    if (!d.team_name) continue;
    const existing = teamMap.get(d.team_name) ?? { name: d.team_name, colour: teamColourHex(d.team_colour), drivers: [] };
    existing.drivers.push(d.driver_number);
    teamMap.set(d.team_name, existing);
  }
  for (const team of teamMap.values()) {
    const rank = qNum ? wordRank(normalize(team.name), qNum) : BARE.team;
    if (rank == null) continue;
    out.push({
      kind: 'team',
      id: team.name,
      group: 'Teams',
      label: shortTeamName(team.name),
      detail: `${team.drivers.map((n) => codeOf(n)).join(' · ')}  ${team.name}`.trim(),
      colour: team.colour,
      rank,
    });
  }

  return out.sort((a, b) => a.rank - b.rank || (a.kind === 'driver' && b.kind === 'driver' ? Number(a.id) - Number(b.id) : 0));
}

/** Converts a mention into the exact text format Desktop OMFV's agent expects. */
export function serializeMention(snapshot: CompanionSnapshot, m: CompanionMention): string {
  if (m.kind === 'driver') {
    const num = Number(m.id);
    const code = codeOf(num);
    return code && code !== String(num) ? `${code} (#${num})` : `#${num}`;
  }
  if (m.kind === 'team') {
    const drivers = rosterOf(snapshot.sessionData).filter((d) => d.team_name === m.id);
    const cars = drivers.map((d) => {
      const code = d.name_acronym ?? String(d.driver_number);
      return code && code !== String(d.driver_number) ? `${code} #${d.driver_number}` : `#${d.driver_number}`;
    });
    return cars.length ? `team ${m.id} (${cars.join(', ')})` : `team ${m.id}`;
  }
  if (m.kind === 'tile') {
    const tile = snapshot.layout.tiles.find((t) => t.id === m.id);
    const label = tile ? tileTitle(tile.component, snapshot.headers[tile.id]).label : m.id;
    return `tile "${label}" (${m.id}${tile ? '' : ', closed'})`;
  }
  return m.id;
}

/** Fallback mirrored slash commands shown when desktop hasn't pushed a command list yet. */
export const DEFAULT_COMPANION_COMMANDS: CompanionCommandInfo[] = [
  { name: '/build', description: 'Enter build mode', surface: 'mirrored', takesText: true, warning: 'the agent looks ahead without asking' },
  { name: '/auto-layout', description: 'Re-tile the grid, undoing moves and resizes', surface: 'mirrored' },
  { name: '/close-session', description: 'Close the session and go back to the list of sessions', surface: 'mirrored' },
  { name: '/tv', description: 'Show TV pairing and remote display controls', surface: 'mirrored' },
];

export function matchCompanionCommands(input: string, commands: CompanionCommandInfo[], hasSession: boolean): CompanionCommandInfo[] {
  if (!input.trimStart().startsWith('/')) return [];
  const raw = commands.length > 0 ? commands : hasSession ? DEFAULT_COMPANION_COMMANDS : DEFAULT_COMPANION_COMMANDS.filter((c) => c.name === '/tv');
  const list = raw.filter((c) => (c.surface ? c.surface === 'mirrored' : isPhoneCommand(c.name)));
  const trimmed = input.trim();
  const space = trimmed.search(/\s/);
  const name = (space < 0 ? trimmed : trimmed.slice(0, space)).toLowerCase();
  const rest = space < 0 ? '' : trimmed.slice(space).trim();
  if (rest || /\s$/.test(input)) return list.filter((c) => c.name === name && c.takesText);
  return list.filter((c) => c.name.startsWith(name));
}

export interface InsertedMention {
  token: string;
  mention: CompanionMention;
}

/**
 * Turns user input plus inserted `@label` chips into `{ text, parts }` for `agent.send`.
 */
export function buildAgentPayload(
  snapshot: CompanionSnapshot,
  rawText: string,
  inserted: InsertedMention[],
): { text: string; parts?: CompanionPromptPart[] } {
  if (inserted.length === 0) return { text: rawText.trim() };

  // Replace each tracked token in order of appearance so parts and text align cleanly.
  let remaining = rawText;
  const parts: CompanionPromptPart[] = [];
  const textChunks: string[] = [];

  for (const item of inserted) {
    const idx = remaining.indexOf(item.token);
    if (idx < 0) continue;
    const before = remaining.slice(0, idx);
    if (before) {
      parts.push(before);
      textChunks.push(before);
    }
    parts.push(item.mention);
    textChunks.push(serializeMention(snapshot, item.mention));
    remaining = remaining.slice(idx + item.token.length);
  }
  if (remaining) {
    parts.push(remaining);
    textChunks.push(remaining);
  }

  const trimmedText = textChunks.join('').trim();
  const hasMentions = parts.some((p) => typeof p !== 'string');
  return hasMentions ? { text: trimmedText, parts } : { text: trimmedText };
}
