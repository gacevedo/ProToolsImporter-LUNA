# Developing Pro Tools Importer for LUNA

You need Node.js 22.18 or later, and the LUNA Builder SDK 3.1.4 in `../luna-builder-sdk`.

```sh
npm install
npm test                        # no LUNA needed: builds small .ptx files and imports them into a mock engine
npm run inspect -- "Song.ptx"   # prints what the parser reads; add --blocks for the block types
npm run install-addon           # build and link this folder into LUNA
npm run pack                    # build and make the .lunaaddon file
```

- `src/ptx.ts`: reads the session file. Knows nothing of LUNA.
- `src/arrange.ts`: joins lanes into tracks.
- `src/wav.ts`: joins two mono WAV files, or takes one channel out of a larger one, a piece at a time.
- `src/luna.ts`: finds the files and builds the tracks in LUNA.
- `src/main.ts`, `index.html`: the panel.

## The session format

`src/ptx.ts` is ported from logic2ableton (MIT), and its
[format notes](https://github.com/Evilander/logic2ableton/blob/master/docs/reverse-engineering-pro-tools-sessions.md)
are the reference. **Do not copy or translate code from ptformat or Ardour**: they are LGPL and GPL,
which this Apache 2.0 project cannot take in as its own code.

The rest was worked out here, by saving copies of a small session with one change in each and
comparing them: tempos (block `0x2028`), meters (`0x2029`), key signatures (`0x2432`), faders, pans,
mutes and their automation (`0x260a`), markers (`0x2030`), folders (`0x210c`), clip gain (`0x2637`), fades (`0x2630`), and colors and comments
(`0x2015`). Clip groups (`0x262c`, with their lanes in `0x2428`), channel numbers and plugins (`0x1018`, `0x2627`) were worked out from
finished sessions instead, so nested groups, gain on a group and MIDI groups have not been seen in a real file. The comments in `src/ptx.ts` say what each holds. Do the same for anything new.
Never put someone's session in this repository: `tests/build-ptx.ts` builds the ones the tests need.

MIDI: positions in a chunk (`0x2000`) count from a zero of its own. Each clip (`0x2628`) says which part of its chunk it
plays, and several can share one. `MdCDS` lists hold controllers and pitch bends. A clip that is muted has a 1 at the
start of its placement (`0x104f`). A track's playlists are all lanes, but only the one that shows is in the track list (`0x2519`).

Plugin settings: a plugin's `0x1038` block holds AAX chunks, each with a header of 56 bytes (its size, version, maker,
product, plugin and chunk codes, then a name). Many makers' AUs save the same data in their own state: FabFilter's
`FFBS`, iZotope's compressed JSON, Waves' XML. But `set_inserts` and the preset commands take a plugin's state only as
raw bytes, which an Add On cannot send (LUNA 3.1.4), so `src/plugins.ts` sets the controls instead. That is right only
when the controls cover every setting. UAD-2 plugins name each one (`d_3: Attack`), as a value from 0 to 1, in the
order of the VST that LUNA loads, whose id ends in the same product code. UADx plugins only number them, in the order
in which LUNA lists the controls. iZotope's controls do not cover every setting: Ozone 12 Maximizer has none for its dither.

To look at the panel in a browser, leave `vendor/luna.global.js` out of the page and define a `Luna` object of your
own. `Luna.connect` cannot be replaced, and connects to the LUNA that is running.
