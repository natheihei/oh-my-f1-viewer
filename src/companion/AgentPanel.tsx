/**
 * Command Palette & Agent Chat panel for the Phone Companion.
 *
 * Syncs with Desktop OMFV's palette state and provides:
 * - Streaming agent chat history with mention tags, attached error tags, action buttons ("back to <time>"), and fixes
 * - Pending Spoiler Check card (Allow once / Allow for this session / Don't allow) — NEVER leaks SQL or target time
 * - Pending Build Offer card (Switch to build / Stay in view mode) with spoiler warning
 * - Build Mode banner/bar (`build · N changes`, Save, Undo all)
 * - Attached tile errors tray with dismiss
 * - Prompt input with `@` mention picker (tiles, drivers, teams) and `/` command suggestions + Send / Stop button
 */
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { CompanionLookAheadAnswer, CompanionMention, CompanionPaletteEntry, CompanionPromptPart } from '../../shared/companion';
import { fixBusyLabel, fixHandoffReason, fixSurface } from '../../shared/companionSurface';
import { rosterOf } from '../../shared/sessionData';
import { DriverCode, tileTitle } from './hostShim';
import {
  buildAgentPayload,
  matchCompanionCommands,
  mentionQueryAtCursor,
  searchCompanionMentions,
  shortTeamName,
  type CompanionMentionOption,
  type InsertedMention,
} from './mentions';
import { callRpc, useCompanionSlice } from './wsClient';

const ROLE_MARK: Record<CompanionPaletteEntry['role'], string> = {
  user: '>',
  agent: '',
  system: '#',
  error: '!',
};

const SPOILER_ANSWERS: Array<{ answer: CompanionLookAheadAnswer; label: string }> = [
  { answer: 'once', label: 'Allow once' },
  { answer: 'session', label: 'Allow for this session' },
  { answer: 'no', label: "Don't allow" },
];

function offerReason(reason: string): string {
  const text = reason.trim().replace(/[\s.?!]+$/, '');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function RenderedMention({ mention }: { mention: CompanionMention }) {
  const snapshot = useCompanionSlice((s) => s.snapshot);
  if (mention.kind === 'driver') {
    return <DriverCode number={Number(mention.id)} variant="bar" strong tone="inherit" />;
  }
  if (mention.kind === 'team') {
    const driver = rosterOf(snapshot.sessionData).find((d) => d.team_name === mention.id);
    const hex = driver?.team_colour?.replace(/^#/, '');
    const colour = hex && /^[0-9a-f]{6}$/i.test(hex) ? `#${hex}` : 'var(--color-dim)';
    return (
      <span className="team-tag team-tag-strong" style={{ '--team': colour } as CSSProperties}>
        {shortTeamName(mention.id)}
      </span>
    );
  }
  if (mention.kind === 'tile') {
    const tile = snapshot.layout.tiles.find((t) => t.id === mention.id);
    const label = tile ? tileTitle(tile.component, snapshot.headers[tile.id]).label : mention.id;
    return <span className={`tile-tag ${tile ? '' : 'tile-tag-gone'}`}>{label}</span>;
  }
  return <span>{mention.id}</span>;
}

function EntryParts({ parts }: { parts: CompanionPromptPart[] }) {
  return (
    <>
      {parts.map((p, i) => (typeof p === 'string' ? p : <RenderedMention key={i} mention={p} />))}
    </>
  );
}

export function AgentPanel({
  draftPrompt,
  onDraftConsumed,
  onFocusChange,
}: {
  draftPrompt: { text: string; seq: number } | null;
  onDraftConsumed: () => void;
  onFocusChange?: (focused: boolean) => void;
}) {
  const snapshot = useCompanionSlice((s) => s.snapshot);
  const { palette, lookAhead, build, attached, commands, session, agentBusy, desktopHandoff, tv } = snapshot;

  const [input, setInput] = useState('');
  const [cursor, setCursor] = useState(0);
  const [inserted, setInserted] = useState<InsertedMention[]>([]);
  const [sending, setSending] = useState(false);
  const [focused, setFocused] = useState(false);

  const historyRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const busy = palette.busy || agentBusy;

  // Apply draft prompt from SessionPicker.
  useEffect(() => {
    if (!draftPrompt) return;
    setInput(draftPrompt.text);
    setCursor(draftPrompt.text.length);
    setInserted([]);
    inputRef.current?.focus();
    onDraftConsumed();
  }, [draftPrompt, onDraftConsumed]);

  // Clear parent focus state if AgentPanel unmounts (e.g. auth drop/reconnect).
  useEffect(() => () => onFocusChange?.(false), [onFocusChange]);

  // Smoothly auto-resize the multiline composer from 1 line up to ~4 lines (96px max).
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 96)}px`;
  }, [input]);

  // Auto-scroll chat history to newest line.
  useLayoutEffect(() => {
    const el = historyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [palette.entries]);

  const mentionMatch = useMemo(() => mentionQueryAtCursor(input, cursor), [input, cursor]);
  const mentionOptions = useMemo(
    () => (mentionMatch ? searchCompanionMentions(snapshot, mentionMatch.query).slice(0, 12) : []),
    [mentionMatch, snapshot],
  );
  const commandOptions = useMemo(
    () => (mentionOptions.length === 0 ? matchCompanionCommands(input, commands, session != null) : []),
    [mentionOptions.length, input, commands, session],
  );

  const pickMention = (opt: CompanionMentionOption) => {
    if (!mentionMatch) return;
    const token = `@${opt.label}`;
    const before = input.slice(0, mentionMatch.start);
    const after = input.slice(cursor);
    const nextText = `${before}${token} ${after}`;
    const nextCursor = before.length + token.length + 1;
    setInput(nextText);
    setCursor(nextCursor);
    setInserted((prev) => [...prev, { token, mention: { kind: opt.kind, id: opt.id } }]);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(nextCursor, nextCursor);
    });
  };

  const pickCommand = (name: string) => {
    const next = `${name} `;
    setInput(next);
    setCursor(next.length);
    setInserted([]);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(next.length, next.length);
    });
  };

  const submit = async () => {
    const payload = buildAgentPayload(snapshot, input, inserted);
    if (!payload.text && attached.length === 0) return;

    setInput('');
    setCursor(0);
    setInserted([]);
    setSending(true);
    try {
      await callRpc('agent.send', payload);
    } catch {
      // Desktop reports errors via palette entries.
    } finally {
      setSending(false);
    }
  };

  const handleFocus = () => {
    setFocused(true);
    onFocusChange?.(true);
  };

  const handleBlur = () => {
    setFocused(false);
    onFocusChange?.(false);
  };

  const dismissKeyboard = () => {
    inputRef.current?.blur();
    setFocused(false);
    onFocusChange?.(false);
  };

  const stop = () => {
    void callRpc('agent.cancel').catch(() => {});
  };

  const changeCount = build.changes.length;

  return (
    <section className={`c-agent ${build.active ? 'c-agent-building' : ''}`} data-testid="companion-agent">
      {/* Build Mode Banner */}
      {build.active ? (
        <div className="c-build-bar" data-testid="companion-build-bar">
          <span className="c-build-bar-label">
            build · {changeCount} {changeCount === 1 ? 'change' : 'changes'}
          </span>
          <div className="c-build-bar-actions">
            {changeCount === 0 ? (
              <button
                type="button"
                className="c-build-btn"
                data-testid="companion-build-leave"
                onClick={() => void callRpc('build.save').catch(() => {})}
              >
                Leave ×
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="c-build-btn"
                  data-testid="companion-build-undo"
                  onClick={() => void callRpc('build.undo').catch(() => {})}
                >
                  Undo all
                </button>
                <button
                  type="button"
                  className="c-build-btn c-build-btn-save"
                  data-testid="companion-build-save"
                  onClick={() => void callRpc('build.save').catch(() => {})}
                >
                  Save
                </button>
              </>
            )}
          </div>
        </div>
      ) : null}

      {/* Chat History */}
      <div ref={historyRef} className="c-history" data-testid="companion-history">
        {palette.entries.length === 0 ? (
          <div className="c-history-empty">
            {session
              ? 'Ask the agent for feeds, charts, or battles — or type @ to mention a tile/driver and / for commands.'
              : 'Pick a session above or ask the agent to open one (e.g. "2025 Mexico race").'}
          </div>
        ) : (
          palette.entries.map((entry) => (
            <div key={entry.id} className={`c-line c-line-${entry.role}`} data-testid="companion-history-entry">
              <span className="c-line-mark">{ROLE_MARK[entry.role]}</span>
              <div className="c-line-body">
                {entry.attached?.length ? (
                  <span className="c-line-attached">
                    {entry.attached.map((tag) => (
                      <span key={tag.scope} className="c-attach-pill">
                        ! {tag.label}
                      </span>
                    ))}
                  </span>
                ) : null}
                <span>{entry.parts ? <EntryParts parts={entry.parts} /> : entry.text}</span>
                {entry.actionLabel ? (
                  <button
                    type="button"
                    className="c-inline-action"
                    data-testid="companion-entry-action"
                    onClick={() => void callRpc('palette.act', { id: entry.id }).catch(() => {})}
                  >
                    {entry.actionLabel}
                  </button>
                ) : null}
                {entry.fix
                  ? (() => {
                      const isHandoff = (entry.fix.surface ?? fixSurface(entry.fix.command)) === 'desktop-handoff';
                      const handoffReason = isHandoff ? (entry.fix.handoffReason ?? fixHandoffReason(entry.fix.command)) : undefined;
                      const buttonLabel = entry.fix.running
                        ? isHandoff
                          ? fixBusyLabel(entry.fix.command)
                          : entry.fix.busy
                        : isHandoff
                          ? tv.tvMode
                            ? `Exit TV Mode & ${entry.fix.label}`
                            : `${entry.fix.label} on PC`
                          : entry.fix.label;
                      const canCancelRunning = Boolean(entry.fix.running && isHandoff);
                      return (
                        <div
                          className={`c-fix-block ${isHandoff ? 'c-fix-block-handoff' : ''}`}
                          data-testid={isHandoff ? 'companion-fix-card-handoff' : 'companion-fix-card'}
                        >
                          <div className="c-fix-head">
                            {isHandoff ? <span className="c-badge c-badge-pc">PC</span> : null}
                            <div className="c-fix-detail">{entry.fix.detail}</div>
                          </div>
                          {handoffReason ? <div className="c-fix-reason">{handoffReason}</div> : null}
                          {entry.fix.failed ? <div className="c-fix-failed">{entry.fix.failed}</div> : null}
                          <div className="c-fix-actions">
                            <button
                              type="button"
                              className="c-mini-btn c-mini-btn-on"
                              data-testid={isHandoff ? 'companion-fix-handoff' : 'companion-fix-run'}
                              disabled={entry.fix.running}
                              onClick={() => void callRpc('palette.runFix', { id: entry.id }).catch(() => {})}
                            >
                              {buttonLabel}
                            </button>
                            <button
                              type="button"
                              className="c-mini-btn"
                              data-testid="companion-fix-dismiss"
                              disabled={Boolean(entry.fix.running) && !canCancelRunning}
                              onClick={() => void callRpc('palette.dismissFix', { id: entry.id }).catch(() => {})}
                            >
                              {canCancelRunning ? 'Cancel' : 'Dismiss'}
                            </button>
                          </div>
                        </div>
                      );
                    })()
                  : null}
              </div>
            </div>
          ))
        )}
      </div>

      {/* Pending Spoiler Check Card (NEVER shows SQL or target time) */}
      {lookAhead.asking ? (
        <div className="c-alert-card c-spoiler-card" data-testid="companion-spoiler-check" role="alertdialog" aria-label="Spoiler check">
          <div className="c-alert-text">
            <span className="c-spoiler-label">! spoiler</span> The agent wants to look ahead of where you are.
          </div>
          <div className="c-alert-actions">
            {SPOILER_ANSWERS.map(({ answer, label }) => (
              <button
                key={answer}
                type="button"
                className="c-alert-btn"
                data-testid={`companion-spoiler-${answer}`}
                onClick={() => void callRpc('lookAhead.answer', { answer }).catch(() => {})}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {/* Pending Build Offer Card */}
      {build.offer && !build.active ? (
        <div className="c-alert-card c-build-offer-card" data-testid="companion-build-offer" role="alertdialog" aria-label="Offer of build mode">
          <div className="c-alert-text">
            <div>
              {offerReason(build.offer.reason)} in <span className="c-build-accent">build mode</span>?
            </div>
            <div className="c-alert-sub">
              <span className="c-spoiler-label">! spoiler</span> the build agent looks ahead without asking
            </div>
          </div>
          <div className="c-alert-actions">
            <button
              type="button"
              className="c-alert-btn c-alert-btn-build"
              data-testid="companion-offer-switch"
              onClick={() => void callRpc('build.acceptOffer').catch(() => {})}
            >
              Switch to build
            </button>
            <button
              type="button"
              className="c-alert-btn"
              data-testid="companion-offer-stay"
              onClick={() => void callRpc('build.declineOffer').catch(() => {})}
            >
              Stay in view mode
            </button>
          </div>
        </div>
      ) : null}

      {/* Attached Tile Errors Tray */}
      {attached.length > 0 ? (
        <div className="c-attached-tray" data-testid="companion-attached-tray">
          {attached.map((att) => (
            <span key={att.scope} className="c-attach-pill">
              <span>! {att.report.place.label}</span>
              <button
                type="button"
                className="c-attach-remove"
                aria-label={`Remove ${att.report.place.label}`}
                onClick={() => void callRpc('health.detach', { scope: att.scope }).catch(() => {})}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      ) : null}

      {/* Session Look-Ahead Revoke Tag */}
      {lookAhead.sessionAllowed ? (
        <div className="c-session-ahead-row">
          <button
            type="button"
            className="c-spoiler-revoke"
            data-testid="companion-spoiler-revoke"
            onClick={() => void callRpc('lookAhead.revokeSession').catch(() => {})}
          >
            looks ahead for session · revoke ×
          </button>
        </div>
      ) : null}

      {/* @ Mention Picker */}
      {mentionOptions.length > 0 ? (
        <div className="c-picker-popup" data-testid="companion-mention-picker">
          {mentionOptions.map((opt, idx) => (
            <Fragment key={`${opt.kind}:${opt.id}`}>
              {idx === 0 || mentionOptions[idx - 1].group !== opt.group ? (
                <div className="c-picker-group">{opt.group}</div>
              ) : null}
              <button
                type="button"
                className="c-picker-opt"
                onMouseDown={(e) => {
                  e.preventDefault();
                  pickMention(opt);
                }}
              >
                <span className="c-picker-opt-tag">
                  {opt.colour ? <span className="c-color-bar" style={{ background: opt.colour }} /> : null}
                  <span>{opt.label}</span>
                </span>
                <span className="c-picker-opt-desc">{opt.detail}</span>
              </button>
            </Fragment>
          ))}
        </div>
      ) : commandOptions.length > 0 ? (
        /* / Command Picker */
        <div className="c-picker-popup" data-testid="companion-command-picker">
          {commandOptions.map((cmd) => (
            <button
              key={cmd.name}
              type="button"
              className="c-picker-opt"
              onMouseDown={(e) => {
                e.preventDefault();
                pickCommand(cmd.name);
              }}
            >
              <span className="c-picker-opt-cmd">{cmd.name}</span>
              <span className="c-picker-opt-desc">
                {cmd.description}
                {cmd.warning ? <span className="c-cmd-warn"> ! spoiler: {cmd.warning}</span> : null}
              </span>
            </button>
          ))}
        </div>
      ) : null}

      {/* Desktop Handoff Banner */}
      {desktopHandoff ? (
        <div
          className={`c-alert-card c-handoff-banner ${desktopHandoff.state === 'done' ? 'c-handoff-banner-done' : ''}`}
          data-testid="companion-handoff-banner"
          data-state={desktopHandoff.state}
          role="status"
        >
          <div className="c-handoff-head">
            <span className="c-badge c-badge-pc">PC</span>
            <span className="c-alert-text">
              {desktopHandoff.state === 'active' ? 'Finish on your PC' : 'Done on PC'}
            </span>
          </div>
          {desktopHandoff.state === 'active' && desktopHandoff.detail ? (
            <div className="c-alert-sub">{desktopHandoff.detail}</div>
          ) : null}
          {desktopHandoff.state === 'done' && desktopHandoff.label ? (
            <div className="c-alert-sub">{desktopHandoff.label}</div>
          ) : null}
          <div className="c-alert-actions">
            {desktopHandoff.state === 'done' ? (
              <button
                type="button"
                className="c-alert-btn c-alert-btn-resume"
                data-testid="companion-resume-tv"
                onClick={() => void callRpc('tv.setMode', { tvMode: true }).catch(() => {})}
              >
                Resume TV Mode
              </button>
            ) : null}
            <button
              type="button"
              className="c-alert-btn"
              data-testid="companion-handoff-dismiss"
              onClick={() => void callRpc('palette.dismissHandoff').catch(() => {})}
            >
              {desktopHandoff.state === 'active' ? 'Cancel & Close on PC' : 'Dismiss'}
            </button>
          </div>
        </div>
      ) : null}

      {/* Prompt Composer Row (div + textarea outside <form> to suppress iOS Safari AutoFill bar) */}
      <div className="c-input-row">
        <span className={`c-prompt-mark ${busy ? 'c-prompt-busy' : ''}`}>{busy ? '…' : '>'}</span>
        <textarea
          ref={inputRef}
          rows={1}
          className="c-chat-input"
          data-testid="companion-chat-input"
          name="omfv-prompt"
          autoComplete="off"
          autoCorrect="on"
          autoCapitalize="sentences"
          spellCheck={true}
          enterKeyHint="send"
          inputMode="text"
          data-1p-ignore="true"
          data-lpignore="true"
          data-form-type="other"
          placeholder={
            build.active
              ? 'describe a tile to build or change…'
              : session
                ? 'ask agent, @mention, or /command…'
                : 'name a session, or / for commands…'
          }
          value={input}
          onFocus={handleFocus}
          onBlur={handleBlur}
          onChange={(e) => {
            setInput(e.target.value);
            setCursor(e.target.selectionStart ?? e.target.value.length);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
          onClick={(e) => setCursor((e.target as HTMLTextAreaElement).selectionStart ?? input.length)}
          onKeyUp={(e) => setCursor((e.target as HTMLTextAreaElement).selectionStart ?? input.length)}
        />
        {focused ? (
          <button
            type="button"
            className="c-dismiss-btn"
            data-testid="companion-keyboard-dismiss"
            aria-label="Dismiss keyboard"
            onMouseDown={(e) => e.preventDefault()}
            onClick={dismissKeyboard}
          >
            Done
          </button>
        ) : null}
        {busy ? (
          <button
            type="button"
            className="c-send-btn c-stop-btn"
            data-testid="companion-chat-stop"
            onMouseDown={(e) => e.preventDefault()}
            onClick={stop}
          >
            STOP
          </button>
        ) : (
          <button
            type="button"
            className="c-send-btn"
            data-testid="companion-chat-send"
            disabled={sending || (!input.trim() && attached.length === 0)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void submit()}
          >
            SEND
          </button>
        )}
      </div>
    </section>
  );
}
