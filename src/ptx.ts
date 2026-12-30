// Reads a Pro Tools session file (.ptx, .pts, .ptf): its tracks, audio clips and MIDI notes.
//
// Ported to TypeScript from logic2ableton/protools_parser.py
// (https://github.com/Evilander/logic2ableton), Copyright (c) 2025 evilander, MIT License:
// see licenses/logic2ableton-MIT.txt. Changed since: more is reported, less is assumed.
//
// Avid does not publish the format. Audio positions are samples; MIDI positions are ticks,
// 960,000 to a quarter note.

export interface AudioFile {
  name: string;
  /** Length in samples, 0 when the session does not say. */
  length: number;
  /** How many channels it holds; left out for a mono file. */
  channels?: number;
}

/** A piece of an audio file on a lane, in samples. */
export interface AudioClip {
  name: string;
  /** Index into `Session.files`; undefined when the clip's file is not known. */
  file: number | undefined;
  /** Which channel of the file it plays, from 0; left out for the first. */
  channel?: number;
  /** On the timeline. Has a fraction when the track counts in beats. */
  start: number;
  /** Where in the file it begins. */
  offset: number;
  length: number;
  /** Clip gain in decibels; left out at 0. One that moves is read as its first value. */
  gain?: number;
  /** Lengths of its fades. */
  fadeIn?: number;
  fadeOut?: number;
  /** A crossfade into the next clip, which starts where this one ends. */
  crossfade?: Crossfade;
  /** Whether the clip itself is muted, not its track. */
  muted?: true;
}

export interface Crossfade {
  /** How much of it comes before the edit. */
  before: number;
  length: number;
}

/** One channel of a Pro Tools track: a stereo track is two lanes with the same name. */
export interface Lane {
  name: string;
  clips: AudioClip[];
}

/** A note, in quarter notes from the start of the session. */
export interface Note {
  pitch: number;
  start: number;
  length: number;
  velocity: number;
}

/** A controller's value from a beat on; without a number, the pitch bend, from -8192 to 8191. */
export interface Control {
  number?: number;
  start: number;
  value: number;
}

export interface MidiTrack {
  name: string;
  notes: Note[];
  /** Left out when there are none. */
  controls?: Control[];
}

/** A value from this position on; LUNA and Pro Tools draw a line to the next one. */
export interface Point {
  /** In samples, like clips. */
  at: number;
  value: number;
}

/** A track's fader, mute and pans over time. One that never moves is a single point. */
export interface Mix {
  /** Decibels. */
  gain: Point[];
  /** 1 while muted. */
  mute: Point[];
  /** One list for each channel, -100 (left) to 100 (right). None when the track has no pan. */
  pans: Point[][];
}

export interface Look {
  comment: string;
  /** A Pro Tools color number; undefined for the default color. */
  color: number | undefined;
}

/** A plugin on a track. */
export interface Insert {
  /** The letter of its slot, from A. */
  slot: string;
  /** Undefined when the session does not say clearly. */
  name: string | undefined;
  /** The four-letter code of its maker, such as FabF. */
  maker?: string;
  /** The plugin's own four-letter code, which its AU or VST version can have too. */
  product?: string;
  /** Left out for one that is on. A plugin can be both; then it is inactive. */
  state?: 'bypassed' | 'inactive';
  /** The values of its controls in the plugin's own order, when it saves them as a plain list. */
  settings?: number[];
  /** The name of each of those, for the plugins that save them. */
  settingNames?: string[];
}

/** A bus or a hardware output. Whatever plays into it and whatever receives it name the same one. */
export interface Path {
  name: string;
  id: string;
}

export interface Send {
  /** From 0 to 9. */
  slot: number;
  to: Path;
  /** It takes the sound before the track's fader. */
  preFader: boolean;
  mix: Mix | undefined;
}

/** Where a track's sound comes from and goes. */
export interface Route {
  /** The path an aux track or routing folder receives. */
  input: string | undefined;
  outputs: Path[];
  sends: Send[];
}

/** An aux track or Master Fader that something imported plays into. */
export interface AuxTrack {
  name: string;
  stereo: boolean;
  /** A Master Fader: it receives what others send to its own output. */
  master: boolean;
}

export interface Folder {
  name: string;
  /** A routing folder, which its tracks play through; a basic one only groups them. */
  routing: boolean;
  /** The names of the tracks and folders directly in it, in order. */
  contents: string[];
}

/** Beats are quarter notes from the start of the session. */
export interface Tempo {
  beat: number;
  bpm: number;
}

export interface Meter {
  beat: number;
  numerator: number;
  denominator: number;
}

export interface Key {
  beat: number;
  /** 1 to 7 sharps, or -1 to -7 for flats. */
  sharps: number;
  minor: boolean;
}

export interface Marker {
  name: string;
  /** In samples, like clips. */
  at: number;
}

export interface Session {
  version: number;
  sampleRate: number;
  files: AudioFile[];
  lanes: Lane[];
  midi: MidiTrack[];
  /** By track name. */
  mix: Map<string, Mix>;
  markers: Marker[];
  /** By track name. */
  looks: Map<string, Look>;
  /** The plugins of each track that has any, folders and aux tracks too, by track name. */
  plugins: Map<string, Insert[]>;
  folders: Folder[];
  buses: AuxTrack[];
  /** By track name. */
  routes: Map<string, Route>;
  /** The names of all tracks and folders, in the order Pro Tools shows them. */
  order: string[];
  /** From the start on. Empty when they could not be read. */
  tempos: Tempo[];
  meters: Meter[];
  keys: Key[];
  /** What could not be read, in words for the user. */
  warnings: string[];
  /** What to tell about tracks that are not in `lanes`, `midi`, `folders` or `buses`. */
  leftOut: string[];
}

export class PtxError extends Error {}

const BITCODE = '0010111100101011';
const HEADER = 0x14;
const TICKS_PER_QUARTER = 960_000;
const ZERO_TICKS = 0xe8d4a51000; // 10^12: where MIDI positions count from
/** Set on a position that counts ticks from ZERO_TICKS; without it, a position counts samples. */
const IN_TICKS = 0x40;
const MAX_NOTES = 1_000_000;
const MAX_DEPTH = 64;
const MAX_GROUP_DEPTH = 16;
const MAX_GROUPS = 100_000;

interface Block {
  type: number;
  /** Where its content type is: positions inside a block count from here. */
  at: number;
  size: number;
  children: Block[];
}

/** Undo the XOR that hides everything after the header. */
export function decode(raw: Uint8Array): Uint8Array {
  if (raw.length < HEADER || raw[0] !== 0x03 || String.fromCharCode(...raw.subarray(1, 17)) !== BITCODE) {
    throw new PtxError('This is not a Pro Tools session file.');
  }
  const scheme = raw[0x12]!;
  if (scheme !== 0x01 && scheme !== 0x05) throw new PtxError(`This session uses a Pro Tools format that is not supported (${scheme}).`);
  const modern = scheme === 0x05; // Pro Tools 10 and later
  let step = 0;
  while (step < 255 && ((step * (modern ? 11 : 53)) & 0xff) !== raw[0x13]) step++;
  if (modern) step = -step & 0xff;
  const out = raw.slice();
  for (let i = HEADER; i < out.length; i++) out[i]! ^= ((modern ? i >> 12 : i) * step) & 0xff;
  return out;
}

class Reader {
  private readonly view: DataView;
  private readonly little: boolean;
  private readonly text = new TextDecoder();

  readonly data: Uint8Array;

  constructor(data: Uint8Array) {
    this.data = data;
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    this.little = data[0x11] === 0;
  }

  u8(at: number): number { return this.view.getUint8(at); }
  u16(at: number): number { return this.view.getUint16(at, this.little); }
  u32(at: number): number { return this.view.getUint32(at, this.little); }
  u40(at: number): number {
    return this.little ? this.u32(at) + this.u8(at + 4) * 2 ** 32 : this.u8(at) * 2 ** 32 + this.u32(at + 1);
  }
  u64(at: number): number { return Number(this.view.getBigUint64(at, this.little)); }

  i16(at: number): number { return this.view.getInt16(at, this.little); }
  f32(at: number): number { return this.view.getFloat32(at, this.little); }
  f64(at: number): number { return this.view.getFloat64(at, this.little); }

  /** A string with its length in front, and where it ends. */
  string(at: number): { text: string; end: number } {
    const end = at + 4 + this.u32(at);
    if (end > this.data.length) throw new RangeError('string runs past the end');
    return { text: this.text.decode(this.data.subarray(at + 4, end)), end };
  }

  /** Three numbers whose widths are packed in the bytes before them; always little-endian. */
  range(at: number): { start: number; offset: number; length: number } {
    const order = this.little ? [1, 2, 3] : [4, 3, 2];
    let from = at + 5;
    const [offset, length, start] = order.map((i) => {
      const width = this.u8(at + i) >> 4;
      let value = 0;
      if (width <= 5) for (let b = width - 1; b >= 0; b--) value = value * 256 + this.u8(from + b);
      from += width;
      return value;
    }) as [number, number, number];
    return { start, offset, length };
  }

  /** The blocks between two positions, each with the blocks inside it. */
  blocks(from: number, to: number, depth = 0): Block[] {
    const found: Block[] = [];
    for (let i = from; i + 9 <= to; ) {
      const size = this.data[i] === 0x5a && this.u16(i + 1) <= 0xff ? this.u32(i + 3) : 0;
      const at = i + 7;
      if (size < 2 || at + size > to) {
        i++;
        continue;
      }
      const children = depth < MAX_DEPTH ? this.blocks(at + 1, at + size, depth + 1) : [];
      found.push({ type: this.u16(at), at, size, children });
      i = at + size;
    }
    return found;
  }
}

const ofType = (blocks: readonly Block[], ...types: number[]): Block[] => blocks.filter((b) => types.includes(b.type));

/** Every block reached by going down through these types. */
function descend(blocks: readonly Block[], ...types: number[]): Block[] {
  return types.reduce<Block[]>((level, type, i) => ofType(i ? level.flatMap((b) => b.children) : level, type), [...blocks]);
}

function readVersion(r: Reader, blocks: readonly Block[]): number {
  const info = descend(blocks, 0x2067)[0] ?? blocks.flatMap((b) => b.children).find((b) => b.type === 0x2067);
  return info ? 2 + r.u32(info.at + 20) : 0;
}

const AUDIO_CODES = ['WAVE', 'EVAW', 'AIFF', 'FFIA', 'fFXM', 'MXFf'];

function readFiles(r: Reader, blocks: readonly Block[]): AudioFile[] {
  const files: AudioFile[] = [];
  for (const list of ofType(blocks, 0x1004)) {
    const count = r.u32(list.at + 2);
    const names: string[] = [];
    for (const block of ofType(list.children, 0x103a)) {
      let at = block.at + 11;
      while (at + 4 < block.at + block.size && names.length < count) {
        const { text, end } = r.string(at);
        const code = String.fromCharCode(...r.data.subarray(end, end + 4));
        at = end + 9;
        if (text.includes('.grp') || text === 'Audio Files' || text === 'Fade Files') continue;
        if (code.startsWith('\0') ? /\.(wav|aiff?|mxf)$/i.test(text) : AUDIO_CODES.includes(code)) names.push(text);
      }
    }
    // The sample rate, how many channels, the bits in a sample, then the length.
    const facts = descend(list.children, 0x1003, 0x1001).map((b) => ({ length: r.u64(b.at + 8), channels: r.u8(b.at + 6) }));
    names.forEach((name, i) => {
      const { length, channels } = facts[i] ?? { length: 0, channels: 1 };
      files.push({ name, length, ...(channels > 1 ? { channels } : {}) });
    });
  }
  return files;
}

/**
 * Clip gains (worked out from Pro Tools 2026): the first value of each list of points, in
 * decibels, and how many lists have more than one. A clip names its list by number.
 */
function readClipGains(r: Reader, blocks: readonly Block[]): { gains: number[]; moving: number } {
  const block = ofType(blocks, 0x2637)[0];
  const gains: number[] = [];
  let moving = 0;
  if (!block) return { gains, moving };
  const end = block.at + block.size;
  // Each list: 4 bytes, its size, then as in readPoints, but with 4-byte values.
  for (let left = r.u32(block.at + 2), at = block.at + 6; left > 0 && at + 30 <= end; left--) {
    const gain = r.f32(at + 26);
    if (r.u16(at + 14) !== 4 || !(Math.abs(gain) <= 144)) break;
    if (r.u32(at + 10) > 1) moving++;
    gains.push(gain);
    at += 8 + r.u32(at + 4);
  }
  return { gains, moving };
}

/**
 * Where, from the end of its block, a clip says which gain is its own: Pro Tools 2026 writes 16 more
 * bytes after it than older versions. Only the right place holds a gain in the list, or none, for every clip.
 */
function gainPlace(r: Reader, clips: readonly Block[], count: number): number | undefined {
  const fits = (back: number): boolean => clips.every((b) => {
    const inner = b.children[0];
    if (!inner || inner.size < 24) return true;
    const index = r.u32(inner.at + inner.size - back);
    return index === 0xffffffff || index < count;
  });
  return count ? [6, 22].find(fits) : undefined;
}

function gainOf(r: Reader, block: Block, place: number | undefined, gains: readonly number[]): number | undefined {
  const inner = block.children[0];
  return place && inner && inner.size >= 24 ? gains[r.u32(inner.at + inner.size - place)] : undefined;
}

/** The clips in the session's clip list, by index. The timeline refers to them. */
function readClipList(r: Reader, blocks: readonly Block[], files: readonly AudioFile[], gains: readonly number[]): AudioClip[] {
  for (const [list, entry] of [[0x262a, 0x2629], [0x100b, 0x1008]] as const) {
    const entries = descend(blocks, list, entry);
    const place = gainPlace(r, entries, gains.length);
    const clips = entries.map((block): AudioClip => {
      const { text, end } = r.string(block.at + 11);
      const { offset, length, start } = r.range(end);
      const inner = block.children[0];
      const after = inner ? inner.at + inner.size : 0;
      const file = inner ? r.u32(after) : -1;
      const channel = inner && after + 8 <= block.at + block.size ? r.u32(after + 4) : 0;
      const gain = gainOf(r, block, place, gains);
      return { name: text, file: files[file] ? file : undefined, ...(channel ? { channel } : {}), start, offset, length, ...(gain ? { gain } : {}) };
    });
    if (clips.length) return clips;
  }
  return [];
}

const FADE_IN = 3;
const FADE_OUT = 2;
const CROSSFADE = 1;
/** The only shape seen so far: Pro Tools draws it as a straight line. */
const STRAIGHT = 2;

interface Fade extends Crossfade {
  kind: number;
  shape: number;
}

/**
 * Fades (worked out from Pro Tools 2026): how much comes before the edit and the whole length, in
 * samples and with their widths packed in front, then the kind and the shape. Older versions
 * keep each fade as an audio file instead, and list none.
 */
function readFades(r: Reader, blocks: readonly Block[]): Fade[] {
  return descend(blocks, 0x2630, 0x262f).map((block) => {
    const widths = r.u8(block.at + 7);
    let at = block.at + 10;
    const next = (width: number): number => {
      let value = 0;
      for (let i = width - 1; i >= 0; i--) value = value * 256 + r.u8(at + i);
      at += width;
      return value;
    };
    const before = next(widths & 15);
    const length = next(widths >> 4);
    return { before, length, kind: r.u8(at), shape: r.u8(at + 1) };
  });
}

/** Give a fade to the clips at its edit. */
function addFade(clips: readonly AudioClip[], fade: Fade, edit: number): boolean {
  const atEdit = (at: number): boolean => Math.abs(at - edit) < 2;
  const left = clips.find((c) => atEdit(c.start + c.length));
  const right = clips.find((c) => atEdit(c.start));
  if (fade.length <= 0) return false;
  // The fade of a clip group can reach over several clips in it, or meet a clip that has its own.
  const fits = (clip: AudioClip, own: number | undefined): boolean => !own && fade.length < clip.length + 1;
  if (fade.kind === FADE_IN && right && fits(right, right.fadeIn)) right.fadeIn = fade.length;
  else if (fade.kind === FADE_OUT && left && fits(left, left.fadeOut)) left.fadeOut = fade.length;
  else if (fade.kind === CROSSFADE && left && right) left.crossfade = { before: fade.before, length: fade.length };
  else return false;
  return true;
}

/** A clip group on one lane: a window on a lane of its own, which holds clips or more groups. */
interface Group {
  /** Where in that lane it begins, and its length: samples, or ticks. */
  offset: number;
  length: number;
  inTicks: boolean;
  gain: number | undefined;
  lane: Block | undefined;
}

/** What a placement on a lane refers to: 1 for a clip group, which has a list and indexes of its own. */
const isGroup = (r: Reader, place: Block): boolean => place.size > 20 && r.u8(place.at + 20) === 1;

/** Whether a clip or a clip group is muted where it is placed (worked out from Pro Tools 2026). */
const isMuted = (r: Reader, place: Block): boolean => r.u8(place.at + 2) === 1;

/**
 * Clip groups (worked out from sessions of 2022 and later). Each channel of a group is an entry in
 * 0x262c, laid out like a clip, that ends in the number of its set and of its lane in that set. A
 * set (0x2423) names its contents (0x2425), which list the lanes in 0x2428 that belong to it.
 */
function readGroups(r: Reader, blocks: readonly Block[], gains: readonly number[]): Group[] {
  const lanes = descend(blocks, 0x2428, 0x1054, 0x1052);
  const sets = descend(blocks, 0x2424, 0x2423).map((b) => r.u32(b.at + 2));
  const contents = descend(blocks, 0x2426, 0x2425).map((b) => {
    const count = Math.min(r.u32(b.at + 2), Math.floor((b.size - 6) / 5));
    // A flag before each: only 0 has been seen, on audio lanes.
    return Array.from({ length: Math.max(0, count) }, (_, i) => (r.u8(b.at + 6 + i * 5) === 0 ? lanes[r.u32(b.at + 7 + i * 5)] : undefined));
  });
  const entries = descend(blocks, 0x262c, 0x262b);
  const place = gainPlace(r, entries, gains.length);
  return entries.map((block): Group => {
    const { end } = r.string(block.at + 11);
    const { offset, length } = r.range(end);
    const inner = block.children[0];
    const after = inner ? inner.at + inner.size : Infinity;
    const known = after + 7 <= block.at + block.size && offset >= ZERO_TICKS;
    return {
      offset: offset - ZERO_TICKS,
      length,
      inTicks: (r.u8(end + 1) & 1) === 1,
      gain: gainOf(r, block, place, gains),
      lane: known ? contents[sets[r.u32(after + 1)] ?? -1]?.[r.u16(after + 5)] : undefined,
    };
  });
}

/** A place on the timeline; the beat is known only where Pro Tools counts in beats. */
interface Spot {
  samples: number;
  beat?: number;
}

const near = (a: number, b: number): boolean => Math.abs(a - b) < 1;

/** The part of these clips between two positions. A fade goes with the end it was on. */
function between(clips: readonly AudioClip[], from: number, to: number): AudioClip[] {
  const kept: AudioClip[] = [];
  for (const clip of clips) {
    const c = { ...clip };
    // Less than a sample is only rounding.
    if (from - c.start >= 1) {
      c.offset += from - c.start;
      c.length -= from - c.start;
      c.start = from;
      delete c.fadeIn;
    }
    if (c.start + c.length - to >= 1) {
      c.length = to - c.start;
      delete c.fadeOut;
      delete c.crossfade;
    }
    if (c.length >= 1) kept.push(c);
  }
  for (const c of kept) if (c.crossfade && !kept.some((next) => near(next.start, c.start + c.length))) delete c.crossfade;
  return kept;
}

interface Lanes {
  lanes: Lane[];
  /** Clips, groups and fades that could not be read, and fades that are not straight. */
  lost: number;
  lostGroups: number;
  lostFades: number;
  curved: number;
}

function readLanes(r: Reader, blocks: readonly Block[], list: readonly AudioClip[], groups: readonly Group[], toSamples: ((beat: number) => number) | undefined): Lanes {
  const fades = readFades(r, blocks);
  const found: Lanes = { lanes: [], lost: 0, lostGroups: 0, lostFades: 0, curved: 0 };
  let opened = 0;

  /** Inside a group, positions count from the group's own start, and always from ZERO_TICKS. */
  const spotAt = (at: number, origin: Spot | undefined): Spot | undefined => {
    if (!origin) {
      const samples = positionAt(r, at, toSamples);
      if (samples === undefined) return undefined;
      return r.u8(at + 7) & IN_TICKS ? { samples, beat: beatAt(r, at) } : { samples };
    }
    const from = r.u40(at) - ZERO_TICKS;
    if (from < 0) return undefined;
    if ((r.u8(at + 7) & IN_TICKS) === 0) return { samples: origin.samples + from };
    if (!toSamples || origin.beat === undefined) return undefined;
    const beat = origin.beat + from / TICKS_PER_QUARTER;
    return { samples: toSamples(beat), beat };
  };

  /** The clips a group plays, once taken out of it. */
  const ungroup = (group: Group | undefined, at: Spot, depth: number): AudioClip[] => {
    // A damaged file can hold groups that contain themselves.
    if (!group?.lane || depth >= MAX_GROUP_DEPTH || ++opened > MAX_GROUPS || (group.inTicks && (at.beat === undefined || !toSamples))) {
      found.lostGroups++;
      return [];
    }
    let origin: Spot = { samples: at.samples - group.offset };
    let end = at.samples + group.length;
    if (group.inTicks) {
      const beat = at.beat! - group.offset / TICKS_PER_QUARTER;
      origin = { samples: toSamples!(beat), beat };
      end = toSamples!(at.beat! + group.length / TICKS_PER_QUARTER);
    }
    return between(readLane(group.lane, origin, depth + 1), at.samples, end).map((clip) => {
      const gain = (clip.gain ?? 0) + (group.gain ?? 0);
      return gain ? { ...clip, gain } : clip;
    });
  };

  const readLane = (lane: Block, origin: Spot | undefined, depth: number): AudioClip[] => {
    const clips: AudioClip[] = [];
    const edits: { fade: Fade | undefined; at: number }[] = [];
    for (const entry of ofType(lane.children, 0x1050)) {
      const isFade = r.u8(entry.at + 46) === 1;
      for (const place of ofType(entry.children, 0x104f)) {
        const index = r.u32(place.at + 4);
        const spot = spotAt(place.at + 9, origin);
        if (isFade) edits.push({ fade: fades[index], at: spot?.samples ?? -1 });
        else if (!spot) found.lost++;
        else if (isGroup(r, place)) clips.push(...ungroup(groups[index], spot, depth).map((clip) => (isMuted(r, place) ? { ...clip, muted: true as const } : clip)));
        else if (list[index]) clips.push({ ...list[index], start: spot.samples, ...(isMuted(r, place) ? { muted: true as const } : {}) });
        else found.lost++;
      }
    }
    for (const { fade, at } of edits) {
      if (!fade || !addFade(clips, fade, at)) found.lostFades++;
      else if (fade.shape !== STRAIGHT) found.curved++;
    }
    return clips;
  };

  found.lanes = descend(blocks, 0x1054, 0x1052).map((block) => ({ name: r.string(block.at + 2).text, clips: readLane(block, undefined, 0) }));
  return found;
}

/** What a MIDI clip holds before Pro Tools trims it: positions in beats from its own zero. */
interface MidiChunk {
  notes: Note[];
  controls: Control[];
}

/**
 * The controllers and pitch bends in one "MdCDS" list (worked out from Pro Tools sessions of 2026).
 * "Mdss" says which controller they are for, and "MdCD" has a position and a value for each.
 * Undefined for a kind that has not been seen.
 */
function readControls(r: Reader, at: number, end: number): Control[] | undefined {
  // Every part: its name, 2 bytes, then its size.
  const about = at + 11;
  const list = about + 10 + r.u32(about + 6);
  const count = r.u32(list + 10);
  if (count === 0) return [];
  if (r.data[list + 3] !== 0x44 || list + 14 + count * 12 > end) return undefined; // the last D of "MdCD"
  // Older versions leave out the 4 bytes before the kind.
  const what = about + 10 + (r.u32(about + 6) >= 25 ? 4 : 0);
  const [kind, number] = [r.u8(what), r.u8(what + 1)];
  const low = kind === 0 ? -8192 : 0;
  const high = kind === 0 ? 8191 : 127;
  if (kind !== 0 && (kind !== 2 || number > 127)) return undefined;
  const found: Control[] = [];
  for (let i = 0, from = list + 14; i < count; i++, from += 12) {
    const value = r.u32(from + 8) | 0;
    if (value < low || value > high) return undefined;
    found.push({ ...(kind === 0 ? {} : { number }), start: beatAt(r, from), value });
  }
  return found;
}

/** In beats: a note played a little before its clip begins still belongs to it. */
const EARLY = 1 / 8;

interface Midi {
  tracks: MidiTrack[];
  groups: number;
  muted: number;
  lostControls: number;
}

function readMidi(r: Reader, blocks: readonly Block[]): Midi {
  const chunks: MidiChunk[] = [];
  const found: Midi = { tracks: [], groups: 0, muted: 0, lostControls: 0 };
  const isAt = (at: number, name: string): boolean => [...name].every((c, i) => r.data[at + i] === c.charCodeAt(0));
  for (const block of ofType(blocks, 0x2000)) {
    const end = block.at + block.size;
    for (let at = block.at; at + 20 <= end; ) {
      if (isAt(at, 'MdCDS') && at + 40 <= end) {
        const controls = readControls(r, at, end);
        if (!controls) found.lostControls++;
        else for (const c of controls) chunks.at(-1)?.controls.push(c);
        at += 11;
        continue;
      }
      if (!isAt(at, 'MdNLB')) {
        at++;
        continue;
      }
      const count = r.u32(at + 11);
      at += 15;
      const notes: Note[] = [];
      for (let n = 0; n < count && at + 35 <= end; n++, at += 35) {
        notes.push({
          pitch: r.u8(at + 8),
          start: beatAt(r, at),
          length: r.u40(at + 9) / TICKS_PER_QUARTER,
          velocity: Math.max(1, Math.min(127, r.u8(at + 17))),
        });
      }
      chunks.push({ notes, controls: [] });
    }
  }
  if (!chunks.length) return found;

  // A clip plays part of a chunk, and several clips can share one.
  const regions = [...descend(blocks, 0x2634, 0x2633), ...descend(blocks, 0x2002, 0x2001)]
    .flatMap((b) => ofType(b.children, 0x1007, 0x2628))
    .map((b) => {
      let from = 0;
      let to = Infinity;
      if (b.size > 12 && b.size > 11 + r.u32(b.at + 2)) {
        const { offset, length } = r.range(r.string(b.at + 2).end);
        if (length > 0 && offset > ZERO_TICKS / 2) [from, to] = [(offset - ZERO_TICKS) / TICKS_PER_QUARTER, (offset - ZERO_TICKS + length) / TICKS_PER_QUARTER];
      }
      return { chunk: chunks[r.u32(b.at + b.size)], from, to };
    });
  let total = 0;
  found.tracks = descend(blocks, 0x1058, 0x1057).map((block, i): MidiTrack => {
    const notes = new Map<string, Note>();
    const controls: Control[] = [];
    for (const place of descend(block.children, 0x1056, 0x104f)) {
      if (isGroup(r, place)) {
        found.groups++;
        continue;
      }
      if (isMuted(r, place)) {
        found.muted++;
        continue;
      }
      const { chunk, from, to } = regions[r.u32(place.at + 4)] ?? {};
      if (!chunk || from === undefined || to === undefined) continue;
      if ((total += chunk.notes.length + chunk.controls.length) > MAX_NOTES) throw new PtxError('This session has too many MIDI notes.');
      const moved = beatAt(r, place.at + 9) - from;
      for (const note of chunk.notes) {
        const stop = note.start + note.length;
        if (note.pitch > 127 || note.length <= 0 || note.start < from - EARLY || note.start >= to || stop <= from) continue;
        const start = Math.max(0, note.start + moved);
        // Two clips that meet can both hold a note that begins a little early.
        if (stop + moved > start) notes.set(`${note.pitch}/${start.toFixed(4)}`, { ...note, start, length: stop + moved - start });
      }
      // The last value before the clip still holds where it begins.
      const before = new Map<number | undefined, Control>();
      for (const c of chunk.controls) {
        if (c.start < from) before.set(c.number, c);
        else if (c.start <= to) controls.push({ ...c, start: Math.max(0, c.start + moved) });
      }
      for (const c of before.values()) controls.push({ ...c, start: Math.max(0, from + moved) });
    }
    return {
      name: r.string(block.at + 2).text || `MIDI ${i + 1}`,
      notes: [...notes.values()].sort((a, b) => a.start - b.start || a.pitch - b.pitch),
      ...(controls.length ? { controls: controls.sort((a, b) => a.start - b.start) } : {}),
    };
  }).filter((track) => track.notes.length);
  return found;
}

/**
 * The tempo map (not in logic2ableton; worked out from Pro Tools 2019 and 2026 sessions). Each
 * tempo is a "TMS" record: its position, beats per minute and ticks per beat, which must be a
 * quarter note's for the number to mean what LUNA means by tempo. Empty unless all of it can be
 * read: every position after a tempo that is missing would be wrong.
 */
function readTempos(r: Reader, blocks: readonly Block[]): Tempo[] {
  const block = ofType(blocks, 0x2028)[0];
  if (!block) return [];
  const end = block.at + block.size;
  const found: Tempo[] = [];
  for (let at = block.at; at + 45 <= end; at++) {
    if (r.u8(at) !== 0x54 || r.u8(at + 1) !== 0x4d || r.u8(at + 2) !== 0x53) continue; // "TMS"
    const bpm = r.f64(at + 29);
    const beat = beatAt(r, at + 19);
    if (beat >= 0 && r.u64(at + 37) === TICKS_PER_QUARTER && bpm >= 5 && bpm <= 999) found.push({ beat, bpm });
  }
  found.sort((a, b) => a.beat - b.beat);
  if (!found[0] || found.length !== r.u32(block.at + 13)) return [];
  // A session can begin before its first tempo, which then holds from the beginning.
  return [{ ...found[0], beat: 0 }, ...found.slice(1)];
}

/** A position of 7 bytes and a flag that says whether it counts ticks. Undefined when it cannot be placed. */
function positionAt(r: Reader, at: number, toSamples: ((beat: number) => number) | undefined): number | undefined {
  const samples = (r.u8(at + 7) & IN_TICKS) === 0 ? r.u40(at) : toSamples?.(beatAt(r, at));
  return samples !== undefined && samples >= 0 ? samples : undefined;
}

const beatAt = (r: Reader, at: number): number => (r.u40(at) - ZERO_TICKS) / TICKS_PER_QUARTER;

/** How long after the start of the session a beat comes. Before it, the first tempo holds. */
export function beatToSeconds(tempos: readonly Tempo[], beat: number): number {
  if (beat < 0 && tempos[0]) return (beat * 60) / tempos[0].bpm;
  let seconds = 0;
  for (const [i, { beat: from, bpm }] of tempos.entries()) {
    const to = Math.min(beat, tempos[i + 1]?.beat ?? Infinity);
    if (to > from) seconds += ((to - from) * 60) / bpm;
  }
  return seconds;
}

/** The meters (worked out from Pro Tools 2026). A session that never sets one lists none, and is in 4/4. */
function readMeters(r: Reader, blocks: readonly Block[]): Meter[] {
  const block = ofType(blocks, 0x2029)[0];
  if (!block) return [];
  const count = r.u32(block.at + 13);
  if (count === 0) return [{ beat: 0, numerator: 4, denominator: 4 }];
  if (block.at + 17 + count * 36 > block.at + block.size) return [];
  const meters = Array.from({ length: count }, (_, i): Meter => {
    const at = block.at + 17 + i * 36; // position, bar number, then the two numbers
    return { beat: beatAt(r, at), numerator: r.u32(at + 12), denominator: r.u32(at + 16) };
  });
  return meters.every((m) => m.beat >= 0 && m.numerator >= 1 && m.numerator <= 99 && [1, 2, 4, 8, 16, 32, 64].includes(m.denominator)) ? meters : [];
}

/** The key signatures (worked out from Pro Tools 2026). */
function readKeys(r: Reader, blocks: readonly Block[]): { keys: Key[]; lost: number } {
  const keys: Key[] = [];
  let lost = 0;
  for (const block of ofType(ofType(blocks, 0x271b).flatMap((b) => b.children), 0x2433).flatMap((b) => ofType(b.children, 0x2432))) {
    const [major, sharp, count] = [r.u8(block.at + 10), r.u8(block.at + 11), r.u8(block.at + 12)];
    if (major <= 1 && sharp <= 1 && count <= 7) keys.push({ beat: beatAt(r, block.at + 2), sharps: sharp ? count : -count || 0, minor: major === 0 });
    else lost++;
  }
  return { keys, lost };
}

interface NamedTrack {
  name: string;
  /** 1 or 2; undefined for surround. */
  channels: number | undefined;
  kind: number;
}

// The kinds of track seen so far. A routing folder has the kind of an aux track, and so has a click track.
const AUX = 2;
const MASTER = 5;
const INSTRUMENT = 7;

/** Where a track's unique number is, which is how other lists name it. */
const uidAt = (r: Reader, at: number): string => r.data.subarray(at, at + 8).join();

/** Every track of any kind, folders too, by its unique number, in the order they are shown. */
function readTrackList(r: Reader, blocks: readonly Block[]): Map<string, NamedTrack> {
  const tracks = new Map<string, NamedTrack>();
  for (const block of descend(blocks, 0x2519, 0x251a)) {
    const { text, end } = r.string(block.at + 4);
    if (end + 22 > block.at + block.size) continue;
    tracks.set(uidAt(r, end + 10), {
      name: text,
      channels: [1, 2][r.u8(end)],
      kind: r.u8(block.at + 2),
    });
  }
  return tracks;
}

/**
 * A list of points: whether it counts ticks or samples, how many points there are and the bytes in
 * a value. Then runs of points: how many follow the first one, the first one's position and value,
 * and for each that follows, its distance from the first one and its value.
 */
function readPoints(r: Reader, block: Block, toSamples: ((beat: number) => number) | undefined): Point[] | undefined {
  const end = block.at + block.size;
  if (block.size < 30) return undefined;
  const inTicks = r.u16(block.at + 10) === 1;
  const count = r.u32(block.at + 12);
  if (count < 1 || r.u16(block.at + 16) !== 2) return undefined;
  const points: Point[] = [];
  const add = (position: number, value: number): boolean => {
    const beats = (position - ZERO_TICKS) / TICKS_PER_QUARTER;
    const at = !inTicks ? position : beats === 0 ? 0 : (toSamples?.(beats) ?? -1);
    points.push({ at, value });
    return at >= 0 && at >= (points.at(-2)?.at ?? 0);
  };
  for (let at = block.at + 18; points.length < count; ) {
    const more = r.u16(at);
    if (at + 12 + more * 6 > end) return undefined;
    const from = r.u64(at + 2);
    if (!add(from, r.i16(at + 10))) return undefined;
    at += 12;
    for (let i = 0; i < more; i++, at += 6) if (!add(from + r.u32(at), r.i16(at + 4))) return undefined;
  }
  return points.length === count ? points : undefined;
}

const inside = (block: Block, type: number): Block[] => (block.type === type ? [block] : block.children.flatMap((b) => inside(b, type)));

/** The track a mixer strip belongs to: its 0x2619 block has the name of the playlist, then the track's unique number. */
function trackOf(r: Reader, strip: Block, tracks: ReadonlyMap<string, NamedTrack>): NamedTrack | undefined {
  const named = inside(strip, 0x2619)[0];
  return named && tracks.get(uidAt(r, r.string(named.at + 2).end + 11));
}

/**
 * The values in a plugin's 0x1038 block, when it saves them as Avid's own plugins and some of
 * FabFilter's do: after "Complete Controls State", d_ and a double or l_ and a whole number for each
 * control, always big-endian. Universal Audio's have a number after the d_, from 1, and those for UAD-2
 * a number from 0 and a name, as in "d_3: Attack"; zeros fill the text up to 4 bytes. Pro-Q 3 has FabFilter's own list: "FFBS", 1, how many values, and each as a float, all little-endian.
 */
function readSettings(r: Reader, block: Block): { values: number[]; names?: string[] } | undefined {
  const data = r.data.subarray(block.at, block.at + block.size);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const title = 'Complete Controls State';
  const find = (text: string): number => String.fromCharCode(...data.subarray(0, 128)).indexOf(text);
  const list = find('FFBS');
  if (list >= 0) {
    const count = list + 12 <= data.length && view.getUint32(list + 4, true) === 1 ? view.getUint32(list + 8, true) : 0;
    if (!count || list + 12 + count * 4 > data.length) return undefined;
    const values = Array.from({ length: count }, (_, i) => view.getFloat32(list + 12 + i * 4, true));
    return values.every(Number.isFinite) ? { values } : undefined;
  }
  const found = find(title);
  if (found < 0) return undefined;
  const widthAt = (at: number): number => (at + 4 > data.length || data[at + 1] !== 0x5f ? 0 : data[at] === 0x64 ? 8 : data[at] === 0x6c ? 4 : 0);
  let at = found + title.length;
  const latest = at + 32;
  while (at < latest && !widthAt(at)) at++;
  const values: number[] = [];
  const names: string[] = [];
  for (let width = widthAt(at); width; width = widthAt(at)) {
    const length = data.subarray(at, at + 128).indexOf(0);
    const from = at + Math.floor(length / 4) * 4 + 4;
    if (length < 0 || from + width > data.length) return undefined;
    const label = String.fromCharCode(...data.subarray(at + 2, at + length));
    if (/^\d+$/.test(label)) {
      if (Number(label) !== values.length + 1) return undefined;
    } else if (label) {
      const [, number, name] = /^(\d+): (.+)$/.exec(label) ?? [];
      if (!name || Number(number) !== values.length) return undefined;
      names.push(name);
    }
    values.push(width === 8 ? view.getFloat64(from) : view.getInt32(from));
    at = from + width;
  }
  if (!values.length || !values.every(Number.isFinite) || (names.length && names.length !== values.length)) return undefined;
  return names.length ? { values, names } : { values };
}

/**
 * The plugins on each track (worked out from sessions of 2019 to 2024). A strip's 0x2627 block has a
 * block for every slot, in order: 0x2616 for a plugin, 0x2617 around it when it runs once for each
 * channel, or 0x2625 for none. After the 0x2626 in a plugin's 0x2615 comes its number in the
 * session's list of plugins (0x1018). The byte after the 0x2615 is 1 when the plugin is bypassed, and
 * the one after the 0x1038 in its 0x2613 is 0 when it is inactive.
 */
function readPlugins(r: Reader, blocks: readonly Block[], tracks: ReadonlyMap<string, NamedTrack>): Map<string, Insert[]> {
  const list = ofType(blocks, 0x1018)[0];
  const listed = ofType(list?.children ?? [], 0x1017);
  // With one missing, every number after it would name the wrong plugin.
  const known = list && r.u32(list.at + 2) === listed.length ? listed.map((b) => {
    const { text, end } = r.string(b.at + 3);
    // The codes are stored backwards.
    const code = (at: number): string => String.fromCharCode(...[3, 2, 1, 0].map((i) => r.u8(at + i)));
    return { name: text || undefined, maker: code(end), product: code(end + 4) };
  }) : [];
  const plugins = new Map<string, Insert[]>();
  for (const strip of ofType(blocks, 0x2624).flatMap((b) => b.children)) {
    const track = trackOf(r, strip, tracks);
    const rack = inside(strip, 0x2627)[0];
    if (!track || !rack) continue;
    const inserts = rack.children.flatMap((slot, i): Insert[] => {
      const plugin = inside(slot, 0x2616)[0];
      if (!plugin) return [];
      const state = ofType(plugin.children, 0x2615)[0];
      const before = ofType(state?.children ?? [], 0x2626)[0];
      const { name, maker, product } = (before && known[r.u16(before.at + before.size)]) ?? {};
      const settings = ofType(ofType(state?.children ?? [], 0x2613)[0]?.children ?? [], 0x1038)[0];
      const inactive = settings && r.u8(settings.at + settings.size) === 0;
      const values = settings && readSettings(r, settings);
      const bypassed = state && r.u8(state.at + state.size) === 1;
      return [{ slot: String.fromCharCode(65 + i), name, ...(name && maker ? { maker, product } : {}), ...(inactive ? { state: 'inactive' as const } : bypassed ? { state: 'bypassed' as const } : {}), ...(values ? { settings: values.values, ...(values.names ? { settingNames: values.names } : {}) } : {}) }];
    });
    if (inserts.length) plugins.set(track.name, inserts);
  }
  return plugins;
}

/** The fader, the mute and the pans in a 0x260d block, or undefined when it does not make sense. A Master Fader has a fader only. */
function readMix(r: Reader, mixer: Block, { channels, kind }: NamedTrack, toSamples: ((beat: number) => number) | undefined): Mix | undefined {
  const [gain, mute] = ofType(mixer.children, 0x260a);
  // One block for each channel. Newer versions keep surround settings after the pan, and give a
  // mono track a second channel it does not use.
  const pans = ofType(mixer.children, 0x260c).flatMap((b) => ofType(b.children, 0x260a).slice(0, 1)).slice(0, channels ?? 0);
  if (!gain || (!mute && kind !== MASTER)) return undefined;
  const gains = readPoints(r, gain, toSamples)?.map((p) => ({ at: p.at, value: Math.max(-144, p.value / 10) }));
  const mutes = mute ? readPoints(r, mute, toSamples) : [{ at: 0, value: 0 }];
  const sides = pans.map((b) => readPoints(r, b, toSamples)).filter((p) => p !== undefined);
  if (!gains || !mutes || sides.length !== pans.length) return undefined;
  // Values out of range mean that this is not what it seems to be.
  if (gains.some((p) => p.value > 12) || mutes.some((p) => p.value !== 0 && p.value !== 1) || sides.flat().some((p) => Math.abs(p.value) > 100)) return undefined;
  return { gain: gains, mute: mutes, pans: sides };
}

const NO_PATH = [0, 0, 0, 0, 0, 0, 0, 0].join();

/**
 * Where each track plays (worked out from sessions of 2019 to 2026). A strip has a 0x260d block for
 * its own output, how many sends there are, and for each its slot and a 0x260d like the first. The
 * 0x260e blocks in one are the paths it plays to, each with the path's unique number and its name;
 * an empty send has none. After the last, past a list of numbers, comes the path an aux track
 * receives. The first byte of a send's 0x1029 block is 0 when it is pre-fader and 1 when it is not.
 */
function readRoutes(r: Reader, blocks: readonly Block[], tracks: ReadonlyMap<string, NamedTrack>, toSamples: ((beat: number) => number) | undefined): Map<string, Route> {
  const routes = new Map<string, Route>();
  const after = (b: Block): number => b.at + b.size;
  const isPre = (send: Block): boolean => {
    const values = ofType(send.children, 0x1029)[0];
    return !!values && r.u8(values.at + 2) === 0;
  };
  const paths = (mixer: Block): Path[] => ofType(mixer.children, 0x260e).flatMap((b) => {
    const id = b.size > 42 ? uidAt(r, b.at + 14) : NO_PATH;
    return id === NO_PATH ? [] : [{ id, name: r.string(b.at + 38).text }];
  });
  for (const strip of ofType(blocks, 0x2624).flatMap((b) => b.children)) {
    const track = trackOf(r, strip, tracks);
    const mixer = [strip, ...inside(strip, 0x261b)].find((b) => ofType(b.children, 0x260d).length);
    if (!track || !mixer) continue;
    const [main, ...others] = ofType(mixer.children, 0x260d);
    const known = after(main!) + 2 <= after(mixer) && r.u16(after(main!)) === others.length;
    const sends = known ? others.flatMap((b): Send[] => {
      const to = paths(b)[0];
      return to ? [{ slot: r.u16(b.at - 9), to, preFader: isPre(b), mix: readMix(r, b, track, toSamples) }] : [];
    }) : [];
    let input: string | undefined;
    if (known && track.kind === AUX) {
      const at = others.length ? after(others.at(-1)!) : after(main!) + 2;
      const name = at + 4 + r.u16(at + 2) * 4 + 9;
      const end = name + 4 <= after(mixer) ? r.string(name).end : Infinity;
      if (end + 16 <= after(mixer) && r.u32(end + 4) === 0x2a && uidAt(r, end + 8) !== NO_PATH) input = uidAt(r, end + 8);
    }
    routes.set(track.name, { input, outputs: paths(main!), sends });
  }
  return routes;
}

/** The aux tracks and Master Faders that get sound from these tracks, directly or through each other. */
function findBuses(tracks: Iterable<NamedTrack>, routes: ReadonlyMap<string, Route>, playing: ReadonlySet<string>, folders: ReadonlySet<string>): AuxTrack[] {
  const waiting = new Set([...tracks].filter((t) => t.kind === AUX || t.kind === MASTER));
  const sounding = new Set(playing);
  const found = new Set<NamedTrack>();
  for (let more = true; more; ) {
    more = false;
    const outputs = new Set<string>();
    const all = new Set<string>();
    for (const name of sounding) {
      const route = routes.get(name);
      for (const { id } of route?.outputs ?? []) { outputs.add(id); all.add(id); }
      for (const { to } of route?.sends ?? []) all.add(to.id);
    }
    for (const track of waiting) {
      const route = routes.get(track.name);
      const path = track.kind === MASTER ? route?.outputs[0]?.id : route?.input;
      if (!path || !(track.kind === MASTER ? outputs : all).has(path)) continue;
      waiting.delete(track);
      found.add(track);
      sounding.add(track.name);
      more = true;
    }
  }
  return [...tracks].filter((t) => found.has(t) && !folders.has(t.name)).map((t) => ({ name: t.name, stereo: t.channels !== 1, master: t.kind === MASTER }));
}

/**
 * What the mixer keeps for each track (not in logic2ableton; worked out by comparing sessions from
 * Pro Tools 2019 and 2026). A strip's 0x2015 block holds the track's comment, and its color. Its 0x260d block holds the fader, the mute and the pans, each a list
 * of points over time.
 */
function readStrips(r: Reader, blocks: readonly Block[], tracks: ReadonlyMap<string, NamedTrack>, toSamples: ((beat: number) => number) | undefined): { looks: Map<string, Look>; mix: Map<string, Mix> } {
  const looks = new Map<string, Look>();
  const mix = new Map<string, Mix>();
  const after = (b: Block): number => b.at + b.size;
  for (const strip of ofType(blocks, 0x2624).flatMap((b) => b.children)) {
    const block = inside(strip, 0x2015)[0];
    const first = block?.children[0];
    const track = trackOf(r, strip, tracks);
    if (!block || !first || !track) continue;

    const { text, end } = r.string(after(first) + 8);
    if (end + 13 > after(block)) continue;
    // Audio tracks have one more block between the comment and the color.
    const between = block.children.find((b) => b.type === 0x2104 && b.at - 7 === end + 10);
    const color = r.i16((between ? after(between) : end + 10) + 1);
    looks.set(track.name, { comment: text, color: color >= 0 ? color : undefined });

    const mixer = inside(strip, 0x260d)[0];
    if (!mixer) continue;
    const read = readMix(r, mixer, track, toSamples);
    if (read) mix.set(track.name, read);
  }
  return { looks, mix };
}

const split = <T>(list: readonly T[], wanted: (item: T) => boolean): [T[], T[]] => [list.filter(wanted), list.filter((item) => !wanted(item))];

/** Say which tracks there is nothing to import from. */
function leftOut(tracks: Iterable<NamedTrack>, imported: ReadonlySet<string>, stray: string[]): string[] {
  const names = { aux: [] as string[], instrument: [] as string[], other: [] as string[] };
  for (const { name, kind } of tracks) {
    if (!imported.has(name)) names[kind === AUX ? 'aux' : kind === INSTRUMENT ? 'instrument' : 'other'].push(name);
  }
  const line = (list: string[], one: string, many: string): string[] => (list.length ? [`Not imported: ${list.length} ${list.length === 1 ? one : many} (${list.join(', ')}).`] : []);
  return [
    ...line(names.aux, 'aux or click track that nothing here plays into', 'aux or click tracks that nothing here plays into'),
    ...line(names.instrument, 'instrument track without notes', 'instrument tracks without notes'),
    ...line(names.other, 'other track', 'other tracks'),
    ...line(stray, 'MIDI part that is not on a track', 'MIDI parts that are not on a track'),
  ];
}

/** The folders, each with the names of what is directly in it (worked out from Pro Tools 2026). */
function readFolders(r: Reader, blocks: readonly Block[], tracks: ReadonlyMap<string, NamedTrack>): Folder[] {
  const block = ofType(blocks, 0x210c)[0];
  if (!block) return [];
  const end = block.at + block.size;
  let at = block.at + 2;
  const number = (): number => (at += 4, r.u32(at - 4));
  const track = (): NamedTrack | undefined => (at += 17, tracks.get(uidAt(r, at - 8)));
  const folders: Folder[] = [];
  for (let left = number(); left > 0 && at < end; left--) {
    const folder = track();
    const contents: string[] = [];
    for (let inIt = number(); inIt > 0 && at < end; inIt--) contents.push(track()?.name ?? '');
    if (folder) folders.push({ name: folder.name, routing: folder.kind === AUX, contents: contents.filter(Boolean) });
  }
  return folders;
}

/** The markers (worked out from Pro Tools 2019 to 2026 sessions). The same list holds saved views, which have no place. */
function readMarkers(r: Reader, blocks: readonly Block[], toSamples: ((beat: number) => number) | undefined): { markers: Marker[]; lost: number } {
  const markers: Marker[] = [];
  let lost = 0;
  for (const block of descend(blocks, 0x2030, 0x2077)) {
    if ((r.u8(block.at + 5) & 1) === 0) continue;
    const { text, end } = r.string(block.at + 8);
    const at = positionAt(r, end, toSamples);
    if (at !== undefined) markers.push({ name: text, at });
    else lost++;
  }
  return { markers: markers.sort((a, b) => a.at - b.at), lost };
}

export function readBlocks(data: Uint8Array): Block[] {
  return new Reader(data).blocks(HEADER, data.length);
}

export function parsePtx(raw: Uint8Array): Session {
  const data = decode(raw);
  try {
    const r = new Reader(data);
    const blocks = r.blocks(HEADER, data.length);
    const warnings: string[] = [];
    const rate = ofType(blocks, 0x1028)[0];
    const sampleRate = rate ? r.u32(rate.at + 4) : 0;
    // Every position depends on the sample rate, so never guess it.
    if (sampleRate < 32_000 || sampleRate > 384_000) throw new PtxError('The sample rate of this session could not be read.');
    const files = readFiles(r, blocks);
    const tempos = readTempos(r, blocks);
    const toSamples = tempos.length ? (beat: number) => beatToSeconds(tempos, beat) * sampleRate : undefined;
    const { gains, moving } = readClipGains(r, blocks);
    if (moving) warnings.push(`${moving} clip${moving === 1 ? ' has' : 's have'} a clip gain that changes over time. Only its first value is imported.`);
    const { lanes: everyLane, lost, lostGroups, lostFades, curved } = readLanes(r, blocks, readClipList(r, blocks, files, gains), readGroups(r, blocks, gains), toSamples);
    if (lostGroups) warnings.push(`${lostGroups} clip group${lostGroups === 1 ? '' : 's'} could not be read, so the clips in ${lostGroups === 1 ? 'it' : 'them'} are left out.`);
    if (lostFades) warnings.push(`${lostFades} fade${lostFades === 1 ? '' : 's'} could not be read.`);
    if (curved) warnings.push(`${curved} fade${curved === 1 ? ' has' : 's have'} a curve. LUNA gets a straight line of the same length.`);
    if (lost) warnings.push(`${lost} clip${lost === 1 ? '' : 's'} on the timeline could not be read.`);
    const { keys, lost: lostKeys } = readKeys(r, blocks);
    if (lostKeys) warnings.push(`${lostKeys} key signature${lostKeys === 1 ? '' : 's'} could not be read.`);
    const trackList = readTrackList(r, blocks);
    const names = new Set([...trackList.values()].map((t) => t.name));
    // A track's other playlists are lanes too, but only the one that shows has the name of a track.
    const [lanes, hidden] = names.size ? split(everyLane, (l) => names.has(l.name)) : [everyLane, []];
    const playlists = [...new Set(hidden.filter((l) => l.clips.length).map((l) => l.name))];
    if (playlists.length) warnings.push(`${playlists.length} playlist${playlists.length === 1 ? ' that is not showing is' : 's that are not showing are'} left out: ${playlists.join(', ')}.`);
    const { looks, mix } = readStrips(r, blocks, trackList, toSamples);
    if (lanes.some((l) => !mix.has(l.name))) warnings.push('Some faders, pans and mutes could not be read.');
    const { markers, lost: lostMarkers } = readMarkers(r, blocks, toSamples);
    if (lostMarkers) warnings.push(`${lostMarkers} marker${lostMarkers === 1 ? '' : 's'} could not be read.`);
    const folders = readFolders(r, blocks, trackList);
    let plugins = new Map<string, Insert[]>();
    try {
      plugins = readPlugins(r, blocks, trackList);
    } catch (e) {
      // They are only named, so a session can do without them.
      if (!(e instanceof RangeError)) throw e;
      warnings.push('The plugins could not be read, so they are not listed.');
    }
    const { tracks: played, groups: midiGroups, muted: mutedMidi, lostControls } = readMidi(r, blocks);
    if (mutedMidi) warnings.push(`${mutedMidi} muted MIDI clip${mutedMidi === 1 ? ' is' : 's are'} left out.`);
    if (lostControls) warnings.push('Some MIDI controllers could not be read.');
    if (midiGroups) warnings.push(`${midiGroups} MIDI clip group${midiGroups === 1 ? '' : 's'} cannot be imported yet, so the notes in ${midiGroups === 1 ? 'it' : 'them'} are left out.`);
    const [midi, stray] = split(played, (m) => names.has(m.name));
    let routes = new Map<string, Route>();
    try {
      routes = readRoutes(r, blocks, trackList, toSamples);
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
      warnings.push('The routing could not be read, so aux tracks and sends are left out.');
    }
    const buses = findBuses([...trackList.values()], routes, new Set([...lanes, ...midi].map((t) => t.name)), new Set(folders.map((f) => f.name)));
    const imported = new Set([...lanes, ...midi, ...folders, ...buses].map((t) => t.name));
    return { leftOut: leftOut(trackList.values(), imported, stray.map((m) => m.name)), mix, looks, plugins, markers, folders, buses, routes, order: [...trackList.values()].map((t) => t.name), tempos, meters: readMeters(r, blocks), keys, version: readVersion(r, blocks), sampleRate, files, lanes, midi, warnings };
  } catch (e) {
    if (e instanceof RangeError) throw new PtxError('This session file is damaged, or from a Pro Tools version that is not supported.');
    throw e;
  }
}
