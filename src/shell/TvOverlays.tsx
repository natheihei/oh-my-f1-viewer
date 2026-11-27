/**
 * TV Mode overlays and off-palette `/build` draft staging.
 *
 * 1. `TvDraftStage`: while TV Mode hides the palette (and the optional TV strip is off), keeps any
 *    `/build` draft components mounted inside an in-viewport container placed behind the opaque
 *    `.surface` (`z-index: 0`, `opacity: 1`, `isolation: isolate`). That way Chromium Element Capture
 *    (`takePicture` / `look_at` in `src/host/picture.ts`) and `live.health` still have a live,
 *    full-contrast DOM element to capture without showing any build chrome on the TV.
 * 2. `TvSuggestionStrip`: when TV Mode is active AND `showStripOnTv` is enabled, shows a sleek
 *    translucent suggestion strip along the bottom of the TV display.
 */
import { useMemo } from 'react';
import { ComponentView, host, previewScope, PreviewScope, tilesOf, useLive } from '../host';
import { usePalette } from './palette';
import { previewAspect } from './stripShape';
import { SuggestionStrip } from './SuggestionStrip';

/**
 * Invisible (occluded behind `.surface`) in-viewport staging container for `/build` drafts while
 * TV Mode suppresses the desktop command palette.
 */
export function TvDraftStage() {
  const tvMode = useLive((s) => s.companion.tvMode);
  const showStripOnTv = useLive((s) => s.companion.showStripOnTv);
  const building = useLive((s) => s.build.active);
  const changes = useLive((s) => s.build.changes);
  const items = useLive((s) => s.suggestions.items);
  const layout = useLive((s) => s.layout);
  const panel = usePalette((s) => s.panel);

  const onScreenTypes = useMemo(() => new Set(tilesOf(layout).map((t) => t.component.type)), [layout]);
  const draftTypes = useMemo(
    () => new Set(building ? changes.filter((c) => c.change !== 'deleted').map((c) => c.name) : []),
    [building, changes],
  );

  // When TV Mode is off, CommandPalette mounts SuggestionStrip directly.
  // When TV Mode is on and TvSuggestionStrip is actively visible, it mounts drafts directly.
  const stripVisible = showStripOnTv && items.length > 0 && panel !== 'companion';
  if (!tvMode || !building || stripVisible) return null;

  const staged = items.filter((spec) => draftTypes.has(spec.type) && !onScreenTypes.has(spec.type));
  if (staged.length === 0) return null;

  return (
    <div className="tv-draft-stage" data-testid="tv-draft-stage" aria-hidden="true">
      {staged.map((spec) => (
        <div
          key={spec.key}
          className="tv-draft-stage-item"
          data-draft-type={spec.type}
          style={{ aspectRatio: previewAspect(spec.size?.aspect, 'draft') }}
        >
          <PreviewScope>
            <ComponentView spec={spec} scope={previewScope(spec.key)} fallback={<div className="strip-placeholder">{spec.label}</div>} />
          </PreviewScope>
        </div>
      ))}
    </div>
  );
}

/** Optional translucent suggestion strip along the bottom of the TV when `showStripOnTv` is enabled. */
export function TvSuggestionStrip() {
  const tvMode = useLive((s) => s.companion.tvMode);
  const showStripOnTv = useLive((s) => s.companion.showStripOnTv);
  const items = useLive((s) => s.suggestions.items);
  const panel = usePalette((s) => s.panel);

  if (!tvMode || !showStripOnTv || items.length === 0 || panel === 'companion') return null;

  return (
    <div className="tv-strip" data-testid="tv-strip">
      <SuggestionStrip items={items} onLeave={() => undefined} onEscape={() => host.suggestions.dismiss()} />
    </div>
  );
}
