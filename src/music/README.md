# Music from code

Write whole drum and bass songs, or quiet background music, offline and reproducibly. Every sound of a song is made
by a program: the drums, the breaks, the basses and the singer. Scores are ordinary validated data. Rendering masters
by integrated LUFS; fades, end alignment and effects ducking belong to the movie mix.

## Write a song

~~~sh
tools music song liquid --out out/liquid.wav                       # over five minutes
tools music song neuro --seed 4 --key F --out out/neuro.m4a
tools music song jump-up --seed 5 --length short --out out/short.wav
tools music song jungle --seed 2 > jungle.json                     # the score, to edit and render
tools music song liquid --seed 5 --stems out/stems --out out/a.wav # every part as a FLAC file for a DAW
~~~

This needs only Bun and ffmpeg. The styles are liquid, neuro, jump-up and jungle. A seed is a song: the same number
gives the same song again, and the next number gives another key, chord progression, riff, tune, drum pattern and
title. A full song has an intro and an outro of 32 and 24 bars for a DJ, two drops of 64 bars that differ, and a
bridge. `--from` and `--to` render only a passage, which is the fast way to work on a mix.

A style is one file in `src/utils/music/song/styles/` and a row in the `STYLES` table. It writes notes with the
helpers of `song/parts.ts` (drums with fills, chopped breaks, risers, chords, sung lines) and `song/riff.ts` (bass
riffs), over the sections of `song/sketch.ts`.

## Judge a mix without ears

~~~sh
tools music analyze out/neuro.m4a --picture out/neuro.png
tools music analyze out/neuro.m4a --against ~/Music/reference.mp3
tools music audition old.wav new.wav --match --start 22,60 --seconds 8 --out out/compare.m4a
~~~

`analyze` finds the loudest 22 seconds and prints its balance in third octaves against the average of five released
drum and bass tracks, or against a track of yours. It also prints the crest factor, the width of each band and the
loudness range, and says in words what stands out. `--picture` draws a spectrogram: in a good drop every drum is a
line from top to bottom, and the bass has a gap under each kick. `audition --match` brings all files to one
loudness, because the louder of two versions always seems better.

These numbers find a hole or a honk. They do not say whether the music is good.

## Setup for the SoundFont scores

Pulse, PulseLight, Calm and Piano play sampled instruments. Install FluidSynth and ffmpeg, then explicitly download
the pinned sample asset:

~~~sh
brew install fluid-synth ffmpeg
tools music soundfont install
tools music soundfont show
~~~

The pinned asset is S. Christian Collins's GeneralUser GS 2.0.3 at source commit
684543d5e5efaef08d02be50dcda8d552478fa60. The installer verifies both files against these SHA-256 values:

- SF2: 9575028c7a1f589f5770fccc8cff2734566af40cd26ed836944e9a5152688cfe
- Full license: 7b32efefdf95ce38a043799f0659853ddc00fbaa14d8c50f0aca16b9b8b405be

Both live outside the repository at `~/.genesis-tools/music/soundfonts/GeneralUser-GS-2.0.3/`, named
`GeneralUser-GS.sf2` and `LICENSE.txt`. `GENESIS_TOOLS_HOME` replaces the home directory, so that override stores
them under `<GENESIS_TOOLS_HOME>/.genesis-tools/music/soundfonts/GeneralUser-GS-2.0.3/`. `soundfont show` prints the
resolved paths. `render --soundfont <file>` selects an explicit sample bank instead of the cache.
Rendering never downloads an asset. The installer makes a network request only when explicitly invoked.
Reinstallation stages both verified files and replaces each by rename, so readers never see a partial SoundFont.
show and measure only read.

The [author's license](https://github.com/mrbumpy409/GeneralUser-GS/blob/684543d5e5efaef08d02be50dcda8d552478fa60/documentation/LICENSE.txt)
permits private and commercial music creation and software use. It also records incomplete historical provenance
for some contained samples. The full license remains beside the cached asset. The SoundFont is not bundled in git.
FluidSynth itself is LGPL-2.1; the SoundFont has its own GeneralUser GS License v2.0.

The locally verified toolchain is FluidSynth 2.6.2 and ffmpeg 9.0.2. Every render prints the actual versions and input
hashes. Keep that toolchain and asset unchanged when comparing output hashes. Equal bytes across other versions,
architectures or builds are not promised. No audio device, GUI, provider key or paid model is used for rendering.

## Render and measure

~~~sh
tools music list
tools music render PulseLight --out out/pulse-light.m4a
tools music render Pulse --out out/pulse.m4a
tools music render Piano --out out/piano.wav
tools music measure out/pulse-light.m4a
~~~

PulseLight has no drums; Pulse adds the soft kit. Calm and Piano preserve the two shelved Kalendora compositions
as source. The MIDI adapter preserves notes and timing while using sampled GM instruments. The original noise
riser becomes a sampled reverse-cymbal swell. These are new instrument voicings, not a claim to reproduce the old
additive synth's timbre.

Defaults are -20 LUFS and a -3 dBTP ceiling, configurable with --lufs and --peak. The gain is derived from measured
integrated loudness, never peak normalization. A score whose crest factor cannot meet both limits is refused with
an instruction to lower its loudest instrument. The encoded output is measured again before publication.

The result is JSON with integrated LUFS, true peak, SHA-256 and low/mid/high band RMS in dBFS. Band boundaries are
110 Hz and 2 kHz, with ffmpeg's default low/high-pass slopes. They are broad energy proxies, not brick-wall spectral
bins or listening judgments. A null RMS means the band is silent. Pure silence or a file too short for EBU R128
measurement is refused rather than reported as a valid loudness target.

Every render also prints the score hash, SoundFont hash and renderer/encoder versions. Save that JSON alongside a
build when you need its provenance. Music contains its composed duration and ending, but no movie-dependent fades.

## Edit a score as data

~~~sh
tools music score PulseLight > score.json
tools music render --score score.json --out out/custom.m4a
~~~

A score has key, title, bpm, seconds, end and parts. Each part has a source, volume, pan and notes. A SoundFont
source has a GM program number from 0 to 127 and a percussion flag. A score file written before 2026-11-15 holds
program and percussion flat on the part; it still loads, and is read as a SoundFont source. Each note has at and duration in seconds, a MIDI pitch and velocity. end is the written
ending that the mix aligns, and must fit inside seconds. Notes cannot extend past the score. Program numbers are
zero-based. Each part has an independent MIDI channel for volume and pan. The first percussion part uses channel 10;
additional drum parts use XG bank selection on separate channels. FluidSynth 2.3.5 or newer is required.

An explicit --soundfont file may select another sample bank. Its hash is printed, and its license remains the
caller's responsibility. The default cached asset always receives the pinned file and license checks.

## Synth parts, effects and a loud master

~~~sh
tools music presets                 # kick, snare, hat, sub, reese, wobble, growl, bass808, supersaw, pad ...
tools music presets reese           # one preset as an editable patch
tools music render Orbit --out out/orbit.m4a
tools music render Tremor --out out/tremor.m4a
tools music render Halo --out out/halo.m4a
tools music score Orbit > orbit.json
~~~

A part source is one of these kinds. `{ "kind": "soundfont", "program": 0, "percussion": false }` plays the sample
bank. `{ "kind": "synth", "patch": "reese" }` plays the built-in synthesizer, with a preset name or a whole patch:
oscillators (sine, triangle, saw, square, noise or a wavetable) with unison, detune, a pitch drop and phase
modulation, an envelope, a filter (low, high, band, notch or vowel) with its own envelope, LFOs, mono glide and drive.
A wavetable (`tools music presets --tables`) has a position that an LFO, a sweep or a `table` lane moves: that is how
a neurofunk bass talks.

`{ "kind": "drum", "voice": "snare.crack" }` strikes a modelled drum. Each hit is a new take, and a soft hit is a
darker sound and not a quieter copy. `tune`, `decay`, `bright`, `snap` and `vary` shape it, `root` lets the note
move its pitch, and `reverse` plays it backwards into the end of its note.

`{ "kind": "break", "groove": "rush", "kit": "dusty" }` records four bars of a drummer who does not exist, with one
room, a hard compressor and a tape. Note 36 plays the first of its 64 sixteenth slices, so a score can chop it.
`groove` also takes bars of your own, such as `[{ "kick": "X.........x.....", "snare": "....X.......X..." }]`.

`{ "kind": "singer", "words": ["HH OW L D", "AA N"] }` sings one syllable per note, in ARPABET. Slow
lines between about MIDI 53 and 61 keep their words: a speech recogniser reads them from the voice alone. Higher or
faster lines keep the vowels, and under full drums the voice is an instrument more than a text. Give its delay a
`duck`, so that the echoes wait for the gaps, and keep it off a bus that ducks to the drums.

~~~sh
tools music drums                              # the voices, the grooves as text, and the kits
tools music drums --pack out/pack --bpm 174    # all of them as WAV files; nobody recorded them, so no licence to clear
~~~

`{ "kind": "sample", "file": "break.wav", "mode": "slices", "slices": 16, "speed": 1.24 }` plays an audio file
you own. Mode `hit` plays the whole file for each note. Mode `pitched` moves its speed with the note around `root`.
Mode `slices` cuts it in equal parts, and note 36 plays the first part, 37 the second. `speed` fits a loop to the
score tempo (score bpm divided by loop bpm). `file` is a path to your own audio, or the name of an installed sample.

~~~sh
tools music samples install         # 320 CC0 drum files, 47 MB, each checked against its SHA-256
tools music samples list            # the sets and how many files are on disk
tools music samples list sonic-pi   # the names a score can use, such as sonic-pi/bd_tek.flac
tools music samples install amen    # opt-in: two cuts of a drum break that was recorded in 1969
~~~

The two sets are the Sonic Pi samples (commit aa0c8e9, 204 FLAC files) and a TR-808 set (tidalcycles
sounds-tr808-fischer, commit 85fbecf, 116 WAV files). Both repositories state CC0 1.0 for their samples; the
license links are in the `list` output. The two Amen break cuts of the Sonic Pi set are a third set, `amen`, which
installs only by its name: the repository states CC0 for them too, but they are cut from a 1969 record and no
source shows that the recording itself was cleared. Decide yourself before you publish music that uses them. The
files live under `~/.genesis-tools/music/samples/`, never in git. Rendering never downloads; a score that names a
missing sample fails with the install command of its set.

Each part may carry `effects`, applied in this order: highpass, lowpass, eq, drive, crush, compressor, delay,
width and monoBelow, duck, gain. `duck` pulls the part down at every note start of the parts it names, which is
the sidechain pump of dance music. `reverb` is the send level into the one shared `room` of the score. `lanes`
move a parameter over score time: cutoff, pitch, vowel, fm, lfoRate and table on a synth part, and level, lowpass
and highpass on any part.

`chain` is a list of devices in the order you write them, and runs before `effects`: filter, eq, drive, crush,
compressor, ott, transient, phaser, chorus, comb, ring, delay, hall, gate, tape, clip, width and gain. `trim` then
sets the level of the stem, as `{ "lufs": -18 }` for a sound that holds or `{ "peak": -3 }` for a drum. A part with a
trim keeps its place in the mix when its sound changes. `bus` sends a part into one of the `buses` of the score, which
have a chain, a trim, effects and lanes of their own. `src/utils/music/palette.ts` holds sounds and buses that are
already mixed.

`room` has two models. `comb` is the first one. `hall` has a dense tail with `decay` in seconds and `shimmer`.

A score that only names SoundFont programs renders in one FluidSynth pass, byte for byte as before. Any synth
part, effect, lane or room switches the render to stems: one FluidSynth pass per SoundFont part, the synth parts
in Bun, then one mix. A stem score may hold 64 parts. Files from `--stems` all lie 12 dB under their level in
the mix, so that no peak clips. A part that plays into a bus is there as `<part>-to-<bus>`, and the finished bus as
`bus-<bus>`. So a sum of the `bus-` files and the parts without `-to-` is the mix. The shared room and the master
are in none of the files. The stems render on up to eight threads (`--threads`), and the
sound does not depend on their number. A synth render repeats sample for sample.

`master` sets the loudness of a score: `{ "lufs": -9, "peak": -1, "limiter": true, "clip": 3 }`. With the
limiter, a soft clipper and a look-ahead limiter bring the mix to the target, so a loud track is not refused for
its crest factor. `--lufs` and `--peak` win over the score, and the range now ends at -6 LUFS. AAC lifts the
peaks of limited audio. When an .m4a goes over the cap, the cap wins and the file ships a little under the
target; the printed measurement is the truth. Apple's encoder, which a macOS FFmpeg has, hardly lifts them.
FFmpeg's own encoder can cost 2.5 dB of level. A .wav has no such lift.

A limited master is guarded, so a score cannot tear the bass of a speaker. A loudness meter hardly counts a sub
note, so a mix with too much sub would be pushed into the limiter until the sub is a square wave. Three things
stop that, and the render result names them under `master`:

- Rumble under 25 Hz is removed.
- `lowCutDb`: where the band under 120 Hz stands more than 6 dB over the rest of the mix, a slow shelf brings it
  down, by 9 dB at most.
- `limiterLossDb` and `shortOfTargetDb`: the clipper and the limiter may take away 3 dB of loudness and no more.
  A mix that needs more ships under its target by `shortOfTargetDb`. Make the mix itself denser or lower the
  target; do not push the limiter. When a lossy encoder lifts the peaks over the cap, the file ships that much
  quieter again, and `shortOfTargetDb` counts that too.

`"guard": false` in `master` switches the three off.

Orbit is an original drum and bass score at 174 BPM. Its drums are modelled, and under them plays a generated break
that is cut in 64 slices and chopped in a new order for fills. A singer has the tune.

Tremor is an original dubstep score at 140 BPM with half-time drums. Its wobble bass has an `lfoRate` lane with one
held value per note, so the filter opens once, twice, three or eight times in a beat from note to note. Its growl
bass has a `vowel` lane that moves the formants through each note.

Halo is an original melodic trap score at 110 BPM: saw chords (`supersaw`) that a deep duck pumps under the kick,
an 808 bass (`bass808`) whose touching notes slide, and a voice that calls without words.

None of the three needs a download.

Scores written in code share `grid(bpm, names)` from `src/utils/music/compose.ts`: sixteen steps to a bar, `put`
for a note, `pattern` for a bar as text (`"X.........x....."`), and `parts(setup)` for the part list. `theory.ts` has
keys, chords, voice leading and Euclidean rhythms.

## Mix under a video

~~~sh
tools music mix demo.mp4 --music out/pulse-light.m4a --end 91.5 --out demo-music.mp4
~~~

Pulse, PulseLight, Calm and Piano have a written end of 91.5 s and a file duration of 95 s. Orbit ends at 87.5 s
in a 89.5 s file, Tremor ends at 115.1 s in a 117.1 s file, and Halo ends at 159.1 s in a 161.1 s file. A shorter movie trims the track's
opening; a longer movie delays the track with silence. The written ending lands at the movie ending. --end takes
the score's end, not its file duration.

The mix copies the video stream, keeps the original sound, applies music gain 0.6, fades in over 1.5 s and out over
3 s, ducks under the video's actual sound with a sidechain compressor, and limits the final sum. Gain 0.6 moves a
-20 LUFS track to about -24.4 LUFS before fades/ducking. The complete movie's loudness also includes its original
sound; use measure on the resulting movie. A silent source video gets a finite silent effects channel.

All mix choices are options: --volume, --fade-in, --fade-out, --no-duck, --threshold, --ratio, --attack-ms and
--release-ms. Setting both fades to zero is supported. Only the first source audio stream is mixed. The output is
MP4 with AAC audio. Recorder editor music, transcript ducking and voiceover ducking remain available independently.
The selected video stream must report a positive duration. A container duration alone may include a longer audio
tail, so inputs without a measured picture duration are refused before mixing. Remux such inputs first.

Outputs refuse replacement by default. --overwrite publishes only a fully rendered and checked replacement. Input
videos/music cannot be the mix output. Failed rendering leaves any previous output intact.

## Listen to variants and synthesize taps

~~~sh
tools music audition out/pulse-light.m4a out/pulse.m4a out/piano.wav --out out/compare.m4a
open -a VLC out/compare.m4a
tools music tap --out out/tap.wav
tools music tap --all --out out/ten-taps.wav
~~~

audition takes a 24-second excerpt from 12 s inside each track, in argument order. --seconds and --start change
those choices, and several starts (`--start 22,60`) make several rounds. --match plays all variants equally loud.

tap preserves all ten seeded Kalendora definitions and defaults to 09-down-up, the chosen press/release sound.
--all plays each three times in one reel. These short effects use their original peak scale; the long-form music
LUFS target is not applied to a 300 ms tap.

## Shared API and provenance

The library is @genesiscz/utils/music. Its main calls are builtinScore, encodeMidi, renderScore, measureAudio,
placeMusic, musicFilterGraph, mixMusic, auditionMusic, tapAudio, installSoundfont, composeSong, analyzeTrack,
excerpt and exportSamplePack. Consumers call the library
directly when they need its logic; the CLI is a thin adapter.

The four compositions and ten tap definitions originate from
[Kalendora's pushed music branch](https://github.com/arwen96/Kalendora/tree/481f90467dafdc609cfc834993855299b7410f94/video/scripts).
Copied source carries the exact source path, timestamp and commit header. Runtime rendering, MIDI encoding and the
shared mastering/mix implementation are owned here. Generated audio remains a build product outside git.

Ctrl-C or SIGTERM cancels owned child process groups and removes temporary audio before returning. A completed
replacement is published only while the operation remains active. Library callers can use
`withMusicSignal({ signal, run: () => renderScore(options) })` to apply the same cancellation scope.
