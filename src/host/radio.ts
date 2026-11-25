/**
 * Host hook for monitoring a driver's onboard team radio: speech detection,
 * denoising, and low-latency channel-coordinated audio playback.
 * Exported from `src/host/index.ts` (`omfv`) for both installed components and mods.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { TEAM_RADIO_CHANNEL } from '../data/audioChannels';
import {
  acquireDriverMonitor,
  emptyDriverRadioState,
  useRadioConsumerStore,
  type DriverRadioConsumerHandle,
  type DriverRadioState,
  type DriverRadioStatus,
} from '../data/radioMonitor';
import { useLive } from './live';
import { useIsPreview, useTilePlace } from './tile';

export type { DriverRadioState, DriverRadioStatus };

export interface UseDriverRadioOptions {
  /** Output audio channel name (default `'team_radio'`), or `null` for silent detection-only use. */
  channel?: string | null;
  /** Whether to lease `channel` and play audio as soon as the driver speaks. Default `false`. */
  play?: boolean;
  /** Whether played audio uses the DPDFNet2-denoised voice (`true`, default) or raw mono onboard audio (`false`). */
  denoise?: boolean;
  /** Set `false` to pause monitoring without unmounting. Default `true`. */
  enabled?: boolean;
}

/**
 * Monitors a driver's onboard audio stream for team radio speech.
 * Multiple tiles monitoring the same driver automatically share ONE audio stream
 * and ONE ML worker pipeline.
 * Inside a `<PreviewScope>` (e.g. suggestion strip previews), stays `idle` with zero streams, downloads, or leases.
 */
export function useDriverRadio(driver: number | null | undefined, options: UseDriverRadioOptions = {}): DriverRadioState {
  const { channel = TEAM_RADIO_CHANNEL, play = false, denoise = true, enabled = true } = options;
  const isPreview = useIsPreview();
  const place = useTilePlace();
  const reactId = useId();
  const owner = place?.scope ?? `radio-owner-${reactId}`;
  const sessionId = useLive((s) => s.session?.contentId ?? null);
  const driverLabel = useLive((s) => {
    if (driver == null) return undefined;
    const onboard = s.feeds.find((f) => f.kind === 'onboard' && f.number === driver);
    return onboard?.driverCode ?? onboard?.label ?? String(driver);
  });

  const handleRef = useRef<DriverRadioConsumerHandle | null>(null);
  const [consumerId, setConsumerId] = useState<string | null>(null);

  // Keep latest options accessible on initial mount without restarting the stream on option toggles.
  const optsRef = useRef({ owner, label: driverLabel, channel, play, denoise, enabled });
  optsRef.current = { owner, label: driverLabel, channel, play, denoise, enabled };

  useEffect(() => {
    if (isPreview || driver == null || sessionId == null) {
      handleRef.current = null;
      setConsumerId(null);
      return;
    }
    const handle = acquireDriverMonitor(driver, optsRef.current);
    handleRef.current = handle;
    setConsumerId(handle.id);
    return () => {
      handle.release();
      if (handleRef.current === handle) handleRef.current = null;
      setConsumerId((cur) => (cur === handle.id ? null : cur));
    };
  }, [driver, sessionId, isPreview]);

  useEffect(() => {
    handleRef.current?.update({ owner, label: driverLabel, channel, play, denoise, enabled });
  }, [owner, driverLabel, channel, play, denoise, enabled]);

  const snapshot = useRadioConsumerStore((s) => (consumerId != null ? s.snapshots[consumerId] : undefined));
  const fallback = useMemo(() => emptyDriverRadioState(driver ?? null, channel), [driver, channel]);

  return snapshot ?? fallback;
}
