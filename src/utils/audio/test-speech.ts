/** A sound for tests that is as uneven as a voice: nobody speaks in it, and the same seed gives the same one. */

export function chance(seed: number): () => number {
    let state = seed;
    return () => {
        state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
        return state / 2_147_483_648;
    };
}

/** Syllables of three gliding tones each, as a voice has them. */
export function testSpeech(seed: number, seconds: number, rate: number): Float32Array {
    const next = chance(seed);
    const samples = new Float32Array(Math.round(seconds * rate));

    for (let from = 0; from < samples.length; from += Math.round((0.09 + next() * 0.12) * rate)) {
        const length = Math.round((0.08 + next() * 0.1) * rate);
        const tones = [250 + next() * 500, 900 + next() * 1200, 2200 + next() * 1200].map((hz) => ({
            hz,
            glide: (next() - 0.5) * 900,
        }));

        for (let n = 0; n < length && from + n < samples.length; n++) {
            const at = n / rate;
            const sound = tones.reduce((sum, { hz, glide }) => sum + Math.sin(2 * Math.PI * (hz + glide * at) * at), 0);
            samples[from + n] = (samples[from + n] ?? 0) + (sound * Math.sin((Math.PI * n) / length)) / 6;
        }
    }

    return samples;
}
