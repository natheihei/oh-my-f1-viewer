/**
 * Named audio output channels, for components and mods. A channel plays one thing at a time, and
 * what plays on it comes from the host: team radio, through `useRadioPlayback` and `host.radio.replay`.
 * `live.audioChannels` says who is on each and who is waiting. Exported from `src/host/index.ts` (`omfv`).
 */
import Type from 'typebox';
import { audioChannelControl, STREAM_CHANNEL, STREAM_DUCK_FACTOR, TEAM_RADIO_CHANNEL, type AudioChannelLease, type AudioChannelView } from '../data/audio-channels';
import { write } from './op';

export { STREAM_CHANNEL, STREAM_DUCK_FACTOR, TEAM_RADIO_CHANNEL, type AudioChannelLease, type AudioChannelView };

export const audioChannelOps = {
  setChannel: write(
    {
      description:
        "Set a named audio output channel's volume, whether it is muted, or how far it turns the heard video down while it plays. Each given is set and the rest are left. A name not seen before is registered. Not for 'stream': its volume is the master volume.",
      args: Type.Object({
        channel: Type.String({ description: "The channel's name, such as 'team_radio'" }),
        volume: Type.Optional(Type.Number({ minimum: 0, maximum: 1, description: 'Its volume, 0 to 1, multiplied by the master volume' })),
        muted: Type.Optional(Type.Boolean()),
        duck: Type.Optional(Type.Number({ minimum: 0, maximum: 1, description: 'What the heard video is turned down to while this plays, 0 to 1. 1 leaves it alone' })),
      }),
    },
    ({ channel, ...settings }) => audioChannelControl.setChannel(channel, settings),
  ),
};
