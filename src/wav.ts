// Makes the WAV files LUNA needs out of the ones Pro Tools has, without changing a sample: two mono
// files joined into a stereo one, or one channel taken out of a file that has several.

export class WavError extends Error {}

/** Reads part of a file. Gives fewer bytes when the file ends first. */
export type ReadRange = (from: number, to: number) => Promise<Uint8Array>;

/** One channel of a file, from 0. */
export interface Channel {
  read: ReadRange;
  channel: number;
}

interface Wav {
  /** 1 for PCM, 3 for floating point. */
  format: number;
  channels: number;
  rate: number;
  bits: number;
  /** Where the audio is in the file. */
  from: number;
  size: number;
}

/** How much of a file to hold at a time: these files can be larger than the memory a page may use. */
const PIECE = 8 * 1024 * 1024;
const MAX_CHUNKS = 1000;

async function open(read: ReadRange): Promise<Wav> {
  let info: Omit<Wav, 'from' | 'size'> | undefined;
  let longSize: number | undefined;
  const tag = (bytes: Uint8Array, at: number): string => String.fromCharCode(...bytes.subarray(at, at + 4));
  const start = await read(0, 12);
  const kind = tag(start, 0);
  if (start.length < 12 || (kind !== 'RIFF' && kind !== 'RF64') || tag(start, 8) !== 'WAVE') throw new WavError('not a WAV file');
  for (let at = 12, n = 0; n < MAX_CHUNKS; n++) {
    const head = await read(at, at + 48);
    if (head.length < 8) break;
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const size = view.getUint32(4, true);
    if (tag(head, 0) === 'ds64' && head.length >= 24) {
      longSize = Number(view.getBigUint64(16, true)); // files over 4 GB keep the size of their audio here
    } else if (tag(head, 0) === 'fmt ' && size >= 16 && head.length >= 24) {
      let format = view.getUint16(8, true);
      if (format === 0xfffe && size >= 26 && head.length >= 34) format = view.getUint16(32, true); // extensible: the real format comes later
      info = { format, channels: view.getUint16(10, true), rate: view.getUint32(12, true), bits: view.getUint16(22, true) };
    } else if (tag(head, 0) === 'data') {
      if (!info || !info.channels || (info.format !== 1 && info.format !== 3) || ![16, 24, 32, 64].includes(info.bits)) throw new WavError('an unsupported kind of WAV file');
      return { ...info, from: at + 8, size: size === 0xffffffff && longSize !== undefined ? longSize : size };
    }
    at += 8 + size + (size % 2);
  }
  throw new WavError('a WAV file with no audio');
}

/** A WAV file of these channels, in this order. A shorter one ends in silence. */
export async function buildWav(channels: readonly Channel[], piece = PIECE): Promise<Uint8Array<ArrayBuffer>> {
  const files = await Promise.all(channels.map(async ({ read, channel }) => ({ read, channel, wav: await open(read) })));
  const first = files[0]!.wav;
  if (files.some(({ wav }) => wav.format !== first.format || wav.rate !== first.rate || wav.bits !== first.bits)) throw new WavError('two files of different formats');
  if (files.some(({ wav, channel }) => channel >= wav.channels)) throw new WavError('a WAV file with fewer channels than the session says');
  const width = first.bits / 8;
  const step = width * files.length;
  const size = Math.max(...files.map(({ wav }) => Math.floor(wav.size / (width * wav.channels)))) * step;
  if (size > 0xffffffff - 36) throw new WavError('too long for a WAV file');

  const out = new Uint8Array(44 + size);
  const view = new DataView(out.buffer);
  const tag = (at: number, text: string): void => { for (let i = 0; i < 4; i++) out[at + i] = text.charCodeAt(i); };
  tag(0, 'RIFF');
  view.setUint32(4, 36 + size, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, first.format, true);
  view.setUint16(22, files.length, true);
  view.setUint32(24, first.rate, true);
  view.setUint32(28, first.rate * step, true);
  view.setUint16(32, step, true);
  view.setUint16(34, first.bits, true);
  tag(36, 'data');
  view.setUint32(40, size, true);

  for (const [i, { read, channel, wav }] of files.entries()) {
    const frame = width * wav.channels;
    const whole = Math.max(1, Math.floor(piece / frame)) * frame;
    const end = wav.from + Math.floor(wav.size / frame) * frame;
    let to = 44 + i * width;
    for (let at = wav.from; at < end; at += whole) {
      const until = Math.min(end, at + whole);
      const bytes = await read(at, until);
      if (bytes.length < until - at) throw new WavError('a WAV file that is cut short');
      for (let from = channel * width; from < until - at; from += frame, to += step) {
        for (let b = 0; b < width; b++) out[to + b] = bytes[from + b]!;
      }
    }
  }
  return out;
}
