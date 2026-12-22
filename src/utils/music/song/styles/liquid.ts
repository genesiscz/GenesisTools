import { bassBus, breakbeat, drumBus, echo, musicBus, singer, synth, VOICE_DIP, vocalChain } from "../../palette";
import { leadVoices } from "../../theory";
import {
    chop,
    chord,
    drums,
    GHOSTS,
    HATS,
    Harmony,
    type Lyric,
    land,
    lift,
    motif,
    nearest,
    playMotif,
    singLine,
    subNote,
    TWO_STEP,
} from "../parts";
import type { Style } from "../style";

/** Scale degrees of the chords, two bars each. */
const PROGRESSIONS = [
    [0, 5, 2, 6],
    [5, 6, 0, 2],
    [3, 6, 2, 5],
    [0, 3, 5, 4],
    [5, 3, 0, 4],
];
const COMPING: [number, number][][] = [
    [
        [0, 6],
        [10, 4],
        [19, 5],
        [26, 5],
    ],
    [
        [0, 10],
        [14, 6],
        [22, 8],
    ],
    [
        [0, 3],
        [6, 8],
        [16, 3],
        [22, 9],
    ],
];
/** [step, length, tone]: r is the root, f the fifth under it, o the octave, a the step that leads to the next root. */
const BASS_LINES: [number, number, "r" | "f" | "o" | "a"][][] = [
    [
        [0, 9, "r"],
        [10, 6, "r"],
        [18, 5, "f"],
        [23, 3, "o"],
        [26, 6, "a"],
    ],
    [
        [0, 6, "r"],
        [6, 3, "o"],
        [10, 7, "r"],
        [19, 5, "r"],
        [26, 3, "f"],
        [29, 3, "a"],
    ],
    [
        [0, 14, "r"],
        [14, 4, "f"],
        [18, 8, "r"],
        [26, 6, "a"],
    ],
];
const TUNES: [number, number][][] = [
    [
        [0, 3],
        [3, 3],
        [6, 6],
        [14, 2],
        [16, 3],
        [19, 9],
    ],
    [
        [2, 2],
        [4, 4],
        [8, 6],
        [18, 2],
        [20, 4],
        [24, 7],
    ],
    [
        [0, 6],
        [6, 2],
        [8, 8],
        [22, 2],
        [24, 8],
    ],
];
const LYRICS: Lyric[] = [
    {
        text: "Hold on to me",
        line: [
            ["HH OW L D", 0, 6, 4],
            ["AA N", 6, 4, 2],
            ["T UW", 10, 2, 1],
            ["M IY", 12, 14, 2],
        ],
    },
    {
        text: "Falling into the light",
        line: [
            ["F AO L", 0, 4, 4],
            ["IH NG", 4, 3, 2],
            ["IH N", 8, 2, 1],
            ["T UW", 10, 2, 2],
            ["DH AH", 12, 2, 1],
            ["L AY T", 14, 13, 0],
        ],
    },
    {
        text: "When the night is over",
        line: [
            ["W EH N", 0, 2, 0],
            ["DH AH", 2, 2, 1],
            ["N AY T", 4, 6, 4],
            ["IH Z", 10, 2, 2],
            ["OW", 12, 4, 3],
            ["V ER", 16, 12, 2],
        ],
    },
    {
        text: "Stay until the morning",
        line: [
            ["S T EY", 0, 6, 4],
            ["AH N", 6, 2, 2],
            ["T IH L", 8, 4, 2],
            ["DH AH", 12, 2, 1],
            ["M AO R", 14, 6, 2],
            ["N IH NG", 20, 10, 0],
        ],
    },
];

export const liquid: Style = {
    about: "warm chords, a rolling bass and a voice over a two-step",
    bpm: 174,
    scale: "minor",
    keys: ["F", "F#", "G", "A"],
    titles: ["Low Tide", "Slow Orbit", "Glasshouse", "Harbour Lights", "Second Sun", "Paper Moon"],
    compose(song, plan) {
        const { key } = song;
        const roots = song.pick(PROGRESSIONS);
        const comping = song.pick(COMPING);
        const bassLines = [song.pick(BASS_LINES), song.pick(BASS_LINES)];
        const tune = motif(song, TUNES);
        const answer = motif(song, TUNES);
        const hands = leadVoices(
            // The bass has the root, so the hands play the third, the fifth, the seventh and the ninth.
            roots.map((degree) => key.chord(degree, 5, 2).slice(1)),
            53,
            74
        );
        const place = (bar: number) => Math.floor((bar % 8) / 2);
        const chordAt = (bar: number) => hands[place(bar)];
        const ghosts = [song.pick(GHOSTS), song.pick(GHOSTS)];
        const hats = [song.pick(HATS), song.pick(HATS)];
        const kick = song.pick(TWO_STEP.slice(0, 2));
        const turn = song.pick(TWO_STEP.slice(2));
        song.swing = 0.08;

        song.use("kick", "snare", "ghost", "hat", "openHat", "shaker", "ride", "sub", "keys", "strings", "glass");
        song.voice("break", {
            source: breakbeat(song.pick(["shuffle", "dust", "rush"]), { kit: song.pick(["dusty", "bright"]) }),
            chain: [
                { kind: "transient", attack: 2, sustain: -3 },
                { kind: "eq", bands: [{ type: "highshelf", frequency: 6000, gain: 5 }] },
            ],
            trim: { lufs: -18 },
            bus: "drums",
        });
        song.voice("bass", {
            source: synth("roller"),
            chain: [{ kind: "phaser", rate: 0.16, depth: 1.4, centre: 800, feedback: 0.4, mix: 0.35 }],
            trim: { lufs: -18 },
            bus: "bass",
        });
        song.voice("voice", {
            source: singer(["AA"], { size: 1, layers: 3, breath: 0.26 }),
            chain: vocalChain(song.step, 0.28),
            trim: { lufs: -17.5 },
            effects: { duck: VOICE_DIP, reverb: 0.25 },
        });
        song.voice("arp", {
            source: synth("pluck"),
            pan: 88,
            chain: [echo(song.step, 0.4, 0.5)],
            trim: { lufs: -26 },
            bus: "music",
            effects: { reverb: 0.3 },
        });

        const chords = new Harmony(chordAt);
        const harmony = (from: number, bars: number, options: { strings?: boolean; keys?: number }) => {
            chords.begin(from);

            for (let i = 0; i < bars; i += 2) {
                const tones = chordAt(i);

                if (options.keys) {
                    chord(song, "keys", from + i, tones, {
                        rhythm: comping,
                        velocity: options.keys,
                        strum: 0.12,
                    });
                }

                if (options.strings) {
                    chord(song, "strings", from + i, [...tones, tones[0] + 12], { velocity: 88 });
                }
            }
        };
        const bass = (from: number, bars: number, lines: (typeof BASS_LINES)[number][], soft = false) => {
            for (let i = 0; i < bars; i += 2) {
                const root = subNote(key.note(roots[place(i)]));
                const next = subNote(key.note(roots[place(i + 2)]));
                const line = lines[Math.floor(i / 2) % lines.length];

                for (const [step, steps, tone] of soft ? line.slice(0, 1) : line) {
                    const lead = next > root ? next - 2 : next + 2;
                    const midi = { r: root, f: root - 5 < 28 ? root + 7 : root - 5, o: root + 12, a: lead }[tone];
                    song.put("sub", from + i, step, soft ? 30 : steps, tone === "o" ? root : midi, 112);

                    if (!soft) {
                        song.put("bass", from + i, step, steps, midi + 12, song.pick([84, 96, 118]));
                    }
                }
            }
        };
        const sing = (from: number, bars: number, every = 1) => {
            for (let i = 0; i < bars; i += 2) {
                if ((i / 2) % every === 0) {
                    singLine(song, "voice", from + i, {
                        lyric: LYRICS[(i / 2 / every) % LYRICS.length],
                        centre: 57,
                        chordAt: chords.under,
                    });
                }
            }
        };
        const bells = (from: number, bars: number) => {
            for (let i = 0; i < bars; i += 2) {
                playMotif(song, "glass", from + i, {
                    motif: i % 8 === 6 ? answer : tune,
                    centre: 77,
                    chordAt: chords.under,
                });
            }
        };
        const arp = (from: number, bars: number) => {
            for (let i = 0; i < bars; i++) {
                const tones = chordAt(i);
                [0, 2, 1, 3, 2, 0, 3, 1].forEach((tone, n) => {
                    song.put("arp", from + i, n * 2, 1.5, tones[tone % tones.length] + 12, 78 + (n % 3) * 10);
                });
            }
        };
        const beat = { kick, turn, ghosts, hats };

        // Intro: a room, then a drummer, then the promise of a voice.
        const { intro, build, drop, bridge, build2, drop2, outro } = plan;
        const half = intro.bars / 2;
        harmony(intro.from, intro.bars, { keys: 88, strings: true });

        for (let i = intro.bars / 4; i < intro.bars; i++) {
            song.line("shaker", intro.from + i, "x.o.x.o.x.o.x.oo", { velocity: 100 });
        }

        drums(
            song,
            { from: intro.from + half, bars: half },
            { beats: [{ kick, hats }], layer: { name: "break", wild: 0 } }
        );
        sing(intro.from + intro.bars - 4, 4);

        // Build.
        harmony(build.from, build.bars, { keys: 100, strings: true });
        sing(build.from, build.bars - 2, 2);
        lift(song, build);

        // First drop: bass and chords, then the bells, then the voice, then everything.
        const quarter = drop.bars / 4;
        drums(song, drop, {
            land: true,
            beats: [beat, { ...beat, openHat: "..x...x...x...x." }, { ...beat, ride: "x...x...x...x..." }],
            layer: { name: "break", wild: 0.08 },
        });
        bass(drop.from, drop.bars, bassLines);
        harmony(drop.from, drop.bars, { keys: 104, strings: true });
        bells(drop.from + quarter, quarter);
        sing(drop.from + quarter * 2, quarter * 2);
        bells(drop.from + quarter * 3, quarter);

        // Bridge: the drums leave, the voice stays.
        land(song, bridge.from, 0.7);
        harmony(bridge.from, bridge.bars, { keys: 84, strings: true });
        sing(bridge.from + 4, bridge.bars - 8, 2);
        bells(bridge.from + bridge.bars / 2, bridge.bars / 2);
        bass(bridge.from, bridge.bars - 4, bassLines, true);

        for (let i = bridge.bars / 2; i < bridge.bars; i++) {
            chop(song, "break", bridge.from + i, { wild: 0.1, velocity: 84 });
        }

        harmony(build2.from, build2.bars, { keys: 104, strings: true });
        lift(song, build2);

        // Second drop: the break takes over, the bass line turns, the arpeggio runs.
        drums(song, drop2, {
            land: true,
            beats: [
                { ...beat, ride: "x.x.x.x.x.x.x.x." },
                { ...beat, openHat: "..x...x...x...x." },
            ],
            layer: { name: "break", wild: 0.3 },
        });
        bass(drop2.from, drop2.bars, [bassLines[1], bassLines[0]]);
        harmony(drop2.from, drop2.bars, { keys: 106, strings: true });
        arp(drop2.from, drop2.bars);
        sing(drop2.from, drop2.bars / 4, 2);
        bells(drop2.from + drop2.bars / 4, drop2.bars / 4);
        sing(drop2.from + drop2.bars / 2, drop2.bars / 2);

        // Outro: beats for the next record.
        land(song, outro.from, 0.7);
        drums(
            song,
            { from: outro.from, bars: outro.bars - 4 },
            { beats: [{ kick, hats }], layer: { name: "break", wild: 0.05 } }
        );
        harmony(outro.from, outro.bars, { keys: 84, strings: true });
        const lastBar = outro.from + outro.bars - 1;
        song.put("glass", lastBar, 0, 16, nearest(key.near(77, 0), chords.under(lastBar)), 90);

        for (const name of ["keys", "strings"]) {
            song.lane(name, "lowpass", [
                [intro.from, 500],
                [intro.from + half, 2200],
                [build.from, 3000],
                [drop.from - 0.02, 14000],
                [bridge.from, 14000],
                [bridge.from + 0.02, 2600],
                [drop2.from - 0.02, 14000],
                [outro.from, 14000],
                [outro.from + outro.bars, 500],
            ]);
        }

        song.lane("break", "highpass", [
            [intro.from, 1200],
            [build.from, 500],
            [drop.from, 190],
            [bridge.from, 190],
            [bridge.from + 0.01, 900],
            [drop2.from - 0.01, 900],
            [drop2.from, 170],
            [outro.from, 170],
            [outro.from + outro.bars, 1500],
        ]);
        return {
            buses: [drumBus(), bassBus({ lufs: -17.5, ott: 0.3, duck: 0.75 }), musicBus({ duck: 0.55 })],
            room: {
                model: "hall",
                size: 0.85,
                decay: 2.8,
                damp: 0.35,
                shimmer: 0.12,
                predelay: 24,
                highpass: 260,
                lowpass: 11000,
                level: -3,
            },
            lufs: -10,
        };
    },
};
