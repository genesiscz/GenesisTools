import { cosineDistance } from "@genesiscz/utils/math";
import type { AnonymousTurn } from "./turns";

const rate = 16000;
const maxGroups = 32;
const maxWindows = 4;
export const minimumSimilarity = 0.65;
export const competingSimilarity = 0.6;

interface GroupingRequest {
    samples: Float32Array;
    turns: readonly AnonymousTurn[];
    embed: (samples: Float32Array) => readonly number[] | undefined;
}

interface Span {
    fromSample: number;
    toSample: number;
}

interface Voice {
    group: string;
    exclusive: Span[];
    overlaps: Set<string>;
}

export function exclusiveSpeech({ samples, turns }: GroupingRequest): Voice[] {
    if (turns.length > 10000 || samples.length > 300 * rate || !samples.every((v) => Math.abs(v) <= 1)) {
        throw new Error("Invalid or oversized grouping input");
    }

    const voices = new Map<string, Voice>();
    const events = turns.flatMap(({ group, fromSample, toSample }) => {
        if (
            !/^(?:0|[1-9]\d{0,3}|10000)$/.test(group) ||
            !Number.isSafeInteger(fromSample) ||
            !Number.isSafeInteger(toSample) ||
            fromSample < 0 ||
            fromSample >= toSample ||
            toSample > samples.length
        ) {
            throw new Error("Invalid anonymous turn");
        }

        if (!voices.has(group)) {
            voices.set(group, { group, exclusive: [], overlaps: new Set() });
        }

        return [
            { at: fromSample, group, delta: 1 },
            { at: toSample, group, delta: -1 },
        ];
    });

    if (voices.size > maxGroups) {
        throw new Error("Too many anonymous groups");
    }

    // Ends precede starts at the same sample. Counts keep duplicate turns from duplicating the audio.
    events.sort((a, b) => a.at - b.at || a.delta - b.delta);
    const active = new Map<string, number>();
    let previous = 0;
    for (const { at, group, delta } of events) {
        if (at > previous && active.size === 1) {
            const spans = voices.get(active.keys().next().value!)!.exclusive;
            const last = spans.at(-1);
            if (last?.toSample === previous) {
                last.toSample = at;
            } else {
                spans.push({ fromSample: previous, toSample: at });
            }
        }

        const count = (active.get(group) ?? 0) + delta;
        if (delta === 1 && count === 1) {
            for (const other of active.keys()) {
                voices.get(group)!.overlaps.add(other);
                voices.get(other)!.overlaps.add(group);
            }
        }

        if (count === 0) {
            active.delete(group);
        } else {
            active.set(group, count);
        }

        previous = at;
    }

    return [...voices.values()].sort((a, b) => Number(a.group) - Number(b.group));
}

export function observations(spans: Span[], { samples, embed }: GroupingRequest) {
    const windows: Span[] = [];
    for (const { fromSample, toSample } of spans) {
        const length = toSample - fromSample;
        if (length < rate) {
            continue;
        }

        // Two independent windows as soon as two seconds are available, each at most two seconds.
        const count = length < 2 * rate ? 1 : Math.max(2, Math.ceil(length / (2 * rate)));
        for (let i = 0; i < count; i++) {
            windows.push({
                fromSample: fromSample + Math.floor((length * i) / count),
                toSample: fromSample + Math.floor((length * (i + 1)) / count),
            });
        }
    }

    const limit = Math.min(maxWindows, windows.length);
    if (limit < 2) {
        return { vectors: [], reason: "short" as const };
    }

    const vectors: Float32Array[] = [];
    for (let i = 0; i < limit; i++) {
        const window = windows[Math.round((i * (windows.length - 1)) / (limit - 1))];
        const audio = samples.slice(window.fromSample, window.toSample);
        const frame = rate / 10;
        let audible = 0;
        for (let start = 0; start + frame <= audio.length; start += frame) {
            const energy = audio.subarray(start, start + frame).reduce((sum, v) => sum + v * v, 0);
            if (energy > frame * Math.fround(0.002) ** 2) {
                audible++;
            }
        }

        if (2 * audible < Math.floor(audio.length / frame)) {
            return { vectors: [], reason: "quiet" as const };
        }

        const raw = embed(audio);
        if (!raw || raw.length < 2 || raw.length > 1024) {
            return { vectors: [], reason: "unavailable" as const };
        }

        const vector = Float32Array.from(raw);
        if (
            !vector.every(Number.isFinite) ||
            !vector.some((v) => v !== 0) ||
            vectors.some((v) => v.length !== vector.length)
        ) {
            return { vectors: [], reason: "invalid" as const };
        }

        if (vectors.some((v) => 1 - cosineDistance(v, vector) < minimumSimilarity)) {
            return { vectors: [], reason: "inconsistent" as const };
        }

        vectors.push(vector);
    }

    return { vectors, reason: "usable" as const };
}

/** Fixed comparison on the native turns. Only reciprocal, unambiguous pairs can change labels. */
export class ConstrainedGrouping {
    regroup(input: GroupingRequest): readonly AnonymousTurn[] {
        const voices = exclusiveSpeech(input);
        const profiles = voices.length < 2 ? [] : voices.map((voice) => observations(voice.exclusive, input).vectors);
        const partners = voices.map(() => new Map<number, number>());
        for (const [i, left] of profiles.entries()) {
            for (let j = i + 1; j < profiles.length; j++) {
                const right = profiles[j];
                if (
                    !left.length ||
                    !right.length ||
                    left[0].length !== right[0].length ||
                    voices[i].overlaps.has(voices[j].group)
                ) {
                    continue;
                }

                // Every sampled pair has to agree. A close alternative vetoes even a perfect match.
                let weakest = 1;
                for (const a of left) {
                    for (const b of right) {
                        weakest = Math.min(weakest, 1 - cosineDistance(a, b));
                    }
                }

                if (weakest >= competingSimilarity) {
                    partners[i].set(j, weakest);
                    partners[j].set(i, weakest);
                }
            }
        }

        const labels = new Map<string, string>();
        for (const [i, candidates] of partners.entries()) {
            for (const [j, similarity] of candidates) {
                if (i < j && candidates.size === 1 && partners[j].size === 1 && similarity >= minimumSimilarity) {
                    labels.set(voices[j].group, voices[i].group);
                }
            }
        }

        return input.turns.map(({ fromSample, toSample, group }) => ({
            fromSample,
            toSample,
            group: labels.get(group) ?? group,
        }));
    }
}
