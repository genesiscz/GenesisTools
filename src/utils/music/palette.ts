import type { PartSetup } from "./compose";
import type { BreakSource, Bus, Device, DrumSource, Effects, Lane, SampleSource, SingerSource, Source } from "./types";

/**
 * Sounds that are already mixed. Each one states its level with `trim`, so that a track can swap one for another, or
 * change a patch, and keep its balance. The levels were set against released drum and bass with `tools music analyze`.
 */

export const synth = (patch: string): Source => ({ kind: "synth", patch });
export const file = (name: string, mode: SampleSource["mode"] = "hit"): Source => ({
    kind: "sample",
    file: name,
    mode,
    root: 60,
    slices: 16,
    speed: 1,
});
export const drum = (voice: string, options: Partial<Omit<DrumSource, "kind" | "voice">> = {}): Source => ({
    kind: "drum",
    voice,
    tune: 0,
    decay: 1,
    bright: 0,
    snap: 1,
    vary: 0.35,
    reverse: false,
    ...options,
});
export const breakbeat = (
    groove: BreakSource["groove"],
    options: Partial<Omit<BreakSource, "kind" | "groove">> = {}
): Source => ({
    kind: "break",
    groove,
    kit: "dusty",
    bpm: 138,
    room: 0.35,
    grit: 0.45,
    take: 1,
    ...options,
});
export const singer = (words: string[], options: Partial<Omit<SingerSource, "kind" | "words">> = {}): Source => ({
    kind: "singer",
    words,
    size: 1.1,
    breath: 0.22,
    vibrato: 0.4,
    glide: 0.05,
    layers: 2,
    spread: 0.6,
    ...options,
});

/** Room for the kick and the snare: the sound is down when the hit lands and back before the next step. */
export const pump = (depth: number, release = 130, by = ["kick", "snare"]): Effects["duck"] => ({
    by,
    depth,
    attack: 2,
    hold: 22,
    release,
});

/** An echo on the dotted eighth, from side to side. `step` is the length of a sixteenth in seconds. */
export const echo = (
    step: number,
    mix: number,
    feedback = 0.4,
    lowpass = 5200
): Extract<Device, { kind: "delay" }> => ({
    kind: "delay",
    time: step * 3,
    feedback,
    mix,
    pingPong: true,
    lowpass,
});

/** The drums as one instrument: squeezed in parallel, peaks shaved, a little more air. */
export const drumBus = (options: { squeeze?: number; shave?: number; lanes?: Lane[] } = {}): Bus => ({
    name: "drums",
    chain: [
        {
            kind: "compressor",
            threshold: -22,
            ratio: 6,
            attack: 9,
            release: 90,
            makeup: 7,
            mix: options.squeeze ?? 0.25,
        },
        {
            kind: "eq",
            bands: [
                { type: "peak", frequency: 4200, gain: 2.5, q: 0.6 },
                { type: "highshelf", frequency: 14000, gain: -3 },
            ],
        },
        { kind: "clip", over: options.shave ?? 2 },
    ],
    trim: { peak: 0 },
    ...(options.lanes ? { lanes: options.lanes } : {}),
});

/** Every bass but the sub. It gets out of the way of each hit, and nothing under 90 Hz of it is left. */
export const bassBus = (options: { lufs: number; ott?: number; duck?: number; release?: number }): Bus => ({
    name: "bass",
    chain: [
        { kind: "filter", type: "highpass", cutoff: 95 },
        { kind: "ott", depth: options.ott ?? 0.4, low: -1, high: 5 },
        { kind: "clip", over: 3 },
        { kind: "width", amount: 1.15, monoBelow: 200 },
    ],
    trim: { lufs: options.lufs },
    effects: { duck: pump(options.duck ?? 0.85, options.release ?? 105) },
});

/** Chords, leads and voices. They breathe with the drums, and leave the low end alone. */
export const musicBus = (options: { duck?: number; lanes?: Lane[] } = {}): Bus => ({
    name: "music",
    chain: [
        { kind: "filter", type: "highpass", cutoff: 170 },
        { kind: "eq", bands: [{ type: "peak", frequency: 420, gain: -2, q: 0.8 }] },
    ],
    effects: { duck: pump(options.duck ?? 0.65, 150) },
    ...(options.lanes ? { lanes: options.lanes } : {}),
});

export const PALETTE = {
    kick: { source: drum("kick.punch"), trim: { peak: -3 }, bus: "drums" },
    kickHard: { source: drum("kick.knock"), trim: { peak: -3 }, bus: "drums" },
    snare: {
        source: drum("snare.crack", { bright: 0.2 }),
        chain: [{ kind: "eq", bands: [{ type: "highshelf", frequency: 3500, gain: 3.5 }] }],
        trim: { peak: -1.5 },
        bus: "drums",
        effects: { reverb: 0.06 },
    },
    snareFat: {
        source: drum("snare.fat", { bright: 0.2 }),
        chain: [{ kind: "eq", bands: [{ type: "highshelf", frequency: 3500, gain: 3.5 }] }],
        trim: { peak: -1.5 },
        bus: "drums",
        effects: { reverb: 0.07 },
    },
    ghost: { source: drum("snare.ghost", { vary: 0.8 }), trim: { peak: -13 }, bus: "drums" },
    clap: { source: drum("clap"), trim: { peak: -11 }, bus: "drums", effects: { reverb: 0.1 } },
    hat: { source: drum("hat.closed", { vary: 0.8 }), pan: 72, trim: { peak: -8 }, bus: "drums" },
    hatTight: { source: drum("hat.tight", { vary: 0.9 }), pan: 50, trim: { peak: -10 }, bus: "drums" },
    openHat: { source: drum("hat.open", { decay: 0.7 }), pan: 58, trim: { peak: -10 }, bus: "drums" },
    shaker: { source: drum("shaker", { vary: 1 }), pan: 44, trim: { peak: -14 }, bus: "drums" },
    ride: { source: drum("ride", { decay: 0.7, vary: 0.6 }), pan: 78, trim: { peak: -14 }, bus: "drums" },
    crash: { source: drum("crash"), trim: { peak: -10 }, bus: "drums", effects: { reverb: 0.15 } },
    /** A cymbal that swells backwards into a new section. Its note ends where the section starts. */
    swell: { source: drum("crash", { reverse: true, bright: 0.3 }), trim: { peak: -15 }, effects: { reverb: 0.2 } },
    toms: { source: drum("tom.low", { root: 45 }), trim: { peak: -8 }, bus: "drums", effects: { reverb: 0.12 } },
    percussion: { source: drum("bongo", { root: 60, vary: 0.8 }), pan: 84, trim: { peak: -18 }, bus: "drums" },
    glitch: { source: drum("glitch", { vary: 1 }), trim: { peak: -18 }, bus: "drums", effects: { reverb: 0.15 } },
    zap: { source: drum("zap", { root: 60 }), trim: { peak: -14 }, effects: { highpass: 150, reverb: 0.2 } },
    /** A snare that climbs with its note, for the last bars before a drop. */
    roll: {
        source: drum("snare.crack", { root: 50, vary: 0.6 }),
        trim: { peak: -9 },
        effects: { highpass: 160, reverb: 0.18 },
    },
    sub: {
        source: synth("subWarm"),
        chain: [{ kind: "filter", type: "lowpass", cutoff: 190 }],
        trim: { peak: -15.5 },
        effects: { duck: { by: ["kick"], depth: 0.95, attack: 2, hold: 38, release: 85 } },
    },
    pad: {
        source: synth("pad"),
        chain: [{ kind: "chorus", rate: 0.4, depth: 4, mix: 0.4 }],
        trim: { lufs: -27 },
        bus: "music",
        effects: { reverb: 0.3, width: 1.25 },
    },
    strings: { source: synth("strings"), trim: { lufs: -25 }, bus: "music", effects: { reverb: 0.4, width: 1.2 } },
    keys: {
        source: synth("keys"),
        chain: [
            { kind: "tape", wow: 0.35, drive: 5 },
            { kind: "chorus", rate: 0.7, depth: 2.5, mix: 0.45 },
        ],
        trim: { lufs: -22 },
        bus: "music",
        effects: { reverb: 0.3 },
    },
    glass: { source: synth("glass"), trim: { lufs: -25 }, bus: "music", effects: { reverb: 0.45, width: 1.2 } },
    sweep: {
        source: synth("sweep"),
        trim: { lufs: -21 },
        effects: { highpass: 280, width: 1.3, reverb: 0.25 },
    },
    siren: { source: synth("siren"), trim: { lufs: -25 }, effects: { highpass: 250, reverb: 0.3 } },
    impact: { source: synth("impact"), trim: { peak: -8 }, effects: { reverb: 0.4 } },
} satisfies Record<string, PartSetup>;

/**
 * The dip of a voice under the snare. A voice plays past the music bus: the deep duck there would push a syllable down
 * at every hit, and the words would go.
 */
export const VOICE_DIP = pump(0.2, 90, ["snare"]);

/** What a voice goes through on a real desk: cleaned, squeezed, lit, doubled, and an echo that answers. */
export const vocalChain = (step: number, wet = 0.25): Device[] => [
    { kind: "filter", type: "highpass", cutoff: 170 },
    { kind: "compressor", threshold: -20, ratio: 4, attack: 4, release: 90, makeup: 4 },
    {
        kind: "eq",
        bands: [
            { type: "peak", frequency: 480, gain: -3, q: 0.9 },
            { type: "peak", frequency: 3200, gain: 4, q: 0.8 },
            { type: "highshelf", frequency: 8000, gain: 5 },
        ],
    },
    { kind: "clip", over: 5 },
    { kind: "chorus", rate: 0.5, depth: 2, mix: 0.3 },
    { ...echo(step, wet, 0.42), duck: 0.9 },
];

/** A voice that a machine has: no slide, no shake, a metal pipe around it. `pipe` is the pitch of the pipe in Hz. */
export const robotChain = (step: number, pipe: number): Device[] => [
    { kind: "filter", type: "highpass", cutoff: 190 },
    { kind: "ring", frequency: 38, mix: 0.35 },
    { kind: "comb", frequency: pipe, feedback: 0.72, damp: 0.25, mix: 0.45 },
    { kind: "drive", amount: 12, shape: "tube", mix: 0.7 },
    { kind: "ott", depth: 0.5, high: 3 },
    {
        kind: "eq",
        bands: [
            { type: "peak", frequency: 420, gain: -4, q: 0.8 },
            { type: "peak", frequency: 2800, gain: 4, q: 0.8 },
        ],
    },
    { kind: "clip", over: 4 },
    { ...echo(step, 0.2, 0.35), duck: 0.9 },
];
