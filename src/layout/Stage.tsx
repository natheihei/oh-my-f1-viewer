/**
 * Where components actually live: a flat layer under the grid, one stable host per tile, keyed by
 * tile id. A tile moving anywhere only changes its host's position, so
 * its component is never remounted. Hosts follow their placeholders every animation frame, which
 * also covers mid-drag and mid-resize. A host sits below its tile's title bar, which the grid draws.
 */
import { useEffect, useRef, type ComponentType } from 'react';
import { titleBarPx, type ComponentSpec } from './model';
import { useLayout } from './store';

export type TileComponent = ComponentType<{ spec: ComponentSpec; tileId: string }>;

const NO_MARKS: Record<string, string> = {};

/**
 * `marks` holds a word for some component types, such as "edited", kept on their hosts as `data-tile-mark`.
 * The grid draws the mark itself: the word in a slot in the tile's header, and the tile framed with its header lit.
 */
export function Stage({
  registry,
  marks = NO_MARKS,
}: {
  registry: Record<string, TileComponent>;
  marks?: Record<string, string>;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const hostsRef = useRef(new Map<string, HTMLDivElement>());
  const tiles = useLayout((s) => s.tiles);

  useEffect(() => {
    let frame = 0;
    const last = new Map<string, string>();
    const follow = () => {
      frame = requestAnimationFrame(follow);
      const root = rootRef.current;
      if (!root) return;
      const origin = root.getBoundingClientRect();
      const bar = titleBarPx(useLayout.getState().scale);
      for (const [id, host] of hostsRef.current) {
        const placeholder = document.querySelector(`.grid-stack-item[gs-id="${CSS.escape(id)}"]`);
        if (!placeholder) continue;
        const r = placeholder.getBoundingClientRect();
        const left = r.left - origin.left;
        const top = r.top - origin.top + bar;
        const height = Math.max(0, r.height - bar);
        const style = `${left}|${top}|${r.width}|${height}`;
        if (last.get(id) === style) continue;
        last.set(id, style);
        host.style.left = `${left}px`;
        host.style.top = `${top}px`;
        host.style.width = `${r.width}px`;
        host.style.height = `${height}px`;
        host.style.visibility = 'visible';
      }
    };
    frame = requestAnimationFrame(follow);
    return () => cancelAnimationFrame(frame);
  }, []);

  return (
    <div ref={rootRef} className="stage" data-testid="stage">
      {tiles.map((tile) => {
        const Component = registry[tile.component.type];
        const mark = marks[tile.component.type];
        return (
          <div
            key={tile.id}
            data-tile={tile.id}
            data-tile-key={tile.component.key}
            data-tile-type={tile.component.type}
            data-tile-mark={mark}
            className="stage-host"
            ref={(el) => {
              if (el) hostsRef.current.set(tile.id, el);
              else hostsRef.current.delete(tile.id);
            }}
          >
            {Component ? <Component spec={tile.component} tileId={tile.id} /> : null}
          </div>
        );
      })}
    </div>
  );
}
