import type { MeetingSound } from "../sound";
import { readSampledSeatLines, type SamplingEvidence } from "../speaker-labels/voice";
import type { SuggestInputs } from "../suggest";
import type { TurnRequest } from "./diarization/Diarizer";
import type { TurnProjection, TurnResult } from "./diarization/turns";
import type { IdentityRequest } from "./identity/matching";
import type { learningSnapshot } from "./learning/profile-view";
import { type ModeName, namedMode } from "./modes";
import { defineMeetingsMode, type MeetingsMode } from "./modes/catalog";
import { planWithExistingRules } from "./modes/legacy";
import { meetingParts } from "./modes/parts";
import { fitPieceClock, type PieceClockInput } from "./signal/clock";

/** Local evidence capabilities. There is deliberately no implementation selector here. */
export interface ComparisonInputs {
    sampling?: SamplingEvidence;
    learning?: Omit<Parameters<typeof learningSnapshot>[0], "policy">;
    turns?: {
        request: TurnRequest;
        project(result: Extract<TurnResult, { kind: "ok" }>): TurnProjection;
    };
}

export class MeetingEngine {
    readonly mode: MeetingsMode;
    readonly sampler;
    readonly diarizer;
    readonly assignment;
    readonly review;
    readonly observation;
    readonly terms;
    readonly publisher;
    private readonly identity;
    private readonly channel;
    private readonly learning;
    private readonly embed;

    constructor(mode: MeetingsMode) {
        this.mode = defineMeetingsMode(mode);
        const { parts } = this.mode;
        this.sampler = meetingParts.sample.create(parts.sample);
        this.diarizer = meetingParts.diarize.create(parts.diarize);
        this.identity = meetingParts.identity.create(parts.identity);
        this.channel = meetingParts.channel.create(parts.channel);
        this.learning = meetingParts.learn.create(parts.learn);
        this.assignment = meetingParts.assign.create(parts.assign);
        this.review = meetingParts.review.create(parts.review);
        this.observation = meetingParts.observe.create(parts.observe);
        this.terms = meetingParts.terms.create(parts.terms);
        this.publisher = meetingParts.publish.create(parts.publish);
        this.embed = meetingParts.embed.create(parts.embed);
    }

    static named(name: ModeName) {
        return new MeetingEngine(namedMode(name));
    }

    fitClock(input: PieceClockInput) {
        return fitPieceClock(this.mode.parts.clock, input);
    }

    match(request: IdentityRequest) {
        if (this.identity.kind !== "comparison") {
            throw new Error("The labeler requires meeting evidence, not anonymous identity targets");
        }
        return this.identity.matcher.match(request);
    }

    get labelPolicy() {
        if (this.identity.kind !== "label") {
            throw new Error("Anonymous identity trials are unavailable for meeting labels");
        }
        return this.identity.policy;
    }

    plan(inputs: SuggestInputs) {
        return planWithExistingRules({
            ...inputs,
            attributionMode: this.assignment,
            materialReview: this.review.material,
        });
    }

    voiceReader({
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
            sampling: { ...evidence, sampler: this.sampler, embed: this.embed, clock: this.mode.parts.clock },
        });
    }

    requireInputs(inputs: ComparisonInputs) {
        if (
            !inputs.sampling &&
            (this.sampler.id !== "whole-line" ||
                this.channel.requiresVerifiedInput ||
                this.mode.parts.clock !== "fixed-offset")
        ) {
            throw new Error("Verified sampling inputs unavailable");
        }
        if (!inputs.learning && this.learning !== "current") {
            throw new Error("Frozen learning inputs unavailable");
        }
        if (!inputs.turns && this.mode.parts.diarize !== "captured") {
            throw new Error("Verified turn inputs unavailable");
        }
    }

    async knowledge(input: ComparisonInputs["learning"]) {
        if (!input) {
            return undefined;
        }
        const { learningSnapshot } = await import("./learning/profile-view");
        return learningSnapshot({ ...input, policy: this.learning });
    }

    async projection(input: ComparisonInputs["turns"], signal?: AbortSignal) {
        if (!input) {
            return undefined;
        }
        const result = await this.diarizer.detect({ ...input.request, signal: signal ?? input.request.signal });
        if (result.kind !== "ok") {
            throw new Error(`Turn comparison unavailable: ${result.reason}`);
        }
        return input.project(result);
    }
}
