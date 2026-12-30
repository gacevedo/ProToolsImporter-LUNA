// Finds Pro Tools sessions through LUNA and builds the chosen tracks in the open LUNA session.
import type { PlannedClip, PlannedTrack } from './arrange.ts';
import { type AuxTrack, type Control, type Insert, type Key, type Marker, type Meter, type MidiTrack, type Session, type Tempo } from './ptx.ts';
import { type Choice, settingsFor } from './plugins.ts';
import { paletteColor } from './palette.ts';
import { connect, setLevels } from './routing.ts';
import { buildWav } from './wav.ts';

export const ADD_ON_ID = 'com.gabrielacevedo.protoolsimporter.luna';

export interface FolderFile {
  name: string;
  path: string;
  relativePath: string;
}

export interface Folder {
  /** Session files, those in backup folders last. */
  sessions: FolderFile[];
  /** Audio files by lowercase name. */
  audio: Map<string, FolderFile>;
  truncated: boolean;
}

export async function readFolder(luna: Luna.Client, path: string): Promise<Folder> {
  const { files, truncated } = await luna.gui.listAllFiles(path);
  const audio = new Map<string, FolderFile>();
  const sessions: FolderFile[] = [];
  const isBackup = (f: FolderFile): boolean => /Session File Backups/i.test(f.relativePath);
  const inAudioFiles = (f: FolderFile): boolean => /(^|[\\/])Audio Files[\\/]/i.test(f.relativePath);
  for (const f of files) {
    if (f.isDirectory) continue;
    if (/\.(ptx|pts|ptf)$/i.test(f.name)) sessions.push(f);
    else if (/\.(wav|aiff?)$/i.test(f.name)) {
      const key = f.name.toLowerCase();
      const other = audio.get(key);
      if (!other || (!inAudioFiles(other) && inAudioFiles(f))) audio.set(key, f);
    }
  }
  return { sessions: sessions.sort((a, b) => Number(isBackup(a)) - Number(isBackup(b))), audio, truncated };
}

/** Read a file in a folder the user let Add Ons read, or the part of it between two positions. */
export async function readFile(luna: Luna.Client, path: string, from = 0, to = Infinity): Promise<Uint8Array> {
  const url = await luna.gui.serveMediaFile(ADD_ON_ID, path);
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest(); // fetch() refuses LUNA's URLs on some systems
    request.open('GET', url);
    request.responseType = 'arraybuffer';
    if (to !== Infinity) request.setRequestHeader('Range', `bytes=${from}-${to - 1}`);
    request.onload = () => {
      if (request.status === 416) return resolve(new Uint8Array()); // it starts past the end
      if (!request.response || request.status >= 400) return reject(new Error(`LUNA could not read ${path}`));
      const bytes = new Uint8Array(request.response as ArrayBuffer);
      // Any other answer than 206 is the whole file.
      resolve(request.status === 206 ? bytes : bytes.subarray(from, to));
    };
    request.onerror = () => reject(new Error(`LUNA could not read ${path}`));
    request.send();
  });
}

/** The sample rate LUNA runs at, which is its audio device's and not the session's. */
export async function lunaSampleRate(luna: Luna.Client): Promise<number | undefined> {
  const root = (await luna.raw.get('/')) as { properties?: { sample_rate?: { value?: unknown } } } | null;
  const rate = root?.properties?.sample_rate?.value;
  return typeof rate === 'number' && rate > 0 ? rate : undefined;
}

/** What to tell the user when LUNA would have to convert the session's audio. */
export function rateWarning(session: Session, rate: number | undefined): string | undefined {
  if (rate === undefined || rate === session.sampleRate) return undefined;
  const [theirs, ours] = [session.sampleRate / 1000, rate / 1000];
  return `This session is ${theirs} kHz, but LUNA is running at ${ours} kHz. LUNA can crash while it converts the audio. Set LUNA to ${theirs} kHz before importing, or save your work first.`;
}

/** The names of the audio files these tracks need that the folder does not have. */
export function missingFiles(session: Session, tracks: readonly PlannedTrack[], folder: Folder): string[] {
  const needed = new Set(tracks.flatMap((t) => t.clips.flatMap((c) => [...c.source])));
  return [...needed].map((i) => session.files[i]!.name).filter((name) => !folder.audio.has(name.toLowerCase()));
}

/** A track's plugins in a few words, such as "A: Lo-Fi, C: Channel Strip". */
export const describePlugins = (inserts: readonly Insert[]): string => inserts.map(({ slot, name, state }) => `${slot}: ${name ?? 'unknown plugin'}${state ? ` (${state})` : ''}`).join(', ');

export interface ImportRequest {
  session: Session;
  tracks: readonly PlannedTrack[];
  midi: readonly MidiTrack[];
  /** Aux tracks and Master Faders, which become buses. */
  buses?: readonly AuxTrack[];
  folder: Folder;
  /** Give the new tracks their faders, pans, mutes and automation from Pro Tools. */
  mix?: boolean;
  /** Name each track's Pro Tools plugins in its comments. */
  plugins?: boolean;
  /** The LUNA plugin to insert for each Pro Tools one, by its name there. Those whose settings can be copied are as in Pro Tools; other effects start bypassed, at their defaults. */
  inserts?: ReadonlyMap<string, Choice>;
  markers?: readonly Marker[];
  /** Tempos to give the LUNA session, the first at its start; left out, its tempo stays. */
  tempos?: readonly Tempo[];
  /** Meters and key signatures to give the LUNA session. */
  meters?: readonly Meter[];
  keys?: readonly Key[];
}

export interface ImportOptions {
  /** Part of a file, or less when it ends first. */
  read(path: string, from: number, to: number): Promise<Uint8Array>;
  onProgress?(text: string, done: number, total: number): void;
  /** The rate LUNA runs at, from `lunaSampleRate`. */
  sampleRate?: number | undefined;
  /** Checked between files and while reading them, before the timeline changes. */
  cancelled?(): boolean;
}

export interface ImportResult {
  tracks: number;
  clips: number;
  midiTracks: number;
  folders: number;
  markers: number;
  /** Tracks and folders that got volume, pan or mute automation. */
  automated: number;
  plugins: number;
  /** Those of them with their Pro Tools settings. */
  copied: number;
  buses: number;
  sends: number;
  /** What was left out, in words for the user. */
  problems: string[];
}

export class Cancelled extends Error {}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The controls of a loaded plugin by number, or by place, once it has this many or no more come. LUNA adds them one by one. */
async function numberedControls(effect: Luna.Effect, expected: number, inOrder = false): Promise<Map<string, Luna.Control>> {
  await effect.controls.load();
  let found = new Map<string, Luna.Control>();
  for (let quiet = 0; quiet < (found.size === expected ? 2 : 20); quiet++) {
    const now = new Map(inOrder ? effect.params.map((p, i) => [String(i), p]) : effect.params.filter((p) => /^\d+$/.test(p.id)).map((p) => [p.id, p]));
    if (now.size !== found.size) quiet = 0;
    found = now;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return found;
}

/** A value for a control: from 0 to 1, or in the control's own units. */
interface Setting {
  control: Luna.Control;
  value: number;
  normalized: boolean;
}

/** The names of the controls that did not take their value. Asks LUNA, because a control here shows what was set even when LUNA ignored it. */
async function notSet(values: readonly Setting[]): Promise<string[]> {
  let left = [...values];
  for (let tries = 0; left.length && tries < 20; tries++) {
    if (tries) await new Promise((resolve) => setTimeout(resolve, 100));
    const wrong = await Promise.all(left.map(async ({ control, value, normalized }) => {
      const node = (await control.client.raw.get(control.path)) as { properties?: Record<string, { value?: unknown } | undefined> } | null;
      const now = node?.properties?.[normalized ? 'normalized_value' : 'real_value']?.value;
      return now === undefined || now === null || !(Math.abs(Number(now) - value) < (normalized ? 1e-3 : 1e-4));
    }));
    left = left.filter((_, i) => wrong[i]);
  }
  return left.map(({ control }) => control.name.value ?? control.id);
}

/** Load the chosen plugins, in the order Pro Tools has them, and say how many loaded and how many got their settings. */
async function insertPlugins(target: Luna.Session, session: Session, made: readonly Made[], chosen: ReadonlyMap<string, Choice>, problems: string[]): Promise<{ loaded: number; copied: number }> {
  const planned: { effect: Luna.Effect; pluginId: string; insert: Insert; instrument: boolean; split: boolean; what: string }[] = [];
  for (const { channel, name, split } of made) {
    const wanted = (session.plugins.get(name) ?? []).flatMap((insert) => {
      const choice = insert.name && chosen.get(insert.name);
      return choice ? [{ insert, choice }] : [];
    });
    if (!wanted.length) continue;
    await channel.effects.load();
    const slot = (id: string): Luna.Effect | undefined => {
      const effect = channel.effects.byId(id);
      return effect && !effect.pluginId.value && !planned.some((p) => p.effect === effect) ? effect : undefined;
    };
    for (const { insert, choice } of wanted) {
      const what = `${choice.name} on ${channel.name.value ?? name}`;
      const effect = choice.instrument ? slot('instrument') : Array.from({ length: 8 }, (_, i) => slot(`effect_${i}`)).find((e) => e);
      if (effect) planned.push({ effect, pluginId: channel.stemFormat.value === 'mono' ? choice.mono : choice.stereo, insert, instrument: choice.instrument, split: !!split, what });
      else problems.push(`Not inserted, because there is no free slot for it: ${what}`);
    }
  }
  if (!planned.length) return { loaded: 0, copied: 0 };
  await target.transaction('Insert Pro Tools plugins', async () => {
    for (const { effect, pluginId } of planned) await effect.setPlugin(pluginId, { wait: false });
  });
  const outcomes = await Promise.allSettled(planned.map(async ({ effect, pluginId }) => {
    await effect.waitForPlugin(60_000, pluginId);
    // It also ends when the plugin failed.
    if (effect.pluginError.value) throw new Error(effect.pluginError.value);
  }));
  const loaded = planned.filter((_, i) => outcomes[i]!.status === 'fulfilled');
  for (const [i, outcome] of outcomes.entries()) {
    if (outcome.status === 'fulfilled') continue;
    problems.push(`LUNA could not load ${planned[i]!.what}: ${message(outcome.reason)}`);
    await planned[i]!.effect.clear().catch(() => {});
  }

  const off = new Set(loaded.filter((p) => !p.instrument)); // at its defaults an effect can change the sound
  const heldBack = new Set<Insert>();
  const configured: { plan: (typeof loaded)[number]; values: Setting[] }[] = [];
  for (const plan of loaded) {
    const { effect, pluginId, insert, split, what } = plan;
    const settings = settingsFor(insert, pluginId);
    if (!settings) continue;
    const controls = await numberedControls(effect, settings.controls, settings.inOrder);
    const bypass = effect.bypassControl.value;
    const values = settings.values.map((value, i) => ({ value, control: controls.get(String(i)) }));
    const { names, normalized } = settings;
    const fits = controls.size === settings.controls && values.every(({ control, value }, i) => {
      if (!control) return false;
      if (names && control.name.value !== names[i]) return false;
      const steps = control.discrete.value ? control.numSteps.value : undefined;
      if (normalized) {
        // A switch or a menu has only so many places. The names already tell which it is.
        const place = value * ((steps ?? 1) - 1);
        return value >= 0 && value <= 1 && (!!names || Math.abs(place - Math.round(place)) < 1e-3);
      }
      // Steps count from 0, or from -1 for a control whose default is that.
      const first = Math.min(0, Number(control.real.value));
      return steps === undefined || (Number.isInteger(value) && value >= first && value < first + steps);
    });
    if (!fits) {
      problems.push(`${what} is at its default settings, because LUNA has another version of it.`);
      continue;
    }
    // Universal Audio's have no bypass among their settings, but a power switch, which is one like the others.
    const isBypass = (control: Luna.Control): boolean => !normalized && control.id === bypass;
    const isBypassed = values.some(({ control, value }) => isBypass(control!) && value === 1);
    // One that worked on all channels of a surround track together does something else on each of them.
    if (split && !insert.state && !isBypassed) heldBack.add(insert);
    else if (!insert.state && !isBypassed) off.delete(plan);
    configured.push({ plan, values: values.flatMap(({ control, value }) => (isBypass(control!) || (normalized ? control!.normalized : control!.real).value === value ? [] : [{ control: control!, value, normalized }])) });
  }
  let copied = configured.length;
  if (configured.some((c) => c.values.length)) {
    await target.transaction('Set Pro Tools plugin settings', async () => {
      // LUNA ignores a whole number sent to a switch or a menu, but takes it as a decimal.
      for (const { control, value, normalized } of configured.flatMap((c) => c.values)) await (normalized ? control.normalized : control.real).set(Luna.float(value) as unknown as number);
    });
    for (const { plan, values } of configured) {
      const wrong = await notSet(values);
      if (!wrong.length) continue;
      copied--;
      off.add(plan);
      problems.push(`${plan.what} is bypassed, because LUNA did not take all its settings: ${wrong.slice(0, 5).join(', ')}${wrong.length > 5 ? ` and ${wrong.length - 5} more` : ''}`);
    }
  }
  if (off.size) {
    await target.transaction('Bypass Pro Tools plugins', async () => {
      for (const { effect } of off) await (effect.bypassControl.value ? effect.setIn(false) : effect.setPower(false)); // some have no bypass
    });
  }
  if (heldBack.size) problems.push(`Bypassed on the separate channels of surround tracks, where they would not sound as in Pro Tools: ${[...new Set([...heldBack].map((i) => i.name))].join(', ')}`);
  return { loaded: loaded.length, copied };
}

/** Set the meters and keys. LUNA places a meter by its bar, which depends on the meters before it. */
async function setSignatures(target: Luna.Session, request: ImportRequest, problems: string[]): Promise<void> {
  const { musical } = target;
  let bar = musical.timeline.barBeat(0).bar;
  let last: Meter | undefined;
  for (const meter of request.meters ?? []) {
    if (last) bar += ((meter.beat - last.beat) * last.denominator) / (4 * last.numerator);
    last = meter;
    const name = `${meter.numerator}/${meter.denominator}`;
    if (Math.abs(bar - Math.round(bar)) > 1e-6) {
      problems.push(`The meter ${name} starts in the middle of a bar, so it and the ones after it were left out.`);
      break;
    }
    bar = Math.round(bar);
    const now = musical.timeSignatures.items.filter((s) => s.bar.value! <= bar).sort((a, b) => a.bar.value! - b.bar.value!).at(-1);
    if (`${now?.numerator.value}/${now?.denominator.value}` !== name) await musical.setTimeSignature(meter.numerator, meter.denominator, bar);
  }
  for (const key of request.keys ?? []) await musical.setKeySignature(key.sharps, key.minor, Math.round(Luna.beatsToTicks(key.beat)));
}

/** LUNA's own edit does not reach a clip that overlaps another, but the clip's gain control does. */
async function setClipGain(clip: Luna.Clip, gain: number): Promise<void> {
  try {
    await clip.gain.set(gain);
  } catch (e) {
    if (!(e instanceof Luna.Error) || e.code !== 'unavailable') throw e;
    await clip.gainControl.load();
    await clip.gainControl.value.set(gain);
  }
}

/** Wait until LUNA has rendered the clip. One that plays its file directly is never rendered, so not for long. */
async function rendered(clip: Luna.Clip): Promise<void> {
  await clip.load();
  const until = Date.now() + 250;
  while (clip.renderState.value !== undefined && clip.renderState.value !== 'current' && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
}

/**
 * Add controllers and pitch bends to a MIDI clip, and check that LUNA has them. The clip must reach
 * as far as the last one, such as the end of a pedal. Of those before it, only the last of each counts.
 */
async function addControls(clip: Luna.Clip, controls: readonly Control[]): Promise<void> {
  await clip.load();
  const [start, stop] = [clip.start.value!, clip.stop.value!];
  const before = new Map<number | undefined, Control>();
  const events: { tick: number; control: Control }[] = [];
  for (const control of controls) {
    const tick = Luna.beatsToTicks(control.start) - start;
    if (tick < 0) before.set(control.number, control);
    else events.push({ tick, control });
  }
  events.unshift(...[...before.values()].map((control) => ({ tick: 0, control })));
  const to = events.reduce((last, { tick }) => Math.max(last, start + tick + 1), stop);
  if (to > stop) {
    await clip.trim(start, to);
    await clip.load();
  }
  const isControl = ({ status }: { status: number }): boolean => [0xb0, 0xe0].includes(status & 0xf0);
  await clip.addMidi(events.map(({ tick, control: { number, value } }) => {
    const bend = value + 8192;
    return number === undefined ? { tick, status: 0xe0, data1: bend & 127, data2: bend >> 7 } : { tick, status: 0xb0, data1: number, data2: value };
  }));
  await clip.midi.ready();
  const until = Date.now() + 3000;
  let arrived = 0;
  while ((arrived = clip.midi.events.items.filter(isControl).length) < events.length) {
    if (Date.now() > until) throw new Error(`LUNA has ${arrived} of ${events.length}`);
    await new Promise((r) => setTimeout(r, 50));
    await clip.midi.refresh();
  }
}

/** A track or folder made in LUNA, by its name in Pro Tools. */
export interface Made {
  channel: Luna.Track | Luna.Bus;
  name: string;
  split?: boolean;
}

/** Make the folders that hold any of these tracks, fill them, and add them to the list. */
async function arrangeInFolders(target: Luna.Session, session: Session, made: Made[]): Promise<number> {
  const inFolder = new Map(session.folders.flatMap((f) => f.contents.map((name) => [name, f.name] as const)));
  const needed = new Set<string>();
  for (const { name } of made) for (let f = inFolder.get(name); f !== undefined && !needed.has(f); f = inFolder.get(f)) needed.add(f);

  // The first of the new tracks says where they all go: after what the session already had.
  const isNew = new Set(made.map((m) => m.channel.id));
  const before = target.channelsInOrder;
  const anchor = before[before.findIndex((c) => isNew.has(c.id)) - 1];

  const folders = session.folders.filter((f) => needed.has(f.name));
  for (const f of folders) made.push({ name: f.name, channel: await target.newFolder({ name: f.name, mode: f.routing ? 'summing' : 'container' }) });
  const channels = (names: readonly string[]): Made['channel'][] => names.flatMap((name) => made.filter((m) => m.name === name).map((m) => m.channel));
  for (const f of folders) await target.moveToFolder(channels(f.contents), channels([f.name])[0]!.id);

  const top = channels(session.order.filter((name) => !needed.has(inFolder.get(name) ?? '')));
  if (top.length > 1) await target.reorder(top, { after: anchor ?? null });
  return folders.length;
}

export async function importInto(target: Luna.Session, request: ImportRequest, options: ImportOptions): Promise<ImportResult> {
  const { session, folder } = request;
  const problems: string[] = [];
  await target.ready();
  await target.musical.ready();

  // 1. The audio, one file at a time. Nothing shows on the timeline until all of it is in.
  const keyOf = ({ source, channels }: PlannedClip): string => `${source}/${channels ?? 'whole'}`;
  const sources = new Map(request.tracks.flatMap((t) => t.clips).map((clip) => [keyOf(clip), clip]));
  const loaded = new Map<string, Luna.AudioSource>();
  let done = 0;
  for (const [key, { source, channels }] of sources) {
    if (options.cancelled?.()) throw new Cancelled();
    const names = source.map((i) => session.files[i]!.name);
    options.onProgress?.(names[0]!, done++, sources.size);
    const files = names.map((name) => folder.audio.get(name.toLowerCase()));
    const missing = names.filter((_, i) => !files[i]);
    if (missing.length) {
      problems.push(`Missing: ${missing.join(', ')}`);
      continue;
    }
    try {
      if (files.length === 1 && !channels) {
        loaded.set(key, await target.importPath(files[0]!.path));
      } else {
        const bytes = await buildWav(files.map((file, i) => ({
          channel: channels?.[i] ?? 0,
          read: (from, to) => {
            if (options.cancelled?.()) throw new Cancelled();
            return options.read(file!.path, from, to);
          },
        })));
        const taken = channels ? ` (channel ${channels.map((c) => c + 1).join(' and ')})` : '';
        const name = files.length === 1 ? names[0]! : names[0]!.replace(/\.L(\.[^.]+)$/i, '$1');
        loaded.set(key, await target.uploadFile({ bytes, name: name.replace(/(\.[^.]+)?$/, `${taken}$1`) }));
      }
    } catch (e) {
      if (e instanceof Cancelled) throw e;
      problems.push(`${names.join(' + ')}: ${message(e)}`);
    }
  }
  if (options.cancelled?.()) throw new Cancelled();
  options.onProgress?.('Building tracks', done, sources.size);

  // 2. The tempo, before anything is placed: LUNA places by beat, Pro Tools by sample.
  const { timeline } = target.musical;
  for (const { beat, bpm } of request.tempos ?? []) {
    const tick = Math.round(Luna.beatsToTicks(beat));
    const isSet = (within: number): boolean => Math.abs(timeline.tempoAt(tick) - bpm) <= within;
    if (isSet(1e-6)) continue;
    if (target.musical.tempoEventAt(tick)?.tick.value === tick) await target.musical.setTempoInEffectAt(bpm, tick);
    // LUNA refuses a new tempo sent as a whole number, and JavaScript sends 90.0 as 90 unless told.
    else await target.musical.setTempo(Luna.float(bpm) as unknown as number, tick);
    const until = Date.now() + 5000;
    while (!isSet(1e-3)) {
      if (Date.now() > until) throw new Error('LUNA did not take the new tempo. No tracks were added.');
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  try {
    await setSignatures(target, request, problems);
  } catch (e) {
    problems.push(`Meter and key: ${message(e)}`);
  }

  // 3. Tracks and clips. LUNA 3.1.4 can crash in its waveform code when it has to convert many clips
  // to its own sample rate at once. If all the audio is at that rate they go in as one undo step;
  // if not, one at a time, each waiting for LUNA to finish the one before, which makes it rarer.
  const together = options.sampleRate !== undefined && [...loaded.values()].every((s) => s.sampleRate.value === options.sampleRate);
  const ticks = (samples: number): number => Math.round(timeline.tickAtSeconds(samples / session.sampleRate));
  const ns = (samples: number): number => Math.round((samples / session.sampleRate) * 1e9);
  let clips = 0;
  const short: string[] = [];
  const made: Made[] = [];
  const edited: { clip: Luna.Clip; next: Luna.Clip | undefined; plan: PlannedClip; end: number }[] = [];
  const build = async (): Promise<void> => {
    for (const plan of request.tracks) {
      const [track] = await target.newTrack({ name: plan.name, stemFormat: plan.stereo ? 'stereo' : 'mono', makeNameUnique: true });
      made.push({ channel: track!, name: plan.origin, split: plan.split });
      const added: { clip: Luna.Clip; plan: PlannedClip; end: number }[] = [];
      for (const clip of plan.clips) {
        const source = loaded.get(keyOf(clip));
        if (!source) continue;
        // A file can be shorter than the session says: never ask LUNA for audio that is not there.
        const available = source.length.value;
        let length = clip.length;
        if (available !== undefined && ns(clip.offset + length) > available) {
          const left = Math.floor((available / 1e9) * session.sampleRate) - clip.offset;
          if (length - left > 1) short.push(clip.name);
          length = left;
        }
        if (length <= 0) continue;
        const inserted = await target.insertClip({
          trackUid: track!.id,
          sourceUid: source.id,
          name: clip.name,
          startTick: ticks(clip.start),
          stopTick: ticks(clip.start + length),
          sourceStartNs: ns(clip.offset),
          sourceStopNs: ns(clip.offset + length),
        });
        if (!together) await rendered(inserted!);
        clips++;
        added.push({ clip: inserted!, plan: clip, end: clip.start + length });
      }
      for (const one of added) {
        const { gain, fadeIn, fadeOut, crossfade, muted } = one.plan;
        const next = crossfade && added.find((c) => Math.abs(c.plan.start - one.end) < 2)?.clip;
        if (gain || fadeIn || fadeOut || next || muted) edited.push({ ...one, next });
      }
    }
  };
  if (request.tracks.length) await (together ? target.transaction('Import Pro Tools session', build) : build());

  const refused: string[] = [];
  if (edited.length) {
    try {
      await Promise.all(edited.flatMap(({ clip, next }) => [clip.load(), next?.load()]));
      await target.transaction('Set Pro Tools clip gain, fades and mutes', async () => {
        for (const { clip, next, plan, end } of edited) {
          const span = (from: number, to: number): number => Math.max(1, ticks(to) - ticks(from));
          const shape = 'linear';
          const { gain, fadeIn, fadeOut, crossfade, muted } = plan;
          const { before, length } = crossfade ?? { before: 0, length: 0 };
          const align = before <= length * 0.1 ? 'after' : before >= length * 0.9 ? 'before' : 'center';
          // One that LUNA refuses must not undo the others.
          const attempt = async (what: string, edit: () => Promise<unknown>): Promise<void> => {
            try {
              await edit();
            } catch (e) {
              refused.push(`${what} of ${plan.name}: ${message(e)}`);
            }
          };
          if (gain) await attempt('gain', () => setClipGain(clip, gain));
          if (fadeIn) await attempt('fade in', () => clip.setFadeIn(span(plan.start, Math.min(end, plan.start + fadeIn)), { shape }));
          if (fadeOut) await attempt('fade out', () => clip.setFadeOut(span(Math.max(plan.start, end - fadeOut), end), { shape }));
          if (crossfade && next) await attempt('crossfade', () => clip.crossfade(next, span(end - before, end - before + length), { align, shape }));
          if (muted) await attempt('mute', () => clip.setMuted(true));
        }
      });
    } catch (e) {
      problems.push(`Clip gain, fades and mutes: ${message(e)}`);
    }
  }

  if (refused.length) problems.push(`LUNA refused ${refused.length} clip edit${refused.length === 1 ? '' : 's'}, such as the ${refused[0]}`);
  if (short.length) problems.push(`Cut to fit, because the audio file is shorter than the clip: ${short.slice(0, 5).join(', ')}${short.length > 5 ? ` and ${short.length - 5} more` : ''}`);

  // 4. MIDI. LUNA makes the clip that holds the notes, which it cannot do inside the step above.
  let midiTracks = 0;
  for (const plan of request.midi) {
    try {
      const [track] = await target.newTrack({ name: plan.name, trackType: 'instrument', stemFormat: 'stereo', makeNameUnique: true });
      made.push({ channel: track!, name: plan.name });
      await target.playlists.load();
      const playlist = target.playlistFor(track!);
      if (!playlist) throw new Error('LUNA made the track but not its playlist, so its notes were left out.');
      const { clip } = await playlist.createNotes(plan.notes.map((n) => {
        const startTick = Luna.beatsToTicks(n.start);
        return { pitch: n.pitch, velocity: n.velocity, startTick, stopTick: Math.max(startTick + 1, Luna.beatsToTicks(n.start + n.length)) };
      }));
      midiTracks++;
      if (plan.controls) {
        try {
          await addControls(clip, plan.controls);
        } catch (e) {
          problems.push(`The MIDI controllers of ${plan.name}, such as the sustain pedal: ${message(e)}`);
        }
      }
    } catch (e) {
      problems.push(`${plan.name}: ${message(e)}`);
    }
  }
  let buses = 0;
  for (const { name, stereo } of request.buses ?? []) {
    try {
      made.push({ channel: await target.newBus({ name, stemFormat: stereo ? 'stereo' : 'mono' }), name });
      buses++;
    } catch (e) {
      problems.push(`${name}: ${message(e)}`);
    }
  }

  // 5. Folders, then everything in the order Pro Tools shows it.
  let folders = 0;
  try {
    folders = await arrangeInFolders(target, session, made);
  } catch (e) {
    problems.push(`Folders: ${message(e)}`);
  }

  // Then the routing, because LUNA routes what it moves into a folder.
  let sends = 0;
  try {
    sends = await connect(target, session, made, ticks, problems);
  } catch (e) {
    problems.push(`Routing: ${message(e)}`);
  }

  // 6. Colors and comments. One undo step.
  const dressed = made.flatMap(({ channel, name }) => {
    const look = session.looks.get(name);
    const color = look?.color === undefined ? undefined : paletteColor(look.color);
    const inserts = request.plugins ? session.plugins.get(name) : undefined;
    // On one line: whether LUNA keeps line breaks in a comment is not known.
    const comment = [look?.comment, inserts && `Pro Tools plugins: ${describePlugins(inserts)}`].filter(Boolean).join(' | ');
    return comment || color !== undefined ? [{ channel, color, comment }] : [];
  });
  if (dressed.length) {
    try {
      await target.transaction('Set Pro Tools colors and comments', async () => {
        for (const { channel, color, comment } of dressed) {
          if (color !== undefined) await channel.color.set((0xff000000 | color) >>> 0);
          if (comment) await channel.comments.set(comment);
        }
      });
    } catch (e) {
      problems.push(`Colors and comments: ${message(e)}`);
    }
  }

  let automated = 0;
  // 7. The mix, once LUNA has the tracks' controls. One undo step. A track that came
  // apart gives its fader and mute to each of its channels, but its pans were for all of them together.
  const mixed = request.mix ? made.filter((m) => session.mix.has(m.name)) : [];
  if (mixed.length) {
    try {
      await Promise.all(mixed.map(({ channel }) => channel.loadStrip()));
      await target.transaction('Set Pro Tools mix', async () => {
        for (const { channel, name, split } of mixed) {
          const mix = session.mix.get(name)!;
          if (await setLevels(channel.main, split ? { ...mix, pans: [] } : mix, ticks)) {
            await channel.setAutomationMode('read');
            automated++;
          }
        }
      });
    } catch (e) {
      problems.push(`Faders, pans and mutes: ${message(e)}`);
    }
  }

  // 8. Plugins. One undo step to load them, one for their settings and one to bypass them.
  let plugins = 0;
  let copied = 0;
  if (request.inserts?.size) {
    try {
      ({ loaded: plugins, copied } = await insertPlugins(target, session, made, request.inserts, problems));
    } catch (e) {
      problems.push(`Plugins: ${message(e)}`);
    }
  }

  // 9. Markers. Those already there from an earlier import are not added twice.
  let markers = 0;
  if (request.markers?.length) {
    try {
      await target.markers.load();
      const there = new Set(target.markers.items.map((m) => `${m.location.value} ${m.name.value}`));
      await target.transaction('Import Pro Tools markers', async () => {
        for (const marker of request.markers!) {
          const tick = ticks(marker.at);
          if (there.has(`${tick} ${marker.name}`)) continue;
          await target.addMarker(tick, marker.name);
          markers++;
        }
      });
    } catch (e) {
      markers = 0;
      problems.push(`Markers: ${message(e)}`);
    }
  }

  return { tracks: request.tracks.length, clips, midiTracks, folders, markers, automated, plugins, copied, buses, sends, problems };
}
