/**
 * Root mobile shell for the OMFV Phone Companion web app.
 * Designed for 390x844 mobile touchscreens in dark OMFV aesthetic.
 */
import { useCallback, useEffect, useState } from 'react';
import type { CompanionComponentSpec } from '../../shared/companion';
import { AgentPanel } from './AgentPanel';
import { AuthScreen } from './AuthScreen';
import { DisplaySheet } from './DisplaySheet';
import { MiniMap, type PlacementTarget } from './MiniMap';
import { PlaybackBar } from './PlaybackBar';
import { SessionPicker } from './SessionPicker';
import { SuggestionStrip } from './SuggestionStrip';
import { TopBar } from './TopBar';
import { useCompanionStore } from './wsClient';

export function CompanionApp() {
  const status = useCompanionStore((s) => s.status);
  const session = useCompanionStore((s) => s.snapshot.session);
  const suggestions = useCompanionStore((s) => s.snapshot.suggestions.items);

  const [placement, setPlacement] = useState<PlacementTarget | null>(null);
  const [draftPrompt, setDraftPrompt] = useState<{ text: string; seq: number } | null>(null);
  const [displaySheetOpen, setDisplaySheetOpen] = useState(false);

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

  return (
    <div className="c-app" data-testid="companion-app" data-connection={status}>
      <TopBar
        displaySheetOpen={displaySheetOpen}
        onToggleDisplaySheet={() => setDisplaySheetOpen((open) => !open)}
      />

      <main className="c-main">
        {session ? (
          <>
            <MiniMap
              placement={placement}
              onChangePlacementMode={(mode) => setPlacement((p) => (p ? { ...p, mode } : null))}
              onCancelPlacement={() => setPlacement(null)}
            />
            <SuggestionStrip placingKey={placement?.spec.key ?? null} onStartPlace={handleStartPlace} />
          </>
        ) : (
          <SessionPicker onFillPrompt={handleFillPrompt} />
        )}

        <AgentPanel draftPrompt={draftPrompt} onDraftConsumed={handleDraftConsumed} />
      </main>

      <PlaybackBar />

      {displaySheetOpen ? <DisplaySheet onClose={() => setDisplaySheetOpen(false)} /> : null}
    </div>
  );
}
