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

/** How many controls LUNA has after the last one Pro Tools saves, for the plugins where that is not none. */
const EXTRA: Record<string, number> = { FL2p: 1 };

export interface Settings {
  values: readonly number[];
  controls: number;
  /** Whether the values are from 0 to 1, and not in each control's own units. */
  normalized: boolean;
  /** Whether they are for the controls in the order LUNA lists them, which have no numbers there. */
  inOrder?: true;
  /** What the controls must be called. */
  names?: readonly string[];
}

/**
 * Whether this is the same UAD-2 plugin. LUNA has these as VSTs, whose ids end in the code that Pro Tools saves
 * too. "VSTw" is what their AAX versions give as the maker. Their controls have the same names and order in both.
 */
const isUad = ({ maker, product }: Pick<Insert, 'maker' | 'product'>, pluginId: string): boolean => maker === 'VSTw' && !!product && pluginId === `com.universal_audio_inc.vst.${product}`;

/** Whether this is one of Universal Audio's native plugins, which LUNA calls by names of its own. */
const isNative = (pluginId: string): boolean => pluginId.startsWith('uaudio_');

/**
 * The values to set in the LUNA plugin, or undefined when they cannot be copied: the first for its control
 * "0", and so on, out of `controls`. For UAD-2 plugins, and FabFilter's AUs, which use the same numbers as in Pro Tools
 * and number their controls in the order they save them. Checked on 30 December 2026, by setting every
 * control to a random value and reading what the AU saves: Pro-C 2, Pro-C 3, Pro-DS, Pro-L 2, Pro-MB,
 * Pro-Q 3, Pro-Q 4, Pro-R 2 and Timeless 3. Pro-C 2, Pro-DS, Pro-L 2, Pro-Q 3 and Pro-Q 4 also with
 * settings from Pro Tools, in LUNA, read back over another connection: the one that set them shows
 * them even when LUNA ignored them. UADx plugins only number their controls: 22 of them have the same ones
 * in the same order in LUNA as in their AUs, and four were set in LUNA with settings from Pro Tools.
 */
export function settingsFor({ maker, product, settings, settingNames }: Insert, pluginId: string): Settings | undefined {
  if (settings && settingNames && isUad({ maker, product }, pluginId)) return { values: settings, controls: settings.length, normalized: true, names: settingNames };
  if (settings && maker === 'UADx' && isNative(pluginId)) return { values: settings, controls: settings.length, normalized: true, inOrder: true };
  if (!settings || !product || maker !== 'FabF' || !/^com\.FabF\.au\.\w{4}_/.test(pluginId) || !pluginId.endsWith(`_${product}`)) return undefined;
  return { values: settings, controls: settings.length + (EXTRA[product] ?? 0), normalized: false };
}

const plain = (name: string): string => name.toLowerCase().replace(/\s+/g, ' ').trim();
const withoutVersion = (name: string): string => name.replace(/ v?\d+$/, '');

/**
 * Find a Pro Tools plugin among LUNA's. The same name is not enough: Avid and UA both make a Pultec
 * EQP-1A. An AU's id has its maker's four-letter code, which the session has too.
 */
export function matchPlugin({ name, maker, product }: Insert, choices: readonly Choice[]): Matches {
  if (!name) return { exact: undefined, similar: [] };
  const sameMaker = (c: Choice): boolean => !!maker && (maker === 'UADx' ? isNative(c.mono) : c.mono.startsWith(`com.${maker}.au.`));
  // Pro Tools has "FabFilter Pro-L 2" where LUNA has "Pro-L 2", and "UADx Pure Plate Reverb" where it has "Pure Plate Reverb".
  const theirs = (c: Choice): string => {
    const start = maker === 'UADx' ? 'uadx ' : `${plain(c.manufacturer)} `;
    return plain(name).startsWith(start) ? plain(name).slice(start.length) : plain(name);
  };
  const exact = choices.find((c) => isUad({ maker, product }, c.mono)) ?? choices.find((c) => sameMaker(c) && plain(c.name) === theirs(c));
  const versions = choices.filter((c) => c !== exact && sameMaker(c) && withoutVersion(plain(c.name)) === withoutVersion(theirs(c)));
  const named = choices.filter((c) => c !== exact && !versions.includes(c) && ` ${plain(c.name)} `.includes(` ${plain(name)} `));
  return { exact, similar: [...versions, ...named] };
}
