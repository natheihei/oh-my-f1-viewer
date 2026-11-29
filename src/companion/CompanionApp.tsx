/**
 * Root mobile shell for the OMFV Phone Companion web app.
 * Designed for 390x844 mobile touchscreens in dark OMFV aesthetic with
 * visualViewport + composer-focus keyboard awareness so typing stays spacious on iOS Safari.
 */
import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import type { CompanionComponentSpec } from '../../shared/companion';
import { AgentPanel } from './AgentPanel';
import { AuthScreen } from './AuthScreen';
import { DisplaySheet } from './DisplaySheet';
import { MiniMap, type PlacementTarget } from './MiniMap';
import { PlaybackBar } from './PlaybackBar';
import { SessionPicker } from './SessionPicker';
import { SuggestionStrip } from './SuggestionStrip';
import { TopBar } from './TopBar';
import { useCompanionSlice } from './wsClient';

export function isViewportShrunkForKeyboard(vvHeight: number, innerHeight: number): boolean {
  return innerHeight > 0 && vvHeight > 0 && vvHeight < innerHeight * 0.78;
}

export function CompanionApp() {
  const status = useCompanionSlice((s) => s.status);
  const session = useCompanionSlice((s) => s.snapshot.session);
  const suggestions = useCompanionSlice((s) => s.snapshot.suggestions.items);

  const [placement, setPlacement] = useState<PlacementTarget | null>(null);
  const [draftPrompt, setDraftPrompt] = useState<{ text: string; seq: number } | null>(null);
  const [displaySheetOpen, setDisplaySheetOpen] = useState(false);
  const [composerFocused, setComposerFocused] = useState(false);
  const [vvHeight, setVvHeight] = useState<number | null>(null);
  const [vvShrunk, setVvShrunk] = useState(false);

  // Sync visualViewport height onto `--vv-height` and keep TopBar pinned at y=0 on iOS Safari.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const vv = window.visualViewport;
    if (!vv) return;

    const syncViewport = () => {
      const nextHeight = Math.round(vv.height);
      setVvHeight(nextHeight > 0 ? nextHeight : null);
      setVvShrunk(isViewportShrunkForKeyboard(nextHeight, window.innerHeight));
      if (window.scrollY !== 0 || window.scrollX !== 0) {
        window.scrollTo(0, 0);
      }
    };

    syncViewport();
    vv.addEventListener('resize', syncViewport);
    vv.addEventListener('scroll', syncViewport);
    window.addEventListener('resize', syncViewport);
    return () => {
      vv.removeEventListener('resize', syncViewport);
      vv.removeEventListener('scroll', syncViewport);
      window.removeEventListener('resize', syncViewport);
    };
  }, []);

  // Cancel placement mode if the target suggestion leaves the strip.
  useEffect(() => {
    if (placement && !suggestions.some((s) => s.key === placement.spec.key)) {
      setPlacement(null);
    }
  }, [placement, suggestions]);

  const handleStartPlace = useCallback((spec: CompanionComponentSpec) => {
    setPlacement((prev) => (prev?.spec.key === spec.key ? null : { spec, mode: 'replace' }));
  }, []);

  const handleFillPrompt = useCallback((text: string) => {
    setDraftPrompt((prev) => ({ text, seq: (prev?.seq ?? 0) + 1 }));
  }, []);

  const handleDraftConsumed = useCallback(() => {
    setDraftPrompt(null);
  }, []);

  if (status === 'unauthorized') {
    return <AuthScreen />;
  }

  const keyboardActive = composerFocused || vvShrunk;
  const showPlayback = Boolean(session && !keyboardActive);

  return (
    <div
      className="c-app"
      data-testid="companion-app"
      data-connection={status}
      data-keyboard={keyboardActive ? 'open' : 'closed'}
      data-playback={showPlayback ? 'shown' : 'hidden'}
      style={vvHeight != null ? ({ '--vv-height': `${vvHeight}px` } as CSSProperties) : undefined}
    >
      <TopBar
        displaySheetOpen={displaySheetOpen}
        onToggleDisplaySheet={() => setDisplaySheetOpen((open) => !open)}
      />

      <main className="c-main">
        {session ? (
          <>
            <MiniMap
              placement={placement}
              compactHidden={keyboardActive}
              onChangePlacementMode={(mode) => setPlacement((p) => (p ? { ...p, mode } : null))}
              onCancelPlacement={() => setPlacement(null)}
            />
            <SuggestionStrip placingKey={placement?.spec.key ?? null} onStartPlace={handleStartPlace} />
          </>
        ) : (
          <SessionPicker onFillPrompt={handleFillPrompt} />
        )}

        <AgentPanel
          draftPrompt={draftPrompt}
          onDraftConsumed={handleDraftConsumed}
          onFocusChange={setComposerFocused}
        />
      </main>

      {!keyboardActive ? <PlaybackBar /> : null}

      {displaySheetOpen ? <DisplaySheet onClose={() => setDisplaySheetOpen(false)} /> : null}
    </div>
  );
}
