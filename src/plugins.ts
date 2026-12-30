// Which of the plugins LUNA has can stand in for the ones a Pro Tools session uses.
import type { Insert } from './ptx.ts';

/** A plugin LUNA can load. Some makers list one for mono and one for stereo tracks. */
export interface Choice {
  /** Its ids, which are unique to it. */
  key: string;
  name: string;
  manufacturer: string;
  instrument: boolean;
  mono: string;
  stereo: string;
}

export interface Matches {
  /** The same plugin, in a format LUNA loads. */
  exact: Choice | undefined;
  /** Other versions of it, then plugins with its name in theirs. */
  similar: Choice[];
}

/** LUNA's plugins, with the mono and stereo ones of a pair as one choice. */
export function choicesFrom(rows: readonly Luna.PluginRow[], instruments: ReadonlySet<string>): Choice[] {
  const pairs = new Map<string, { m?: Luna.PluginRow; s?: Luna.PluginRow }>();
  const pairOf = (row: Luna.PluginRow): { key: string; name: string; side: 'm' | 's' } | undefined => {
    const found = /^(.+) \(([ms])\)$/.exec(row.name);
    return found ? { key: `${row.manufacturer}\n${found[1]}`, name: found[1]!, side: found[2] as 'm' | 's' } : undefined;
  };
  for (const row of rows) {
    const pair = pairOf(row);
    if (pair) pairs.set(pair.key, { ...pairs.get(pair.key), [pair.side]: row });
  }
  return rows.flatMap((row): Choice[] => {
    const pair = pairOf(row);
    const { m, s } = (pair && pairs.get(pair.key)) ?? {};
    const both = m && s;
    if (both && row !== m) return [];
    const [mono, stereo] = both ? [m.pluginId, s.pluginId] : [row.pluginId, row.pluginId];
    return [{ key: both ? `${mono}\n${stereo}` : mono, name: both ? pair!.name : row.name, manufacturer: row.manufacturer, instrument: instruments.has(row.pluginId), mono, stereo }];
  });
}

/**
 * The plugins whose settings can be copied, by the name in Pro Tools: the id in LUNA, and the names of
 * the controls there in the order Pro Tools saves their values. Both use the same numbers. Add one
 * only after setting a real session's values in LUNA, reading them back over another connection (the one
 * that set them shows them even when LUNA ignored them), and looking at the plugin's window.
 */
const BANDS = Array.from({ length: 24 }, (_, i) => `Band ${i + 1}`);
const COPIED: Record<string, { id: string; controls: string[] }> = {
  // Checked on LUNA 3.1.4 on 30 December 2026: Pro-L 2 2.2.6, Pro-DS, Pro-C 2 2.2.2 and Pro-Q 3 3.2.9.
  'FabFilter Pro-L 2': {
    id: 'com.FabF.au.aumf_FL2p',
    controls: ['Gain', 'Style', 'Lookahead', 'Attack', 'Release', 'Channel Link Transients', 'Channel Link Release', 'Channel Link Center', 'Channel Link LFE', 'Oversampling', 'True Peak Limiting', 'Dithering', 'Noise Shaping', 'Filter DC Offset', 'Side Chain Triggering', 'Unity Gain', 'Audition Limiting', 'Bypass', 'Output Level', 'Lock Output', 'Receive Midi', 'Show Advanced', 'True Peak Metering', 'Display Mode', 'Meter Scale', 'Loudness Time Scale', 'Loudness Meter Scale', 'Loudness Meter Origin', 'Loudness Meter Target', 'Loudness Integrated Peak Time Scale', 'Loudness Recording'],
  },
  'FabFilter Pro-DS': {
    id: 'com.FabF.au.aumf_FPSr',
    controls: ['Mode', 'Threshold', 'Range', 'Band Processing', 'Stereo Link', 'Stereo Link Mode', 'Lookahead', 'Lookahead Enabled', 'Audition Triggering', 'Side Chain Input Signal', 'High-Pass Frequency', 'Low-Pass Frequency', 'Audition Side Chain', 'Midi State', 'Oversampling', 'Input Level', 'Input Pan', 'Output Level', 'Output Pan', 'Bypass'],
  },
  'FabFilter Pro-C 2': {
    id: 'com.FabF.au.aumf_FC2p',
    controls: ['Style', 'Threshold', 'Ratio', 'Knee', 'Range', 'Attack', 'Release', 'Auto Release', 'Lookahead', 'Hold', 'Wet Gain', 'Wet Pan', 'Dry Gain', 'Dry Pan', 'Auto Gain', 'Side Chain Expert Mode', 'Side Chain Input', 'Side Chain Level', 'Stereo Link', 'Stereo Link Mode', 'Side Chain Low Enabled', 'Side Chain Low Frequency', 'Side Chain Low Slope', 'Side Chain Mid Auto', 'Side Chain Mid Enabled', 'Side Chain Mid Frequency', 'Side Chain Mid Gain', 'Side Chain Mid Q', 'Side Chain Mid Shape', 'Side Chain High Enabled', 'Side Chain High Frequency', 'Side Chain High Slope', 'Audition Side Chain', 'Audition Triggering', 'Mix', 'Input Level', 'Input Pan', 'Output Level', 'Output Pan', 'Bypass', 'Oversampling', 'Lookahead Enabled', 'Midi State', 'Meter Scale', 'Display Enabled', 'Knee Display Enabled'],
  },
  'FabFilter Pro-Q 3': {
    id: 'com.FabF.au.aumf_FQ3p',
    controls: [
      ...BANDS.flatMap((band) => ['Used', 'Enabled', 'Frequency', 'Gain', 'Dynamic Range', 'Dynamics Enabled', 'Threshold', 'Q', 'Shape', 'Slope', 'Stereo Placement', 'Speakers', 'Solo'].map((control) => `${band} ${control}`)),
      'Processing Mode', 'Processing Resolution', 'Gain Scale', 'Output Level', 'Output Pan', 'Output Pan Mode', 'Bypass', 'Output Invert Phase', 'Auto Gain', 'Analyzer Show Pre-Processing', 'Analyzer Show Post-Processing', 'Analyzer External Spectrum', 'Analyzer Range', 'Analyzer Resolution', 'Analyzer Speed', 'Analyzer Tilt', 'Analyzer Freeze', 'Analyzer Show Collisions', 'Spectrum Grab', 'Display Range', 'Receive Midi', 'Solo Gain',
      ...BANDS.map((band) => `${band} External Side Chain`),
    ],
  },
};

/** The value for each control of the LUNA plugin, by the control's name, or undefined when they cannot be copied. */
export function settingsFor({ name, settings }: Insert, pluginId: string): Map<string, number> | undefined {
  const known = name === undefined || !Object.hasOwn(COPIED, name) ? undefined : COPIED[name];
  if (!settings || known?.id !== pluginId || settings.length !== known.controls.length) return undefined;
  return new Map(known.controls.map((control, i) => [control, settings[i]!]));
}

const plain = (name: string): string => name.toLowerCase().replace(/\s+/g, ' ').trim();
const withoutVersion = (name: string): string => name.replace(/ v?\d+$/, '');

/**
 * Find a Pro Tools plugin among LUNA's. The same name is not enough: Avid and UA both make a Pultec
 * EQP-1A. An AU's id has its maker's four-letter code, which the session has too.
 */
export function matchPlugin({ name, maker }: Insert, choices: readonly Choice[]): Matches {
  if (!name) return { exact: undefined, similar: [] };
  const sameMaker = (c: Choice): boolean => !!maker && c.mono.startsWith(`com.${maker}.au.`);
  // Pro Tools has "FabFilter Pro-L 2" where LUNA has "Pro-L 2".
  const theirs = (c: Choice): string => {
    const start = `${plain(c.manufacturer)} `;
    return plain(name).startsWith(start) ? plain(name).slice(start.length) : plain(name);
  };
  const exact = choices.find((c) => sameMaker(c) && plain(c.name) === theirs(c));
  const versions = choices.filter((c) => c !== exact && sameMaker(c) && withoutVersion(plain(c.name)) === withoutVersion(theirs(c)));
  const named = choices.filter((c) => c !== exact && !versions.includes(c) && ` ${plain(c.name)} `.includes(` ${plain(name)} `));
  return { exact, similar: [...versions, ...named] };
}
