// "Orbit": an original drum and bass track in F minor at 174 BPM. The notes first, then the sounds and the mix.
// Every sound is made by a program: the drums, the break that is chopped, and the singer.
import { grid, type PartSetup } from "../compose";
import {
    bassBus,
    breakbeat,
    drumBus,
    echo,
    musicBus,
    PALETTE,
    pump,
    singer,
    synth,
    VOICE_DIP,
    vocalChain,
} from "../palette";
import { type Score, scoreSchema } from "../types";

const BPM = 174;
const INTRO = 0;
const BUILD = 8;
const DROP1 = 16;
const BREAK = 32;
const BUILD2 = 36;
const DROP2 = 40;
const OUTRO = 56;
const END = 62;

const names = [
    "kick",
    "snare",
    "ghost",
    "hat",
    "openHat",
    "break",
    "cymbal",
    "swell",
    "ride",
    "roll",
    "sub",
    "reese",
    "pad",
    "stab",
    "piano",
    "voice",
    "arp",
    "sweep",
    "siren",
    "down",
    "impact",
] as const;
type PartName = (typeof names)[number];
const track = grid(BPM, names);
const { step: STEP, put, at: t } = track;

interface Chord {
    root: number;
    tones: number[];
}
const CHORDS: Chord[] = [
    { root: 29, tones: [53, 56, 60, 67] },
    { root: 37, tones: [49, 53, 56, 60] },
    { root: 32, tones: [56, 60, 63, 70] },
    { root: 39, tones: [51, 58, 63, 65] },
];
const chordAt = (bar: number) => CHORDS[Math.floor(bar / 2) % 4];

// The tune, eight bars: [bar, step, length in steps, pitch].
const TUNE: [number, number, number, number][] = [
    [0, 0, 6, 72],
    [0, 6, 4, 75],
    [0, 10, 14, 77],
    [1, 8, 4, 75],
    [1, 12, 4, 72],
    [2, 0, 6, 77],
    [2, 6, 4, 75],
    [2, 10, 14, 72],
    [3, 8, 4, 68],
    [3, 12, 4, 70],
    [4, 0, 6, 72],
    [4, 6, 4, 75],
    [4, 10, 14, 80],
    [5, 8, 4, 79],
    [5, 12, 4, 75],
    [6, 0, 6, 77],
    [6, 6, 4, 75],
    [6, 10, 10, 70],
    [7, 4, 4, 67],
    [7, 8, 4, 70],
    [7, 12, 4, 72],
];

// "Take me down to the deep blue sea, where the bass is low, so you can feel me. So come now."
const WORDS = [
    "T EY K",
    "M IY",
    "D AW N",
    "T UW",
    "DH AH",
    "D IY P",
    "B L UW",
    "S IY",
    "W EH R",
    "DH AH",
    "B EY S",
    "IH Z",
    "L OW",
    "S OW",
    "Y UW",
    "K AE N",
    "F IY L",
    "M IY",
    "S OW",
    "K AH M",
    "N AW",
];

/** What the voice sings, a word for each note. Every pass of the tune starts the sentence again. */
const sung: { at: number; word: string }[] = [];

function tune(part: PartName, start: number, bars: number, velocity: number, shift = 0) {
    for (const [index, [bar, step, steps, midi]] of TUNE.entries()) {
        if (bar < bars) {
            put(part, start + bar, step, steps + 0.4, midi + shift, velocity + (step === 0 ? 8 : 0));

            if (part === "voice") {
                sung.push({ at: (start + bar) * 16 + step, word: WORDS[index] });
            }
        }
    }
}

function chords(part: PartName, bar: number, velocity: number, steps = 32) {
    if (bar % 2 === 0) {
        for (const midi of chordAt(bar).tones) {
            put(part, bar, 0, steps, midi, velocity);
        }
    }
}

// The break is four bars, cut in 64 sixteenth slices. Bars one and two are the plain pattern, bar three moves its
// second snare, bar four turns the loop around. A chop plays slices in a new order.
const bar16 = (first: number) => Array.from({ length: 16 }, (_, step) => first + step);
const SLICES = {
    first: bar16(0),
    second: bar16(16),
    turn: bar16(32),
    last: bar16(48),
    chop: [0, 1, 2, 3, 4, 5, 2, 3, 4, 5, 10, 11, 12, 13, 12, 12],
    stutter: [0, 1, 0, 1, 4, 5, 7, 9, 10, 10, 4, 5, 12, 13, 46, 47],
} satisfies Record<string, number[]>;

function chopped(bar: number, cut: keyof typeof SLICES, velocity = 112) {
    SLICES[cut].forEach((slice, step) => {
        put("break", bar, step, 1, 36 + slice, velocity);
    });
}

/** The first half of the last break bar, then its snare again and again, faster at the end. */
function breakFill(bar: number) {
    SLICES.last.slice(0, 8).forEach((slice, step) => {
        put("break", bar, step, 1, 36 + slice, 112);
    });

    for (const [step, steps] of [
        [8, 2],
        [10, 2],
        [12, 1],
        [13, 1],
        [14, 0.5],
        [14.5, 0.5],
        [15, 0.5],
        [15.5, 0.5],
    ]) {
        put("break", bar, step, steps, 36 + 4, 92 + step * 2);
    }
}

function drums(bar: number, options: { fill?: boolean; chop?: boolean } = {}) {
    const turn = bar % 4 === 3;
    put("kick", bar, 0, 3, 36, 122);

    if (turn) {
        put("kick", bar, 6, 2, 36, 96);
    }

    if (!options.fill) {
        put("kick", bar, 10, 3, 36, 114);
        put("snare", bar, 4, 3, 38, 124);
        put("snare", bar, 12, 3, 38, 124);

        for (const [step, velocity] of bar % 2 === 0
            ? [
                  [7, 44],
                  [15, 52],
              ]
            : [
                  [9, 40],
                  [14, 46],
              ]) {
            put("ghost", bar, step, 1, 38, velocity);
        }
    } else {
        put("snare", bar, 4, 3, 38, 124);
        [8, 10, 12, 13, 14, 15].forEach((step, i) => {
            put("snare", bar, step, 1, 38, 80 + i * 8);
        });
    }

    for (let step = 0; step < 16; step++) {
        if (turn && step === 14) {
            put("openHat", bar, 14, 2, 46, 96);
        } else {
            put("hat", bar, step, 1, 42, step % 4 === 2 ? 112 : step % 2 === 0 ? 74 : 46);
        }
    }

    if (options.fill) {
        breakFill(bar);
    } else if (turn) {
        chopped(bar, options.chop ? "stutter" : bar % 16 === 11 ? "last" : "turn");
    } else if (options.chop && bar % 2 === 1) {
        chopped(bar, "chop");
    } else {
        chopped(bar, bar % 2 === 0 ? "first" : "second");
    }
}

function bass(bar: number) {
    const { root } = chordAt(bar);
    const first = bar % 2 === 0;
    const line: [number, number, number][] = first
        ? [
              [0, 3, 0],
              [3, 3, 0],
              [6, 4, 0],
              [10, 4, 0],
              [14, 2, 0],
          ]
        : [
              [0, 6, 0],
              [6, 4, 0],
              [10, 2, 0],
              [12, 2, 12],
              [14, 2, 7],
          ];

    for (const [step, steps, shift] of line) {
        put("sub", bar, step, steps - 0.3, root + shift, 112);
    }

    const growl: [number, number, number, number][] = first
        ? [
              [0, 10.3, 12, 78],
              [10, 6.3, 12, 114],
          ]
        : [
              [0, 6.3, 12, 84],
              [6, 4.3, 12, 106],
              [10, 2.3, 24, 122],
              [12, 2.3, 19, 112],
              [14, 1.8, 12, 100],
          ];

    for (const [step, steps, shift, velocity] of growl) {
        put("reese", bar, step, steps, root + shift, velocity);
    }
}

function stabs(bar: number) {
    const { tones } = chordAt(bar);
    const hits = bar % 2 === 0 ? [0, 3, 6] : [0, 3, 6, 11, 14];

    for (const step of hits) {
        for (const midi of [...tones, tones[0] + 24]) {
            put("stab", bar, step, 2, midi, step === 0 ? 112 : 96);
        }
    }
}

function arp(bar: number) {
    const { tones } = chordAt(bar);
    const order = [0, 1, 2, 3, 2, 1, 2, 3];

    for (let step = 0; step < 16; step++) {
        put("arp", bar, step, 1, tones[order[step % 8]] + 12, step % 4 === 0 ? 96 : 68);
    }
}

function build(start: number, bars: number) {
    const total = bars * 16 - 4;
    const rates = [4, 4, 2, 2, 1, 1, 0.5];
    let step = 0;

    while (step < total) {
        const progress = step / total;
        const gap = rates[Math.min(rates.length - 1, Math.floor(progress * rates.length))];
        put("roll", start, step, gap, 50 + Math.round(progress * 14), 46 + progress * 78);
        step += gap;
    }

    put("sweep", start, 0, bars * 16 - 2, 60, 110);
    put("siren", start, 0, bars * 16 - 2, 41, 90);
}

// Intro: pad, piano and the tune.
for (let bar = INTRO; bar < BUILD; bar++) {
    chords("pad", bar, 86);
    chords("piano", bar, 62, 28);

    if (bar >= 4) {
        for (let step = 0; step < 16; step += 2) {
            put("hat", bar, step, 1, 42, step % 4 === 2 ? 84 : 50);
        }
    }
}
tune("voice", 4, 4, 84, -12);

// Build: four on the floor, the roll, the risers.
for (let bar = BUILD; bar < DROP1; bar++) {
    chords("pad", bar, 92);
    chords("piano", bar, 70, 28);

    if (bar < DROP1 - 1) {
        for (const step of [0, 4, 8, 12]) {
            put("kick", bar, step, 3, 36, 104);
        }
    }

    for (let step = 0; step < 16; step += 2) {
        put("hat", bar, step, 1, 42, step % 4 === 2 ? 96 : 56);
    }

    // The break comes in thin under the build; its high-pass lane opens at the drop.
    if (bar >= BUILD + 4 && bar < DROP1 - 1) {
        chopped(bar, bar % 2 === 0 ? "first" : "second", 96);
    }
}
tune("voice", BUILD, 8, 92, -12);
build(BUILD + 2, 6);

function drop(start: number, second: boolean) {
    for (let bar = start; bar < start + 16; bar++) {
        const last = bar === start + 15;
        drums(bar, { fill: bar === start + 7 || last, chop: second && bar >= start + 8 });
        bass(bar);
        chords("pad", bar, 88);
        stabs(bar);

        if (second) {
            arp(bar);
            for (let step = 0; step < 16; step += bar >= start + 8 ? 2 : 4) {
                put("ride", bar, step, 2, 51, 74);
            }
        }
    }

    for (const bar of [start, start + 8]) {
        put("cymbal", bar, 0, 16, 49, 112);
        put("impact", bar, 0, 24, 36, bar === start ? 120 : 84);
    }

    put("down", start, 0, 28, 60, 110);
    tune("voice", start + (second ? 0 : 8), 8, 100, -12);

    if (second) {
        tune("voice", start + 8, 8, 104, -12);
        tune("arp", start + 8, 8, 84, 12);
    }
}

drop(DROP1, false);

// Breakdown: no drums, piano and the tune, then a short build.
for (let bar = BREAK; bar < DROP2; bar++) {
    chords("pad", bar, 90);
    chords("piano", bar, 84, 28);
    put("sub", bar, 0, 15.5, chordAt(bar).root, 46);
}
tune("voice", BREAK, 8, 88, -12);
put("impact", BREAK, 0, 24, 36, 96);
put("cymbal", BREAK, 0, 16, 49, 90);

for (const bar of [BUILD, DROP1, BREAK, DROP2, OUTRO]) {
    put("swell", bar - 1, 0, 16, 60, 110);
}

build(BUILD2, 4);

drop(DROP2, true);

// Outro: the tune once more, then the last chord.
for (let bar = OUTRO; bar < END - 2; bar++) {
    chords("pad", bar, 84);
    chords("piano", bar, 72, 28);

    for (let step = 0; step < 16; step += 2) {
        put("hat", bar, step, 1, 42, step % 4 === 2 ? 78 : 46);
    }

    chopped(bar, bar % 2 === 0 ? "first" : "second", 100);
}
tune("voice", OUTRO, 4, 86, -12);
put("impact", OUTRO, 0, 24, 36, 104);
put("cymbal", OUTRO, 0, 16, 49, 100);

for (const midi of CHORDS[0].tones) {
    put("pad", END - 2, 0, 30, midi, 80);
    put("piano", END - 2, 0, 30, midi, 76);
}
put("sub", END - 2, 0, 24, 29, 56);
put("impact", END - 2, 0, 24, 36, 90);

/** Hz of the high-pass on the break: thin in a build and in the outro, open in a drop, where the kick holds the low end. */
const BREAK_OPEN = 190;
/** A value that rises through each build and falls back for the next one. */
function rises(from: number, to: number): [number, number][] {
    return [
        [t(BUILD + 2), from],
        [t(DROP1) - STEP * 4, to],
        [t(DROP1), from],
        [t(BUILD2), from],
        [t(DROP2) - STEP * 4, to],
    ];
}

function falls(from: number, to: number): [number, number][] {
    return [DROP1, DROP2].flatMap((bar): [number, number][] => [
        [t(bar), from],
        [t(bar) + STEP * 28, to],
    ]);
}

const setup: Record<PartName, PartSetup> = {
    kick: PALETTE.kick,
    snare: PALETTE.snare,
    ghost: PALETTE.ghost,
    hat: PALETTE.hat,
    openHat: PALETTE.openHat,
    break: {
        source: breakbeat("rush", { room: 0.4 }),
        chain: [
            { kind: "transient", attack: 3, sustain: -3 },
            { kind: "eq", bands: [{ type: "highshelf", frequency: 6000, gain: 6 }] },
        ],
        trim: { lufs: -17.5 },
        bus: "drums",
        lanes: [
            {
                target: "highpass",
                points: [
                    [0, 2600],
                    [t(DROP1) - STEP * 2, 700],
                    [t(DROP1), BREAK_OPEN],
                    [t(BREAK), BREAK_OPEN],
                    [t(BUILD2), 2600],
                    [t(DROP2) - STEP * 2, 700],
                    [t(DROP2), BREAK_OPEN],
                    [t(OUTRO), BREAK_OPEN],
                    [t(END - 2), 2200],
                ],
            },
        ],
    },
    cymbal: PALETTE.crash,
    swell: PALETTE.swell,
    ride: PALETTE.ride,
    roll: PALETTE.roll,
    sub: PALETTE.sub,
    reese: {
        source: synth("roller"),
        chain: [
            { kind: "phaser", rate: 0.19, depth: 1.6, centre: 900, feedback: 0.45, mix: 0.4 },
            { kind: "drive", amount: 8, shape: "tube", mix: 0.7 },
        ],
        trim: { lufs: -18 },
        bus: "bass",
    },
    pad: {
        ...PALETTE.pad,
        lanes: [
            {
                target: "lowpass",
                points: [
                    [0, 600],
                    [t(BUILD), 1600],
                    [t(DROP1) - 0.01, 7000],
                    [t(DROP1), 12000],
                    [t(OUTRO), 12000],
                    [t(END), 700],
                ],
            },
        ],
    },
    stab: {
        source: synth("stab"),
        chain: [
            { kind: "drive", amount: 6, shape: "tube", mix: 0.5 },
            { kind: "eq", bands: [{ type: "highshelf", frequency: 5000, gain: 4 }] },
            echo(STEP, 0.2, 0.36),
        ],
        trim: { lufs: -23 },
        bus: "music",
        effects: { width: 1.3, duck: pump(0.5), reverb: 0.2 },
    },
    piano: PALETTE.keys,
    voice: {
        source: singer(
            [...sung].sort((a, b) => a.at - b.at).map(({ word }) => word),
            { size: 1, layers: 3 }
        ),
        chain: vocalChain(STEP),
        trim: { lufs: -18.5 },
        effects: { duck: VOICE_DIP, reverb: 0.25 },
    },
    arp: {
        source: synth("pluck"),
        pan: 84,
        chain: [{ kind: "drive", amount: 4 }, echo(STEP, 0.35, 0.45)],
        trim: { lufs: -25 },
        bus: "music",
        effects: { reverb: 0.3 },
    },
    sweep: {
        ...PALETTE.sweep,
        lanes: [
            { target: "cutoff", points: rises(0, 5.5) },
            { target: "level", points: rises(-26, 0) },
        ],
    },
    siren: {
        ...PALETTE.siren,
        lanes: [
            { target: "pitch", points: rises(0, 24) },
            { target: "level", points: rises(-24, 0) },
        ],
    },
    down: {
        ...PALETTE.sweep,
        lanes: [
            { target: "cutoff", points: falls(5.5, 0) },
            { target: "level", points: falls(0, -30) },
        ],
    },
    impact: PALETTE.impact,
};

/** An original drum and bass track: programmed drums, a chopped break, two basses, a singer, and a limited master. */
export function orbitScore(): Score {
    return scoreSchema.parse({
        key: "Orbit",
        title: "Orbit",
        bpm: BPM,
        seconds: t(END) + 4,
        end: t(END) + 2,
        parts: track.parts(setup),
        buses: [drumBus(), bassBus({ lufs: -16.5 }), musicBus()],
        room: {
            model: "hall",
            size: 0.8,
            decay: 2.2,
            damp: 0.35,
            predelay: 18,
            highpass: 280,
            lowpass: 11000,
            level: -3,
        },
        master: { lufs: -9.5, peak: -1, limiter: true, clip: 2.5 },
    });
}
