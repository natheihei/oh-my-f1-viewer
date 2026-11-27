import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Meeting, ScheduleSession } from '../../shared/sessionData';

vi.mock('shaka-player/dist/shaka-player.compiled-es2021', () => ({ default: {} }));
vi.mock('gridstack', () => ({ GridStack: {} }));

const { LandingView } = await import('./Landing');
const { landing } = await import('./landingState');

function makeMeeting(key: number, name: string, round: number): Meeting {
  return {
    meeting_key: key,
    meeting_name: name,
    meeting_official_name: null,
    year: 2026,
    round,
    location: null,
    country_key: null,
    country_code: null,
    country_name: null,
    circuit_key: null,
    circuit_short_name: null,
    gmt_offset: null,
    date_start: null,
    date_end: null,
  };
}

function makeSession(key: number, meetingKey: number, name: string, type: string, startIso: string): ScheduleSession {
  const start = Date.parse(startIso);
  return {
    session_key: key,
    meeting_key: meetingKey,
    session_name: name,
    session_type: type,
    year: 2026,
    date_start: start,
    date_end: start + 2 * 3_600_000,
    gmt_offset: null,
    path: null,
  };
}

const schedule = {
  state: 'ready' as const,
  reason: null,
  refreshedAt: null,
  meetings: [makeMeeting(1, 'Qatar Grand Prix', 23)],
  sessions: [
    makeSession(101, 1, 'Qualifying', 'Qualifying', '2026-11-28T18:00:00Z'),
    makeSession(102, 1, 'Race', 'Race', '2026-11-29T16:00:00Z'),
  ],
};

describe('Landing screen (desktop vs Remote TV Mode)', () => {
  beforeEach(() => {
    landing.reset();
  });

  afterEach(() => {
    landing.reset();
  });

  it('keeps desktop non-TV header and adds non-wrapping landing-date class to session timestamps', () => {
    const html = renderToStaticMarkup(createElement(LandingView, { schedule, tvMode: false, connectedCount: 0 }));
    expect(html).toContain('↑ later this season · ↓ finished · click a session to write it below');
    expect(html).toContain('data-testid="landing-jump-now"');
    expect(html).not.toContain('data-testid="landing-tv-header"');
    expect(html).toContain('class="landing-date"');
  });

  it('renders the 10-foot Remote TV Mode header without mouse-click copy when unpaired', () => {
    const html = renderToStaticMarkup(createElement(LandingView, { schedule, tvMode: true, connectedCount: 0 }));
    expect(html).toContain('data-testid="landing-tv-header"');
    expect(html).toContain('REMOTE TV MODE');
    expect(html).toContain('Open /tv on PC to pair your phone');
    expect(html).toContain('for /tv');
    expect(html).not.toContain('click a session to write it below');
    expect(html).not.toContain('data-testid="landing-jump-now"');
    expect(html).not.toContain('companion-dot-on');
    expect(html).toContain('class="landing-date"');
  });

  it('shows green connected status and phone-picker hint in TV Mode once a phone is paired', () => {
    const html = renderToStaticMarkup(createElement(LandingView, { schedule, tvMode: true, connectedCount: 1 }));
    expect(html).toContain('data-testid="landing-tv-header"');
    expect(html).toContain('REMOTE TV MODE');
    expect(html).toContain('Pick a session on your phone');
    expect(html).toContain('companion-dot-on');
    expect(html).not.toContain('Open /tv on PC to pair your phone');
    expect(html).not.toContain('click a session to write it below');
  });
});
