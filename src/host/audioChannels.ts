/**
 * Named audio output channels, for components and mods. A channel plays one thing at a time, and
 * what plays on it comes from the host: team radio, through `useRadioPlayback` and `host.radio.replay`.
 * `live.audioChannels` says who is on each and who is waiting. Exported from `src/host/index.ts` (`omfv`).
 */
import Type from 'typebox';
import { audioChannelControl, STREAM_CHANNEL, STREAM_DUCK_FACTOR, TEAM_RADIO_CHANNEL, type AudioChannelLease, type AudioChannelView } from '../data/audioChannels';
import { write } from './op';

export { STREAM_CHANNEL, STREAM_DUCK_FACTOR, TEAM_RADIO_CHANNEL, type AudioChannelLease, type AudioChannelView };

export const audioChannelOps = {
  setChannelVolume: write(
    {
      description: 'Set the relative volume (0 to 1) of a named audio output channel, multiplied by master volume.',
      args: Type.Object({
        channel: Type.String(),
        volume: Type.Number({ minimum: 0, maximum: 1 }),
      }),
    },
    ({ channel, volume }) => audioChannelControl.setChannelVolume(channel, volume),
  ),
  setChannelMuted: write(
    {
      description: 'Mute or unmute a named audio output channel.',
      args: Type.Object({
        channel: Type.String(),
        muted: Type.Boolean(),
      }),
    },
    ({ channel, muted }) => audioChannelControl.setChannelMuted(channel, muted),
  ),
};
