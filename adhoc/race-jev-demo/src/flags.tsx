import React from 'react';
import { Img } from 'remotion';
import at from 'flag-icons/flags/4x3/at.svg';
import au from 'flag-icons/flags/4x3/au.svg';
import az from 'flag-icons/flags/4x3/az.svg';
import be from 'flag-icons/flags/4x3/be.svg';
import bh from 'flag-icons/flags/4x3/bh.svg';
import br from 'flag-icons/flags/4x3/br.svg';
import ca from 'flag-icons/flags/4x3/ca.svg';
import cn from 'flag-icons/flags/4x3/cn.svg';
import es from 'flag-icons/flags/4x3/es.svg';
import gb from 'flag-icons/flags/4x3/gb.svg';
import hu from 'flag-icons/flags/4x3/hu.svg';
import it from 'flag-icons/flags/4x3/it.svg';
import jp from 'flag-icons/flags/4x3/jp.svg';
import mc from 'flag-icons/flags/4x3/mc.svg';
import mx from 'flag-icons/flags/4x3/mx.svg';
import nl from 'flag-icons/flags/4x3/nl.svg';
import qa from 'flag-icons/flags/4x3/qa.svg';
import sa from 'flag-icons/flags/4x3/sa.svg';
import sg from 'flag-icons/flags/4x3/sg.svg';
import us from 'flag-icons/flags/4x3/us.svg';
import { C } from './theme';

// Which country each Grand Prix is named for. The SVGs come straight from flag-icons (4:3), drawn with <Img> rather
// than its CSS classes, because Remotion waits for an <Img> to load before capturing a frame but not for a CSS
// background. A race held away from home keeps its own name's flag: the Bahrain Grand Prix in Malaysia is Bahrain's.
const BY_NAME: [RegExp, string][] = [
  [/bahrain/i, bh],
  [/australian/i, au],
  [/chinese/i, cn],
  [/japanese/i, jp],
  [/miami|united states|las vegas/i, us],
  [/canadian/i, ca],
  [/monaco/i, mc],
  [/barcelona|spanish/i, es],
  [/austrian/i, at],
  [/british/i, gb],
  [/belgian/i, be],
  [/hungarian/i, hu],
  [/dutch/i, nl],
  [/italian/i, it],
  [/azerbaijan/i, az],
  [/singapore/i, sg],
  [/mexico/i, mx],
  [/s[aã]o paulo/i, br],
  [/qatar/i, qa],
  [/saudi/i, sa],
];

export const flagOf = (title: string) => BY_NAME.find(([re]) => re.test(title))?.[1] ?? null;

/** The race's flag at a given height, with a hairline so white flags (Japan) hold their edge on black. */
export const Flag: React.FC<{ title: string; height: number; style?: React.CSSProperties }> = ({ title, height, style }) => {
  const src = flagOf(title);
  if (!src) return null;
  return (
    <Img
      src={src}
      style={{ height, width: (height * 4) / 3, display: 'block', boxShadow: `0 0 0 1px ${C.line}`, flex: 'none', ...style }}
    />
  );
};
