import { bassBus, breakbeat, drum, drumBus, echo, musicBus, PALETTE, robotChain, singer, synth } from "../../palette";
import { chop, drums, GHOSTS, HATS, type Lyric, land, lift, subNote } from "../parts";
import { DRIVING, type Riff, type RiffPlan, riff, vary } from "../riff";
import type { Style } from "../style";

const SPOKEN: Lyric[] = [
    {
        text: "We are the machine",
        line: [
            ["W IY", 0, 3, 0],
            ["AA R", 4, 3, 0],
            ["DH AH", 8, 2, 0],
            ["M AH", 10, 2, 0],
            ["SH IY N", 12, 8, 0],
        ],
    },
    {
        text: "Nothing is real",
        line: [
            ["N AH", 0, 3, 0],
            ["TH IH NG", 4, 3, 0],
            ["IH Z", 8, 3, 0],
            ["R IY L", 12, 10, 0],
        ],
    },
    {
        text: "Lose control",
        line: [
            ["L UW Z", 0, 6, 0],
            ["K AH N", 8, 3, 0],
            ["T R OW L", 12, 10, 0],
        ],
    },
];

/** Table position and filter opening of each instrument, so that no two notes of a riff say the same vowel. */
const VOICES = ["neuro", "talker", "metal"] as const;

export const neuro: Style = {
    about: "a machine bass that talks in riffs over hard, dry drums",
    bpm: 174,
    scale: "phrygian",
    keys: ["F", "E", "F#", "G"],
    titles: ["Ferrofluid", "Hydraulic", "Black Ice", "Servo", "Null Pointer", "Carbon"],
    compose(song, plan) {
        const { key } = song;
        const shape: RiffPlan = { cells: DRIVING, away: [1, 1, 4, 6, 7, -1], voices: 3, restless: 0.35 };
        const riffs: Riff[] = [riff(song, shape), riff(song, shape)];
        const lines = riffs.map((first) => [first, first, vary(song, first, shape), vary(song, first, shape)]);
        const spoken = song.pick(SPOKEN);
        const ghosts = [song.pick(GHOSTS), song.pick(GHOSTS)];
        const hats = [song.pick(HATS), song.pick(HATS)];

        song.use("ghost", "hat", "hatTight", "openHat", "ride", "glitch");
        song.voice("sub", { ...PALETTE.sub, trim: { peak: -13 } });
        song.voice("kick", PALETTE.kickHard);
        song.voice("snare", PALETTE.snareFat);
        song.voice("break", {
            source: breakbeat("march", { kit: "heavy", room: 0.2, grit: 0.3 }),
            chain: [{ kind: "transient", attack: 4, sustain: -8 }],
            trim: { lufs: -20 },
            bus: "drums",
            effects: { highpass: 260 },
        });
        song.voice("neuro", {
            source: synth("neuro"),
            chain: [
                { kind: "phaser", rate: 0.31, depth: 1.8, centre: 1100, feedback: 0.6, mix: 0.45 },
                { kind: "drive", amount: 8, shape: "tube", mix: 0.6 },
            ],
            trim: { lufs: -15.5 },
            bus: "bass",
        });
        song.voice("talker", { source: synth("talker"), trim: { lufs: -16 }, bus: "bass" });
        song.voice("metal", {
            source: synth("growl"),
            chain: [
                { kind: "comb", frequency: 87.3, feedback: 0.6, damp: 0.3, mix: 0.4, lfo: { rate: 0.27, depth: 1 } },
                { kind: "drive", amount: 6, shape: "tube", mix: 0.5 },
            ],
            trim: { lufs: -16.5 },
            bus: "bass",
        });
        song.voice("drone", {
            source: synth("roller"),
            chain: [{ kind: "phaser", rate: 0.09, depth: 2.4, centre: 600, feedback: 0.7, mix: 0.5 }],
            trim: { lufs: -21 },
            bus: "music",
            effects: { reverb: 0.3, width: 1.3 },
        });
        song.voice("robot", {
            source: singer(["AA"], { size: 0.98, vibrato: 0, glide: 0, layers: 2, breath: 0.1, spread: 0.3 }),
            chain: robotChain(song.step, 440 * 2 ** ((key.root + 24 - 69) / 12)),
            trim: { lufs: -18 },
            bus: "music",
            effects: { reverb: 0.2 },
        });
        song.voice("bell", {
            source: synth("glass"),
            chain: [echo(song.step, 0.5, 0.6, 3800)],
            trim: { lufs: -26 },
            bus: "music",
            effects: { reverb: 0.6 },
        });
        song.voice("alarm", {
            source: drum("zap", { root: 60, decay: 1.8 }),
            trim: { peak: -14 },
            bus: "music",
            effects: { reverb: 0.3 },
        });

        const say = (bar: number) => {
            for (const [word, step, steps] of spoken.line) {
                song.sing("robot", bar, step, steps, key.root + (key.root < 32 ? 24 : 12), word, 110);
            }
        };
        const bass = (from: number, bars: number, line: Riff[], voices: readonly string[] = VOICES) => {
            for (let i = 0; i < bars; i += 2) {
                const bar = from + i;
                const notes = line[(i / 2) % line.length].filter((note) => i % 16 !== 14 || note.step < 26);

                for (const note of notes) {
                    const name = voices[note.voice % voices.length];
                    const midi = subNote(key.note(note.degree));
                    const at = bar + note.step / 16;
                    song.put(name, bar, note.step, note.steps, midi + 12, note.velocity);
                    song.put("sub", bar, note.step, note.steps, midi, 112);

                    if (name === "metal") {
                        song.lane(name, "vowel", [[at, Math.round(note.shape * 4)]], true);
                    } else {
                        song.lane(name, "table", [[at, (note.shape - 0.3) * 0.8]], true);
                    }

                    if (name === "neuro") {
                        song.lane(name, "cutoff", [[at, note.shape * 2 - 0.6]], true);
                    }
                }
            }
        };
        const mist = (from: number, bars: number) => {
            for (let i = 0; i < bars; i += 4) {
                const degree = [0, 0, 1, 0][(i / 4) % 4];
                song.put("drone", from + i, 0, 62, subNote(key.note(degree)) + 12, 90);
                song.put("bell", from + i, 6, 6, key.near(82, song.pick([0, 1, 4, 7])), 80);
                song.put("bell", from + i + 2, song.pick([3, 6, 10]), 6, key.near(82, song.pick([1, 4, 6])), 66);
            }
        };
        const dust = (from: number, bars: number) => {
            for (let i = 1; i < bars; i += 2) {
                song.put("glitch", from + i, song.pick([3, 7, 9, 14]), 1, 60, 60 + song.rand() * 50);
                song.put("glitch", from + i, song.pick([5, 11, 13, 15]), 1, 60, 60 + song.rand() * 50);
            }
        };
        const beat = { kick: "X.........x.....", turn: "X..x......x..o..", ghosts, hats };
        const heavy = { ...beat, ride: "x...x...x...x...", openHat: "..x...x...x...x." };

        const { intro, build, drop, bridge, build2, drop2, outro } = plan;
        const half = intro.bars / 2;
        mist(intro.from, intro.bars + build.bars);
        dust(intro.from, intro.bars);
        drums(song, { from: intro.from + half, bars: half }, { beats: [{ kick: beat.kick, hats }] });
        song.line("alarm", intro.from, "x...............", { midi: 48 });
        say(build.from + build.bars - 2);
        lift(song, build);

        const quarter = drop.bars / 4;
        drums(song, drop, { land: true, beats: [beat, heavy], layer: { name: "break", wild: 0.1 } });
        bass(drop.from, quarter, lines[0], ["neuro"]);
        bass(drop.from + quarter, quarter, lines[0]);
        bass(drop.from + quarter * 2, quarter, lines[1]);
        bass(drop.from + quarter * 3, quarter, lines[0]);
        dust(drop.from, drop.bars);

        for (let i = 7; i < drop.bars; i += 8) {
            song.put("alarm", drop.from + i, 12, 4, song.pick([60, 67, 72]), 100);
        }

        land(song, bridge.from, 0.7);
        mist(bridge.from, bridge.bars + build2.bars);
        say(bridge.from + bridge.bars / 2 - 2);
        say(build2.from + build2.bars - 2);
        dust(bridge.from, bridge.bars);

        for (let i = bridge.bars / 2; i < bridge.bars; i++) {
            chop(song, "break", bridge.from + i, { wild: 0.4, velocity: 88 });
        }

        lift(song, build2);

        // The second drop starts at half the speed, and then the floor gives way.
        const slow = { kick: "X.....x.........", snare: "........X.......", hats: ["x.x.x.x.x.x.x.x."], ghosts };
        drums(song, { from: drop2.from, bars: quarter }, { land: true, beats: [slow] });
        bass(drop2.from, quarter, lines[1], ["metal", "talker"]);
        const rest = { from: drop2.from + quarter, bars: drop2.bars - quarter };
        drums(song, rest, { land: true, beats: [heavy, beat, heavy], layer: { name: "break", wild: 0.35 } });
        bass(rest.from, quarter, lines[1]);
        bass(rest.from + quarter, quarter, lines[0]);
        bass(rest.from + quarter * 2, quarter, [lines[1][0], lines[0][2]]);
        dust(drop2.from, drop2.bars);

        land(song, outro.from, 0.7);
        drums(song, { from: outro.from, bars: outro.bars - 4 }, { beats: [{ kick: beat.kick, hats }] });
        mist(outro.from, outro.bars);
        say(outro.from + outro.bars - 2);

        song.lane("drone", "cutoff", [
            [intro.from, -1],
            [build.from, 0],
            [drop.from, 3],
            [bridge.from, -1],
            [drop2.from, 3],
            [outro.from, 1],
            [outro.from + outro.bars, -1.5],
        ]);
        return {
            buses: [
                drumBus({ squeeze: 0.3, shave: 3 }),
                bassBus({ lufs: -14.5, ott: 0.55, duck: 0.9, release: 85 }),
                musicBus({ duck: 0.5 }),
            ],
            room: {
                model: "hall",
                size: 0.7,
                decay: 1.9,
                damp: 0.5,
                predelay: 12,
                highpass: 320,
                lowpass: 9000,
                level: -4,
            },
            lufs: -9.5,
        };
    },
};
