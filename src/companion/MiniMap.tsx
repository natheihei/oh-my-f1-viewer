/**
 * TV Grid Mini-Map: schematic 24x24 proportional mirror of Desktop OMFV's tile layout.
 *
 * Supports:
 * - Tapping a tile to route audio (if it has a video stream) and open quick actions
 *   (Audio / Make Main / Swap / Close / Attach Error).
 * - Swap mode (tap source tile -> Swap -> tap target tile -> `layout.swap`).
 * - Target-slot placement mode when placing a suggestion (`suggestions.place` with Swap or Replace).
 * - Draft/edited yellow framing in `/build` mode, active audio highlight, and Auto-layout button.
 */
import { Fragment, useEffect, useMemo, useState } from 'react';
import type { CompanionComponentSpec, CompanionTile } from '../../shared/companion';
import { tileTitle, TitleDriver } from './hostShim';
import { callRpc, useCompanionSlice } from './wsClient';

const GRID_COLUMNS = 24;
const GRID_ROWS = 24;

export interface PlacementTarget {
  spec: CompanionComponentSpec;
  mode: 'replace' | 'swap';
}

export function MiniMap({
  placement,
  compactHidden = false,
  onChangePlacementMode,
  onCancelPlacement,
}: {
  placement: PlacementTarget | null;
  compactHidden?: boolean;
  onChangePlacementMode: (mode: 'replace' | 'swap') => void;
  onCancelPlacement: () => void;
}) {
  const layout = useCompanionSlice((s) => s.snapshot.layout);
  const streams = useCompanionSlice((s) => s.snapshot.streams);
  const audio = useCompanionSlice((s) => s.snapshot.audio);
  const volume = useCompanionSlice((s) => s.snapshot.volume);
  const headers = useCompanionSlice((s) => s.snapshot.headers);
  const pointed = useCompanionSlice((s) => s.snapshot.pointed);
  const highlightKey = useCompanionSlice((s) => s.snapshot.suggestions.highlight);
  const build = useCompanionSlice((s) => s.snapshot.build);
  const health = useCompanionSlice((s) => s.snapshot.health);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [swapSourceId, setSwapSourceId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);

  // Clear selection/swap if the tile left the grid.
  useEffect(() => {
    if (selectedId && !layout.tiles.some((t) => t.id === selectedId)) setSelectedId(null);
    if (swapSourceId && !layout.tiles.some((t) => t.id === swapSourceId)) setSwapSourceId(null);
  }, [layout.tiles, selectedId, swapSourceId]);

  // Expand automatically when entering suggestion placement mode.
  useEffect(() => {
    if (placement) setCollapsed(false);
  }, [placement]);

  const draftMarks = useMemo(() => {
    if (!build.active) return new Map<string, 'draft' | 'edited'>();
    return new Map(
      build.changes
        .filter((c) => c.change !== 'deleted')
        .map((c) => [c.name, c.change === 'added' ? 'draft' : 'edited'] as const),
    );
  }, [build.active, build.changes]);

  const tileStreams = useMemo(() => {
    const map = new Map<string, { videoId: string; heard: 'on' | 'muted' | null }>();
    for (const sv of Object.values(streams)) {
      if (!sv.tile || sv.quiet) continue;
      const isHeard = audio === sv.id;
      const existing = map.get(sv.tile);
      if (!existing || isHeard) {
        map.set(sv.tile, { videoId: sv.id, heard: isHeard ? (volume === 0 ? 'muted' : 'on') : null });
      }
    }
    return map;
  }, [streams, audio, volume]);

  const brokenTiles = useMemo(() => {
    const set = new Set<string>();
    for (const p of health) {
      if (p.where === 'tile' && (p.state === 'error' || p.state === 'needs_props')) set.add(p.scope);
    }
    return set;
  }, [health]);

  const selectedTile = layout.tiles.find((t) => t.id === selectedId) ?? null;

  const handleTileTap = (tile: CompanionTile) => {
    if (placement) {
      void callRpc('suggestions.place', {
        key: placement.spec.key,
        targetTileId: tile.id,
        mode: placement.mode,
      }).finally(() => {
        onCancelPlacement();
      });
      return;
    }

    if (swapSourceId) {
      if (swapSourceId !== tile.id) {
        void callRpc('layout.swap', { a: swapSourceId, b: tile.id }).catch(() => {});
      }
      setSwapSourceId(null);
      setSelectedId(tile.id);
      return;
    }

    const streamInfo = tileStreams.get(tile.id);
    if (streamInfo && streamInfo.heard !== 'on') {
      void callRpc('audio.set', { video: streamInfo.videoId }).catch(() => {});
      if (streamInfo.heard === 'muted') void callRpc('audio.toggleMute').catch(() => {});
    }
    setSelectedId((prev) => (prev === tile.id ? null : tile.id));
  };

  const effectiveCollapsed = collapsed || (compactHidden && !placement);

  if (layout.tiles.length === 0) {
    return (
      <section
        className="c-minimap-section"
        data-testid="companion-minimap"
        data-collapsed={effectiveCollapsed ? 'true' : 'false'}
      >
        <div className="c-section-head">
          <span>TV GRID · EMPTY</span>
        </div>
      </section>
    );
  }

  return (
    <section
      className={`c-minimap-section ${placement ? 'c-minimap-placing' : ''}`}
      data-testid="companion-minimap"
      data-collapsed={effectiveCollapsed ? 'true' : 'false'}
    >
      <div className="c-section-head">
        <button
          type="button"
          className="c-section-toggle"
          aria-expanded={!effectiveCollapsed}
          onClick={() => {
            if (compactHidden && !placement) {
              setCollapsed(false);
            } else {
              setCollapsed((c) => !c);
            }
          }}
        >
          <span>{effectiveCollapsed ? '▸' : '▾'}</span>
          <span>
            TV GRID · {layout.tiles.length} {layout.tiles.length === 1 ? 'TILE' : 'TILES'}
          </span>
        </button>
        <div className="c-section-head-actions">
          {swapSourceId ? (
            <button type="button" className="c-mini-btn" onClick={() => setSwapSourceId(null)}>
              CANCEL SWAP
            </button>
          ) : null}
          <button
            type="button"
            className="c-mini-btn"
            data-testid="companion-auto-layout"
            onClick={() => void callRpc('layout.autoLayout').catch(() => {})}
          >
            AUTO-LAYOUT
          </button>
        </div>
      </div>

      {placement ? (
        <div className="c-place-banner" data-testid="companion-place-banner">
          <div className="c-place-banner-text">
            Tap a TV tile to {placement.mode}: <strong>{placement.spec.label}</strong>
          </div>
          <div className="c-place-banner-actions">
            <button
              type="button"
              className={`c-mini-btn ${placement.mode === 'replace' ? 'c-mini-btn-on' : ''}`}
              onClick={() => onChangePlacementMode('replace')}
            >
              REPLACE
            </button>
            <button
              type="button"
              className={`c-mini-btn ${placement.mode === 'swap' ? 'c-mini-btn-on' : ''}`}
              onClick={() => onChangePlacementMode('swap')}
            >
              SWAP
            </button>
            <button type="button" className="c-mini-btn" onClick={onCancelPlacement}>
              CANCEL
            </button>
          </div>
        </div>
      ) : null}

      {!effectiveCollapsed ? (
        <>
          <div className="c-minimap-canvas" role="group" aria-label="TV layout mini-map">
            {layout.tiles.map((tile) => {
              const title = tileTitle(tile.component, headers[tile.id]);
              const streamInfo = tileStreams.get(tile.id);
              const headerAudio = headers[tile.id]?.audio ?? streamInfo?.heard ?? null;
              const isAudio = headerAudio === 'on';
              const isMutedAudio = headerAudio === 'muted';
              const isMain = layout.main === tile.id;
              const isSelected = selectedId === tile.id;
              const isSwapSource = swapSourceId === tile.id;
              const isPointed = pointed === tile.id || (highlightKey != null && tile.component.key === highlightKey);
              const mark = draftMarks.get(tile.component.type);
              const hasError = brokenTiles.has(tile.id);

              return (
                <button
                  key={tile.id}
                  type="button"
                  className={[
                    'c-minimap-tile',
                    isAudio ? 'c-minimap-tile-audio' : '',
                    isSelected ? 'c-minimap-tile-selected' : '',
                    isSwapSource ? 'c-minimap-tile-swap' : '',
                    isPointed ? 'c-minimap-tile-pointed' : '',
                    mark ? 'c-minimap-tile-draft' : '',
                    hasError ? 'c-minimap-tile-error' : '',
                    placement ? 'c-minimap-tile-target' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  style={{
                    left: `${(tile.x / GRID_COLUMNS) * 100}%`,
                    top: `${(tile.y / GRID_ROWS) * 100}%`,
                    width: `${(tile.w / GRID_COLUMNS) * 100}%`,
                    height: `${(tile.h / GRID_ROWS) * 100}%`,
                  }}
                  data-testid="companion-minimap-tile"
                  data-tile-id={tile.id}
                  data-audio={headerAudio ?? undefined}
                  data-draft={mark}
                  onClick={() => handleTileTap(tile)}
                >
                  <span className="c-minimap-tile-label">
                    {title.title ? (
                      <>
                        {title.title.name ? <span className="c-minimap-name">{title.title.name} </span> : null}
                        {title.title.drivers.map((d, i) => (
                          <Fragment key={String(d)}>
                            {i > 0 ? ' · ' : null}
                            <TitleDriver driver={d} />
                          </Fragment>
                        ))}
                      </>
                    ) : (
                      title.label
                    )}
                  </span>
                  <span className="c-minimap-badges">
                    {isAudio ? <span className="c-badge c-badge-ink">AUD</span> : null}
                    {isMutedAudio ? <span className="c-badge">MUTE</span> : null}
                    {isMain ? <span className="c-badge">MAIN</span> : null}
                    {mark ? <span className="c-badge c-badge-build">{mark.toUpperCase()}</span> : null}
                    {hasError ? <span className="c-badge c-badge-err">!</span> : null}
                  </span>
                </button>
              );
            })}
          </div>

          {selectedTile && !placement ? (
            <div className="c-tile-actions" data-testid="companion-tile-actions">
              <span className="c-tile-actions-name">{tileTitle(selectedTile.component, headers[selectedTile.id]).label}</span>
              <div className="c-tile-actions-btns">
                {tileStreams.has(selectedTile.id) ? (
                  <button
                    type="button"
                    className={`c-mini-btn ${tileStreams.get(selectedTile.id)?.heard === 'on' ? 'c-mini-btn-on' : ''}`}
                    data-testid="companion-tile-audio"
                    onClick={() => {
                      const info = tileStreams.get(selectedTile.id);
                      if (!info) return;
                      void callRpc('audio.set', { video: info.videoId }).catch(() => {});
                      if (info.heard === 'muted') void callRpc('audio.toggleMute').catch(() => {});
                    }}
                  >
                    AUDIO
                  </button>
                ) : null}
                <button
                  type="button"
                  className={`c-mini-btn ${layout.main === selectedTile.id ? 'c-mini-btn-on' : ''}`}
                  data-testid="companion-tile-main"
                  onClick={() =>
                    void callRpc('layout.setMain', { tile: layout.main === selectedTile.id ? null : selectedTile.id }).catch(() => {})
                  }
                >
                  {layout.main === selectedTile.id ? 'UNMAIN' : 'MAKE MAIN'}
                </button>
                {layout.tiles.length > 1 ? (
                  <button
                    type="button"
                    className={`c-mini-btn ${swapSourceId === selectedTile.id ? 'c-mini-btn-on' : ''}`}
                    data-testid="companion-tile-swap"
                    onClick={() => setSwapSourceId((prev) => (prev === selectedTile.id ? null : selectedTile.id))}
                  >
                    {swapSourceId === selectedTile.id ? 'TAP TARGET…' : 'SWAP'}
                  </button>
                ) : null}
                {brokenTiles.has(selectedTile.id) ? (
                  <button
                    type="button"
                    className="c-mini-btn c-mini-btn-err"
                    onClick={() => void callRpc('health.attach', { scope: selectedTile.id }).catch(() => {})}
                  >
                    ATTACH ERR
                  </button>
                ) : null}
                <button
                  type="button"
                  className="c-mini-btn c-mini-btn-err"
                  data-testid="companion-tile-close"
                  onClick={() => {
                    void callRpc('layout.remove', { tiles: [selectedTile.id] }).catch(() => {});
                    setSelectedId(null);
                  }}
                >
                  CLOSE
                </button>
              </div>
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
