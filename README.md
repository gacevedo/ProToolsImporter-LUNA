# Pro Tools Importer for LUNA

Brings the tracks, audio clips and MIDI of a Pro Tools session into the open LUNA session.

![Pro Tools Importer in LUNA’s side panel, showing the options, plugins and tracks of a Pro Tools session](screenshot.png)

## What it imports

- **Audio tracks**, mono and stereo, with their names
- **Audio clips**, at their positions and with their trims. Separate `.L` and `.R` files are joined into one stereo file, sample for sample.
- **Clip groups** of audio, taken apart into the clips they hold
- **Faders, pans and mutes**, with their automation
- **Aux tracks and Master Faders**, as buses, with the outputs and sends that lead to them: levels, pans, mutes and their automation, and whether a send is pre-fader
- **Markers**
- **Track colors and comments**
- **The names of the plugins** on each track, in the panel and in the track's comments, with those that were bypassed or inactive
- **Plugins you also have in LUNA**, some with [their settings](#plugin-settings). The panel picks the same plugin when LUNA has it, and you can choose another for each of the rest.
- **Folders**, basic and routing, and the order of the tracks
- **MIDI notes**, with controllers such as the sustain pedal and pitch bend, onto instrument tracks. Choose an instrument in LUNA to hear them.
- **The tempo**, with its changes. You can change the first one, or keep LUNA's.
- **Meter and key signatures**
- **Clip gain, mutes, fades and crossfades**. Fades become straight lines

It does not import click tracks, VCAs, playlists that are not showing, muted MIDI clips, MIDI clip groups, aftertouch and program changes, instrument tracks without notes, plugin automation, moving clip gain, the settings of most plugins, sidechains or Elastic Audio.

## How to use it

1. Open or create a LUNA session. A new one is best, because the importer can change the session's tempo.
2. Open **Add Ons > Browsers > Pro Tools Importer**.
3. Click **Choose session folder…**, choose the folder that holds the `.ptx` file and its `Audio Files`, and allow LUNA to read it.
4. Check the tempo and the tracks, then click **Import**.
5. Click **Done** to start over with another session, or **Import again** to go back to the track list. Importing again adds new tracks; it does not replace the first ones.

The import takes several undo steps: each tempo, meter and key, the audio tracks with their clips, each MIDI track, each aux track, the folders, the routing, the colors and comments, the mix, the plugins, their settings, bypassing them, and the markers. The Pro Tools session is only read, never changed.

Run LUNA at the session's sample rate. LUNA 3.1.4 can crash while it converts many clips to another rate, so the panel warns first, and then adds the clips one at a time, each its own undo step.

## Plugin settings

Every maker's plugins save their settings in their own way, so support is added one maker at a time. The panel marks the plugins it works for: **settings are copied**. The importer then checks that LUNA took every setting, and tells you if not.

- **FabFilter.** Tried with Pro-C 2, Pro-DS, Pro-L 2, Pro-Q 3 and Pro-Q 4 from Pro Tools sessions; the others should work too. You need the same version in LUNA: Pro-Q 3 settings do not go into Pro-Q 4. They are on or bypassed as in Pro Tools.
- **Universal Audio's UAD-2 plugins**, into the same UAD-2 plugin in LUNA. Tried with sessions that use the API 550A, Neve 1073 and UA 1176AE. The native UADx versions load at their defaults for now.
- **All others** load at their defaults. Effects start bypassed, so they don't change the sound until you set them; instruments start on.

Is one you use missing? Open an issue with its name.

## Limits

- Aux tracks that nothing imported plays into are left out, such as click tracks and those fed by a hardware input or by the extra outputs of an instrument plugin.
- Tracks that play to a hardware output, or to something that is not imported, play to LUNA's main output. That includes tracks that Pro Tools sends nowhere audible, such as one that only feeds a sidechain.
- LUNA has 8 sends for each track and Pro Tools 10.
- A Master Fader becomes a bus that everything in its path plays through. Its plugins come after the fader in Pro Tools, and before it in LUNA.
- Pro Tools uses AAX plugins, which LUNA does not load, so each needs an AU, VST3 or UAD version. Plugins fill LUNA's slots from the first, in the same order but without the gaps, and LUNA has 8 slots for effects.
- On a track that becomes one mono track per channel, a chosen plugin is inserted on every one of them, bypassed.
- Avid does not publish the session format, so what is known of it was worked out from real files. It has been tried on a small number of real sessions only, last saved between 2019 and 2026. Check the result against Pro Tools before relying on it.
- Tracks with more than two channels become mono tracks, one for each channel, named after it: `Piano L`, `Piano C`, `Piano LFE`. Each gets the track's fader and mute, with their automation, but not its pans.
- `.L` and `.R` AIFF files cannot be joined yet, and one channel cannot be taken out of an AIFF file that has several.

## Requirements

- LUNA 3.1.4 or later
- Developed on macOS. Not yet tested on Windows.

It runs on your computer, makes no network requests and collects nothing.

## Install

1. Download the `.lunaaddon` file from this repository's latest release.
2. Double-click it, and confirm in LUNA.
3. Open a session, then choose **Add Ons > Browsers > Pro Tools Importer**. If it isn't listed, restart LUNA.

To remove it, open **Settings > Add Ons** in LUNA.

## Help

Open an issue in this repository. Say which versions of LUNA and Pro Tools you have, what the panel said, and what differs from Pro Tools. Issues are public, so do not attach a session you would not share with everyone.

## License

[Apache License 2.0](LICENSE). The session reader is ported from [logic2ableton](https://github.com/Evilander/logic2ableton), under the MIT License. See [NOTICE](NOTICE) for that and for the bundled LUNA Builder SDK, copyright Universal Audio, Inc.

Pro Tools Importer is an independent project, not made or endorsed by Universal Audio or Avid. Product names belong to their owners.

Want to work on it? See [DEVELOPING.md](DEVELOPING.md).
