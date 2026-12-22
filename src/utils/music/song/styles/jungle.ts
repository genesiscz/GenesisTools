import {
    bassBus,
    breakbeat,
    drumBus,
    echo,
    musicBus,
    PALETTE,
    singer,
    synth,
    VOICE_DIP,
    vocalChain,
} from "../../palette";
import { leadVoices } from "../../theory";
import { chop, chord, drums, Harmony, type Lyric, land, lift, motif, playMotif, singLine, subNote } from "../parts";
import type { Style } from "../style";

const PROGRESSIONS = [
    [0, 5],
    [0, 3],
    [0, 6],
    [3, 0],
];
/** Four bars of deep bass: [step, length, degree]. Long notes that hang over the bar line. */
const DUBS: [number, number, number][][] = [
    [
        [0, 3, 0],
        [3, 3, 0],
        [6, 8, 0],
        [22, 4, 4],
        [26, 6, 2],
        [32, 3, 0],
        [35, 3, 0],
        [38, 10, 0],
        [54, 4, -1],
        [58, 6, 2],
    ],
    [
        [0, 10, 0],
        [12, 4, 2],
        [16, 10, 3],
        [28, 4, 2],
        [32, 10, 0],
        [44, 4, -1],
        [48, 14, -3],
    ],
    [
        [2, 2, 0],
        [4, 6, 0],
        [14, 2, 0],
        [16, 6, 0],
        [24, 6, 4],
        [34, 2, 0],
        [36, 6, 0],
        [46, 4, 2],
        [50, 6, 3],
        [58, 5, 2],
    ],
];
const TUNES: [number, number][][] = [
    [
        [0, 4],
        [6, 4],
        [12, 8],
        [22, 8],
    ],
    [
        [0, 2],
        [3, 2],
        [6, 8],
        [19, 3],
        [22, 9],
    ],
];
const LYRICS: Lyric[] = [
    {
        text: "Inside my mind",
        line: [
            ["IH N", 0, 3, 2],
            ["S AY D", 3, 7, 4],
            ["M AY", 12, 4, 2],
            ["M AY N D", 16, 12, 0],
        ],
    },
    {
        text: "Feel the rhythm",
        line: [
            ["F IY L", 0, 6, 4],
            ["DH AH", 8, 2, 2],
            ["R IH", 10, 4, 3],
            ["DH AH M", 14, 12, 0],
        ],
    },
    {
        text: "Take me higher",
        line: [
            ["T EY K", 0, 4, 0],
            ["M IY", 4, 4, 2],
            ["HH AY", 8, 8, 4],
            ["ER", 16, 12, 2],
        ],
    },
];

export const jungle: Style = {
    about: "chopped breaks, a deep dub bass, strings and rave stabs",
    bpm: 166,
    scale: "dorian",
    keys: ["F#", "G", "A", "E"],
    titles: ["Paper Lantern", "Concrete Garden", "Nineteen Ninety Never", "Wet Pavement", "Night Bus", "Tape Ghost"],
    compose(song, plan) {
        const { key } = song;
        const roots = song.pick(PROGRESSIONS);
        const dubs = [song.pick(DUBS), song.pick(DUBS)];
        const tune = motif(song, TUNES);
        const answer = motif(song, TUNES);
        const lyrics = [song.pick(LYRICS), song.pick(LYRICS)];
        const hands = leadVoices(
            roots.map((degree) => key.chord(degree, 5, 2)),
            54,
            76
        );
        const chordAt = (bar: number) => hands[Math.floor((bar % 8) / 4)];
        song.swing = 0.05;

        song.use("openHat", "ride", "strings", "siren", "percussion", "glass");
        song.voice("kick", { ...PALETTE.kick, trim: { peak: -6 } });
        song.voice("snare", { ...PALETTE.snare, trim: { peak: -6 } });
        song.voice("break", {
            source: breakbeat("rush", { room: 0.45, grit: 0.55 }),
            chain: [
                { kind: "transient", attack: 3, sustain: -1 },
                { kind: "eq", bands: [{ type: "highshelf", frequency: 6000, gain: 6 }] },
                { kind: "clip", over: 3 },
            ],
            trim: { lufs: -12.5 },
            bus: "drums",
            effects: { highpass: 90 },
        });
        song.voice("break2", {
            source: breakbeat(song.pick(["dust", "shuffle"]), { kit: "bright", bpm: 126, room: 0.5 }),
            pan: 74,
            chain: [{ kind: "eq", bands: [{ type: "highshelf", frequency: 6000, gain: 5 }] }],
            trim: { lufs: -19 },
            bus: "drums",
            effects: { highpass: 320 },
        });
        song.voice("sub", {
            ...PALETTE.sub,
            chain: [
                { kind: "drive", amount: 9, shape: "tube", mix: 0.6 },
                { kind: "filter", type: "lowpass", cutoff: 420 },
            ],
            trim: { peak: -13.5 },
        });
        song.voice("rave", {
            source: synth("hoover"),
            chain: [{ kind: "crush", bits: 12, hold: 2 }, echo(song.step, 0.45, 0.62, 3200)],
            trim: { lufs: -23 },
            bus: "music",
            effects: { reverb: 0.35 },
        });
        song.voice("voice", {
            source: singer(["AA"], { size: 1, layers: 2, breath: 0.24 }),
            chain: [...vocalChain(song.step, 0.4), { kind: "tape", wow: 0.25, drive: 3 }],
            trim: { lufs: -18 },
            effects: { duck: VOICE_DIP, reverb: 0.3 },
        });

        const chords = new Harmony(chordAt);
        const harmony = (from: number, bars: number, velocity = 92) => {
            chords.begin(from);

            for (let i = 0; i < bars; i += 4) {
                chord(song, "strings", from + i, chordAt(i), { rhythm: [[0, 64]], velocity });
            }
        };
        const bass = (from: number, bars: number, lines: (typeof DUBS)[number][]) => {
            for (let i = 0; i < bars; i += 4) {
                const root = roots[Math.floor((i % 8) / 4)];

                for (const [step, steps, degree] of lines[Math.floor(i / 8) % lines.length]) {
                    song.put("sub", from + i, step, steps, subNote(key.note(root + degree)), 114);
                }
            }
        };
        const cut = (from: number, bars: number, wild: number, second = true) => {
            for (let i = 0; i < bars; i++) {
                const turns = i % 8 === 7;
                chop(song, "break", from + i, { wild: turns ? 0.95 : i % 4 === 3 ? Math.min(1, wild * 1.6) : wild });

                if (second) {
                    chop(song, "break2", from + i, { wild: wild / 3 });
                }

                // The kit doubles the first kick and the backbeat, so that the break keeps its weight.
                song.line("kick", from + i, i % 2 === 0 ? "X.........x....." : "X...............", { velocity: 116 });

                if (!turns) {
                    song.line("snare", from + i, "....x.......x...", { velocity: 112 });
                }
            }
        };
        const stabs = (from: number, bars: number) => {
            for (let i = 0; i < bars; i += 4) {
                const root = key.near(54, roots[Math.floor((i % 8) / 4)]);
                const rhythm: [number, number][] = [
                    [3, 2],
                    [6, 3],
                ];
                chord(song, "rave", from + i, [root, root + 7, root + 15], { rhythm, velocity: 104 });
            }
        };
        const bells = (from: number, bars: number) => {
            for (let i = 0; i < bars; i += 2) {
                playMotif(song, "glass", from + i, {
                    motif: i % 8 === 6 ? answer : tune,
                    centre: 78,
                    chordAt: chords.under,
                });
            }
        };
        const sing = (from: number, bars: number, every: number) => {
            for (let i = 0; i < bars; i += every) {
                singLine(song, "voice", from + i, {
                    lyric: lyrics[(i / every) % 2],
                    centre: 57,
                    chordAt: chords.under,
                });
            }
        };
        const hands16 = "..x.o.x...x.o.xo";

        const { intro, build, drop, bridge, build2, drop2, outro } = plan;
        const half = intro.bars / 2;
        harmony(intro.from, intro.bars + build.bars);
        bells(intro.from + intro.bars / 4, intro.bars / 4);

        for (let i = intro.bars / 4; i < intro.bars; i++) {
            song.line("percussion", intro.from + i, hands16, { velocity: 104 });
        }

        for (let i = half; i < intro.bars; i++) {
            chop(song, "break2", intro.from + i, { wild: 0.1 });
        }

        sing(intro.from + half, half, 8);
        stabs(build.from, build.bars - 4);
        lift(song, build);
        sing(build.from + build.bars - 4, 4, 4);

        const quarter = drop.bars / 4;
        land(song, drop.from);
        cut(drop.from, quarter, 0.3, false);
        cut(drop.from + quarter, drop.bars - quarter, 0.5);
        bass(drop.from, drop.bars, dubs);
        harmony(drop.from + quarter, drop.bars - quarter, 84);
        stabs(drop.from + quarter * 2, quarter);
        bells(drop.from + quarter, quarter);
        sing(drop.from + quarter * 3, quarter, 4);

        land(song, bridge.from, 0.7);
        harmony(bridge.from, bridge.bars + build2.bars);
        bells(bridge.from, bridge.bars / 2);
        sing(bridge.from + 4, bridge.bars - 8, 4);

        for (let i = 0; i < bridge.bars; i++) {
            song.line("percussion", bridge.from + i, hands16, { velocity: 100 });
        }

        stabs(build2.from, build2.bars - 4);
        lift(song, build2);

        land(song, drop2.from);
        cut(drop2.from, drop2.bars, 0.65);
        bass(drop2.from, drop2.bars, [dubs[1], dubs[0]]);
        stabs(drop2.from, quarter);
        harmony(drop2.from, drop2.bars, 84);
        sing(drop2.from + quarter, quarter, 4);
        bells(drop2.from + quarter * 2, quarter * 2);

        for (let i = 0; i < drop2.bars; i++) {
            song.line("ride", drop2.from + i, "x...x...x...x...", { velocity: 100 });
        }

        for (let i = 16; i < drop.bars; i += 16) {
            song.use("crash");
            song.put("crash", drop.from + i, 0, 16, 60, 100);
            song.put("crash", drop2.from + i, 0, 16, 60, 100);
        }

        land(song, outro.from, 0.7);
        drums(song, { from: outro.from, bars: outro.bars / 2 }, { beats: [{ kick: "X.........x....." }] });

        for (let i = 0; i < outro.bars - 2; i++) {
            chop(song, "break2", outro.from + i, { wild: 0.15 });
            song.line("percussion", outro.from + i, hands16, { velocity: 96 });
        }

        harmony(outro.from, outro.bars);
        song.lane("strings", "lowpass", [
            [intro.from, 700],
            [build.from, 6000],
            [drop.from, 9000],
            [outro.from, 9000],
            [outro.from + outro.bars, 500],
        ]);
        return {
            buses: [drumBus({ squeeze: 0.35, shave: 3 }), bassBus({ lufs: -18 }), musicBus({ duck: 0.4 })],
            room: {
                model: "hall",
                size: 0.9,
                decay: 3.2,
                damp: 0.45,
                shimmer: 0.08,
                predelay: 28,
                highpass: 260,
                lowpass: 9000,
                level: -3,
            },
            lufs: -10,
        };
    },
};
