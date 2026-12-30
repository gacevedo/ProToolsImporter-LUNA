// The panel: choose a Pro Tools session folder, check what is in it, import it.
import { arrange, type PlannedTrack } from './arrange.ts';
import { Cancelled, describePlugins, type Folder, importInto, lunaSampleRate, missingFiles, rateWarning, readFile, readFolder } from './luna.ts';
import { type Choice, choicesFrom, matchPlugin, settingsFor } from './plugins.ts';
import { type AuxTrack, type Insert, type MidiTrack, parsePtx, type Session } from './ptx.ts';

function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`index.html has no #${id}`);
  return el as T;
}

const choose = $<HTMLButtonElement>('choose');
const go = $<HTMLButtonElement>('import');
const stop = $<HTMLButtonElement>('stop');
const again = $<HTMLButtonElement>('again');
const finish = $<HTMLButtonElement>('done');
const files = $<HTMLSelectElement>('file');
const tempo = $<HTMLInputElement>('tempo');
const setTempo = $<HTMLInputElement>('set-tempo');
const signatures = $<HTMLInputElement>('signatures');
const mix = $<HTMLInputElement>('mix');
const markers = $<HTMLInputElement>('markers');
const plugins = $<HTMLInputElement>('plugins');
const all = $<HTMLInputElement>('all');

type Row = { track: PlannedTrack; midi?: undefined; bus?: undefined } | { midi: MidiTrack; track?: undefined; bus?: undefined } | { bus: AuxTrack; track?: undefined; midi?: undefined };

/** The name Pro Tools has for it. */
const nameOf = (row: Row): string => row.track?.origin ?? (row.midi ?? row.bus)!.name;

let luna: Luna.Client;
let folder: Folder | undefined;
let opened: { session: Session; rows: Row[]; warnings: string[] } | undefined;
let chosen = new Set<Row>();
/** The LUNA plugins to insert, by the name of the Pro Tools one. */
let inserts = new Map<string, Choice>();
/** The warning on show about LUNA's sample rate. */
let rateProblem: string | undefined;
let busy = false;
let cancel = false;
/** An import just ended: its result shows in place of the tracks. */
let finished = false;

const count = (n: number, one: string): string => `${n} ${n === 1 ? one : one.replace(/^plugin(?= )|$/, '$&s')}`;

function say(text: string, kind: '' | 'error' | 'done' = ''): void {
  $('message').textContent = text;
  $('message').className = kind;
}

function list(id: string, lines: readonly string[]): void {
  $(id).replaceChildren(...lines.map((line) => Object.assign(document.createElement('li'), { textContent: line })));
  $(id).hidden = !lines.length;
}

function update(): void {
  choose.disabled = busy;
  files.disabled = busy;
  tempo.disabled = busy || !setTempo.checked;
  setTempo.disabled = busy;
  signatures.disabled = mix.disabled = markers.disabled = plugins.disabled = all.disabled = busy;
  for (const box of $('tracks').querySelectorAll('input')) box.disabled = busy;
  for (const box of $('insert-list').querySelectorAll('select')) box.disabled = busy;
  go.hidden = busy || !opened || finished;
  again.hidden = finish.hidden = !finished;
  go.disabled = !chosen.size;
  go.textContent = `Import ${count(chosen.size, 'track')}${rateProblem ? ' anyway' : ''}`;
  stop.hidden = !busy;
  if (opened) {
    all.checked = chosen.size === opened.rows.length;
    all.indeterminate = chosen.size > 0 && !all.checked;
  }
}

function render(): void {
  $('intro').hidden = !!opened;
  $('session').hidden = !opened || finished;
  if (opened) {
    const { plugins } = opened.session;
    const shown = new Set(opened.rows.map(nameOf));
    const others = opened.session.order.filter((name) => plugins.has(name) && !shown.has(name));
    list('other-plugins-list', others.map((name) => `${name}: ${describePlugins(plugins.get(name)!)}`));
    $('other-plugins').hidden = !others.length;
    $('tracks').replaceChildren(...opened.rows.map((row) => {
      const label = document.createElement('label');
      const box = Object.assign(document.createElement('input'), { type: 'checkbox', checked: chosen.has(row) });
      box.onchange = () => {
        if (box.checked) chosen.add(row);
        else chosen.delete(row);
        update();
      };
      const name = Object.assign(document.createElement('span'), { className: 'name', textContent: (row.track ?? row.midi ?? row.bus).name });
      const inserts = plugins.get(nameOf(row));
      if (inserts) name.append(Object.assign(document.createElement('span'), { className: 'plugins', textContent: describePlugins(inserts) }));
      const facts = row.track ? `${row.track.stereo ? 'Stereo' : 'Mono'} · ${count(row.track.clips.length, 'clip')}` : row.midi ? `MIDI · ${count(row.midi.notes.length, 'note')}` : `${row.bus.stereo ? 'Stereo' : 'Mono'} · ${row.bus.master ? 'Master' : 'Aux'}`;
      label.append(box, name, Object.assign(document.createElement('span'), { className: 'facts', textContent: facts }));
      return label;
    }));
  }
  update();
}

/** Offer LUNA's plugins for the ones on tracks and folders that can be imported. */
async function offerInserts(session: Session, rows: readonly Row[]): Promise<void> {
  inserts = new Map();
  $('inserts').hidden = true;
  const names = new Set([...rows.map(nameOf), ...session.folders.map((f) => f.name)]);
  const used = new Map<string, Insert>();
  for (const name of names) for (const insert of session.plugins.get(name) ?? []) if (insert.name && !used.has(insert.name)) used.set(insert.name, insert);
  if (!used.size) return;
  let choices: Choice[];
  try {
    const [every, instruments] = await Promise.all([luna.plugins.query(), luna.plugins.query({ insertType: 'instrument' })]);
    choices = choicesFrom(every, new Set(instruments.map((p) => p.pluginId)));
  } catch {
    return; // They are still listed, only not inserted.
  }
  const option = (c: Choice): HTMLOptionElement => new Option(`${c.name} (${c.manufacturer})`, c.key);
  const group = (label: string, of: readonly Choice[]): HTMLElement[] => {
    if (!of.length) return [];
    const element = Object.assign(document.createElement('optgroup'), { label });
    element.append(...of.map(option));
    return [element];
  };
  $('insert-list').replaceChildren(...[...used].map(([name, insert]) => {
    const { exact, similar } = matchPlugin(insert, choices);
    const select = document.createElement('select');
    select.append(new Option(similar.length && !exact ? 'Do not insert (similar ones found)' : 'Do not insert', ''), ...group(exact && settingsFor(insert, exact.stereo) ? 'Same plugin, with its settings' : 'Same plugin', exact ? [exact] : []), ...group('Similar', similar), ...group('All plugins', choices.filter((c) => c !== exact && !similar.includes(c))));
    const title = Object.assign(document.createElement('span'), { className: 'name' });
    const describe = (choice: Choice | undefined): void => {
      title.textContent = choice && settingsFor(insert, choice.stereo) ? `${name} (settings are copied)` : name;
    };
    describe(exact);
    select.onchange = () => {
      const choice = choices.find((c) => c.key === select.value);
      if (choice) inserts.set(name, choice);
      else inserts.delete(name);
      describe(choice);
    };
    if (exact) {
      select.value = exact.key;
      inserts.set(name, exact);
    }
    const label = document.createElement('label');
    label.append(title, select);
    return label;
  }));
  $('inserts').hidden = false;
}

/** Everything to know before importing. */
function warn(): void {
  if (!opened || !folder) return;
  const { session, rows, warnings } = opened;
  const missing = missingFiles(session, rows.flatMap((r) => r.track ?? []), folder);
  list('warnings', [
    ...(rateProblem ? [rateProblem] : []),
    ...session.leftOut,
    ...session.warnings,
    ...warnings,
    ...(!session.tempos.length ? ['The tempo of this session could not be read. Set it here before importing if you know it.'] : []),
    ...(folder.truncated ? ['This folder has too many files to list them all, so some audio may show as missing.'] : []),
    ...(missing.length ? [`${count(missing.length, 'audio file')} not in this folder: ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? '…' : ''}`] : []),
  ]);
}

async function openFile(): Promise<void> {
  finished = false;
  opened = undefined;
  chosen = new Set();
  list('warnings', []);
  render();
  const file = folder?.sessions[Number(files.value)];
  if (!folder || !file) return;
  say(`Reading ${file.name}…`);
  const session = parsePtx(await readFile(luna, file.path));
  const { tracks, warnings } = arrange(session);
  const rows: Row[] = [...tracks.map((track) => ({ track })), ...session.midi.map((midi) => ({ midi })), ...session.buses.map((bus) => ({ bus }))];
  rateProblem = rateWarning(session, await lunaSampleRate(luna));
  await offerInserts(session, rows);
  opened = { session, rows, warnings };
  chosen = new Set(rows.filter((r) => !r.track || r.track.clips.length));
  $('facts').textContent = [`${session.sampleRate / 1000} kHz`, ...([[tracks.length, 'audio track'], [session.midi.length, 'MIDI track'], [session.buses.length, 'aux track'], [session.folders.length, 'folder']] as const).filter(([n]) => n).map(([n, one]) => count(n, one))].join(' · ');
  $('signatures-option').hidden = !session.meters.length && !session.keys.length;
  $('mix-option').hidden = !session.mix.size;
  $('markers-option').hidden = !session.markers.length;
  $('plugins-option').hidden = !session.plugins.size;
  $('markers-label').textContent = `Import ${count(session.markers.length, 'marker')}`;
  setTempo.checked = session.tempos.length > 0;
  tempo.value = String(session.tempos[0]?.bpm ?? 120);
  $('tempo-unit').textContent = session.tempos.length > 1 ? `BPM, then ${count(session.tempos.length - 1, 'change')}` : 'BPM';
  warn();
  say(rows.length ? '' : 'This session has no tracks that can be imported.');
  render();
}

async function chooseFolder(): Promise<void> {
  const [path] = await luna.gui.chooseFolders({ title: 'Choose a Pro Tools session folder' });
  if (!path) return;
  say('Looking for sessions…');
  folder = await readFolder(luna, path);
  files.replaceChildren(...folder.sessions.map((s, i) => new Option(s.relativePath, String(i))));
  files.hidden = folder.sessions.length < 2;
  await openFile();
  if (!folder.sessions.length) say('There is no Pro Tools session (.ptx) in that folder.', 'error');
}

async function runImport(): Promise<void> {
  const target = luna.sessions.current();
  if (!target) throw new Error('Open a LUNA session first.');
  if (!opened || !folder) return;
  const bpm = setTempo.checked ? Number(tempo.value) : undefined;
  if (bpm !== undefined && !(bpm >= 20 && bpm <= 400)) throw new Error('Give a tempo between 20 and 400.');
  const sampleRate = await lunaSampleRate(luna);
  const problem = rateWarning(opened.session, sampleRate);
  if (problem !== rateProblem) {
    rateProblem = problem;
    warn();
    update();
    // Not started until the user has seen it.
    if (problem) return say('LUNA’s sample rate has changed. See the warning above.', 'error');
  }
  busy = true;
  cancel = false;
  list('warnings', []);
  update();
  try {
    const rows = opened.rows.filter((r) => chosen.has(r));
    const result = await importInto(target, {
      session: opened.session,
      tracks: rows.flatMap((r) => r.track ?? []),
      midi: rows.flatMap((r) => r.midi ?? []),
      buses: rows.flatMap((r) => r.bus ?? []),
      folder,
      tempos: bpm === undefined ? [] : [{ beat: 0, bpm }, ...opened.session.tempos.slice(1)],
      meters: signatures.checked ? opened.session.meters : [],
      keys: signatures.checked ? opened.session.keys : [],
      mix: mix.checked,
      plugins: plugins.checked,
      inserts,
      markers: markers.checked ? opened.session.markers : [],
    }, {
      sampleRate,
      read: (path, from, to) => readFile(luna, path, from, to),
      cancelled: () => cancel,
      onProgress: (text, done, total) => say(done < total ? `${text} (${done + 1} of ${total})` : `${text}…`),
    });
    list('warnings', [...result.problems, ...opened.session.leftOut]);
    const parts = ([[result.tracks + result.midiTracks, 'track'], [result.clips, 'audio clip'], [result.buses, 'aux track'], [result.sends, 'send'], [result.folders, 'folder'], [result.plugins - result.copied, 'plugin'], [result.copied, 'plugin with settings'], [result.markers, 'marker']] as const).filter(([n]) => n).map(([n, one]) => count(n, one));
    say(`Imported ${new Intl.ListFormat('en-GB').format(parts) || 'nothing'}.`, 'done');
    finished = true;
  } finally {
    busy = false;
    render();
  }
}

function explain(e: unknown): void {
  if (e instanceof Cancelled) return say('Stopped. No tracks were added. Audio copied so far is in the session’s files.');
  if (e instanceof Luna.Unsupported) return say('This works only inside LUNA 3.1.4 or later.', 'error');
  if (e instanceof Luna.Error && e.code === 'uasrv.not_permitted') return say('LUNA needs your permission to read that folder. Choose it again and allow it.', 'error');
  say(e instanceof Error ? e.message : String(e), 'error');
}

const guarded = (action: () => Promise<void>) => () => void action().catch(explain);

async function start(): Promise<void> {
  for (;;) {
    try {
      luna = await Luna.connect();
      break;
    } catch (e) {
      say(e instanceof Luna.NotRunning ? 'Waiting for LUNA…' : String((e as Error).message ?? e));
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  Luna.bindShortcuts(luna);
  await luna.sessions.ready();
  say('');
  choose.onclick = guarded(chooseFolder);
  files.onchange = guarded(openFile);
  go.onclick = guarded(runImport);
  stop.onclick = () => {
    cancel = true;
    say('Stopping…');
  };
  again.onclick = () => {
    finished = false;
    warn();
    say('');
    render();
  };
  finish.onclick = () => {
    finished = false;
    opened = undefined;
    folder = undefined;
    chosen = new Set();
    files.hidden = true;
    list('warnings', []);
    say('');
    render();
  };
  setTempo.onchange = update;
  all.onchange = () => {
    chosen = new Set(all.checked ? opened?.rows : []);
    render();
  };
  render();
}

void start().catch(explain);
