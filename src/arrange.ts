// Turns the lanes of a Pro Tools session into the tracks LUNA will have.
import type { AudioClip, Crossfade, Lane, Session } from './ptx.ts';

/** Audio for a clip: one file, or two mono files to join into a stereo one. Indexes into the session's files. */
export type Source = readonly [number] | readonly [left: number, right: number];

export interface PlannedClip {
  name: string;
  source: Source;
  /** The channel to take from each of those files; left out when they are used whole. */
  channels?: readonly number[];
  start: number;
  offset: number;
  length: number;
  gain?: number;
  fadeIn?: number;
  fadeOut?: number;
  /** Into the clip that starts where this one ends. */
  crossfade?: Crossfade;
  muted?: true;
}

export interface PlannedTrack {
  name: string;
  stereo: boolean;
  /** Its name in Pro Tools. */
  origin: string;
  /** Whether it is only one channel of the track in Pro Tools. */
  split?: boolean;
  clips: PlannedClip[];
}

const LEFT = /\.L$/i;
const RIGHT = /\.R$/i;

function planned({ file: _, channel: __, ...clip }: AudioClip, source: Source, channels?: readonly number[], name = clip.name): PlannedClip {
  return { ...clip, name, source, ...(channels ? { channels } : {}) };
}

/** Whether a clip plays only part of its file. */
const isPart = (session: Session, { file, channel }: AudioClip): boolean => channel !== undefined || (session.files[file!]?.channels ?? 1) > 1;

const mono = (session: Session, clips: readonly AudioClip[]): PlannedClip[] =>
  clips.flatMap((c) => (c.file === undefined || c.length <= 0 ? [] : [planned(c, [c.file], isPart(session, c) ? [c.channel ?? 0] : undefined)]));

/** What Pro Tools ends the names of a surround track's clips and files with. */
const CHANNEL = /\.(L|C|R|Lc|Rc|Ls|Rs|Cs|Lss|Rss|Lsr|Rsr|LFE|Lw|Rw|Lt[fmrs]|Rt[fmrs]|W|X|Y|Z)$/i;

/** Names for the lanes of a track that comes apart: by channel, or by number when the clips do not say. */
function laneNames(name: string, lanes: readonly Lane[]): string[] {
  const channels = lanes.map(({ clips }) => {
    const found = new Set(clips.map((c) => CHANNEL.exec(c.name)?.[1]));
    return found.size === 1 ? [...found][0] : undefined;
  });
  const clear = channels.every((c) => c !== undefined) && new Set(channels).size === lanes.length;
  return lanes.map((_, i) => `${name} ${clear ? channels[i] : i + 1}`);
}

/** The clips of a stereo track from its two lanes, or undefined when they do not match. */
function pair(session: Session, first: Lane, second: Lane): PlannedClip[] | undefined {
  if (first.clips.length !== second.clips.length) return undefined;
  const clips: PlannedClip[] = [];
  for (const [i, a] of first.clips.entries()) {
    const b = second.clips[i]!;
    if (a.start !== b.start || a.offset !== b.offset || a.length !== b.length || a.gain !== b.gain || a.muted !== b.muted) return undefined;
    if (a.length <= 0 || (a.file === undefined && b.file === undefined)) continue;
    if (a.file === undefined || b.file === undefined) return undefined;
    const name = a.name.replace(LEFT, '');
    const channels = [a.channel ?? 0, b.channel ?? 0];
    if (a.file === b.file) {
      // Nearly always a stereo file, whose two channels the lanes play.
      const whole = (session.files[a.file]!.channels ?? 2) === 2 && channels[0] === 0 && channels[1] === 1;
      clips.push(whole ? planned(a, [a.file], undefined, name) : planned(a, [a.file, b.file], channels, name));
      continue;
    }
    const base = (file: number): string => session.files[file]!.name.replace(/\.[^.]+$/, '');
    if (!LEFT.test(base(a.file)) || !RIGHT.test(base(b.file))) return undefined;
    clips.push(planned(a, [a.file, b.file], isPart(session, a) || isPart(session, b) ? channels : undefined, name));
  }
  return clips;
}

export function arrange(session: Session): { tracks: PlannedTrack[]; warnings: string[] } {
  const tracks: PlannedTrack[] = [];
  const warnings: string[] = [];
  const surround: string[] = [];
  const unread = session.lanes.flatMap((l) => l.clips).filter((c) => c.file === undefined).length;
  if (unread) warnings.push(`${unread} clip${unread === 1 ? ' has' : 's have'} no known audio file and will be left out.`);
  for (let i = 0; i < session.lanes.length; ) {
    // Pro Tools does not allow two tracks of the same name, so equal neighbours are one track.
    const { name } = session.lanes[i]!;
    let end = i + 1;
    while (session.lanes[end]?.name === name) end++;
    const lanes = session.lanes.slice(i, end);
    i = end;
    if (lanes.length === 1) {
      tracks.push({ name, stereo: false, clips: mono(session, lanes[0]!.clips), origin: name });
      continue;
    }
    const clips = lanes.length === 2 ? pair(session, lanes[0]!, lanes[1]!) : undefined;
    if (clips) {
      tracks.push({ name, stereo: true, clips, origin: name });
      continue;
    }
    const names = laneNames(name, lanes);
    lanes.forEach((lane, n) => tracks.push({ name: names[n]!, stereo: false, clips: mono(session, lane.clips), origin: name, split: true }));
    if (lanes.length > 2) surround.push(name);
    else warnings.push(`The left and right clips of “${name}” do not match, so it becomes 2 mono tracks.`);
  }
  if (surround.length) warnings.push(`${surround.length} surround track${surround.length === 1 ? ' becomes' : 's become'} one mono track per channel: ${surround.join(', ')}.`);
  const overlaps = tracks.flatMap((t) => t.clips.filter((c) => t.clips.some((o) => o !== c && o.start <= c.start && c.start < o.start + o.length - 1))).length;
  if (overlaps) warnings.push(`${overlaps} clip${overlaps === 1 ? ' starts' : 's start'} on top of another. LUNA plays the later one, which may not be the one Pro Tools plays.`);
  return { tracks, warnings };
}
