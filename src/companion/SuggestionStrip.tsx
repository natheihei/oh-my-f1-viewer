/**
 * Hybrid Suggestion Strip for the Phone Companion.
 *
 * Renders `snapshot.suggestions.items` natively using `<PreviewScope><ComponentView /></PreviewScope>`:
 * - Chart components (timing_tower, gap_evolution, track_map, car_telemetry, etc.) and interactive
 *   `/build` drafts render natively in React + Canvas 2D on the phone!
 * - Video components (`video`, `battle`, `chase`, etc.) render crisp live `<FeedCard />` cards!
 * - `looksAhead: true` drafts show the `! spoiler` gate + Allow button before mounting!
 *
 * Touch actions per card:
 * - `+ ADD` -> auto-layouts onto TV (`suggestions.add`)
 * - `PLACE` -> enters MiniMap target-slot placement mode (`suggestions.place` Swap/Replace)
 * - Highlighting on TV via `suggestions.highlight` when tapped/selected
 * - `DISMISS` -> dismisses strip (`suggestions.dismiss`)
 */
import { useMemo, useState } from 'react';
import type { CompanionComponentSpec } from '../../shared/companion';
import { ComponentView, PreviewScope, previewScope } from './hostShim';
import { callRpc, useCompanionStore } from './wsClient';

export function SuggestionStrip({
  placingKey,
  onStartPlace,
}: {
  placingKey: string | null;
  onStartPlace: (spec: CompanionComponentSpec) => void;
}) {
  const items = useCompanionStore((s) => s.snapshot.suggestions.items);
  const tiles = useCompanionStore((s) => s.snapshot.layout.tiles);
  const build = useCompanionStore((s) => s.snapshot.build);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const onScreen = useMemo(() => new Set(tiles.map((t) => t.component.key)), [tiles]);
  const drafts = useMemo(() => {
    if (!build.active) return new Map<string, 'draft' | 'edited'>();
    return new Map(
      build.changes
        .filter((c) => c.change !== 'deleted')
        .map((c) => [c.name, c.change === 'added' ? 'draft' : 'edited'] as const),
    );
  }, [build.active, build.changes]);

  if (items.length === 0) return null;

  const handleAdd = async (spec: CompanionComponentSpec) => {
    setErrorMsg(null);
    try {
      await callRpc('suggestions.add', { key: spec.key });
      void callRpc('suggestions.highlight', { key: null }).catch(() => {});
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e));
    }
  };

  const handleDismiss = () => {
    setErrorMsg(null);
    void callRpc('suggestions.dismiss').catch(() => {});
  };

  return (
    <section className="c-strip-section" data-testid="companion-suggestions" aria-label="Suggested tiles">
      <div className="c-section-head">
        <span>
          SUGGESTED · {items.length}
        </span>
        <button
          type="button"
          className="c-mini-btn"
          data-testid="companion-suggestions-dismiss"
          onClick={handleDismiss}
        >
          DISMISS
        </button>
      </div>

      {errorMsg ? <div className="c-strip-error">{errorMsg}</div> : null}

      <div className="c-strip-scroll">
        {items.map((spec) => {
          const present = onScreen.has(spec.key);
          const draft = present ? undefined : drafts.get(spec.type);
          const isPlacing = placingKey === spec.key;

          return (
            <article
              key={spec.key}
              className={`c-strip-card ${draft ? 'c-strip-card-draft' : ''} ${present ? 'c-strip-card-present' : ''} ${isPlacing ? 'c-strip-card-placing' : ''}`}
              data-testid="companion-suggestion-card"
              data-key={spec.key}
              data-type={spec.type}
              data-draft={draft}
              onPointerEnter={() => void callRpc('suggestions.highlight', { key: spec.key }).catch(() => {})}
              onPointerLeave={() => void callRpc('suggestions.highlight', { key: null }).catch(() => {})}
            >
              <div className="c-strip-preview">
                {present ? (
                  <div className="c-strip-onscreen">{spec.label}</div>
                ) : (
                  <PreviewScope>
                    <ComponentView
                      spec={spec}
                      scope={previewScope(spec.key)}
                      fallback={<div className="c-strip-onscreen">{spec.label}</div>}
                    />
                  </PreviewScope>
                )}
              </div>

              <div className="c-strip-footer">
                <div className="c-strip-meta">
                  <span className="c-strip-label" title={spec.label}>
                    {spec.label}
                  </span>
                  {draft ? <span className="c-badge c-badge-build">{draft.toUpperCase()}</span> : null}
                  {present ? <span className="c-badge">ON TV</span> : null}
                </div>
                <div className="c-strip-actions">
                  <button
                    type="button"
                    className="c-mini-btn c-mini-btn-on"
                    data-testid="companion-suggestion-add"
                    onClick={() => void handleAdd(spec)}
                  >
                    {present ? 'REMOVE STRIP' : '+ ADD'}
                  </button>
                  {!present && tiles.length > 0 ? (
                    <button
                      type="button"
                      className={`c-mini-btn ${isPlacing ? 'c-mini-btn-on' : ''}`}
                      data-testid="companion-suggestion-place"
                      onClick={() => onStartPlace(spec)}
                    >
                      PLACE
                    </button>
                  ) : null}
                </div>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
