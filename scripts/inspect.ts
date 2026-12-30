// Prints what the parser reads from a session: node scripts/inspect.ts "<file>.ptx" [--blocks]
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { decode, parsePtx, readBlocks } from '../src/ptx.ts';

const path = process.argv[2]!;
const raw = new Uint8Array(readFileSync(path));
const s = parsePtx(raw);
console.log(`format ${s.version}, ${s.sampleRate} Hz, tempo ${s.tempos.map((t) => `${t.bpm} at beat ${t.beat}`).join(', ') || 'unknown'}, ${s.files.length} files, ${s.lanes.length} lanes, ${s.midi.length} MIDI tracks`);
console.log(`meter ${s.meters.map((m) => `${m.numerator}/${m.denominator} at beat ${m.beat}`).join(', ') || 'unknown'}; key ${s.keys.map((k) => `${k.sharps} sharps${k.minor ? ' minor' : ''} at beat ${k.beat}`).join(', ') || 'not set'}`);
for (const w of [...s.leftOut, ...s.warnings]) console.log(`warning: ${w}`);
for (const lane of s.lanes) {
  console.log(`${lane.name}: ${lane.clips.length} clips`);
  for (const c of lane.clips.slice(0, 4)) console.log(`   ${c.start} +${c.length} from ${c.offset} of ${c.file === undefined ? '?' : `${s.files[c.file]!.name} (${s.files[c.file]!.length})${s.files[c.file]!.channels ? ` channel ${(c.channel ?? 0) + 1} of ${s.files[c.file]!.channels}` : ''}`}  "${c.name}"${c.fadeIn ? ` fade in ${c.fadeIn}` : ''}${c.fadeOut ? ` fade out ${c.fadeOut}` : ''}${c.crossfade ? ` crossfade ${c.crossfade.before} before, ${c.crossfade.length} long` : ''}${c.gain ? ` gain ${c.gain.toFixed(2)} dB` : ''}`);
}
for (const [name, m] of s.mix) {
  const show = (points: { at: number; value: number }[]): string => points.map((p) => (p.at ? `${p.value} at ${(p.at / s.sampleRate).toFixed(3)}s` : `${p.value}`)).join(', ');
  if ([m.gain, m.mute, ...m.pans].flat().some((p) => p.value)) console.log(`mix ${name}: gain ${show(m.gain)} | mute ${show(m.mute)} | pan ${m.pans.map(show).join(' / ')}`);
}
for (const [name, l] of s.looks) if (l.comment || l.color !== undefined) console.log(`look ${name}: color ${l.color ?? 'default'}, comment ${JSON.stringify(l.comment)}`);
for (const [name, inserts] of s.plugins) console.log(`plugins ${name}: ${inserts.map((i) => `${i.slot} ${i.name ?? '?'}${i.state ? ` (${i.state})` : ''}`).join(', ')}`);
for (const b of s.buses) console.log(`${b.master ? 'master' : 'aux'} ${b.name}: ${b.stereo ? 'stereo' : 'mono'}`);
for (const [name, route] of s.routes) console.log(`route ${name}: to ${route.outputs.map((p) => p.name).join(' + ') || '?'}${route.sends.map((x) => ` | send ${x.slot + 1} to ${x.to.name} at ${x.mix?.gain[0]?.value}${x.mix?.mute[0]?.value ? ' muted' : ''}${x.preFader ? ' pre-fader' : ''}`).join('')}`);
for (const f of s.folders) console.log(`${f.routing ? 'routing' : 'basic'} folder ${f.name}: ${f.contents.join(', ')}`);
console.log(`order: ${s.order.join(', ')}`);
for (const m of s.markers) console.log(`marker ${m.name} at ${(m.at / s.sampleRate).toFixed(3)}s`);
for (const m of s.midi) console.log(`MIDI ${m.name}: ${m.notes.length} notes`);
console.log('not in Audio Files:', s.files.filter((f) => !existsSync(join(dirname(path), 'Audio Files', f.name))).map((f) => f.name));
if (process.argv.includes('--blocks')) {
  const counts = new Map<string, number>();
  const walk = (blocks: ReturnType<typeof readBlocks>, at: string): void => {
    for (const b of blocks) {
      const key = `${at}/${b.type.toString(16)}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      walk(b.children, key);
    }
  };
  walk(readBlocks(decode(raw)), '');
  for (const [k, n] of counts) console.log(k, n);
}
