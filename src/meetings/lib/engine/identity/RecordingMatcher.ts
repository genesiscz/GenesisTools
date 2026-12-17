import { sha256Json } from "@genesiscz/utils/hash";
import { profiler } from "@genesiscz/utils/profile";
import type { LineSpan, SpeakerFacts } from "../../speaker-eligibility";
import type { DetectedRoute } from "../diarization/DetectedRoute";
import { checkRouteClock } from "../diarization/RecordingEvidence";
import type { embedVoiceWindows, VoiceWindowEncoder } from "../embedding/encode";
import type { VoiceMask, VoiceSampler } from "../sampling/VoiceSampler";
import { type PieceClockMap, transcriptToSamples } from "../signal/clock";
import { containsSamples, type VerifiedPcm } from "../signal/VerifiedPcm";
import type { IdentityMatcher, IdentityRequest, IdentityTarget } from "./matching";
import { provisionalOccupancy } from "./occupancy";

const scope = profiler.scope("meetings-parts");

export interface RecordingComparison {
    readonly clock: PieceClockMap;
    readonly pcm: VerifiedPcm;
    readonly masks: readonly VoiceMask[];
    readonly encoder: VoiceWindowEncoder;
    readonly evidence: Pick<IdentityRequest, "gate" | "references">;
    readonly lines: readonly {
        line: LineSpan;
        before: SpeakerFacts;
        after: SpeakerFacts;
        negative?: readonly string[];
    }[];
}

/** One detector run and one historical reference view. No predicted identity is fed back as a seat or a print. */
export class RecordingMatcher {
    constructor(
        private readonly parts: {
            sampler: VoiceSampler;
            embed: typeof embedVoiceWindows;
            matcher: IdentityMatcher;
        }
    ) {}

    async compare(input: RecordingComparison, detection: DetectedRoute, signal?: AbortSignal) {
        const { clock, pcm, encoder } = input;
        checkRouteClock(pcm, clock);
        const route = detection.view(pcm);
        const { evidence, lines, masks } = input;
        if (
            !lines.length ||
            new Set(lines.map((row) => row.line.index)).size !== lines.length ||
            masks.some((mask) => !containsSamples(pcm.address, mask))
        ) {
            throw new Error("Missing or repeated line or unbound voice mask");
        }
        const targets: IdentityTarget[] = [];
        const unavailable: { line: number; reason: string }[] = [];
        const selected: { id: string; line: number; fromSample: number; toSample: number; digest: string }[] = [];
        const maskDigest = sha256Json(masks);
        const library = sha256Json(evidence.references);
        for (const { line, before, after, negative } of lines) {
            signal?.throwIfAborted();
            const span = transcriptToSamples(clock, line);
            if (!span || !containsSamples(pcm.address, span)) {
                unavailable.push({ line: line.index, reason: "unmapped line" });
                continue;
            }
            const sample = route.bind({
                pcm,
                span,
                turns: [],
                masks,
                upstream: {
                    line: sha256Json(line),
                    turns: route.backend,
                    masks: maskDigest,
                    eligibility: sha256Json([before, after, negative]),
                    model: encoder.model,
                    library,
                    matchPolicy: sha256Json(evidence.gate),
                },
            });
            const selection = scope.measure("sample.identity", () => this.parts.sampler.select(sample));
            if (!selection.windows.length) {
                unavailable.push({ line: line.index, reason: "no clean window" });
                continue;
            }
            const windows = await scope.measureAsync("embed.identity", () =>
                this.parts.embed({ input: sample, selection, encoder, signal })
            );
            for (const feature of windows) {
                if (feature.kind !== "ok") {
                    unavailable.push({ line: line.index, reason: feature.reason });
                    continue;
                }
                const { fromSample, toSample } = feature.window;
                const occupancy = provisionalOccupancy({
                    line,
                    before,
                    after,
                    observation: { span: feature.window, turns: sample.turns },
                });
                const group = occupancy.groups?.[0];
                const clean = selection.intervals.every(
                    (interval) =>
                        interval.toSample <= fromSample ||
                        interval.fromSample >= toSample ||
                        interval.reason === "clean"
                );
                if (
                    !group ||
                    !clean ||
                    occupancy.groups?.length !== 1 ||
                    feature.window.canTeach ||
                    (feature.window.turnGroup !== undefined && feature.window.turnGroup !== group)
                ) {
                    unavailable.push({ line: line.index, reason: "unresolved speaker interval" });
                    continue;
                }
                const id = sha256Json([line.index, pcm.address, fromSample, toSample]);
                selected.push({ line: line.index, id, fromSample, toSample, digest: feature.pcmDigest });
                targets.push({
                    id,
                    feature,
                    occupancy,
                    group,
                    negative,
                    speech: "single",
                    groupModelDigest: route.embeddingDigest,
                });
            }
        }
        signal?.throwIfAborted();
        const matches = scope.measure("identity.compare", () =>
            this.parts.matcher.match({ ...evidence, targets, model: encoder.model })
        );
        return { selected, matches, unavailable };
    }
}
