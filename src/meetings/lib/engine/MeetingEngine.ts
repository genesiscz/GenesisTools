import type { MeetingSound } from "../sound";
import { readSampledSeatLines, type SamplingEvidence } from "../speaker-labels/voice";
import type { SuggestInputs } from "../suggest";
import { DetectedRoute } from "./diarization/DetectedRoute";
import type { TurnRequest } from "./diarization/Diarizer";
import type { TurnProjection, TurnResult } from "./diarization/turns";
import type { IdentityRequest } from "./identity/matching";
import { type RecordingComparison, RecordingMatcher } from "./identity/RecordingMatcher";
import type { learningSnapshot } from "./learning/profile-view";
import { type ModeName, namedMode } from "./modes";
import { defineMeetingsMode, type MeetingsMode } from "./modes/catalog";
import { planWithExistingRules } from "./modes/legacy";
import { meetingParts } from "./modes/parts";
import { fitPieceClock, type PieceClockInput } from "./signal/clock";
import type { VerifiedPcm } from "./signal/VerifiedPcm";

/** Local evidence capabilities. There is deliberately no implementation selector here. */
export interface ComparisonInputs {
    sampling?: SamplingEvidence;
    /** Independent timing marks for a particular physical piece in a private comparison. */
    measurements?: readonly PieceClockInput[];
    learning?: Omit<Parameters<typeof learningSnapshot>[0], "policy">;
    turns?: ({ request: TurnRequest } | { analysis: DetectedRoute; view: VerifiedPcm }) & {
        /** Omit for anonymous sampling only. A mapping must be calibrated independently. */
        project?(result: Extract<TurnResult, { kind: "ok" }>): TurnProjection;
    };
}

export class MeetingEngine {
    readonly mode: MeetingsMode;
    readonly sampler;
    readonly diarizer;
    private readonly clock;
    readonly assignment;
    readonly observation;
    readonly terms;
    readonly publisher;
    private readonly identity;
    readonly channel;
    private readonly learning;
    readonly embedding;

    constructor(mode: MeetingsMode) {
        this.mode = defineMeetingsMode(mode);
        const { parts } = this.mode;
        this.sampler = meetingParts.sample.create(parts.sample);
        this.diarizer = meetingParts.diarize.create(parts.diarize);
        if (this.diarizer.id !== parts.diarize) {
            throw new Error("Diarizer factory does not match the selected mode");
        }
        this.clock = meetingParts.clock.create(parts.clock);
        if (this.sampler.id !== parts.sample) {
            throw new Error("Sampler factory does not match the selected mode");
        }
        this.identity = meetingParts.identity.create(parts.identity);
        this.channel = meetingParts.channel.create(parts.channel);
        this.learning = meetingParts.learn.create(parts.learn);
        this.assignment = meetingParts.assign.create(parts.assign);
        this.observation = meetingParts.observe.create(parts.observe);
        this.terms = meetingParts.terms.create(parts.terms);
        this.publisher = meetingParts.publish.create(parts.publish);
        this.embedding = meetingParts.embed.create(parts.embed);
    }

    static named(name: ModeName) {
        return new MeetingEngine(namedMode(name));
    }

    fitClock(input: PieceClockInput) {
        return fitPieceClock(this.mode.parts.clock, input);
    }

    /** Private comparison. Resolve once, then carry each physical excerpt through the selected matcher. */
    async compareRecording(
        input: RecordingComparison & {
            turns: NonNullable<ComparisonInputs["turns"]>;
            signal?: AbortSignal;
        }
    ) {
        if (this.identity.kind !== "comparison" || this.mode.parts.clock !== input.clock.binding) {
            throw new Error("A comparison matcher and the selected recording clock are required");
        }
        const matcher = new RecordingMatcher({
            sampler: this.sampler,
            embed: this.embedding.encode,
            matcher: this.identity.matcher,
        });
        const frozen = {
            pcm: input.pcm,
            encoder: input.encoder,
            ...structuredClone({
                clock: input.clock,
                lines: input.lines,
                masks: input.masks,
                evidence: input.evidence,
            }),
        };
        const route = await this.resolveRoute(input.turns, input.signal);
        return matcher.compare(frozen, route, input.signal);
    }

    match(request: IdentityRequest) {
        if (this.identity.kind !== "comparison") {
            throw new Error("The labeler requires meeting evidence, not anonymous identity targets");
        }
        return this.identity.matcher.match(request);
    }

    /** Whether the voice names each line alone, or the whole voice group first (as guesses for its lines). */
    /** The mode joins what the words say to each voice group. */
    get wholeVoices() {
        return this.identity.kind === "label" && this.identity.words;
    }

    get labelNaming() {
        return this.identity.kind === "label" ? this.identity.naming : "line";
    }

    get labelPolicy() {
        if (this.identity.kind !== "label") {
            throw new Error("Anonymous identity trials are unavailable for meeting labels");
        }
        return this.identity.policy;
    }

    plan(inputs: SuggestInputs) {
        return planWithExistingRules(
            {
                ...inputs,
                attributionMode: this.assignment.labelMode,
                reviewPolicy: this.mode.parts.review,
            },
            this.assignment,
            this.terms
        );
    }

    voiceReader({
        sound,
        evidence,
        route,
        signal,
    }: {
        sound: MeetingSound;
        evidence: SamplingEvidence;
        route?: DetectedRoute;
        signal?: AbortSignal;
    }) {
        if (route ? route.backend !== this.diarizer.id : this.diarizer.needsProjection) {
            throw new Error("Missing detection for the selected backend");
        }
        return readSampledSeatLines({
            sound,
            signal,
            sampling: {
                sampler: this.sampler,
                embed: this.embedding.encode,
                clock: this.mode.parts.clock,
                encoder: evidence.encoder,
                onWindows: evidence.onWindows?.bind(evidence),
                async requestFor(line, slice) {
                    const row = await evidence.requestFor(line, slice);
                    return route && row ? { ...row, input: route.bind(row.input) } : row;
                },
            },
        });
    }

    get requiresProfileHistory() {
        return this.learning.needsJournal;
    }

    get requiresClockMeasurements() {
        return this.clock.needsMeasurements;
    }

    get needsRecording() {
        return (
            this.diarizer.needsProjection ||
            !this.sampler.acceptsCachedLines ||
            this.channel.requiresVerifiedInput ||
            this.clock.needsMeasurements
        );
    }

    /** The service has bound each line to a different measured route. These cuts can compare, never teach. */
    recordingReader({
        sound,
        evidence,
        signal,
    }: {
        sound: MeetingSound;
        evidence: SamplingEvidence;
        signal?: AbortSignal;
    }) {
        return readSampledSeatLines({
            sound,
            signal,
            sampling: {
                ...evidence,
                sampler: this.sampler,
                embed: this.embedding.encode,
                clock: this.mode.parts.clock,
                matchOnly: true,
            },
        });
    }

    requireInputs(inputs: ComparisonInputs) {
        if (
            !inputs.sampling &&
            (!this.sampler.acceptsCachedLines || this.channel.requiresVerifiedInput || this.clock.needsMeasurements)
        ) {
            throw new Error("Verified sampling inputs unavailable");
        }
        if (!inputs.learning && this.learning.needsArchive) {
            throw new Error("Frozen learning inputs unavailable");
        }
        if (!inputs.turns && this.diarizer.needsProjection) {
            throw new Error("Verified turn inputs unavailable");
        }
    }

    async knowledge(input: ComparisonInputs["learning"]) {
        if (!input) {
            return undefined;
        }
        const { learningSnapshot } = await import("./learning/profile-view");
        return learningSnapshot({ ...input, policy: this.mode.parts.learn });
    }

    async resolveRoute(input: NonNullable<ComparisonInputs["turns"]>, signal?: AbortSignal) {
        signal?.throwIfAborted();
        if ("request" in input) {
            return this.detectRoute({ request: input.request, signal });
        }
        if (input.analysis.backend !== this.diarizer.id) {
            throw new Error("Analysis belongs to another diarizer");
        }
        return input.analysis.view(input.view);
    }

    detectRoute({ request, signal }: { request: TurnRequest; signal?: AbortSignal }) {
        return DetectedRoute.detect(this.diarizer, request, signal);
    }
}
