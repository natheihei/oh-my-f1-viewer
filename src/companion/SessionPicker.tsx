/**
 * Landing / Session Picker shown when no session is open on Desktop OMFV.
 *
 * Lists live, upcoming, and recent finished sessions from `snapshot.schedule`.
 * Tapping a session fills the chat input (or opens immediately via the viewing agent)
 * and never reveals any race outcome (schedule only knows calendar dates).
 */
import { useMemo, useState } from 'react';
import type { Schedule } from '../../shared/sessionData';
import { callRpc, useCompanionStore } from './wsClient';

type Kind = 'race' | 'qualifying' | 'practice';
type Status = 'live' | 'upcoming' | 'past';

interface QuickSession {
  key: number;
  year: number;
  round: number | null;
  meeting: string;
  label: string;
  kind: Kind;
  status: Status;
  startMs: number;
  prompt: string;
}

const HOUR = 3_600_000;
const NOT_A_SESSION = new Set(['show', 'other']);
const dateFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

function kindOf(name: string, type: string): Kind {
  const t = `${name} ${type}`.toLowerCase();
  if (/qualifying|shootout/.test(t)) return 'qualifying';
  if (/race|sprint/.test(t)) return 'race';
  return 'practice';
}

function labelOf(name: string, type: string): string {
  const tail = (name.split(' - ').at(-1) ?? name).trim();
  if (/practice|qualifying|shootout|sprint|race|day/i.test(tail)) return tail;
  const byType: Record<string, string> = {
    race: 'Race',
    sprint: 'Sprint',
    qualifying: 'Qualifying',
    'sprint-qualifying': 'Sprint Qualifying',
  };
  return byType[type.toLowerCase()] ?? tail;
}

export function buildQuickSessions(schedule: Pick<Schedule, 'meetings' | 'sessions'>, now: number): QuickSession[] {
  const meetings = new Map(schedule.meetings.map((m) => [m.meeting_key, m]));
  const list: QuickSession[] = [];

  for (const s of schedule.sessions) {
    if (s.date_start == null || NOT_A_SESSION.has(s.session_type.toLowerCase())) continue;
    const m = meetings.get(s.meeting_key);
    const kind = kindOf(s.session_name, s.session_type);
    const meeting = (m?.meeting_name ?? '').replace(/\s*Grand Prix\s*$/i, '').trim() || (m?.meeting_name ?? '');
    const label = labelOf(s.session_name, s.session_type);
    const endMs = s.date_end != null && s.date_end > s.date_start ? s.date_end : s.date_start + (kind === 'race' ? 2 : 1) * HOUR;
    const status: Status = now < s.date_start ? 'upcoming' : now < endMs ? 'live' : 'past';
    const prompt = `${s.year} ${meeting} ${label.toLowerCase()}`.replace(/\s+/g, ' ').trim();
    list.push({
      key: s.session_key,
      year: s.year,
      round: m?.round ?? null,
      meeting,
      label,
      kind,
      status,
      startMs: s.date_start,
      prompt,
    });
  }

  return list;
}

export function SessionPicker({ onFillPrompt }: { onFillPrompt: (text: string) => void }) {
  const schedule = useCompanionStore((s) => s.snapshot.schedule);
  const countdown = useCompanionStore((s) => s.snapshot.countdown);
  const [filter, setFilter] = useState<'recent' | 'upcoming'>('recent');
  const [expandedKey, setExpandedKey] = useState<number | null>(null);

  const now = Date.now();
  const { live, upcoming, recent } = useMemo(() => {
    const all = buildQuickSessions(schedule, now);
    const liveList = all.filter((s) => s.status === 'live').sort((a, b) => a.startMs - b.startMs);
    const upcomingList = all.filter((s) => s.status === 'upcoming').sort((a, b) => a.startMs - b.startMs).slice(0, 12);
    const recentList = all.filter((s) => s.status === 'past').sort((a, b) => b.startMs - a.startMs).slice(0, 24);
    return { live: liveList, upcoming: upcomingList, recent: recentList };
  }, [schedule, now]);

  const shown = filter === 'upcoming' ? [...live, ...upcoming] : [...live, ...recent];

  const openSessionPrompt = (prompt: string) => {
    void callRpc('agent.send', { text: prompt }).catch(() => {});
  };

  if (countdown) {
    return (
      <section className="c-picker-section" data-testid="companion-session-picker">
        <div className="c-countdown-box">
          <div className="c-countdown-label">WAITING FOR LIVE START</div>
          <div className="c-countdown-title">{countdown.title}</div>
          <button
            type="button"
            className="c-mini-btn"
            onClick={() => void callRpc('session.close').catch(() => {})}
          >
            CANCEL COUNTDOWN
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="c-picker-section" data-testid="companion-session-picker">
      <div className="c-section-head">
        <span>SESSIONS</span>
        <div className="c-section-head-actions">
          <button
            type="button"
            className={`c-mini-btn ${filter === 'recent' ? 'c-mini-btn-on' : ''}`}
            onClick={() => setFilter('recent')}
          >
            RECENT
          </button>
          <button
            type="button"
            className={`c-mini-btn ${filter === 'upcoming' ? 'c-mini-btn-on' : ''}`}
            onClick={() => setFilter('upcoming')}
          >
            UPCOMING
          </button>
        </div>
      </div>

      {shown.length === 0 ? (
        <div className="c-picker-empty">
          {schedule.state === 'loading' ? 'Loading F1 schedule…' : 'Type a session below, e.g. "2025 Mexico race".'}
        </div>
      ) : (
        <div className="c-picker-list">
          {shown.map((item) => {
            const expanded = expandedKey === item.key;
            return (
              <div key={item.key} className={`c-picker-item ${expanded ? 'c-picker-item-open' : ''}`}>
                <button
                  type="button"
                  className="c-picker-row"
                  data-testid="companion-session-row"
                  data-status={item.status}
                  onClick={() => {
                    setExpandedKey(expanded ? null : item.key);
                    onFillPrompt(item.prompt);
                  }}
                >
                  <span className="c-picker-row-main">
                    {item.status === 'live' ? <span className="c-live-badge c-live-edge">LIVE</span> : null}
                    <span className="c-picker-meeting">
                      {item.year} {item.meeting}
                    </span>
                    <span className="c-picker-label">{item.label}</span>
                  </span>
                  <span className="c-picker-date">{dateFmt.format(item.startMs).replace(/,/g, '')}</span>
                </button>
                {expanded ? (
                  <div className="c-picker-expand">
                    <button
                      type="button"
                      className="c-mini-btn c-mini-btn-on"
                      onClick={() => openSessionPrompt(item.prompt)}
                    >
                      OPEN NOW
                    </button>
                    {item.kind === 'race' && item.status !== 'upcoming' ? (
                      <button
                        type="button"
                        className="c-mini-btn"
                        onClick={() => openSessionPrompt(`${item.prompt}, jump to 30 seconds before lights out`)}
                      >
                        LIGHTS OUT
                      </button>
                    ) : null}
                    {item.status === 'live' ? (
                      <button
                        type="button"
                        className="c-mini-btn"
                        onClick={() => openSessionPrompt(`${item.prompt}, from the start`)}
                      >
                        FROM START
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="c-mini-btn"
                      onClick={() => openSessionPrompt(`${item.prompt}, with the timing tower and track map`)}
                    >
                      + TOWER & MAP
                    </button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
