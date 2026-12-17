import type { AnonymousTurn } from "../../../src/meetings/lib/engine/diarization/turns";
import {
    containsSamples,
    type PhysicalAddress,
    validPhysicalSpan,
} from "../../../src/meetings/lib/engine/signal/VerifiedPcm";
import { scoreExcerpts } from "./turn-reference";

type Score = ReturnType<typeof scoreExcerpts>;
type Answer = readonly (string | null)[] | "handoff" | "overlap";
type PageRecord = Omit<Score, "mixedLost"> & { key: string; code: string; answer: Answer };

interface ListeningPage {
    key: string;
    code: string;
    ranges: readonly (readonly [number, number])[];
    overlap?: boolean;
    observations: readonly { adapter: string; rows: Score["rows"] }[];
}

interface ListeningRun {
    key: string;
    adapter: string;
    address: Pick<PhysicalAddress, "sampleRate" | "fromSample" | "toSample" | "pcmDigest">;
    result: { kind: "ok"; turns: readonly AnonymousTurn[]; pcmDigest: string; runtime?: { backend: string } };
    repeat: { kind: "stable" };
}

export interface ListeningInput {
    listening: readonly ListeningPage[];
    runs: readonly ListeningRun[];
    answers: Readonly<Record<string, Answer>>;
}

function validateAnswer({ code, overlap, ranges }: ListeningPage, answer: Answer | undefined) {
    if (
        !Array.isArray(ranges) ||
        !ranges.length ||
        (overlap !== undefined && typeof overlap !== "boolean") ||
        (overlap && ranges.length !== 1)
    ) {
        throw new Error(`Invalid listening page ${code}`);
    }

    if (answer === undefined) {
        return;
    }

    if (overlap) {
        if (answer !== "handoff" && answer !== "overlap") {
            throw new Error(`Expected an interaction for ${code}`);
        }
    } else if (
        !Array.isArray(answer) ||
        answer.length !== ranges.length ||
        Array.from(answer).some((label) => label !== null && (typeof label !== "string" || !label.trim()))
    ) {
        throw new Error(`Expected one voice label or skip per excerpt for ${code}`);
    }
}

/** Recheck every frozen row, including skipped clips. Only labels on the same page can form a pair. */
export function scoreListening({ listening, runs, answers }: ListeningInput) {
    const adapters = new Set(listening[0]?.observations.map((observation) => observation.adapter));
    if (!adapters.size || [...adapters].some((adapter) => !adapter.trim())) {
        throw new Error("Missing listening adapters");
    }

    const codes = new Set<string>();
    const results = [...adapters].map((adapter) => {
        const records: PageRecord[] = [];
        return { adapter, records };
    });

    for (const page of listening) {
        const { key, code, observations } = page;
        if (!key.trim() || !code.trim() || codes.has(code)) {
            throw new Error(`Invalid or duplicate listening page ${code}`);
        }

        codes.add(code);
        const answer = Object.hasOwn(answers, code) ? answers[code] : undefined;
        validateAnswer(page, answer);

        const routes = runs.filter((run) => run.key === key);
        const address = routes[0]?.address;
        if (!address || observations.length !== adapters.size || routes.length !== adapters.size) {
            throw new Error(`Incomplete adapter set for ${code}`);
        }

        const { sampleRate: rate, pcmDigest } = address;
        if (!validPhysicalSpan(address) || !/^[0-9a-f]{64}$/.test(pcmDigest)) {
            throw new Error(`Invalid physical address for ${code}`);
        }

        const references = page.ranges.map((range, i) => {
            const [start, end] = range;
            // Round on the physical sample clock before comparing the bounds (e.g. 1.001 * 1000).
            const span = { fromSample: Math.round(start * rate), toSample: Math.round(end * rate) };
            if (
                !Array.isArray(range) ||
                range.length !== 2 ||
                !Number.isFinite(start) ||
                start < 0 ||
                !Number.isFinite(end) ||
                !containsSamples(address, span)
            ) {
                throw new Error(`Invalid listening interval ${code}[${i}]`);
            }

            return typeof answer === "string"
                ? { ...span, speaker: null, interaction: answer }
                : { ...span, speaker: answer?.[i] ?? null };
        });

        for (const { adapter, records } of results) {
            const run = routes.find((r) => r.adapter === adapter);
            const frozen = observations.find((r) => r.adapter === adapter);
            if (
                !run ||
                !frozen ||
                run.repeat.kind !== "stable" ||
                run.result.kind !== "ok" ||
                (run.result.runtime && run.result.runtime.backend !== adapter) ||
                !Bun.deepEquals(run.address, address) ||
                run.result.pcmDigest !== pcmDigest ||
                !run.result.turns.every((turn) => containsSamples(address, turn))
            ) {
                throw new Error(`Unpaired listening run for ${code} / ${adapter}`);
            }

            const { mixedLost: _mixedLost, ...score } = scoreExcerpts({ references, turns: run.result.turns, rate });
            if (!Bun.deepEquals(score.rows, frozen.rows)) {
                throw new Error(`Frozen predictions changed for ${code} / ${adapter}`);
            }

            if (answer !== undefined) {
                records.push({ key, code, answer, ...score });
            }
        }
    }

    const unknown = Object.keys(answers).find((code) => !codes.has(code));
    if (unknown !== undefined) {
        throw new Error(`Unknown listening page ${unknown}`);
    }

    return results.map(({ adapter, records }) => {
        const sum = (field: keyof Omit<Score, "rows" | "mixedLost">) =>
            records.reduce((total, record) => total + record[field], 0);
        const totals = {
            same: sum("same"),
            different: sum("different"),
            splits: sum("splits"),
            joins: sum("joins"),
            unresolved: sum("unresolved"),
            handoffs: sum("handoffs"),
            missedHandoffs: sum("missedHandoffs"),
            overlaps: sum("overlaps"),
            missedOverlaps: sum("missedOverlaps"),
        };
        return { adapter, totals, records };
    });
}
