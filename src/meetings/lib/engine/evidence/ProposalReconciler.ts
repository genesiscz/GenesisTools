import { DEFAULT_APPLY_ABOVE } from "@genesiscz/utils/meetings/config";
import { RangeStrength, rangeStrength } from "@genesiscz/utils/meetings/range-strength";
import { type MeetingItem, meetingItemSchema, nextId } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { LOST_GUESS_RETIREMENT } from "../../lost-guesses";
import type { NewItem } from "../../new-item";
import { type NewQuestion, type QuestionItem, questionKey } from "../../questions";
import { LABEL_VOICE } from "../../speaker-labels/types";
import { anchorScores, speakerScoresOf } from "../../speaker-scores";
import { hearsEvery } from "../../voice-turns";
import { CHANNEL_CUT_RETIREMENT } from "../identity/ChannelCuts";
import { closedByRun } from "../review/ClosedQuestions";
import { voiceFindingOf } from "../words/finding";
import { type AttributionContext, type AttributionPolicy, eligibleRanges } from "./AttributionPolicy";
import { guardedSpeakerReview } from "./attribution";
import { automated } from "./automated";
import { microphoneVoiceOf } from "./SharedMicrophone";
import { SOURCE_NAME_RETIREMENT } from "./SourceNames";
import type { FusionSettings } from "./SpeakerAgreement";

/** Two items say the same thing: the same kind on the same label, time or word. */
export function itemKey(item: NewItem | MeetingItem): string {
    if (item.kind === "removal") {
        const line = item.evidence?.transcriptLine;
        return typeof line === "number"
            ? `removal-line|${line}|${item.fromSec}|${item.heard}`
            : `removal|${item.fromSec}|${item.heard}`;
    }
    if (item.kind === "speaker-range") {
        return `range|${item.label}|${Math.round(item.fromSec)}|${Math.round(item.toSec)}|${item.speaker ?? ""}`;
    }

    if (item.kind === "join") {
        return `join|${Math.round(item.atSec)}`;
    }

    if (item.kind === "question") {
        return questionKey(item);
    }

    if (item.kind === "label") {
        return `label|${item.label}|${Math.round(item.fromSec)}|${Math.round(item.toSec)}`;
    }

    // An unknown word is one item whatever an older run proposed for it, so a rerun adds no second one.
    if (item.rules.includes(MeetingRule.UnknownWord)) {
        return `term-unknown|${item.heard.toLowerCase()}`;
    }

    const scope = item.scope ?? (item.quote || item.meaning ? "line" : "everywhere");
    const place = `|${scope}${scope === "line" ? `|${item.meaning ?? ""}|${item.atSec ?? 0}` : ""}`;
    return `term|${item.heard.toLowerCase()}|${item.proposed ?? ""}${place}`;
}

/**
 * The names that the ranges a person or an agent stated, or a user's answer decided, give the line of `label` at `at`
 * (a one-second range with a line address names only that line). A rule's pass may agree with them, never replace them (`rangeStrength`).
 */
export function statedNames(items: readonly MeetingItem[]) {
    const at = statedRanges(items);
    return (...line: Parameters<typeof at>): string[] => at(...line).flatMap(({ speaker }) => speaker ?? []);
}

/** The ranges behind `statedNames`. One that a run set aside meanwhile no longer names its lines. */
export function statedRanges(items: readonly MeetingItem[]) {
    const byLabel = new Map<string, Array<Extract<MeetingItem, { kind: "speaker-range" }>>>();

    for (const item of items) {
        if (
            item.kind === "speaker-range" &&
            item.status === "suggested" &&
            item.speaker &&
            rangeStrength(item) >= RangeStrength.Stated
        ) {
            const bucket = byLabel.get(item.label);

            if (bucket) {
                bucket.push(item);
            } else {
                byLabel.set(item.label, [item]);
            }
        }
    }

    return (label: string, at: number, index: number | undefined) =>
        (byLabel.get(label) ?? []).filter(
            (item) =>
                item.status === "suggested" &&
                item.fromSec <= at &&
                at <= item.toSec &&
                (item.fromSec !== item.toSec ||
                    index === undefined ||
                    typeof item.evidence?.transcriptLine !== "number" ||
                    item.evidence.transcriptLine === index)
        );
}

/** The rules of the voice alone: a range that carries only these says what the voice said, and nothing more. */
export const VOICE_RULES: ReadonlySet<string> = new Set([MeetingRule.VoiceEmbedding, MeetingRule.Voice]);

/** `evidence.retired` of a name that an earlier run gave a line for a voice that a later run did not hear. */
const GONE_VOICE_RETIREMENT = "a later run heard the recording again, and this voice is not in it";
/** `evidence.retired` of a one-line name of the voice pass that a run set aside, for a newer name or for none. */
const SET_ASIDE: ReadonlySet<unknown> = new Set(["independent-voice", GONE_VOICE_RETIREMENT]);

/**
 * A one-line range that the voice pass named by itself in an earlier run: no person, agent or other rule took part,
 * and nobody decided it. With `retired`, also such a range that a run set aside (`SET_ASIDE`).
 */
export function ownVoiceName(item: MeetingItem | NewItem, options: { retired?: boolean } = {}): boolean {
    if (item.kind !== "speaker-range" || !item.speaker || item.fromSec !== item.toSec || item.decision) {
        return false;
    }

    const open =
        item.status === "suggested" ||
        (options.retired === true &&
            item.status === "rejected" &&
            SET_ASIDE.has(item.evidence?.retired) &&
            !item.decidedAt);
    return (
        open &&
        item.evidence?.reason === "named" &&
        item.rules.length > 0 &&
        item.rules.every((rule) => VOICE_RULES.has(rule))
    );
}

/**
 * Takes away the names that an earlier run gave to lines because of their voice, when this run heard that side of the
 * recording again and has no such voice. Without this the name of a grouping that is gone stays on every line about
 * which the new run says nothing.
 */
export function retireGoneVoices(
    items: readonly MeetingItem[],
    run: { readonly voices: { has(voice: string): boolean }; readonly sides: ReadonlySet<unknown> }
): void {
    for (const item of items) {
        const { voiceGroup, seat } = item.evidence ?? {};
        if (
            typeof voiceGroup === "string" &&
            !voiceGroup.startsWith(LABEL_VOICE) &&
            !run.voices.has(voiceGroup) &&
            run.sides.has(seat) &&
            ownVoiceName(item)
        ) {
            item.status = "rejected";
            item.evidence = { ...item.evidence, retired: GONE_VOICE_RETIREMENT };
        }
    }
}

/** A name the voice labeler gives a line at or above the apply threshold: sure enough to stand alone. */
export function confidentVoiceName(item: NewItem, applyAbove: number): boolean {
    return (
        item.kind === "speaker-range" &&
        !!item.speaker &&
        item.evidence?.labeler === "voice" &&
        item.evidence.reason === "named" &&
        item.evidence.reviewOnly !== true &&
        (item.confidence ?? 0) >= applyAbove
    );
}

/**
 * `evidence.retired` of a range that comes back when a later run finds it again. The finding brings its own rules,
 * confidence and evidence, so nothing of the reason that set the range aside comes back with it. Without this a
 * finding for the same person on the line has no place to stand: the range that holds its key is closed.
 */
const REVIVED: ReadonlySet<unknown> = new Set([
    "speaker-eligibility",
    "calibrated-seat",
    "independent-voice",
    "not-the-seat-person",
    CHANNEL_CUT_RETIREMENT,
    SOURCE_NAME_RETIREMENT,
    LOST_GUESS_RETIREMENT,
    GONE_VOICE_RETIREMENT,
]);

/**
 * A voice name that an agent refused when one comparison with saved samples had given it. The name of the whole voice
 * is newer evidence, so that refusal does not bind it. A refusal by a person does, and one of a whole voice.
 */
export function refusedOneComparison(item: MeetingItem | NewItem): boolean {
    return (
        item.kind === "speaker-range" &&
        item.status === "rejected" &&
        item.decision?.actor?.kind === "agent" &&
        item.evidence?.witnesses === undefined &&
        item.rules.length > 0 &&
        item.rules.every((rule) => VOICE_RULES.has(rule))
    );
}

/**
 * Whether `item` is a piece of a range that an agent stated, and an agent refused a rule's guess of the same name on
 * that line. The range named the line all the same, so its piece does too.
 */
function refusedBesideStated(item: NewItem, refused: MeetingItem): boolean {
    return (
        typeof item.evidence?.statedAt === "string" &&
        rangeStrength(item) === RangeStrength.Stated &&
        refused.status === "rejected" &&
        refused.decision?.actor?.kind === "agent"
    );
}

/** One draft owns the existing addresses, new proposals and the IDs of their review targets.
 * Decisions remain addressable even when an automatic finding is withdrawn. */
export class ProposalReconciler {
    readonly taken: MeetingItem[];
    private readonly known: Set<string>;
    private next: number;
    private readonly prior = new Map<string, MeetingItem>();
    private readonly previousVoice = new Map<string, MeetingItem>();
    private readonly stated: ReturnType<typeof statedNames>;

    private readonly existing: MeetingItem[];
    private readonly now: string;
    private readonly ties?: ReadonlySet<number>;

    constructor({
        existing,
        now,
        ties,
        reserved = existing,
    }: {
        existing: MeetingItem[];
        now: string;
        ties?: ReadonlySet<number>;
        reserved?: MeetingItem[];
    }) {
        this.existing = existing;
        this.now = now;
        this.ties = ties;
        this.taken = [...existing];
        this.known = new Set(existing.map((item) => this.key(item)));
        this.next = Number(nextId("i", reserved).slice(1));
        this.stated = statedNames(existing);
    }

    private key(item: NewItem) {
        const key = itemKey(item);
        const index = item.evidence?.transcriptLine;
        return item.kind === "speaker-range" &&
            item.fromSec === item.toSec &&
            typeof index === "number" &&
            this.ties?.has(index)
            ? `${key}|line|${index}`
            : key;
    }

    has(item: NewItem) {
        return this.known.has(this.key(item));
    }

    private append(item: NewItem) {
        const saved = meetingItemSchema.parse({ ...item, id: `i${this.next++}`, suggestedAt: this.now });
        this.taken.push(saved);
        return saved.id;
    }

    /**
     * Puts what this run found in the place of an earlier item, which keeps its id and its age. It changes the item
     * itself, because the seat draft (`OccupancyDraft`) holds the same objects.
     */
    private renew(item: MeetingItem, content: NewItem) {
        const renewed = meetingItemSchema.parse({ ...content, id: item.id, suggestedAt: item.suggestedAt });

        for (const field of Object.keys(item)) {
            Reflect.deleteProperty(item, field);
        }

        Object.assign(item, renewed);
        return renewed.id;
    }

    /**
     * Adds a question, or opens the same one again under its id when only a run had closed it (`closedByRun`). False
     * when the meeting has the question already: open, answered, skipped or closed for a reason that still holds.
     */
    ask(question: NewQuestion, focus?: NewItem) {
        const key = questionKey(question);
        if (this.known.has(key)) {
            const closed = this.taken.find(
                (item): item is QuestionItem =>
                    item.kind === "question" && closedByRun(item) && questionKey(item) === key
            );

            if (!closed) {
                return false;
            }

            const [point] = this.taken.filter(({ id }) => focus && closed.decides.includes(id));

            if (focus && point) {
                question.decides = [this.renew(point, focus)];
            }

            this.renew(closed, question);
            return true;
        }
        this.known.add(key);
        if (focus) {
            question.decides = [this.append(focus)];
        }
        this.append(question);
        return true;
    }

    finish() {
        this.existing.push(...this.taken.slice(this.existing.length));
    }

    reconcile(
        found: NewItem[],
        policy: AttributionPolicy,
        context: AttributionContext,
        options: { recheck: boolean; applyAbove?: number; fusion?: Partial<FusionSettings> }
    ) {
        const partition = (item: NewItem) => eligibleRanges(item, context, policy);
        const ceilingOf = (item: NewItem) =>
            item.kind === "speaker-range" ? context.speakers.ownerCeiling(item) : undefined;
        const judge = (item: NewItem) => {
            const judged = policy.judge(item, context);
            const ceiling = ceilingOf(judged);
            if (ceiling === undefined || judged.kind !== "speaker-range" || (judged.confidence ?? 0) < ceiling) {
                return judged;
            }

            const scores = speakerScoresOf(judged);
            return {
                ...judged,
                confidence: ceiling,
                evidence: {
                    ...judged.evidence,
                    microphoneVoice: microphoneVoiceOf(judged) ?? { voice: "unclear" },
                    ...(scores.length && judged.speaker
                        ? { candidateScores: anchorScores(scores, judged.speaker, ceiling) }
                        : {}),
                },
            };
        };
        const applyAbove = options.applyAbove ?? DEFAULT_APPLY_ABOVE;
        for (const prior of this.existing) {
            if (options.recheck && prior.kind === "speaker-range" && prior.status === "suggested" && automated(prior)) {
                const parts = partition(prior).map(judge);
                const [part] = parts;
                if (parts.length !== 1 || !part || this.key(part) !== this.key(prior)) {
                    prior.status = "rejected";
                    prior.evidence = { ...prior.evidence, retired: "speaker-eligibility" };
                    found.push(...parts);
                } else if (part.kind === "speaker-range") {
                    if (prior.candidates) {
                        prior.candidates = part.candidates;
                    }
                    if (part.evidence) {
                        prior.evidence = part.evidence;
                    }
                    if (ceilingOf(prior) !== undefined) {
                        prior.confidence = part.confidence;
                    }
                }
            }
            this.prior.set(this.key(prior), prior);
            if (prior.kind === "speaker-range" && ownVoiceName(prior, { retired: true })) {
                this.previousVoice.set(this.key({ ...prior, speaker: undefined }), prior);
            }
        }
        const merged = new Map<string, NewItem>();
        for (const item of found.flatMap(partition)) {
            const key = this.key(item);
            const seen = merged.get(key);
            merged.set(key, seen ? policy.agreement.combine(seen, item, { ...options.fusion, applyAbove }) : item);
        }
        for (const proposal of merged.values()) {
            this.accept(judge(proposal), applyAbove);
        }
    }

    /**
     * The voice pass's own earlier name on the line, which the new one replaces in place, so the line keeps one entry
     * and its id. A whole voice brings the name of each of its lines, or none, in every run.
     */
    private replaceableVoice(item: NewItem, exact: MeetingItem | undefined, applyAbove: number) {
        const wholeVoice = voiceFindingOf(item.evidence) !== undefined;
        if (item.kind !== "speaker-range" || !(wholeVoice || confidentVoiceName(item, applyAbove))) {
            return;
        }
        if (exact) {
            return exact.status !== "suggested" && ownVoiceName(exact, { retired: true }) ? exact : undefined;
        }
        return this.previousVoice.get(this.key({ ...item, speaker: undefined }));
    }

    private accept(item: NewItem, applyAbove: number) {
        const namedKey = this.key(item);
        if (item.kind === "speaker-range" && item.evidence?.reviewOnly === true && !guardedSpeakerReview(item)) {
            item.confidence = Math.min(item.confidence ?? 1, Math.max(0, Math.round(applyAbove * 100) - 1) / 100);
            if (item.speaker) {
                item.candidates ??= [item.speaker];
                item.evidence.candidateScores = anchorScores(speakerScoresOf(item), item.speaker, item.confidence);
                if (applyAbove === 0) {
                    delete item.speaker;
                }
            }
        }
        const key = this.key(item);
        const known = this.prior.get(key);
        // The refused name stays as it is, and the new finding stands beside it.
        const outdated =
            known !== undefined &&
            ((voiceFindingOf(item.evidence) !== undefined && refusedOneComparison(known)) ||
                refusedBesideStated(item, known));
        const exact = outdated ? undefined : known;
        const renamed = this.replaceableVoice(item, exact, applyAbove);
        const prior =
            renamed ??
            exact ??
            (outdated ? undefined : this.prior.get(namedKey)) ??
            (item.kind === "speaker-range" && item.evidence?.reviewOnly && item.speaker
                ? this.prior.get(this.key({ ...item, speaker: undefined }))
                : undefined);
        // A rule's one-line range never contradicts a line a person or an agent named, whatever its age: it would
        // only stand beside the stated name as a weaker doubt, and it never updates or reactivates an earlier one. A
        // line cut at its voice turns agrees with a stated name when it hears each voice of that name.
        if (
            item.kind === "speaker-range" &&
            item.fromSec === item.toSec &&
            rangeStrength(item) === RangeStrength.Automatic
        ) {
            const index = typeof item.evidence?.transcriptLine === "number" ? item.evidence.transcriptLine : undefined;
            const speaker = item.speaker;
            const voices = item.voices?.length ? item.voices : undefined;
            const agrees = (name: string) => !!speaker && (voices ? hearsEvery(voices, name) : sameName(name, speaker));
            if (this.stated(item.label, item.fromSec, index).some((name) => !agrees(name))) {
                return;
            }
        }

        // The same pending voice name can acquire a support receipt without changing its ID or its decision.
        if (
            prior?.kind === "speaker-range" &&
            ownVoiceName(prior) &&
            item.kind === "speaker-range" &&
            prior.fromSec === item.fromSec &&
            prior.evidence?.transcriptLine === item.evidence?.transcriptLine &&
            prior.speaker === item.speaker &&
            item.evidence?.learning &&
            !prior.evidence?.learning
        ) {
            prior.evidence = { ...prior.evidence, learning: item.evidence.learning };
        }
        const retiredByRule = prior?.status === "rejected" && REVIVED.has(prior.evidence?.retired) && !prior.decidedAt;
        if (
            prior?.kind === "speaker-range" &&
            item.kind === "speaker-range" &&
            (renamed ||
                ((prior.status === "suggested" || retiredByRule) &&
                    automated(prior) &&
                    (retiredByRule || item.evidence?.reviewOnly === true || prior.evidence?.reviewOnly === true)))
        ) {
            prior.status = "suggested";
            const previousKey = this.key(prior);
            if (item.speaker) {
                prior.speaker = item.speaker;
            } else {
                delete prior.speaker;
            }
            if (item.candidates) {
                prior.candidates = item.candidates;
            } else {
                delete prior.candidates;
            }
            // The cut belongs to the finding: the words of an older one would go to the wrong voice.
            if (item.voices) {
                prior.voices = item.voices;
            } else {
                delete prior.voices;
            }
            if (item.segments) {
                prior.segments = item.segments;
            } else {
                delete prior.segments;
            }
            prior.confidence = item.confidence;
            prior.rules = item.rules;
            prior.evidence = item.evidence;
            const nextKey = this.key(prior);
            if (nextKey !== previousKey) {
                this.known.delete(previousKey);
                this.prior.delete(previousKey);
                this.known.add(nextKey);
                this.prior.set(nextKey, prior);
            }
            return;
        }
        if (
            (this.known.has(key) && !outdated) ||
            (this.ties?.size && key !== itemKey(item) && this.known.has(itemKey(item))) ||
            (item.kind === "removal" && this.known.has(`removal|${item.fromSec}|${item.heard}`))
        ) {
            return;
        }
        this.known.add(key);
        this.append(item);
    }
}
