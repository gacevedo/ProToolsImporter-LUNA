import { afterEach, describe, expect, it, vi } from 'vitest';
import { arrange } from '../src/arrange.ts';
import { ADD_ON_ID, Cancelled, type ImportOptions, importInto, missingFiles, readFile, readFolder, rateWarning } from '../src/luna.ts';
import { type Choice, choicesFrom, matchPlugin, settingsFor } from '../src/plugins.ts';
import { parsePtx, PtxError } from '../src/ptx.ts';
import { buildWav, type ReadRange, WavError } from '../src/wav.ts';
import { buildPtx, type Fixture, type FixtureClip, wav } from './build-ptx.ts';

const clip = (name: string, file: number, start = 0, offset = 0, length = 24000) => ({ name, file, start, offset, length });
const reading = (bytes: Uint8Array): ReadRange => async (from, to) => bytes.slice(from, to);
const still = (value: number) => [{ at: 0, value }];
const SESSION: Fixture = {
  tempos: [100],
  files: [{ name: 'Kick.wav', length: 48000 }, { name: 'Verb.L.wav', length: 48000 }, { name: 'Verb.R.wav', length: 48000 }, { name: 'Keys.wav', length: 48000, channels: 2 }],
  lanes: [
    { name: 'Kick', clips: [clip('Kick-01', 0, 48000, 12000), clip('Kick-02', 0, 96000)] },
    { name: 'Verb', clips: [clip('Verb.L', 1)] },
    { name: 'Verb', clips: [clip('Verb.R', 2)] },
    { name: 'Keys', clips: [clip('Keys.L', 3)] },
    { name: 'Keys', clips: [{ ...clip('Keys.R', 3), channel: 1 }] },
  ],
  mix: [{ name: 'Kick', gain: -60, mute: 0, pans: [-100] }, { name: 'Verb', gain: 0, mute: 1, pans: [-100, 100] }, { name: 'Keys', gain: -34, mute: 0, pans: [-50, 50] }],
  markers: [{ name: 'Chorus', at: 1e12 + 8 * 960000 }, { name: 'Start', at: 1e12 }],
  midi: [{ name: 'Bass', at: 4, notes: [{ pitch: 40, start: 0, length: 1, velocity: 90 }, { pitch: 43, start: 1.5, length: 0.5, velocity: 70 }] }],
};

const even = { gain: 0, mute: 0, pans: [-100, 100] };
/** Kick plays to a drum bus and sends to a reverb, which plays to the drum bus too. That goes out, where there is a Master Fader. */
const ROUTED: Fixture = {
  ...SESSION,
  mix: [...SESSION.mix!, { name: 'Plate', ...even, gain: -20 }, { name: 'Drums', ...even }, { name: 'Main', ...even, gain: -50 }, { name: 'Lost', ...even }],
  kinds: { Plate: 2, Drums: 2, Lost: 2, Main: 5, Bass: 7 },
  routes: {
    Kick: { outputs: ['Drum Bus'], sends: { 0: null, 1: { to: 'Verb Bus', gain: -125, mute: 0, pans: [50] }, 9: { to: 'Verb Bus', gain: -30, mute: 1, pans: [0], pre: true } } },
    Verb: { outputs: ['Out 1-2'], sends: { 0: { to: 'Elsewhere', ...even } } },
    Keys: { outputs: ['Out 1-2', 'Drum Bus'] },
    Plate: { input: 'Verb Bus', outputs: ['Drum Bus'] },
    Drums: { input: 'Drum Bus', outputs: ['Out 1-2'] },
    Main: { outputs: ['Out 1-2'] },
    Lost: { input: 'Nothing', outputs: ['Out 1-2'] },
  },
};

describe('reading a session', () => {
  it.each([0x00, 0x05, 0x0b, 0xa7])('reads tracks, clips, MIDI and tempo (key %i)', (seed) => {
    const s = parsePtx(buildPtx(SESSION, seed));
    expect(s).toMatchObject({ sampleRate: 48000, tempos: [{ beat: 0, bpm: 100 }], meters: [{ beat: 0, numerator: 4, denominator: 4 }], keys: [], warnings: [] });
    expect(s.files).toEqual(SESSION.files);
    expect(s.lanes.map((l) => l.name)).toEqual(['Kick', 'Verb', 'Verb', 'Keys', 'Keys']);
    expect(s.lanes[0]!.clips).toEqual([
      { name: 'Kick-01', file: 0, start: 48000, offset: 12000, length: 24000 },
      { name: 'Kick-02', file: 0, start: 96000, offset: 0, length: 24000 },
    ]);
    expect(s.midi).toEqual([{ name: 'Bass', notes: [{ pitch: 40, start: 4, length: 1, velocity: 90 }, { pitch: 43, start: 5.5, length: 0.5, velocity: 70 }] }]);
  });

  it('reads faders, pans, mutes and markers', () => {
    const s = parsePtx(buildPtx(SESSION));
    expect(s.mix.get('Kick')).toEqual({ gain: still(-6), mute: still(0), pans: [still(-100)] });
    expect(s.mix.get('Verb')).toEqual({ gain: still(0), mute: still(1), pans: [still(-100), still(100)] });
    expect(s.markers).toEqual([{ name: 'Start', at: 0 }, { name: 'Chorus', at: 8 * 0.6 * 48000 }]);
  });

  it('reads tracks that count in beats, and the pans of newer versions', () => {
    const s = parsePtx(buildPtx({ ...SESSION, surround: true, lanes: [{ name: 'Kick', clips: [{ ...clip('Kick-01', 0), beat: 0 }, { ...clip('Kick-02', 0), beat: 5 }] }] }));
    expect(s.lanes[0]!.clips.map((c) => c.start)).toEqual([0, 5 * 0.6 * 48000]);
    expect(s.mix.get('Kick')!.pans).toEqual([still(-100)]);
    expect(s.mix.get('Verb')!.pans).toEqual([still(-100), still(100)]);
    const untimed = parsePtx(buildPtx({ ...SESSION, tempos: [], lanes: [{ name: 'Kick', clips: [{ ...clip('Kick-01', 0), beat: 4 }] }] }));
    expect(untimed.lanes[0]!.clips).toEqual([]);
    expect(untimed.warnings).toEqual(['1 clip on the timeline could not be read.', '2 markers could not be read.']);
  });

  it('reads markers in time as well as in bars, but not saved views', () => {
    const markers = [{ name: 'In bars', at: 1e12 + 4 * 960000 }, { name: 'In time', at: 48000, inSamples: true }, { name: 'Track heights', at: 0, inSamples: true, view: true }];
    expect(parsePtx(buildPtx({ ...SESSION, markers }))).toMatchObject({ markers: [{ name: 'In time', at: 48000 }, { name: 'In bars', at: 115200 }], warnings: [] });
    const untimed = parsePtx(buildPtx({ ...SESSION, tempos: [], markers }));
    expect(untimed.markers.map((m) => m.name)).toEqual(['In time']);
    expect(untimed.warnings).toEqual(['1 marker could not be read.']);
  });

  it('refuses a mix that makes no sense', () => {
    expect(parsePtx(buildPtx({ ...SESSION, mix: [{ name: 'Kick', gain: 0, mute: 7, pans: [0] }] })).mix.size).toBe(0);
  });

  it('reads tempo, meter and key changes, and follows the tempo to place things', () => {
    const s = parsePtx(buildPtx({ ...SESSION, tempos: [120, 90], meters: [[0, 4, 4], [8, 3, 4], [14, 6, 8]], keys: [[0, 1, 1, 2], [16, 0, 0, 4], [20, 0, 1, 1], [24, 1, 0, 3], [28, 9, 9, 9]], lanes: [{ name: 'Kick', clips: [{ ...clip('Kick-01', 0), beat: 7 }] }] }));
    expect(s.tempos).toEqual([{ beat: 0, bpm: 120 }, { beat: 4, bpm: 90 }]);
    expect(s.lanes[0]!.clips[0]!.start).toBe((4 * 0.5 + 3 * (60 / 90)) * 48000);
    expect(s.meters).toEqual([{ beat: 0, numerator: 4, denominator: 4 }, { beat: 8, numerator: 3, denominator: 4 }, { beat: 14, numerator: 6, denominator: 8 }]);
    expect(s.keys).toEqual([{ beat: 0, sharps: 2, minor: false }, { beat: 16, sharps: -4, minor: true }, { beat: 20, sharps: 1, minor: true }, { beat: 24, sharps: -3, minor: false }]);
    expect(s.warnings).toEqual(['1 key signature could not be read.']);
    expect(parsePtx(buildPtx({ ...SESSION, tempos: [] })).tempos).toEqual([]);
    // One that starts late holds from the beginning.
    expect(parsePtx(buildPtx({ ...SESSION, tempos: [136, 90], firstTempo: 32 })).tempos).toEqual([{ beat: 0, bpm: 136 }, { beat: 36, bpm: 90 }]);
    expect(parsePtx(buildPtx({ ...SESSION, tempos: [100, 9999] })).tempos).toEqual([]);
  });

  it('reads the plugins of every track, by slot', () => {
    const plugins = { Kick: ['', 'EQ3 7-Band', 'Lo-Fi'], Verb: ['Reverb One'], Master: ['', '', '', '', '', '', '', '', '', 'Maxim'], Keys: [] };
    const read = (f: Partial<Fixture>) => parsePtx(buildPtx({ ...SESSION, plugins, ...f })).plugins;
    const expected = [
      ['Kick', [{ slot: 'B', name: 'EQ3 7-Band', maker: 'FabF', product: 'AAAA' }, { slot: 'C', name: 'Lo-Fi', maker: 'FabF', product: 'AAAA' }]],
      ['Verb', [{ slot: 'A', name: 'Reverb One', maker: 'FabF', product: 'AAAA' }]],
      ['Master', [{ slot: 'J', name: 'Maxim', maker: 'FabF', product: 'AAAA' }]],
    ];
    expect([...read({})]).toEqual(expected);
    expect([...read({ multiMono: ['Lo-Fi'] })]).toEqual(expected);
    expect(read({ pluginStates: { 'EQ3 7-Band': 'bypassed', 'Lo-Fi': 'inactive' } }).get('Kick')!.map((i) => i.state)).toEqual(['bypassed', 'inactive']);
    expect(read({ pluginSettings: { 'Lo-Fi': [{ d: -0.25 }, 3, { d: 15 }, -14] } }).get('Kick')!.map((i) => i.settings)).toEqual([undefined, [-0.25, 3, 15, -14]]);
    expect(read({ settingsAsFloats: true, pluginSettings: { 'Lo-Fi': [{ d: -0.25 }, 3, { d: 15 }, -14] } }).get('Kick')!.map((i) => i.settings)).toEqual([undefined, [-0.25, 3, 15, -14]]);
    const named = [{ d: 0.25, name: 'Input' }, { d: 1, name: 'EQ In' }, { d: 0.5, name: 'Mix' }];
    expect(read({ pluginSettings: { 'Lo-Fi': named } }).get('Kick')![1]).toMatchObject({ settings: [0.25, 1, 0.5], settingNames: ['Input', 'EQ In', 'Mix'] });
    const many = Array.from({ length: 12 }, (_, i) => ({ d: i / 16, numbered: true }));
    expect(read({ pluginSettings: { 'Lo-Fi': many } }).get('Kick')![1]!.settings).toEqual(many.map((v) => v.d));
    expect(read({ pluginSettings: { 'Lo-Fi': [named[0]!, 3] } }).get('Kick')![1]!.settings).toBeUndefined();
    // Better no name than a wrong one.
    expect(read({ pluginsMissing: 1 }).get('Verb')).toEqual([{ slot: 'A', name: undefined }]);
    expect(parsePtx(buildPtx(SESSION)).plugins.size).toBe(0);
    // A session can do without its plugins.
    const damaged = parsePtx(buildPtx({ ...SESSION, plugins, pluginsDamaged: true }));
    expect(damaged.lanes).toHaveLength(5);
    expect(damaged.plugins.size).toBe(0);
    expect(damaged.warnings).toEqual(['The plugins could not be read, so they are not listed.']);
  });

  it('reads where tracks play, and which aux tracks and Master Faders get anything', () => {
    const s = parsePtx(buildPtx(ROUTED));
    expect(s.buses).toEqual([{ name: 'Plate', stereo: true, master: false }, { name: 'Drums', stereo: true, master: false }, { name: 'Main', stereo: true, master: true }]);
    const shape = (name: string) => {
      const { input, outputs, sends } = s.routes.get(name)!;
      return [!!input, outputs.map((p) => p.name), sends.map((x) => [x.slot, x.to.name, x.mix!.gain[0]!.value, x.mix!.mute[0]!.value])];
    };
    expect(shape('Kick')).toEqual([false, ['Drum Bus'], [[1, 'Verb Bus', -12.5, 0], [9, 'Verb Bus', -3, 1]]]);
    expect(shape('Plate')).toEqual([true, ['Drum Bus'], []]);
    expect(s.routes.get('Kick')!.sends[0]!.to.id).toBe(s.routes.get('Plate')!.input);
    expect(s.routes.get('Kick')!.sends.map((x) => x.preFader)).toEqual([false, true]);
    expect(s.mix.get('Main')).toEqual({ gain: still(-5), mute: still(0), pans: [] });
    expect(s.leftOut).toEqual(['Not imported: 1 aux or click track that nothing here plays into (Lost).']);
    // A count that does not match means that this is not what it seems to be.
    expect(parsePtx(buildPtx({ ...ROUTED, sendsDamaged: true })).buses.map((b) => b.name)).toEqual(['Main']);
  });

  it('says which tracks are left out', () => {
    const stray = parsePtx(buildPtx({ ...SESSION, order: ['Kick', 'Verb', 'Keys'] }));
    expect(stray.midi).toEqual([]);
    expect(stray.leftOut).toEqual(['Not imported: 1 MIDI part that is not on a track (Bass).']);
    expect(parsePtx(buildPtx(SESSION)).leftOut).toEqual([]);
    const order = ['Kick', 'Verb', 'Keys', 'Bass', 'Band', 'Click', 'Plate', 'Synth', 'Master'];
    const s = parsePtx(buildPtx({ ...SESSION, order, folders: [{ name: 'Band', routing: true, contents: ['Kick'] }], kinds: { Click: 2, Plate: 2, Synth: 7, Master: 99 } }));
    expect(s.leftOut).toEqual(['Not imported: 2 aux or click tracks that nothing here plays into (Click, Plate).', 'Not imported: 1 instrument track without notes (Synth).', 'Not imported: 1 other track (Master).']);
  });

  it('refuses other files, and survives damaged ones', () => {
    expect(() => parsePtx(new Uint8Array(100))).toThrow(PtxError);
    const whole = buildPtx(SESSION);
    for (let cut = 20; cut < whole.length; cut += 37) {
      try {
        parsePtx(whole.slice(0, cut));
      } catch (e) {
        expect(e).toBeInstanceOf(PtxError);
      }
    }
  });
});

describe('reading clip groups', () => {
  // Clip 0 is on no lane that is played: reading a group's number as a clip's would find it.
  const base: Fixture = { tempos: [120], files: SESSION.files, lanes: [], sets: [1, 0], contents: [[2], [0, 1]] };
  const lanesOf = (f: Partial<Fixture>) => parsePtx(buildPtx({ ...base, ...f }));
  const group = (over: Partial<NonNullable<Fixture['groups']>[0]> = {}) => ({ name: 'G.grp', offset: 0, length: 24000, set: 0, lane: 0, ...over });

  it('plays the clips in the group, not the ones with its number', () => {
    const s = lanesOf({
      lanes: [{ name: 'Other', clips: [clip('Wrong', 0)] }, { name: 'Verb', clips: [{ group: 0, start: 5000 }] }, { name: 'Verb', clips: [{ group: 1, start: 5000 }] }, { name: 'Kick', clips: [{ group: 2, start: 9000 }] }],
      groups: [group(), group({ lane: 1 }), group({ set: 1 })],
      groupLanes: [[clip('Verb.L', 1)], [clip('Verb.R', 2)], [clip('Kick', 0)]],
    });
    expect(s.warnings).toEqual(['Some faders, pans and mutes could not be read.']);
    expect(s.lanes.map((l) => l.clips.map((c) => [c.name, c.file, c.start]))).toEqual([[['Wrong', 0, 0]], [['Verb.L', 1, 5000]], [['Verb.R', 2, 5000]], [['Kick', 0, 9000]]]);
    expect(arrange(s).tracks[1]).toMatchObject({ name: 'Verb', stereo: true, clips: [{ source: [1, 2], start: 5000 }] });
  });

  it('cuts the clips where the group was trimmed, and keeps the fades that are left', () => {
    const fade = (start: number, kind: number) => ({ ...clip('fade', 0, start), fade: { kind, before: 0, length: 100 } });
    const s = lanesOf({
      lanes: [{ name: 'Kick', clips: [{ group: 0, start: 100000 }] }],
      groups: [group({ offset: 4000, length: 20000 })],
      groupLanes: [[clip('Gone', 0, 0, 0, 3000), clip('A', 0, 3000, 500, 7000), clip('B', 0, 12000, 0, 2000), clip('C', 0, 20000, 700, 9000), clip('Late', 0, 40000), fade(3000, 3), fade(12000, 3), fade(14000, 2), fade(29000, 2)], [], []],
    });
    expect(s.lanes[0]!.clips).toEqual([
      { name: 'A', file: 0, start: 100000, offset: 1500, length: 6000 },
      { name: 'B', file: 0, start: 108000, offset: 0, length: 2000, fadeIn: 100, fadeOut: 100 },
      { name: 'C', file: 0, start: 116000, offset: 700, length: 4000 },
    ]);
  });

  it('follows the tempo when the group counts in beats', () => {
    // 120 BPM for four beats, then 60: beats 0 to 4 take 2 s, and each after that 1 s.
    const s = lanesOf({
      tempos: [120, 60],
      lanes: [{ name: 'Kick', clips: [{ group: 0, start: 0, beat: 3 }] }],
      groups: [group({ inBeats: true, offset: 1, length: 4 })],
      groupLanes: [[{ ...clip('A', 0, 0, 0, 36000), beat: 0 }, { ...clip('B', 0, 0, 0, 96000), beat: 3 }], [], []],
    });
    expect(s.lanes[0]!.clips).toEqual([
      { name: 'A', file: 0, start: 72000, offset: 24000, length: 12000 },
      { name: 'B', file: 0, start: 144000, offset: 0, length: 96000 },
    ]);
  });

  it('opens groups inside groups, and adds up their gains', () => {
    const s = lanesOf({
      lanes: [{ name: 'Kick', clips: [{ group: 0, start: 10000 }] }],
      groups: [group({ gain: -3 }), group({ lane: 1, offset: 1000, length: 5000 })],
      groupLanes: [[{ group: 1, start: 2000 }], [{ ...clip('Deep', 0, 0, 0, 9000), gain: -2 }], []],
    });
    expect(s.lanes[0]!.clips).toEqual([{ name: 'Deep', file: 0, start: 12000, offset: 1000, length: 5000, gain: -5 }]);
  });

  it('gives the fades of a group to the clips at its ends, when they fit', () => {
    const fade = (start: number, kind: number, length: number) => ({ ...clip('fade', 0, start), fade: { kind, before: 0, length } });
    const s = lanesOf({
      lanes: [{ name: 'Kick', clips: [{ group: 0, start: 1000 }, fade(1000, 3, 400), fade(25000, 2, 6000)] }],
      groups: [group()],
      groupLanes: [[clip('A', 0, 0, 0, 20000), clip('B', 0, 20000, 0, 4000)], [], []],
    });
    expect(s.lanes[0]!.clips).toMatchObject([{ name: 'A', fadeIn: 400 }, { name: 'B' }]);
    expect(s.lanes[0]!.clips[1]!.fadeOut).toBeUndefined();
    expect(s.warnings).toContain('1 fade could not be read.');
  });

  it('leaves out a group it cannot read, and says so, rather than play something else', () => {
    const lanes = [{ name: 'Kick', clips: [{ group: 0, start: 0 }, clip('Good', 0, 50000)] }];
    const groupLanes = [[clip('A', 0)], [], []];
    const wrong: Partial<Fixture>[] = [
      { groups: [] },
      { groups: [group({ set: 9 })] },
      { groups: [group({ lane: 9 })] },
      { groups: [group()], contents: [] },
      { groups: [group({ inBeats: true })] }, // but it is on a lane that counts samples
      { groups: [group()], groupLanes: [[{ group: 0, start: 0 }], [], []] }, // it contains itself
    ];
    for (const f of wrong) {
      const s = lanesOf({ lanes, groupLanes, ...f });
      expect(s.lanes[0]!.clips.map((c) => c.name)).toEqual(['Good']);
      expect(s.warnings).toContain('1 clip group could not be read, so the clips in it are left out.');
    }
  });

  it('reads which clips and clip groups are muted', () => {
    const muted = { ...clip('Off', 0, 48000), muted: true };
    expect(lanesOf({ lanes: [{ name: 'Kick', clips: [clip('On', 0), muted] }] }).lanes[0]!.clips.map((c) => c.muted)).toEqual([undefined, true]);
  });

  it('leaves out playlists that are not showing, and says so', () => {
    const s = parsePtx(buildPtx({ ...SESSION, lanes: [...SESSION.lanes, { name: 'Kick.01', clips: [clip('Old take', 0)] }, { name: 'Kick.02', clips: [] }] }));
    expect(s.lanes.map((l) => l.name)).toEqual(['Kick', 'Verb', 'Verb', 'Keys', 'Keys']);
    expect(s.warnings).toEqual(['1 playlist that is not showing is left out: Kick.01.']);
  });

  it('places notes by where their clip begins, and only those it plays', () => {
    const note = (pitch: number, start: number) => ({ pitch, start, length: 1, velocity: 90 });
    const notes = [note(40, 1), note(41, 3.95), note(42, 5), note(43, 8)];
    const read = (m: object) => parsePtx(buildPtx({ ...SESSION, midi: [{ name: 'Bass', at: 16, notes, ...m }] })).midi[0]!;
    expect(read({}).notes.map((n) => [n.pitch, n.start])).toEqual([[40, 17], [41, 19.95], [42, 21], [43, 24]]);
    expect(read({ from: 4, length: 4 }).notes.map((n) => [n.pitch, +n.start.toFixed(2)])).toEqual([[41, 15.95], [42, 17]]);
    // Nothing can come before the session does.
    expect(read({ from: 4, length: 4, at: 0 }).notes[0]).toMatchObject({ pitch: 41, start: 0 });
  });

  it('reads controllers and pitch bends, with the value that holds where a trimmed clip begins', () => {
    const controls = [{ number: 64, points: [[1, 127], [3, 0], [9, 127]] as [number, number][] }, { points: [[2, -8192], [6, 8191]] as [number, number][] }, { kind: 9, points: [[2, 1]] as [number, number][] }];
    const s = parsePtx(buildPtx({ ...SESSION, midi: [{ ...SESSION.midi![0]!, from: 2, length: 4, notes: [{ pitch: 40, start: 2, length: 1, velocity: 90 }], controls }] }));
    expect(s.midi[0]!.controls).toEqual([{ number: 64, start: 4, value: 127 }, { start: 4, value: -8192 }, { number: 64, start: 5, value: 0 }, { start: 8, value: 8191 }].sort((a, b) => a.start - b.start || (a.number === undefined ? -1 : 1)));
    expect(s.warnings).toEqual(['Some MIDI controllers could not be read.']);
  });

  it('tells the sustain pedal from the pitch bend in older sessions too', () => {
    const controls = [{ number: 64, points: [[0, 127]] as [number, number][] }];
    expect(parsePtx(buildPtx({ ...SESSION, older: true, midi: [{ ...SESSION.midi![0]!, controls }] })).midi[0]!.controls).toEqual([{ number: 64, start: 4, value: 127 }]);
  });

  it('leaves out muted MIDI clips, and says so', () => {
    const s = parsePtx(buildPtx({ ...SESSION, midi: [{ ...SESSION.midi![0]!, muted: true }] }));
    expect(s.midi).toEqual([]);
    expect(s.warnings).toEqual(['1 muted MIDI clip is left out.']);
  });

  it('leaves out MIDI groups, and says so', () => {
    const s = parsePtx(buildPtx({ ...SESSION, midi: [{ ...SESSION.midi![0]!, grouped: true }] }));
    expect(s.midi).toEqual([]);
    expect(s.warnings).toEqual(['1 MIDI clip group cannot be imported yet, so the notes in it are left out.']);
  });
});

describe('arranging tracks', () => {
  const surround = ['L', 'C', 'R', 'Lss', 'Rss', 'Lsr', 'Rsr', 'LFE'];

  it('takes each channel of a surround track from its own part of the file, and names it', () => {
    const files = [{ name: 'Hall.wav', length: 48000, channels: 8 }];
    const { tracks, warnings } = arrange(parsePtx(buildPtx({ files, lanes: surround.map((s, channel) => ({ name: 'Hall', clips: [{ ...clip(`Hall.${s}`, 0), channel }] })) })));
    expect(tracks.map((t) => [t.name, t.stereo, t.origin, t.clips[0]!.source, t.clips[0]!.channels])).toEqual(surround.map((s, i) => [`Hall ${s}`, false, 'Hall', [0], [i]]));
    expect(warnings).toEqual(['1 surround track becomes one mono track per channel: Hall.']);
  });

  it('names all surround tracks in one note', () => {
    const lanes = ['Hall', 'Room'].flatMap((name) => surround.map((s) => ({ name, clips: [clip(`${name}.${s}`, 0)] })));
    expect(arrange(parsePtx(buildPtx({ files: SESSION.files, lanes }))).warnings).toEqual(['2 surround tracks become one mono track per channel: Hall, Room.']);
  });

  it('uses mono files whole, and numbers the channels when the clips do not name them', () => {
    const files = surround.map((s) => ({ name: `Hall.${s}.wav`, length: 48000 }));
    const { tracks } = arrange(parsePtx(buildPtx({ files, lanes: surround.map((s, i) => ({ name: 'Hall', clips: [clip(i === 3 ? 'Renamed' : `Hall.${s}`, i)] })) })));
    expect(tracks.map((t) => t.name)).toEqual(surround.map((_, i) => `Hall ${i + 1}`));
    expect(tracks.every((t) => t.clips[0]!.channels === undefined)).toBe(true);
  });

  it('takes one side of a stereo file for a mono track, and two channels of a larger file for a stereo one', () => {
    const files = [{ name: 'Keys.wav', length: 48000, channels: 2 }, { name: 'Hall.wav', length: 48000, channels: 6 }];
    const { tracks } = arrange(parsePtx(buildPtx({ files, lanes: [
      { name: 'Side', clips: [{ ...clip('Keys.R', 0), channel: 1 }] },
      { name: 'Rear', clips: [{ ...clip('Hall.Ls', 1), channel: 3 }] },
      { name: 'Rear', clips: [{ ...clip('Hall.Rs', 1), channel: 4 }] },
    ] })));
    expect(tracks.map((t) => [t.name, t.stereo, t.clips[0]!.source, t.clips[0]!.channels])).toEqual([['Side', false, [0], [1]], ['Rear', true, [1, 1], [3, 4]]]);
  });

  it('joins the two lanes of a stereo track', () => {
    const { tracks, warnings } = arrange(parsePtx(buildPtx(SESSION)));
    expect(warnings).toEqual([]);
    expect(tracks.map((t) => [t.name, t.stereo, t.clips.map((c) => [c.name, c.source])])).toEqual([
      ['Kick', false, [['Kick-01', [0]], ['Kick-02', [0]]]],
      ['Verb', true, [['Verb', [1, 2]]]],
      ['Keys', true, [['Keys', [3]]]],
    ]);
  });

  it('keeps lanes that do not match as mono tracks, and says so', () => {
    const { tracks, warnings } = arrange(parsePtx(buildPtx({ files: SESSION.files, lanes: [{ name: 'Verb', clips: [clip('Verb.L', 1)] }, { name: 'Verb', clips: [clip('Verb.R', 2, 10)] }] })));
    expect(tracks.map((t) => [t.name, t.stereo])).toEqual([['Verb L', false], ['Verb R', false]]);
    expect(warnings).toEqual(['The left and right clips of “Verb” do not match, so it becomes 2 mono tracks.']);
  });
});

describe('making WAV files', () => {
  const join = (...files: Uint8Array[]) => buildWav(files.map((file) => ({ read: reading(file), channel: 0 })));

  it('interleaves the samples and pads the shorter side', async () => {
    const joined = await join(wav([1, 2, 3, 4, 5, 6]), wav([7, 8, 9]));
    expect([...joined.subarray(44)]).toEqual([1, 2, 3, 7, 8, 9, 4, 5, 6, 0, 0, 0]);
    expect(new DataView(joined.buffer).getUint16(22, true)).toBe(2);
  });

  it('takes one channel out of a file, reading it in pieces', async () => {
    const channels = 8;
    const samples = Array.from({ length: 50 * channels * 3 }, (_, i) => i % 251);
    const file = wav(samples, { channels, rate: 96000 });
    for (const channel of [0, 2, 7]) {
      const asked: number[] = [];
      const read: ReadRange = async (from, to) => (asked.push(to - from), file.slice(from, to));
      const one = await buildWav([{ read, channel }], 100);
      const expected = Array.from({ length: 50 }, (_, frame) => samples.slice((frame * channels + channel) * 3, (frame * channels + channel + 1) * 3)).flat();
      expect([...one.subarray(44)]).toEqual(expected);
      const view = new DataView(one.buffer);
      expect([view.getUint16(22, true), view.getUint32(24, true), view.getUint16(32, true), view.getUint32(40, true)]).toEqual([1, 96000, 3, 150]);
      expect(Math.max(...asked)).toBeLessThanOrEqual(100);
      // What was made can be read again.
      expect(await buildWav([{ read: reading(one), channel: 0 }])).toEqual(one);
    }
  });

  it('refuses files that do not go together, or that are damaged', async () => {
    await expect(join(wav([1, 2, 3]), wav([1, 2], { bits: 16 }))).rejects.toThrow(WavError);
    await expect(join(new Uint8Array(20), wav([1, 2, 3]))).rejects.toThrow(WavError);
    await expect(join(wav([1, 2, 3, 4, 5, 6]).slice(0, -2))).rejects.toThrow('cut short');
    await expect(buildWav([{ read: reading(wav([1, 2, 3])), channel: 1 }])).rejects.toThrow('fewer channels');
  });
});

const silence = wav(new Array<number>(48000 * 3).fill(0));

async function connected() {
  const engine = new Luna.MockEngine();
  engine.addSession('abc', { name: 'Demo', tracks: [] });
  engine.addNode(`/gui/add_ons/${ADD_ON_ID}`, { properties: {} });
  engine.folders['/PT'] = ['Song.ptx', 'Audio Files/', 'Bounced Files/', 'Session File Backups/'];
  engine.folders['/PT/Audio Files'] = ['Kick.wav', 'Verb.L.wav', 'Verb.R.wav', 'Keys.wav'];
  engine.folders['/PT/Bounced Files'] = ['Kick.wav'];
  engine.folders['/PT/Session File Backups'] = ['Song.bak.ptx'];
  engine.grantFolder('/PT');
  await engine.settled();
  const luna = await Luna.connect({ port_: engine.port() });
  const target = await luna.session();
  const session = parsePtx(buildPtx(SESSION));
  const folder = await readFolder(luna, '/PT');
  const options: ImportOptions = { read: async (_, from, to) => silence.slice(from, to) };
  return { engine, target, session, folder, options, tracks: arrange(session).tracks };
}

const inserts = (engine: Luna.MockEngine) => engine.requests.filter((r) => r.path.endsWith('/insert_clip')).map((r) => r.data as Record<string, unknown>);

describe('reading through LUNA', () => {
  afterEach(() => void vi.unstubAllGlobals());

  it('asks for the part it needs, and copes when it gets the whole file', async () => {
    const content = Uint8Array.from({ length: 20 }, (_, i) => i);
    let ranges = true;
    vi.stubGlobal('XMLHttpRequest', class {
      status = 0;
      response: ArrayBuffer | null = null;
      onload = (): void => {};
      range: [number, number] | undefined;
      open(): void {}
      setRequestHeader(name: string, value: string): void {
        if (name === 'Range') this.range = /^bytes=(\d+)-(\d+)$/.exec(value)!.slice(1).map(Number) as [number, number];
      }
      send(): void {
        const part = ranges ? this.range : undefined;
        this.status = part ? (part[0] >= content.length ? 416 : 206) : 200;
        this.response = this.status === 416 ? null : content.slice(part?.[0] ?? 0, part ? part[1] + 1 : undefined).buffer;
        this.onload();
      }
    });
    const luna = { gui: { serveMediaFile: async () => 'ua-content://x' } } as unknown as Luna.Client;
    for (ranges of [true, false]) {
      expect([...(await readFile(luna, '/a', 5, 8))]).toEqual([5, 6, 7]);
      expect([...(await readFile(luna, '/a', 18, 40))]).toEqual([18, 19]);
      expect(await readFile(luna, '/a', 50, 60)).toHaveLength(0);
      expect(await readFile(luna, '/a')).toEqual(content);
    }
  });
});

describe('importing into LUNA', () => {
  it('gives each track its own channel of a file that several share', async () => {
    const { engine, target, folder } = await connected();
    const samples = Array.from({ length: 48000 * 3 * 3 }, (_, i) => Math.floor(i / 3) % 3 + 1); // channel n holds n + 1
    const file = wav(samples, { channels: 3 });
    const files = [{ name: 'Kick.wav', length: 48000, channels: 3 }];
    const session = parsePtx(buildPtx({ files, lanes: ['L', 'C', 'R'].map((s, channel) => ({ name: 'Hall', clips: [{ ...clip(`Hall.${s}`, 0), channel }, { ...clip(`Hall-01.${s}`, 0, 30000), channel }] })) }));
    const uploaded: { name: string; bytes: Uint8Array }[] = [];
    const real = target.uploadFile.bind(target);
    target.uploadFile = (o) => (uploaded.push(o as { name: string; bytes: Uint8Array }), real(o));
    const result = await importInto(target, { session, tracks: arrange(session).tracks, midi: [], folder }, { read: async (_, from, to) => file.slice(from, to) });
    await engine.settled();
    expect(result).toMatchObject({ tracks: 3, clips: 6, problems: [] });
    expect(target.visibleTracks.map((t) => t.name.value)).toEqual(['Hall L', 'Hall C', 'Hall R']);
    // Once for each channel, not for each clip.
    expect(uploaded.map((u) => [u.name, [...new Set(u.bytes.subarray(44))]])).toEqual([['Kick (channel 1).wav', [1]], ['Kick (channel 2).wav', [2]], ['Kick (channel 3).wav', [3]]]);
    expect(new Set(inserts(engine).map((i) => JSON.stringify(i['source_uid'] ?? i['source']))).size).toBe(3);
  });

  it('gives every channel of a split track its fader and mute, with their automation, but not its pans', async () => {
    const { engine, target, folder, options } = await connected();
    // Two lanes that do not match, so a stereo track comes apart too, which does have pans.
    const lanes = [...['L', 'C', 'R'].map((s) => ({ name: 'Hall', clips: [clip(`Hall.${s}`, 0)] })), { name: 'Verb', clips: [clip('Verb.L', 1)] }, { name: 'Verb', clips: [clip('Verb.R', 2, 10)] }];
    const session = parsePtx(buildPtx({ ...SESSION, midi: [], lanes, mix: [{ name: 'Hall', gain: [[0, -60], [4, -120]], mute: [[0, 1], [8, 0]], pans: [] }, { name: 'Verb', gain: -34, mute: 1, pans: [-100, 100] }] }));
    expect(await importInto(target, { session, tracks: arrange(session).tracks, midi: [], folder, mix: true, tempos: session.tempos }, options)).toMatchObject({ tracks: 5, automated: 3, problems: [] });
    await engine.settled();
    const T = Luna.TICKS_PER_BEAT;
    const [halls, verbs] = [target.visibleTracks.slice(0, 3), target.visibleTracks.slice(3)];
    expect(halls.map((t) => t.name.value)).toEqual(['Hall L', 'Hall C', 'Hall R']);
    for (const t of halls) {
      await Promise.all([t.gain.automation.load(), t.mute.automation.load()]);
      expect([t.gain.real.value, t.mute.on, t.automationMode.value]).toEqual([-6, true, 'read']);
      expect(t.gain.automation.breakpoints).toEqual([{ tick: 0, value: -6 }, { tick: 4 * T, value: -12 }]);
      expect(t.mute.automation.breakpoints).toEqual([{ tick: 0, value: 1 }, { tick: 8 * T, value: 0 }]);
    }
    expect(verbs.map((t) => [t.name.value, t.gain.real.value, t.mute.on])).toEqual([['Verb L', -3.4, true], ['Verb R', -3.4, true]]);
    expect([...halls, ...verbs].map((t) => t.main.pans.map((p) => p.normalized.value))).toEqual(Array(5).fill([0.5]));
  });

  it('stops while it reads a large file', async () => {
    const { target, session, folder, options, tracks } = await connected();
    let stop = false;
    const read: ImportOptions['read'] = async (_, from, to) => ((stop = true), silence.slice(from, to));
    await expect(importInto(target, { session, tracks, midi: [], folder }, { ...options, read, cancelled: () => stop })).rejects.toBeInstanceOf(Cancelled);
    expect(target.visibleTracks).toHaveLength(0);
  });

  it('finds the session before its backups, and prefers Audio Files', async () => {
    const { folder, session, tracks } = await connected();
    expect(folder.sessions.map((s) => s.name)).toEqual(['Song.ptx', 'Song.bak.ptx']);
    expect(folder.audio.get('kick.wav')?.path).toBe('/PT/Audio Files/Kick.wav');
    expect(missingFiles(session, tracks, folder)).toEqual([]);
  });

  it('places every clip where Pro Tools has it, at the tempo asked for', async () => {
    const { engine, target, session, folder, options, tracks } = await connected();
    const result = await importInto(target, { session, tracks, midi: session.midi, folder, tempos: session.tempos }, options);
    await engine.settled();
    expect(result).toEqual({ plugins: 0, copied: 0, buses: 0, sends: 0, tracks: 3, clips: 4, midiTracks: 1, folders: 0, markers: 0, automated: 0, problems: [] });
    expect(target.musical.tempoAt(0)).toBe(100);
    expect(target.visibleTracks.map((t) => t.name.value)).toEqual(['Kick', 'Verb', 'Keys', 'Bass']);
    // 48,000 samples are 1 second, which at 100 BPM is 5/3 of a beat.
    expect(inserts(engine)[0]).toMatchObject({
      name: 'Kick-01',
      start: Math.round((5 / 3) * Luna.TICKS_PER_BEAT),
      stop: 2.5 * Luna.TICKS_PER_BEAT,
      source_start: 250e6,
      source_stop: 750e6,
    });
    const notes = engine.requests.find((r) => r.path.endsWith('/create_note'))!.data as { notes: unknown[] };
    expect(notes.notes[0]).toMatchObject({ note: 40, start: 4 * Luna.TICKS_PER_BEAT, stop: 5 * Luna.TICKS_PER_BEAT, velocity: 90 });
    expect(engine.transactions).toEqual([]);
  });

  it('mutes clips, and adds controllers even where LUNA would end the clip', async () => {
    const { engine, target, folder, options } = await connected();
    const lanes = [{ name: 'Kick', clips: [clip('On', 0), { ...clip('Off', 0, 48000), muted: true }] }];
    // LUNA draws a clip from bar 2 to bar 3 around this note; the pedal goes down before it, and up after it.
    const midi = [{ name: 'Bass', at: 0, notes: [{ pitch: 40, start: 4, length: 1, velocity: 90 }], controls: [{ number: 64, points: [[2, 0], [3, 127], [10, 0]] as [number, number][] }, { points: [[5, -8192], [6, 0]] as [number, number][] }] }];
    const session = parsePtx(buildPtx({ ...SESSION, lanes, midi }));
    expect(await importInto(target, { session, tracks: arrange(session).tracks, midi: session.midi, folder }, options)).toMatchObject({ clips: 2, midiTracks: 1, problems: [] });
    await engine.settled();
    const clipsOf = async (name: string) => {
      const playlist = target.playlistFor(target.visibleTracks.find((x) => x.name.value === name)!)!;
      await playlist.clips.load();
      await Promise.all(playlist.clips.items.map((c) => c.load()));
      return playlist.clips.items;
    };
    expect((await clipsOf('Kick')).map((c) => [c.name.value, c.muted.value])).toEqual([['On', false], ['Off', true]]);
    const [bass] = await clipsOf('Bass');
    await bass!.midi.ready();
    const T = Luna.TICKS_PER_BEAT;
    const events = bass!.midi.events.items.map((e) => [(bass!.start.value! + e.tick) / T, e.status, e.data1, e.data2]);
    expect(events.filter(([, status]) => status! >= 0xb0)).toEqual([[4, 0xb0, 64, 127], [5, 0xe0, 0, 0], [6, 0xe0, 0, 64], [10, 0xb0, 64, 0]]);
    expect(events.find(([, status]) => status === 0x90)).toEqual([4, 0x90, 40, 90]);
    expect(bass!.stop.value!).toBeGreaterThan(10 * T);
  });

  it('adds the clips as one undo step only when LUNA runs at the rate of the audio', async () => {
    for (const [rate, steps] of [[48000, ['begin', 'commit']], [44100, []], [undefined, []]] as const) {
      const { engine, target, session, folder, options, tracks } = await connected();
      for (const s of ['importPath', 'uploadFile'] as const) {
        const real = target[s].bind(target) as (...a: unknown[]) => Promise<Luna.AudioSource>;
        Object.assign(target, { [s]: async (...a: unknown[]) => Object.assign(await real(...a), { sampleRate: { value: 48000 } }) });
      }
      expect(await importInto(target, { session, tracks, midi: [], folder }, { ...options, sampleRate: rate })).toMatchObject({ clips: 4, problems: [] });
      await engine.settled();
      expect(engine.transactions).toEqual(steps);
    }
  });

  it('warns when LUNA runs at another rate than the session', () => {
    const session = parsePtx(buildPtx(SESSION));
    expect(rateWarning(session, 48000)).toBeUndefined();
    expect(rateWarning(session, undefined)).toBeUndefined();
    expect(rateWarning(session, 44100)).toContain('This session is 48 kHz, but LUNA is running at 44.1 kHz.');
  });

  it('sets the mix and the markers, and does not add the same markers twice', async () => {
    const { engine, target, session, folder, options, tracks } = await connected();
    const request = { session, tracks, midi: [], folder, mix: true, markers: session.markers };
    expect(await importInto(target, request, options)).toMatchObject({ markers: 2, problems: [] });
    await engine.settled();
    const [kick, verb, keys] = target.visibleTracks as [Luna.Track, Luna.Track, Luna.Track];
    expect([kick, verb, keys].map((t) => [t.gain.real.value, t.mute.on, t.main.pans.map((p) => p.normalized.value)])).toEqual([[-6, false, [0]], [0, true, [0, 1]], [-3.4, false, [0.25, 0.75]]]);
    // LUNA kept 120 BPM, so beat 8 at 100 BPM (4.8 s) is beat 9.6.
    expect(target.markers.items.map((m) => [m.name.value, m.location.value])).toEqual([['Start', 0], ['Chorus', 9.6 * Luna.TICKS_PER_BEAT]]);
    expect(await importInto(target, request, options)).toMatchObject({ markers: 0, problems: [] });
  });

  it('gives tracks their Pro Tools colors and comments, and leaves the default color alone', async () => {
    const { engine, target, folder, options, tracks } = await connected();
    const session = parsePtx(buildPtx({ ...SESSION, looks: { Kick: { color: 25, comment: '' }, Verb: { color: 95, comment: 'long tail é' }, Keys: { color: -2, comment: '' }, Bass: { color: 60, comment: 'DI' } } }));
    expect(session.looks.get('Keys')).toEqual({ color: undefined, comment: '' });
    await importInto(target, { session, tracks, midi: session.midi, folder }, options);
    await engine.settled();
    const track = (name: string) => target.visibleTracks.find((t) => t.name.value === name)!;
    const color = (name: string) => track(name).color.value;
    expect(track('Verb').comments.value).toBe('long tail é');
    expect(track('Bass').comments.value).toBe('DI');
    expect(color('Kick')).toBe(0xff2b32fc);
    expect(color('Verb')).toBe(0xff10225f);
    expect(color('Bass')).toBe(0xff88800f);
  });

  it('lists the plugins in the comments, after the comment that was there, when asked', async () => {
    const surround = ['L', 'C', 'R'].map((s) => ({ name: 'Hall', clips: [clip(`Hall.${s}`, 0)] }));
    const session = parsePtx(buildPtx({ ...SESSION, lanes: [...SESSION.lanes, ...surround], order: ['Band', 'Kick', 'Verb', 'Keys', 'Hall', 'Bass'], folders: [{ name: 'Band', routing: true, contents: ['Kick'] }],
      looks: { Kick: { color: -2, comment: 'Beta 52' }, Keys: { color: -2, comment: 'DI' } }, plugins: { Kick: ['', 'EQ3 7-Band', 'Lo-Fi'], Hall: ['Trim'], Bass: ['Xpand!2'], Band: ['Maxim'] } }));
    for (const plugins of [true, false]) {
      const { engine, target, folder, options } = await connected();
      expect(await importInto(target, { session, tracks: arrange(session).tracks, midi: session.midi, folder, plugins }, options)).toMatchObject({ problems: [] });
      await engine.settled();
      const comments = Object.fromEntries(target.channelsInOrder.map((c) => [c.name.value, c.comments.value || '']));
      expect(comments).toMatchObject(plugins
        ? { Kick: 'Beta 52 | Pro Tools plugins: B: EQ3 7-Band, C: Lo-Fi', Verb: '', Keys: 'DI', 'Hall L': 'Pro Tools plugins: A: Trim', 'Hall R': 'Pro Tools plugins: A: Trim', Bass: 'Pro Tools plugins: A: Xpand!2', Band: 'Pro Tools plugins: A: Maxim' }
        : { Kick: 'Beta 52', Verb: '', Keys: 'DI', 'Hall L': '', Bass: '', Band: '' });
    }
  });

  it('inserts the chosen plugins in order, effects bypassed and instruments on', async () => {
    const { engine, target, folder, options } = await connected();
    engine.addPlugin('eq', { name: 'EQ' });
    engine.addPlugin('one.m', { name: 'One (m)', formats: [['mono', 'mono']] });
    engine.addPlugin('one.s', { name: 'One (s)', formats: [['stereo', 'stereo']] });
    engine.addPlugin('synth', { name: 'Synth', effectType: 'instrument' });
    const choice = (name: string, mono: string, stereo = mono, instrument = false): Choice => ({ key: mono, name, manufacturer: '', mono, stereo, instrument });
    const session = parsePtx(buildPtx({ ...SESSION, plugins: { Kick: ['', 'P-One', 'Skipped', 'P-EQ'], Verb: ['P-One', 'P-Gone'], Keys: ['P-Synth'], Bass: ['P-Synth', 'P-EQ'] } }));
    const inserts = new Map([['P-One', choice('One', 'one.m', 'one.s')], ['P-EQ', choice('EQ', 'eq')], ['P-Gone', choice('Gone', 'gone')], ['P-Synth', choice('Synth', 'synth', 'synth', true)]]);
    const result = await importInto(target, { session, tracks: arrange(session).tracks, midi: session.midi, folder, inserts }, options);
    await engine.settled();
    const rack = Object.fromEntries(target.channelsInOrder.map((c) => [c.name.value, c.effects.items.filter((e) => e.pluginId.value).map((e) => [e.insertType.value, e.pluginId.value, e.bypassed.value === true, e.pluginPower.value])]));
    expect(rack).toMatchObject({
      Kick: [['effect_0', 'one.m', true, true], ['effect_1', 'eq', true, true]],
      Verb: [['effect_0', 'one.s', true, true]],
      Keys: [],
      Bass: [['instrument', 'synth', false, true], ['effect_0', 'eq', true, true]],
    });
    expect(result.plugins).toBe(5);
    expect(result.problems).toEqual(['Not inserted, because there is no free slot for it: Synth on Keys', expect.stringMatching(/^LUNA could not load Gone on Verb: /)]);
  });

  /** Where every output and send goes, and that nothing goes to two places by accident. */
  const wiring = async (target: Luna.Session) => {
    const channels = target.channelsInOrder;
    const out: Record<string, string[]> = {};
    for (const c of channels) {
      for (const output of c.outputs.items.filter((o) => o.id === 'main' || o.isSend)) {
        await output.loadDestinations();
        const to = output.destinations.value!.map((d) => channels.concat(target.master!).find((x) => x.id === d.busUid)?.name.value ?? '?');
        if (to.length && (output.id !== 'main' || to[0] !== target.master!.name.value || to.length > 1)) out[`${c.name.value} ${output.id}`] = to;
      }
    }
    return out;
  };

  /** The mock gives new channels a hardware output that cannot be taken away; LUNA gives them its main bus. */
  const likeLuna = (engine: Luna.MockEngine) => {
    const add = engine.addNode.bind(engine);
    engine.addNode = ((path: string, node: Parameters<typeof add>[1]) => {
      const result = add(path, node);
      const main = /^((.*\/sessions\/[^/]+)\/(?:tracks|buses)\/[^/]+\/outputs\/main)\/assignment_objects$/.exec(path);
      if (main && !path.includes('master_abc')) {
        engine.setValue(main[1]!, 'assignments', []);
        (engine as unknown as { addAssignment(output: string, uid: string, bus: string): string }).addAssignment(main[1]!, 'master_abc', `${main[2]}/buses/master_abc`);
      }
      return result;
    }) as typeof engine.addNode;
  };

  it('makes aux tracks and Master Faders into buses, with outputs and sends as in Pro Tools', async () => {
    const { engine, target, folder, options } = await connected();
    likeLuna(engine);
    const session = parsePtx(buildPtx(ROUTED));
    const result = await importInto(target, { session, tracks: arrange(session).tracks, midi: session.midi, buses: session.buses, folder, mix: true }, options);
    await engine.settled();
    expect(result).toMatchObject({ buses: 3, sends: 2, problems: ['Sends left out, because what they go to is not imported or LUNA has no slot for them: Verb to Elsewhere'] });
    const main = target.master!.name.value;
    expect(await wiring(target)).toEqual({
      'Kick main': ['Drums'], 'Kick send_1': ['Plate'], 'Kick send_0': ['Plate'],
      'Verb main': ['Main'], 'Keys main': ['Main', 'Drums'], 'Plate main': ['Drums'], 'Drums main': ['Main'],
    });
    expect(main).toBe('Main Output');
    const kick = target.channelsInOrder.find((c) => c.name.value === 'Kick')!;
    const [first, second] = [kick.outputs.byId('send_1')!, kick.outputs.byId('send_0')!];
    await Promise.all([first.controls.load(), second.controls.load()]);
    expect([first.gain.real.value, first.mute.real.value, first.pan.normalized.value, first.enabled.real.value]).toEqual([-12.5, false, 0.75, true]);
    expect([second.gain.real.value, second.mute.real.value]).toEqual([-3, true]);
    expect([first.preFader.real.value, second.preFader.real.value]).toEqual([false, true]);
    expect(target.channelsInOrder.find((c) => c.name.value === 'Main')!.gain.real.value).toBe(-5);
    expect(target.channelsInOrder.find((c) => c.name.value === 'Plate')!.gain.real.value).toBe(-2);
  });

  it('does not add a second output when LUNA does not say what the first one is', async () => {
    const { engine, target, folder, options } = await connected(); // as the mock is, see likeLuna
    const session = parsePtx(buildPtx(ROUTED));
    const { problems } = await importInto(target, { session, tracks: arrange(session).tracks, midi: [], buses: session.buses, folder }, options);
    expect(problems.filter((p) => p.startsWith('LUNA refused the output of'))).toHaveLength(5);
    expect(engine.requests.filter((r) => r.path.endsWith('/new_output_assignment') && (r.data as { output_type: string }).output_type === 'main')).toEqual([]);
  });

  it('passes by an aux track that is left out, and leaves the outputs of folders to LUNA', async () => {
    const { engine, target, folder, options } = await connected();
    likeLuna(engine);
    const session = parsePtx(buildPtx({ ...ROUTED, order: ['Shells', 'Kick', 'Verb', 'Keys', 'Plate', 'Drums', 'Main', 'Lost', 'Bass'], folders: [{ name: 'Shells', routing: true, contents: ['Kick'] }],
      routes: { ...ROUTED.routes, Kick: { outputs: ['Shell Bus'] }, Shells: { input: 'Shell Bus', outputs: ['Drum Bus'] }, Verb: { outputs: ['Drum Bus'] } } }));
    expect(session.buses.map((b) => b.name)).toEqual(['Drums', 'Main']);
    const result = await importInto(target, { session, tracks: arrange(session).tracks, midi: [], buses: session.buses.filter((b) => b.name === 'Main'), folder }, options);
    await engine.settled();
    expect(result).toMatchObject({ buses: 1, sends: 0, folders: 1, problems: [] });
    expect(await wiring(target)).toEqual({ 'Kick main': ['Shells'], 'Shells main': ['Main'], 'Verb main': ['Main'], 'Keys main': ['Main'] });
  });

  it('gives a plugin its settings, and bypasses it only if Pro Tools does', async () => {
    const id = 'com.FabF.au.aumf_FPSr';
    const values = [1, 0.25, 4, 1, 0.3, 0, 15, 1, 0, 0, 0.45, 1, 0, 0, 1, 0, 0, 0, 0, 0];
    const whole = (i: number) => [0, 3, 5, 7, 8, 9, 12, 13, 14, 19].includes(i);
    const saved = (change: Record<number, number> = {}) => ({ 'FabFilter Pro-DS': values.map((v, i) => (whole(i) ? (change[i] ?? v) : { d: change[i] ?? v })) });
    const choice: Choice = { key: id, name: 'Pro-DS', manufacturer: 'FabFilter', mono: id, stereo: id, instrument: false };
    /** What the plugin on Kick ends up with; `there` is how many controls it has in LUNA. */
    const run = async (fixture: Partial<Fixture>, there = 20, on = 'Kick', stuck?: number) => {
      const { engine, target, folder, options } = await connected();
      engine.addPlugin(id, { name: 'Pro-DS' });
      const inner = engine as unknown as { addControl(path: string, type: string, options: object): void; setValue(path: string, name: string, value: unknown): void; ignoresBareWhole(path: string, data: unknown): boolean };
      // Unlike the mock, LUNA says yes to a bare whole number for a switch or a menu, and does nothing.
      const set = inner.setValue.bind(engine);
      inner.setValue = (path, name, value) => set(path, name, name === 'bypass_control' && value === 'bypass' ? '19' : value);
      const refuses = inner.ignoresBareWhole.bind(engine);
      inner.ignoresBareWhole = (path, data) => {
        const control = /\/effects\/[^/]+\/controls\/(\d+)\/real_value$/.exec(path)?.[1];
        return control !== undefined && ((whole(+control) && typeof data === 'number') || +control === stuck) ? true : refuses(path, data);
      };
      const add = inner.addControl.bind(engine);
      inner.addControl = (path, type, o) => {
        add(path, type, o);
        const effect = /^(.*\/effects\/effect_\d)\/controls\/bypass$/.exec(path)?.[1];
        if (!effect) return;
        for (let i = 0; i < there; i++) {
          add(`${effect}/controls/${i}`, 'parameter', { discrete: whole(i), value: i === 9 ? -1 : 0, real: i === 9 ? -1 : 0, str: '', automatable: true });
          for (const [key, value] of Object.entries({ name: `Control ${i}`, initialized: true, num_steps: i === 14 ? 3 : 2 })) engine.setValue(`${effect}/controls/${i}`, key, value);
        }
      };
      const session = parsePtx(buildPtx({ ...SESSION, plugins: { Kick: ['FabFilter Pro-DS'] }, pluginProduct: 'FPSr', pluginSettings: saved(), ...fixture }));
      const result = await importInto(target, { session, tracks: arrange(session).tracks, midi: [], folder, inserts: new Map([['FabFilter Pro-DS', choice]]) }, options);
      await engine.settled();
      const effect = target.channelsInOrder.find((c) => c.name.value === on)!.effects.byId('effect_0')!;
      // From the engine: a control here shows what was set even when LUNA ignored it.
      const got = values.slice(0, 19).map((_, i) => Number(engine.value(effect.controls.byId(String(i))!.path, 'real_value')));
      return { result, bypassed: effect.bypassed.value === true, got };
    };
    const good = await run({});
    expect(good.result).toMatchObject({ plugins: 1, copied: 1, problems: [] });
    expect(good.got).toEqual(values.slice(0, 19));
    expect(good.bypassed).toBe(false);
    // One control here has -1 as its default, as one of Pro-Q 3's does.
    expect((await run({ pluginSettings: saved({ 9: -1 }) })).result.copied).toBe(1);
    expect((await run({ pluginStates: { 'FabFilter Pro-DS': 'bypassed' } })).bypassed).toBe(true);
    expect((await run({ pluginSettings: saved({ 19: 1 }) })).bypassed).toBe(true);
    // On the separate channels of a surround track: its settings, but bypassed.
    const lanes = ['L', 'C', 'R'].map((s) => ({ name: 'Kick', clips: [clip(`Kick.${s}`, 0)] }));
    const split = await run({ lanes, mix: [] }, 20, 'Kick C');
    expect(split.result).toMatchObject({ plugins: 3, copied: 3, problems: ['Bypassed on the separate channels of surround tracks, where they would not sound as in Pro Tools: FabFilter Pro-DS'] });
    expect([split.bypassed, split.got[1]]).toEqual([true, 0.25]);
    // LUNA leaves one setting as it was: bypassed, and say which.
    const stuck = await run({}, 20, 'Kick', 3);
    expect(stuck.result).toMatchObject({ plugins: 1, copied: 0, problems: ['Pro-DS on Kick is bypassed, because LUNA did not take all its settings: Control 3'] });
    expect(stuck.bypassed).toBe(true);
    // Another version, or a value it cannot have: its defaults, bypassed, and say so.
    for (const other of [await run({}, 21), await run({ pluginSettings: saved({ 14: 7 }) })]) {
      expect(other.result).toMatchObject({ plugins: 1, copied: 0, problems: ['Pro-DS on Kick is at its default settings, because LUNA has another version of it.'] });
      expect(other.bypassed).toBe(true);
      expect(other.got[0]).toBe(0);
    }
  }, 20_000);

  it('gives a UAD-2 plugin its settings by name', async () => {
    const id = 'com.universal_audio_inc.vst.Z9AU';
    const values = { Input: 0.38, Ratio: 0.2, Meter: 1, Power: 1 };
    const pluginSettings = { 'UAD UA 1176AE': Object.entries(values).map(([name, d]) => ({ name, d })) };
    const choice: Choice = { key: id, name: 'UAD UA 1176AE', manufacturer: 'universal_audio_inc', mono: id, stereo: id, instrument: false };
    const run = async (names: string[], fixture: Partial<Fixture> = {}) => {
      const { engine, target, folder, options } = await connected();
      engine.addPlugin(id, { name: 'UAD UA 1176AE' });
      const inner = engine as unknown as { addControl(path: string, type: string, options: object): void };
      const add = inner.addControl.bind(engine);
      inner.addControl = (path, type, o) => {
        add(path, type, o);
        const effect = /^(.*\/effects\/effect_\d)\/controls\/bypass$/.exec(path)?.[1];
        if (effect) for (const [i, name] of names.entries()) {
          add(`${effect}/controls/${i}`, 'parameter', { value: 0, real: 0, str: '', automatable: true });
          for (const [key, value] of Object.entries({ name, initialized: true, normalized_value: 0 })) engine.setValue(`${effect}/controls/${i}`, key, value);
        }
      };
      const session = parsePtx(buildPtx({ ...SESSION, plugins: { Kick: ['UAD UA 1176AE'] }, pluginMaker: 'VSTw', pluginProduct: 'Z9AU', pluginSettings, ...fixture }));
      const result = await importInto(target, { session, tracks: arrange(session).tracks, midi: [], folder, inserts: new Map([['UAD UA 1176AE', choice]]) }, options);
      await engine.settled();
      const effect = target.channelsInOrder.find((c) => c.name.value === 'Kick')!.effects.byId('effect_0')!;
      return { result, bypassed: effect.bypassed.value === true, got: names.map((_, i) => engine.value(effect.controls.byId(String(i))!.path, 'normalized_value')) };
    };
    const good = await run(Object.keys(values));
    expect(good).toMatchObject({ result: { plugins: 1, copied: 1, problems: [] }, bypassed: false, got: Object.values(values) });
    expect((await run(Object.keys(values), { pluginStates: { 'UAD UA 1176AE': 'bypassed' } })).bypassed).toBe(true);
    // Controls in another order are another version.
    expect(await run(['Ratio', 'Input', 'Meter', 'Power'])).toMatchObject({ result: { plugins: 1, copied: 0 }, bypassed: true, got: [0, 0, 0, 0] });
  }, 20_000);

  it('gives a UADx plugin its settings in order', async () => {
    const id = 'uaudio_pure_plate';
    const controls = [['low_cut', 3], ['predelay', 0], ['power', 2]] as const;
    const choice: Choice = { key: id, name: 'Pure Plate Reverb', manufacturer: 'Universal Audio', mono: id, stereo: id, instrument: false };
    const run = async (values: number[], fixture: Partial<Fixture> = {}) => {
      const { engine, target, folder, options } = await connected();
      engine.addPlugin(id, { name: 'Pure Plate Reverb' });
      const inner = engine as unknown as { addControl(path: string, type: string, options: object): void; setValue(path: string, name: string, value: unknown): void };
      const set = inner.setValue.bind(engine);
      // These have a power switch in place of a bypass, and no input control unless it is one of their own.
      inner.setValue = (path, name, value) => (/\/effect_\d\/controls\/(bypass|input)$/.test(path) ? undefined : set(path, name, name === 'bypass_control' && value === 'bypass' ? 'power' : value));
      const add = inner.addControl.bind(engine);
      inner.addControl = (path, type, o) => {
        const effect = /^(.*\/effects\/effect_\d)\/controls\/bypass$/.exec(path)?.[1];
        if (/\/effect_\d\/controls\/input$/.test(path)) return;
        if (!effect) return add(path, type, o);
        for (const [name, steps] of controls) {
          add(`${effect}/controls/${name}`, 'parameter', { discrete: steps > 0, value: 0, real: 0, str: '', automatable: true });
          for (const [key, value] of Object.entries({ name, initialized: true, num_steps: steps, normalized_value: name === 'power' ? 1 : 0 })) engine.setValue(`${effect}/controls/${name}`, key, value);
        }
      };
      const pluginSettings = { 'UADx Pure Plate Reverb': values.map((d) => ({ d, numbered: true })) };
      const session = parsePtx(buildPtx({ ...SESSION, plugins: { Kick: ['UADx Pure Plate Reverb'] }, pluginMaker: 'UADx', pluginProduct: 'U3C2', pluginSettings, ...fixture }));
      const result = await importInto(target, { session, tracks: arrange(session).tracks, midi: [], folder, inserts: new Map([['UADx Pure Plate Reverb', choice]]) }, options);
      await engine.settled();
      const effect = target.channelsInOrder.find((c) => c.name.value === 'Kick')!.effects.byId('effect_0')!;
      return { result, got: controls.slice(0, 2).map(([name]) => engine.value(effect.controls.byId(name)!.path, 'normalized_value')) };
    };
    expect(await run([0.5, 0.26, 1])).toMatchObject({ result: { plugins: 1, copied: 1, problems: [] }, got: [0.5, 0.26] });
    // One setting too few, or a place that a menu does not have.
    for (const values of [[0.5, 0.26], [0.3, 0.26, 1]]) expect(await run(values)).toMatchObject({ result: { plugins: 1, copied: 0 }, got: [0, 0] });
  }, 20_000);

  it('makes folders inside folders, in the order Pro Tools shows them', async () => {
    const { engine, target, folder, options, tracks } = await connected();
    const order = ['Bass', 'Band', 'Drums', 'Kick', 'Verb', 'Empty', 'Keys'];
    const session = parsePtx(buildPtx({ ...SESSION, order, folders: [{ name: 'Band', routing: true, contents: ['Drums'] }, { name: 'Drums', routing: false, contents: ['Kick', 'Verb'] }, { name: 'Empty', routing: false, contents: [] }] }));
    expect(session.folders[1]).toEqual({ name: 'Drums', routing: false, contents: ['Kick', 'Verb'] });
    expect(await importInto(target, { session, tracks, midi: session.midi, folder }, options)).toMatchObject({ folders: 2, problems: [] });
    await engine.settled();
    const mine = new Set([...order]);
    const shown = target.channelsInOrder.filter((c) => mine.has(c.name.value!));
    const nameOf = (id: string | null | undefined) => shown.find((c) => c.id === id)?.name.value;
    expect(shown.map((c) => [c.name.value, nameOf(c.folderUid.value)])).toEqual([['Bass', undefined], ['Band', undefined], ['Drums', 'Band'], ['Kick', 'Drums'], ['Verb', 'Drums'], ['Keys', undefined]]);
    expect(target.folders.map((f) => [f.name.value, f.folderMode.value])).toEqual([['Band', 'summing'], ['Drums', 'container']]);
  });

  it('imports volume, pan and mute automation', async () => {
    const { engine, target, folder, options, tracks } = await connected();
    const session = parsePtx(buildPtx({ ...SESSION, mix: [{ name: 'Kick', gain: [[0, 0], [4, -61], [8, -121]], mute: [[0, 0], [4, 1], [8, 0]], pans: [[[0, -100], [4, 0], [4, 100]]] }, { name: 'Verb', gain: 0, mute: 0, pans: [-100, 100] }, { name: 'Keys', gain: 0, mute: 0, pans: [-100, 100] }] }));
    const beat = 0.6 * 48000;
    expect(session.mix.get('Kick')!.gain).toEqual([{ at: 0, value: 0 }, { at: 4 * beat, value: -6.1 }, { at: 8 * beat, value: -12.1 }]);
    expect(await importInto(target, { session, tracks, midi: [], folder, mix: true, tempos: session.tempos }, options)).toMatchObject({ automated: 1, problems: [] });
    await engine.settled();
    const kick = target.visibleTracks[0]!;
    const T = Luna.TICKS_PER_BEAT;
    for (const control of [kick.gain, kick.mute, kick.pan]) await control.automation.load();
    expect(kick.gain.automation.breakpoints).toEqual([{ tick: 0, value: 0 }, { tick: 4 * T, value: -6.1 }, { tick: 8 * T, value: -12.1 }]);
    expect(kick.mute.automation.breakpoints.map((b) => b.value)).toEqual([0, 1, 0]);
    expect(kick.pan.automation.breakpoints).toEqual([{ tick: 0, value: -100 }, { tick: 4 * T, value: 0 }, { tick: 4 * T + 1, value: 100 }]);
    expect(kick.automationMode.value).toBe('read');
  });

  it('sets tempo, meter and key changes, and keeps clips at their time through them', async () => {
    const { engine, target, folder, options } = await connected();
    const session = parsePtx(buildPtx({ ...SESSION, tempos: [120, 90, 140], meters: [[0, 4, 4], [8, 3, 4], [14, 6, 8]], keys: [[0, 1, 1, 2], [16, 0, 0, 4]], lanes: [{ name: 'Kick', clips: [{ ...clip('Kick-01', 0), beat: 10 }] }], markers: [{ name: 'Late', at: 1e12 + 10 * 960000 }] }));
    const { tempos, meters, keys, markers } = session;
    expect(await importInto(target, { session, tracks: arrange(session).tracks, midi: [], folder, tempos, meters, keys, markers }, options)).toMatchObject({ markers: 1, problems: [] });
    await engine.settled();
    const T = Luna.TICKS_PER_BEAT;
    const { timeline } = target.musical;
    expect([0, 4, 8].map((b) => timeline.tempoAt(b * T))).toEqual([120, 90, 140]);
    // LUNA refuses a whole number here unless it is sent with a fraction.
    expect(engine.requests.filter((r) => r.path.endsWith('/set_tempo')).map((r) => (r.data as { tempo: unknown }).tempo)).toEqual([Luna.float(90), Luna.float(140)]);
    expect(target.musical.timeSignatures.items.map((s) => [s.bar.value, s.tick.value, s.numerator.value, s.denominator.value])).toEqual([[1, 0, 4, 4], [3, 8 * T, 3, 4], [5, 14 * T, 6, 8]]);
    expect(target.musical.keySignatureAt(17 * T)).toMatchObject({ sharpsAndFlats: { value: -4 }, isMinor: { value: true } });
    expect(Math.abs((inserts(engine)[0]!['start'] as number) - 10 * T)).toBeLessThan(1e7);
    expect(Math.abs(target.markers.items[0]!.location.value! - 10 * T)).toBeLessThan(2);
  });

  it('leaves the tempo alone when not asked, and still places clips by time', async () => {
    const { engine, target, session, folder, options, tracks } = await connected();
    await importInto(target, { session, tracks, midi: [], folder }, options);
    expect(target.musical.tempoAt(0)).toBe(120);
    expect(inserts(engine)[0]).toMatchObject({ start: 2 * Luna.TICKS_PER_BEAT });
  });

  it('gives each clip its own gain, in sessions from older versions too', () => {
    const lanes = [{ name: 'Kick', clips: [clip('A', 0), { ...clip('B', 0, 48000), gain: -6 }, { ...clip('C', 0, 96000), gain: 3 }] }];
    for (const older of [false, true]) {
      expect(parsePtx(buildPtx({ ...SESSION, lanes, older })).lanes[0]!.clips.map((c) => c.gain)).toEqual([undefined, -6, 3]);
    }
  });

  it('imports clip gain, on mono and stereo clips', async () => {
    const { engine, target, folder, options } = await connected();
    const session = parsePtx(buildPtx({ ...SESSION, lanes: [{ name: 'Kick', clips: [clip('Kick-01', 0), { ...clip('Kick-02', 0, 48000), gain: -6.5 }] }, { name: 'Verb', clips: [{ ...clip('Verb.L', 1), gain: 3 }] }, { name: 'Verb', clips: [{ ...clip('Verb.R', 2), gain: 3 }] }] }));
    expect(session.warnings).toEqual([]);
    expect(await importInto(target, { session, tracks: arrange(session).tracks, midi: [], folder }, options)).toMatchObject({ clips: 3, problems: [] });
    await engine.settled();
    await target.playlists.load();
    const gains = await Promise.all(target.visibleTracks.map(async (t) => {
      const list = target.playlistFor(t)!;
      await list.clips.load();
      return list.clips.items.map((c) => c.gain.value);
    }));
    expect(gains).toEqual([[0, -6.5], [3]]);
  });

  it('imports fades and crossfades', async () => {
    const { engine, target, folder, options } = await connected();
    const at = (start: number, fade: NonNullable<FixtureClip['fade']>) => ({ ...clip('fade', 0, start), fade });
    const lanes = [{ name: 'Kick', clips: [clip('A', 0), clip('B', 0, 24000, 12000), at(0, { kind: 3, before: 0, length: 4800 }), at(24000, { kind: 1, before: 1200, length: 2400 }), at(48000, { kind: 2, before: 600, length: 600, shape: 5 })] }];
    const session = parsePtx(buildPtx({ ...SESSION, lanes }));
    expect(session.lanes[0]!.clips).toEqual([
      { name: 'A', file: 0, start: 0, offset: 0, length: 24000, fadeIn: 4800, crossfade: { before: 1200, length: 2400 } },
      { name: 'B', file: 0, start: 24000, offset: 12000, length: 24000, fadeOut: 600 },
    ]);
    expect(session.warnings).toEqual([expect.stringContaining('1 fade has a curve')]);
    expect(parsePtx(buildPtx({ ...SESSION, lanes: [{ name: 'Kick', clips: [clip('A', 0), at(0, 'as audio')] }] })).warnings).toEqual(['1 fade could not be read.']);

    expect(await importInto(target, { session, tracks: arrange(session).tracks, midi: [], folder }, options)).toMatchObject({ clips: 2, problems: [] });
    await engine.settled();
    const samples = Luna.TICKS_PER_BEAT / 24000; // the mock session is at 120 BPM
    const sent = engine.requests.filter((q) => q.path.endsWith('/set_fade')).map((q) => (q.data as { fade_shape: string; clips: Record<string, unknown>[] }));
    expect(sent.map((q) => q.fade_shape)).toEqual(['linear', 'linear', 'linear']);
    expect(sent.map((q) => q.clips[0])).toMatchObject([
      { fade_type: 'fade_in', start: 0, stop_offset: 4800 * samples },
      { fade_type: 'cross_fade', start_offset: -1200 * samples, stop_offset: 1200 * samples },
      { fade_type: 'fade_out', stop: 48000 * samples, start_offset: -600 * samples },
    ]);
  });

  it('sets the gain of clips that overlap, and says that they do', async () => {
    const { engine, target, folder, options } = await connected();
    const session = parsePtx(buildPtx({ ...SESSION, lanes: [{ name: 'Kick', clips: [{ ...clip('A', 0), gain: -3 }, { ...clip('B', 0, 12000), gain: -6 }] }] }));
    const { tracks, warnings } = arrange(session);
    expect(warnings).toEqual([expect.stringContaining('1 clip starts on top of another')]);
    expect(await importInto(target, { session, tracks, midi: [], folder }, options)).toMatchObject({ clips: 2, problems: [] });
    await engine.settled();
    await target.playlists.load();
    const list = target.playlistFor(target.visibleTracks[0]!)!;
    await list.clips.load();
    const played = await Promise.all(list.clips.items.map(async (c) => (await c.gainControl.load(), c.gainControl.value.value)));
    expect(played).toEqual([-3, -6]);
  });

  it('imports the rest when a file is missing, and names it', async () => {
    const { target, session, folder, options, tracks } = await connected();
    folder.audio.delete('verb.r.wav');
    expect(missingFiles(session, tracks, folder)).toEqual(['Verb.R.wav']);
    const result = await importInto(target, { session, tracks, midi: [], folder }, options);
    expect(result).toMatchObject({ tracks: 3, clips: 3, problems: ['Missing: Verb.R.wav'] });
  });

  it('cuts a clip that runs past its file, and says so', async () => {
    const { engine, target, session, folder, options, tracks } = await connected();
    tracks[0]!.clips[0]!.length = 96000; // from 0.25 s, in a file of 1 s
    const result = await importInto(target, { session, tracks, midi: [], folder }, options);
    expect(inserts(engine)[0]).toMatchObject({ source_start: 250e6, source_stop: 1e9 });
    expect(result.problems).toEqual([expect.stringContaining('Kick-01')]);
  });

  it('adds no tracks when stopped', async () => {
    const { target, session, folder, options, tracks } = await connected();
    let checks = 0;
    await expect(importInto(target, { session, tracks, midi: [], folder }, { ...options, cancelled: () => ++checks > 2 })).rejects.toBeInstanceOf(Cancelled);
    expect(target.visibleTracks).toHaveLength(0);
  });
});

describe('finding plugins in LUNA', () => {
  const row = (pluginId: string, name: string, manufacturer: string) => ({ pluginId, name, manufacturer, categories: [], favorite: false });
  const choices = choicesFrom([
    row('com.FabF.au.aumf_FL2p', 'Pro-L 2', 'FabFilter'), row('com.FabF.au.aumf_FQ4p', 'Pro-Q 4', 'FabFilter'),
    row('com.ksWV.au.aumf_ACSM', 'Scheps Omni Channel 2 (m)', 'Waves'), row('com.ksWV.au.aumf_ACSS', 'Scheps Omni Channel 2 (s)', 'Waves'),
    row('com.universal_audio_inc.vst.NAAU', 'UAD Pultec EQP-1A', 'universal_audio_inc'), row('com.Othr.au.aufx_abcd', 'Lone (m)', 'Other'), row('synth', 'Synth', 'Other'),
  ], new Set(['synth']));
  const find = (name: string, maker: string) => {
    const { exact, similar } = matchPlugin({ slot: 'A', name, maker }, choices);
    return [exact?.name, similar.map((c) => c.name)];
  };

  it('takes a mono and stereo pair as one', () => {
    expect(choices.map((c) => c.name)).toEqual(['Pro-L 2', 'Pro-Q 4', 'Scheps Omni Channel 2', 'UAD Pultec EQP-1A', 'Lone (m)', 'Synth']);
    expect(choices[2]).toMatchObject({ mono: 'com.ksWV.au.aumf_ACSM', stereo: 'com.ksWV.au.aumf_ACSS', instrument: false });
    expect(choices[5]!.instrument).toBe(true);
  });

  it('knows the same plugin by its maker and name, and only suggests the others', () => {
    expect(find('FabFilter Pro-L 2', 'FabF')).toEqual(['Pro-L 2', []]);
    expect(find('Scheps Omni Channel 2', 'ksWV')).toEqual(['Scheps Omni Channel 2', []]);
    expect(find('FabFilter Pro-Q 3', 'FabF')).toEqual([undefined, ['Pro-Q 4']]);
    expect(find('Pultec EQP-1A', 'BFD ')).toEqual([undefined, ['UAD Pultec EQP-1A']]);
    expect(find('Pro-L 2', 'Fake')).toEqual([undefined, ['Pro-L 2']]);
    expect(find('Lo-Fi', 'Digi')).toEqual([undefined, []]);
  });

  it('knows a UAD-2 plugin by its code', () => {
    const pultec = { slot: 'A', name: 'UAD Pultec EQP-1A', maker: 'VSTw', product: 'NAAU', settings: [0.5], settingNames: ['Mix'] };
    expect(matchPlugin(pultec, choices).exact?.name).toBe('UAD Pultec EQP-1A');
    expect(settingsFor(pultec, 'com.universal_audio_inc.vst.NAAU')).toEqual({ values: [0.5], controls: 1, normalized: true, names: ['Mix'] });
    expect(settingsFor(pultec, 'com.universal_audio_inc.vst.ZAAU')).toBeUndefined();
    expect(matchPlugin({ ...pultec, maker: 'BFD ' }, choices).exact).toBeUndefined();
  });

  it('knows a UADx plugin by its name, and not the UAD-2 one', () => {
    const plate = { slot: 'A', name: 'UADx Pure Plate Reverb', maker: 'UADx', product: 'U3C2', settings: [0.5] };
    const both = choicesFrom([row('com.universal_audio_inc.vst.PLAU', 'UAD Pure Plate Reverb', 'universal_audio_inc'), row('uaudio_pure_plate', 'Pure Plate Reverb', 'Universal Audio')], new Set());
    expect(matchPlugin(plate, both).exact?.mono).toBe('uaudio_pure_plate');
    expect(settingsFor(plate, 'uaudio_pure_plate')).toEqual({ values: [0.5], controls: 1, normalized: true, inOrder: true });
    expect(settingsFor(plate, 'com.universal_audio_inc.vst.PLAU')).toBeUndefined();
  });

  it('copies settings only into the same FabFilter plugin', () => {
    const settings = Array.from({ length: 20 }, (_, i) => i);
    const deEsser = { slot: 'A', name: 'FabFilter Pro-DS', maker: 'FabF', product: 'FPSr', settings };
    expect(settingsFor(deEsser, 'com.FabF.au.aumf_FPSr')).toEqual({ values: settings, controls: 20, normalized: false });
    // LUNA has one more for this plugin.
    expect(settingsFor({ ...deEsser, product: 'FL2p' }, 'com.FabF.au.aumf_FL2p')).toMatchObject({ controls: 21 });
    expect(settingsFor(deEsser, 'com.FabF.au.aumf_FL2p')).toBeUndefined();
    expect(settingsFor({ ...deEsser, maker: 'Fake' }, 'com.FabF.au.aumf_FPSr')).toBeUndefined();
    expect(settingsFor({ ...deEsser, settings: undefined }, 'com.FabF.au.aumf_FPSr')).toBeUndefined();
  });
});
