// Builds small .ptx files from the documented layout, so tests need nobody's session.
const bytes = (...parts: (number | number[] | Uint8Array | string)[]): number[] => parts.flatMap((p) => (typeof p === 'number' ? [p] : typeof p === 'string' ? [...new TextEncoder().encode(p)] : [...p]));
const le = (value: number, width: number): number[] => Array.from({ length: width }, (_, i) => Math.floor(value / 256 ** i) % 256);
const text = (s: string): number[] => bytes(le(new TextEncoder().encode(s).length, 4), s);
const zeros = (n: number): number[] => new Array<number>(n).fill(0);
const block = (type: number, ...body: (number[] | string)[]): number[] => {
  const data = bytes(le(type, 2), ...body);
  return bytes(0x5a, le(1, 2), le(data.length, 4), data);
};
/** Text that ends in one to four zeros, to a whole number of 4 bytes. */
const padded = (s: string): number[] => bytes(s, zeros(4 - (s.length % 4)));
const ZERO = 1e12;

/** A value, or values from beats on. */
type Lane = number | [beat: number, value: number][];

export interface FixtureClip {
  name: string;
  file: number;
  start: number;
  offset: number;
  length: number;
  channel?: number;
  fade?: { kind: number; before: number; length: number; shape?: number } | 'as audio';
  beat?: number;
  gain?: number;
  muted?: boolean;
}

/** A clip group on a lane, by its place in `groups`. */
export interface PlacedGroup {
  group: number;
  start: number;
  beat?: number;
  muted?: boolean;
}

export interface FixtureGroup {
  name: string;
  /** In samples, or in beats. */
  offset: number;
  length: number;
  inBeats?: boolean;
  gain?: number;
  /** Which of `sets`, and which lane of that set. */
  set: number;
  lane: number;
}

export interface Fixture {
  groups?: FixtureGroup[];
  /** The contents each set of groups has, by its place in `contents`. */
  sets?: number[];
  /** The lanes in `groupLanes` that belong together. */
  contents?: number[][];
  /** Positions in these count from the start of the group. */
  groupLanes?: (FixtureClip | PlacedGroup)[][];
  /** One every four beats. */
  tempos?: number[];
  /** The beat of the first tempo. */
  firstTempo?: number;
  meters?: [beat: number, numerator: number, denominator: number][];
  /** Beat, the two flags, and how many sharps or flats. */
  keys?: [number, number, number, number][];
  files: { name: string; length: number; channels?: number }[];
  lanes: { name: string; clips: (FixtureClip | PlacedGroup)[] }[];
  /** By track name; a color of -2 is the default one. */
  looks?: Record<string, { color: number; comment: string }>;
  /** The names in each track's slots, by track name; '' for an empty slot. */
  plugins?: Record<string, string[]>;
  pluginsDamaged?: boolean;
  /** How many more plugins the session says it lists. */
  pluginsMissing?: number;
  /** Those not simply on, by plugin name. */
  pluginStates?: Record<string, 'bypassed' | 'inactive'>;
  /** The values a plugin saves, by its name: decimals and whole numbers. */
  pluginSettings?: Record<string, ({ d: number; name?: string; numbered?: boolean } | number)[]>;
  /** The four-letter code of every plugin's maker. */
  pluginMaker?: string;
  /** The four-letter code of every plugin. */
  pluginProduct?: string;
  /** Save the values as Pro-Q 3 does. */
  settingsAsFloats?: boolean;
  /** Plugins that run once for each channel, which Pro Tools stores inside one more block. */
  multiMono?: string[];
  /** By track name: the path an aux receives, the ones it plays to, and its sends by slot, null for an empty one. */
  routes?: Record<string, { input?: string; outputs: string[]; sends?: Record<number, { to: string; gain: Lane; mute: Lane; pans: Lane[]; pre?: boolean } | null> }>;
  /** Say that there is one more send than there is. */
  sendsDamaged?: boolean;
  folders?: { name: string; routing: boolean; contents: string[] }[];
  /** Track kinds by name; by default audio, or a routing folder. */
  kinds?: Record<string, number>;
  /** Every track and folder in the order shown; by default folders, then the rest. */
  order?: string[];
  /** Whether pans are stored as Pro Tools 2026 does, with more settings after each. */
  surround?: boolean;
  /** One per track, stereo ones too. */
  /** End each clip as versions before Pro Tools 2026 do. */
  older?: boolean;
  mix?: { name: string; gain: Lane; mute: Lane; pans: Lane[] }[];
  /** In ticks from the zero of the file, so 1e12 is the start. */
  markers?: { name: string; at: number; inSamples?: boolean; view?: boolean }[];
  /** `from` and `length` are the part of the notes that the clip plays; controllers have a number, and pitch bends none. */
  midi?: { name: string; at: number; grouped?: boolean; muted?: boolean; from?: number; length?: number; controls?: { kind?: number; number?: number; points: [beat: number, value: number][] }[]; notes: { pitch: number; start: number; length: number; velocity: number }[] }[];
}

export function buildPtx(f: Fixture, seed = 0x0b): Uint8Array {
  const groups = f.groups ?? [];
  const clips = [...f.lanes.map((l) => l.clips), ...(f.groupLanes ?? [])].flat().filter((c): c is FixtureClip => 'file' in c);
  const listed = clips.filter((c) => typeof c.fade === 'object');
  const gained = [...clips, ...groups].filter((c) => c.gain !== undefined);
  const gainOf = (c: FixtureClip | FixtureGroup): number[] => block(0x2628, zeros(20), c.gain === undefined ? le(0xffffffff, 4) : le(gained.indexOf(c), 4), zeros(2), f.older ? [] : Array<number>(16).fill(0x9e));
  // On the timeline samples count from 0, but inside a group everything counts from ZERO.
  const placed = (c: FixtureClip | PlacedGroup, inGroup: boolean): number[] => {
    const fade = 'file' in c ? c.fade : undefined;
    const index = !('file' in c) ? c.group : typeof fade === 'object' ? listed.indexOf(c) : clips.indexOf(c);
    const at = c.beat !== undefined ? ZERO + c.beat * 960000 : c.start + (inGroup ? ZERO : 0);
    const place = block(0x104f, [c.muted ? 1 : 0, 0], le(index, 4), [0], le(at, 7), [c.beat === undefined ? 0 : 0x40], zeros(3), ['file' in c ? 0 : 1]);
    return block(0x1050, place, zeros(44 - place.length), [fade ? 1 : 0], zeros(4));
  };
  const midi = f.midi ?? [];
  const tempos = f.tempos ?? [];
  // One that never moves counts samples, as Pro Tools 2019 does; the others count ticks.
  const points = (lane: Lane): number[] => {
    const [first, ...rest] = typeof lane === 'number' ? [[0, lane] as [number, number]] : lane;
    const value = (v: number): number[] => le(v & 0xffff, 2);
    const list = bytes(le(typeof lane === 'number' ? 0 : 1, 2), le(rest.length + 1, 4), le(2, 2), le(rest.length, 2), le(typeof lane === 'number' ? 0 : ZERO + first![0] * 960000, 8), value(first![1]), ...rest.map(([beat, v]) => bytes(le((beat - first![0]) * 960000, 4), value(v))));
    return block(0x260a, [1, 0x46, 1, 0], le(list.length, 4), list, [0, 0]);
  };
  const folders = f.folders ?? [];
  const names = f.order ?? [...new Set([...folders.map((x) => x.name), ...(f.mix ?? []).map((m) => m.name), ...Object.keys(f.looks ?? {}), ...Object.keys(f.plugins ?? {}), ...Object.keys(f.routes ?? {}), ...midi.map((m) => m.name)])];
  const uid = (name: string): number[] => bytes(zeros(5), le(0x2a, 4), le(1000 + names.indexOf(name), 8));
  const pluginList = [...new Set(Object.values(f.plugins ?? {}).flat().filter(Boolean))].sort();
  const strip = (name: string, i: number): number[] => {
    const m = f.mix?.find((x) => x.name === name);
    const l = f.looks?.[name] ?? { color: -2, comment: '' };
    // Not in the order the tracks use them.
    const rack = f.plugins && block(0x2627, ...Array.from({ length: 11 }, (_, slot) => {
      const plugin = f.plugins![name]?.[slot];
      if (!plugin) return block(0x2625, block(0x2626));
      const one = block(0x2616, block(0x2615, block(0x2626), le(pluginList.indexOf(plugin), 2), block(0x2613, [255, 255], block(0x1038, zeros(17), f.pluginSettings?.[plugin] ? f.settingsAsFloats ? bytes('FabFilter Plugin State', zeros(14), 'FFBS', le(1, 4), le(f.pluginSettings[plugin].length, 4), ...f.pluginSettings[plugin].map((v) => [...new Uint8Array(new Float32Array([typeof v === 'number' ? v : v.d]).buffer)]), 'FQ3p') : bytes('elckComplete Controls State', zeros(9), [1, 1, 1], ...f.pluginSettings[plugin].map((v, n) => (typeof v === 'number' ? bytes('l_', zeros(2), le(v, 4).reverse()) : bytes(padded(v.name ? `d_${n}: ${v.name}` : v.numbered ? `d_${n + 1}` : 'd_'), [...new Uint8Array(new Float64Array([v.d]).buffer)].reverse()))), zeros(8)) : []), [f.pluginStates?.[plugin] === 'inactive' ? 0 : 1, 0, 255, 255])), [f.pluginStates?.[plugin] === 'bypassed' ? 1 : 0], block(0x2614, zeros(4)));
      return f.multiMono?.includes(plugin) ? block(0x2617, one) : one;
    }));
    const route = f.routes?.[name];
    const pathId = (path: string): number[] => le([...path].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 1e9, 7), 8);
    const level = (x: { gain: Lane; mute: Lane; pans: Lane[]; pre?: boolean }, to: string[]): number[] =>
      block(0x260d, block(0x1029, [x.pre ? 0 : 1], zeros(8)), [1, 0], ...to.map((path) => block(0x260e, [9, 0, 1, 1], zeros(4), le(0x2a, 4), pathId(path), zeros(16), text(path), zeros(18))), points(x.gain), ...(f.kinds?.[name] === 5 ? [block(0x260c, zeros(14)), block(0x260c, zeros(14))] : [points(x.mute)]), ...(f.kinds?.[name] === 5 ? [] : f.surround && x.pans.length === 1 ? [...x.pans, 0] : x.pans).map((p) => block(0x260c, [1], points(p), ...(f.surround ? [points(100), points(1)] : []))), ...(f.kinds?.[name] === 5 ? [] : [points(0)]));
    const sends = Object.entries(route?.sends ?? {});
    const own = m ?? (route && { gain: 0, mute: 0, pans: [0] });
    const mixer = own && block(0x261b, level(own, route?.outputs ?? []), ...(route ? [le(sends.length + (f.sendsDamaged ? 1 : 0), 2), ...sends.map(([slot, send]) => bytes(le(Number(slot), 2), level(send ?? { gain: 0, mute: 0, pans: own.pans }, send ? [send.to] : []))),
      [1, 1], le(10, 2), zeros(40), le(0, 4), le(8, 4), [0], text(route.input ?? ''), zeros(4), le(route.input ? 0x2a : 0, 4), route.input ? pathId(route.input) : zeros(8), zeros(20)] : []));
    // Every other track is laid out as an instrument track, without the block before the color.
    const look = block(0x2015, zeros(4), block(0x2038, zeros(4)), zeros(8), text(l.comment), zeros(10), i % 2 ? [] : block(0x2104, zeros(28)), [2], le(l.color & 0xffff, 2), zeros(20), block(0x2434, zeros(9)), le(0, 4), zeros(8));
    return block(0x261c, block(0x2619, text(`${name}.dup1`), [1, 0], uid(name), zeros(8)), rack ?? [], mixer ?? [], block(0x200b, block(0x200a, look)));
  };
  const body = bytes(
    block(0x1018, le(pluginList.length + (f.pluginsMissing ?? 0), 4), ...pluginList.map((p) => block(0x1017, [3], f.pluginsDamaged ? le(0x7fffffff, 4) : text(p), [...(f.pluginMaker ?? 'FabF')].reverse().join(''), [...(f.pluginProduct ?? 'AAAA')].reverse().join(''), 'BBBB'))),
    block(0x2624, ...names.map(strip)),
    block(0x210c, le(folders.length, 4), ...folders.map((x) => bytes(uid(x.name), le(x.contents.length, 4), ...x.contents.map(uid)))),
    block(0x2030, zeros(4), ...(f.markers ?? []).map((m) => block(0x2077, [1, 0, 1, m.view ? 8 : 9, 0, 0], text(m.name), le(m.at, 7), [m.inSamples ? 0 : 0x40], zeros(40)))),
    block(0x1028, zeros(2), le(48000, 4)),
    zeros(5000), // past the first page, which is stored as it is
    block(0x2028, text('Tempo').slice(4), zeros(6), le(tempos.length, 4), ...tempos.map((bpm, i) => bytes('TMS', zeros(16), le(ZERO + (i * 4 + (f.firstTempo ?? 0)) * 960000, 8), zeros(2), [...new Uint8Array(new Float64Array([bpm]).buffer)], le(960000, 8), zeros(18)))),
    block(0x2029, text('Meter').slice(4), [2, 0], zeros(4), le((f.meters ?? []).length, 4), ...(f.meters ?? []).map(([beat, n, d]) => bytes(le(ZERO + beat * 960000, 8), le(1, 4), le(n, 4), le(d, 4), zeros(16))), le(ZERO, 8)),
    block(0x271b, block(0x2433, le((f.keys ?? []).length, 4), ...(f.keys ?? []).map(([beat, ...key]) => block(0x2432, le(ZERO + beat * 960000, 8), key)))),
    block(0x1004, le(f.files.length, 4),
      ...f.files.map((w) => block(0x1003, block(0x1001, le(48000, 4), [w.channels ?? 1, 24], le(w.length, 8)))),
      block(0x103a, zeros(9), ...f.files.map((w) => bytes(text(w.name), 'EVAW', zeros(5))))),
    block(0x262a, ...clips.map((c) => block(0x2629, zeros(9), text(c.name), [0, 0x40, 0x40, 0x40, 0], le(c.offset, 4), le(c.length, 4), le(c.start, 4), gainOf(c), le(c.file, 4), le(c.channel ?? 0, 4)))),
    block(0x262c, le(groups.length, 4), ...groups.map((g) => {
      const unit = g.inBeats ? 960000 : 1;
      return block(0x262b, zeros(9), text(g.name), [0, g.inBeats ? 0x51 : 0x50, 0x40, 0x40, 8], le(ZERO + g.offset * unit, 5), le(g.length * unit, 4), le(0, 4), gainOf(g), [0], le(g.set, 4), le(g.lane, 2), le(g.lane, 2));
    })),
    block(0x2428, block(0x1054, ...(f.groupLanes ?? []).map((l) => block(0x1052, text('?'), ...l.map((c) => placed(c, true)))))),
    block(0x2424, ...(f.sets ?? []).map((id) => block(0x2423, le(id, 4), text('Group')))),
    block(0x2426, ...(f.contents ?? []).map((lanes) => block(0x2425, le(lanes.length, 4), ...lanes.map((n) => bytes(0, le(n, 4))), zeros(8)))),
    block(0x2630, le(listed.length, 4), ...listed.map(({ fade }) => {
      if (typeof fade !== 'object') throw new Error('not a fade');
      return block(0x262f, zeros(5), [fade.before ? 0x22 : 0x20, 0, 0], fade.before ? le(fade.before, 2) : [], le(fade.length, 2), [fade.kind, fade.shape ?? 2], zeros(10));
    })),
    block(0x2637, le(gained.length, 4), ...gained.map((c) => bytes([1, 0x46, 1, 0], le(22, 4), zeros(2), le(1, 4), le(4, 2), zeros(10), [...new Uint8Array(new Float32Array([c.gain!]).buffer)]))),
    block(0x1054, ...f.lanes.map((l) => block(0x1052, text(l.name), ...l.clips.map((c) => placed(c, false))))),
    block(0x2000, ...midi.map((m) => bytes('MdNLB', zeros(6), le(m.notes.length, 4), ...m.notes.map((n) => bytes(le(ZERO + n.start * 960000, 5), zeros(3), n.pitch, le(n.length * 960000, 5), zeros(3), n.velocity, zeros(17))), ...(m.controls ?? []).map((c) => {
      const what = [c.kind ?? (c.number === undefined ? 0 : 2), c.number ?? 0];
      const about = f.older ? bytes('Mdss', le(1, 2), le(5, 4), what, zeros(3)) : bytes('Mdss', le(1, 2), le(25, 4), le(1, 4), what, zeros(19));
      const list = bytes('MdCD', le(1, 2), le(4 + c.points.length * 12, 4), le(c.points.length, 4), ...c.points.map(([beat, value]) => bytes(le(ZERO + beat * 960000, 5), zeros(2), 0x40, le(value < 0 ? value + 2 ** 32 : value, 4))));
      return bytes('MdCDS', le(2, 2), le(about.length + list.length, 4), about, list);
    }))), zeros(40)),
    block(0x2634, ...midi.map((m, i) => block(0x2633, block(0x2628, text(`${m.name}-01`), [0, 0x51, 0x50, 0, 8], le(ZERO + (m.from ?? 0) * 960000, 5), le((m.length ?? 64) * 960000, 5), zeros(8)), le(i, 4)))),
    block(0x2519, ...names.map((name, i) => block(0x251a, [f.kinds?.[name] ?? (folders.some((x) => x.name === name && x.routing) ? 2 : 0), 0], text(name), [(f.mix?.find((m) => m.name === name)?.pans.length ?? 1) - 1], uid(name), le(0, 4), zeros(8)))),
    block(0x1058, ...midi.map((m, i) => block(0x1057, text(m.name), block(0x1056, block(0x104f, [m.muted ? 1 : 0, 0], le(i, 4), [0], le(ZERO + m.at * 960000, 7), [0x40], zeros(3), [m.grouped ? 1 : 0]))))),
  );
  const out = new Uint8Array(bytes(3, '0010111100101011', 0, 5, seed, body));
  let step = 0;
  while (((step * 11) & 0xff) !== seed) step++;
  for (let i = 0x14; i < out.length; i++) out[i]! ^= ((i >> 12) * (-step & 0xff)) & 0xff;
  return out;
}

/** A PCM WAV file whose samples are the bytes given. */
export function wav(samples: number[], options: { channels?: number; bits?: number; rate?: number } = {}): Uint8Array {
  const { channels = 1, bits = 24, rate = 48000 } = options;
  const align = (channels * bits) / 8;
  return new Uint8Array(bytes('RIFF', le(48 + samples.length, 4), 'WAVE', 'JUNK', le(3, 4), zeros(4), 'fmt ', le(16, 4), le(1, 2), le(channels, 2), le(rate, 4), le(rate * align, 4), le(align, 2), le(bits, 2), 'data', le(samples.length, 4), samples));
}
