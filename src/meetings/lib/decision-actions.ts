import { correctionSchema } from "@genesiscz/utils/meetings/corrections";
import {
    meetingItemSchema,
    savedDecisionActorSchema,
    speakerAssignmentSchema,
    spellingReachSchema,
} from "@genesiscz/utils/meetings/record";
import { idSchema, ownerSchema, sourceSchema } from "@genesiscz/utils/meetings/voice-library";
import { voicePrintSchema } from "@genesiscz/utils/meetings/voice-store";
import { dictionaryEntrySchema } from "@genesiscz/utils/transcribe/dictionary";
import { z } from "zod";
import { sentCommentSchema } from "./comment-schema";
import { normalizeFindingReason, refinePlainReason, savedFindingSchema } from "./findings";
import { linePointSchema } from "./moment-schema";
import { rejectFilterSchema } from "./reject-filter";

/**
 * The decision journal's saved shapes: one action per decision, and one entry per line of `decisions.ndjson`. Kept
 * apart from decision-journal.ts, so the Meetings service's descriptor (service/api.ts, which every `tools meetings`
 * read imports) can name the actions without loading the journal's rules (about 25 ms).
 */

/** The file in a meeting's folder that keeps its decision journal: one entry per line, oldest first, append-only. */
export { JOURNAL_FILE } from "@genesiscz/utils/meetings/record";

import { meetingSeatsSchema, storedMeetingSeatsSchema } from "@genesiscz/utils/meetings/seats";

const itemRef = z.string().min(1);

export const unsetSpeakerFields = z.array(z.enum(["seats", "speaker-labels", "assignments"])).min(1);
export type UnsetSpeakerFields = z.infer<typeof unsetSpeakerFields>;

const setFieldsAction = z.object({
    unset: unsetSpeakerFields.optional(),
    kind: z.literal("set"),
    seats: meetingSeatsSchema.optional(),
    seatsIfAbsent: z.literal(true).optional(),
    project: z.string().min(1).optional(),
    title: z.string().min(1).optional(),
    labels: z.array(z.string().min(1)).optional(),
    unlabel: z.array(z.string().min(1)).optional(),
});

/** The answer to a question, by a name, a word, prose (which stays a comment) or "none of these". */
export const answerActionSchema = z.object({
    kind: z.literal("answer"),
    question: itemRef,
    answer: z.string(),
    /** Listen replayed a named speaker from these human decisions. The revisions fence a concurrent edit. */
    knownAnswer: z
        .object({
            meeting: z.string().min(1),
            date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
            revision: z.number().int().nonnegative(),
            source: z
                .object({ id: z.string().regex(/^[A-Za-z0-9][\w.-]*$/), revision: z.number().int().nonnegative() })
                .optional(),
        })
        .optional(),
    comment: z.string().optional(),
    segments: z
        .array(z.object({ fromWord: z.number().int().nonnegative(), speaker: z.string().min(1) }))
        .min(1)
        .max(64)
        .optional(),
    /**
     * The word indexes (zero based, on the answered line) where the next named voice starts, for an answer that
     * names several people in order ("A, then B" with [5]: B speaks from the sixth word). The command line's
     * `listen --answer … --split-at-word <n>`; `segments` says the same with a name on each part.
     */
    splitAtWords: z.array(z.number().int().positive()).min(1).max(63).optional(),
    /**
     * `leave`: the questions that look alike stay open (the window's "Only this question", R22). The default
     * settles them with the same answer, as `listen` does.
     */
    lookAlikes: z.enum(["settle", "leave"]).optional(),
    /**
     * Items this answer must not change: targets of the question or look-alike questions struck in the window's
     * "This also affects" sheet. A struck target leaves the question (it no longer decides it) and stays as it
     * was, as does a struck look-alike question. Either leaves the transaction, so an Undo never touches it.
     */
    except: z.array(itemRef).optional(),
    /**
     * The token of this question's earlier answer that this one replaces (the window's "change the answer"): the
     * earlier entry is undone and this answer made in one entry, so its Undo brings the earlier answer back.
     */
    replaces: z.string().min(1).optional(),
    /**
     * A question about a word only. `add`: the answer goes into the meeting's project dictionary in this decision
     * (a person's choice; refused for an agent). `none`: it does not, and nothing asks. Absent: when the word is
     * heard often enough, a dictionary question waits on the record for a person (the owner's answer to M5).
     */
    learn: z.enum(["add", "none"]).optional(),
    /**
     * A one-word name in the answer ("Petr") is a new person. Without it such an answer stays a comment, and the
     * reply asks who it is (`check`), because one word can be a known person or no name at all.
     */
    newPerson: z.literal(true).optional(),
});
export type AnswerAction = z.infer<typeof answerActionSchema>;

/** One decision a person, an agent or a rule makes on a meeting. Item references take an id (`i42`) or `Q12`. */
export const DECISION_ACTION_OPTIONS = [
    z.object({
        kind: z.literal("confirm"),
        items: z.array(itemRef),
        /** Every suggested item at or above this confidence instead of `items`. */
        minConfidence: z.number().optional(),
        /** Whose voice a speaker range is. */
        speaker: z.string().optional(),
        /** A term's right spelling, when the proposal is wrong. */
        proposed: z.string().optional(),
        reach: spellingReachSchema.optional(),
        /**
         * The token of an earlier confirm of these items that this one makes again as its new decider (the user
         * confirming what an agent relayed): the earlier entry is undone for these items and decided again in one
         * entry, so its Undo brings the earlier decision back.
         */
        replaces: z.string().min(1).optional(),
    }),
    z.object({
        kind: z.literal("reject"),
        items: z.array(itemRef),
        minConfidence: z.number().optional(),
        /**
         * The filter that picked `items` (`reject --kind/--where`): the journal checks it again under its lock, so an
         * item confirmed or changed between the pick and the save is skipped, not overwritten.
         */
        filter: rejectFilterSchema.optional(),
        /** The token of an earlier reject of these items that this one makes again (`confirm`'s `replaces`). */
        replaces: z.string().min(1).optional(),
    }),
    /** The item's value edited in place (a term's spelling, a range's speaker, a join's word): it is confirmed so. */
    z.object({ kind: z.literal("respell"), item: itemRef, text: z.string(), reach: spellingReachSchema.optional() }),
    /** Changes a question's wording without answering it or changing its targets. */
    z.object({
        kind: z.literal("rephrase"),
        question: itemRef,
        text: z.string().trim().min(1),
        expectedText: z.string().optional(),
    }),
    answerActionSchema,
    z.object({ kind: z.literal("skip"), question: itemRef }),
    /** "Several voices": the question is cut into one question per line and voice. */
    z.object({ kind: z.literal("split"), question: itemRef }),
    /** A diarization label renamed for this meeting; the label's own name removes the rename. */
    z.object({ kind: z.literal("rename"), label: z.string().min(1), name: z.string() }),
    /**
     * Lines given to a person for this meeting (R21, R44, G-SPK-2): each stretch's lines of its label (of every label
     * in it when absent), and each transcript line named by its start (`lines`). The record keeps one
     * `speakers.assignments` entry per label and stretch; the corrected transcript and the speaker stats show them as
     * the person. `email`: the person's address, when the people directory knows it.
     */
    z.object({
        kind: z.literal("assign"),
        /** Who said the lines. Absent only with `several`. */
        person: z.string().trim().min(1).optional(),
        /** Several people speak on each of these lines, so none of them has one person's name (ADR 0115). */
        several: z.literal(true).optional(),
        email: z.string().trim().min(1).optional(),
        stretches: z
            .array(
                z.object({
                    label: z.string().min(1).optional(),
                    fromSec: z.number().min(0),
                    toSec: z.number().min(0),
                })
            )
            .optional(),
        lines: z.array(linePointSchema).optional(),
        /** Saved voice samples of these lines that the person played: each holds this person's voice alone. */
        samples: z.array(idSchema).min(1).optional(),
    }),
    /** Items back to suggested, each to the state before its own last decision. */
    z.object({ kind: z.literal("reopen"), items: z.array(itemRef).min(1) }),
    /** Findings added as suggested items (`items add`): an agent's or a person's suggestions, kept with who made them. */
    z.object({
        kind: z.literal("add"),
        /** Empty only with `replace`: a new plan that found nothing still takes the old suggestions back. */
        findings: z.array(savedFindingSchema),
        allowDuplicates: z.boolean().optional(),
        force: z.boolean().optional(),
        replace: z
            .object({
                kinds: z.array(z.enum(["speaker-range", "question", "label", "join", "term"])),
                by: z.literal("agent"),
                /** Only the suggestions of this transcript label (a channel plan replans one label). */
                label: z.string().trim().min(1).optional(),
            })
            .optional(),
        /** What the findings were planned from; refused when the record changed since (`seatsFingerprint`). */
        fence: z.object({ seats: z.string() }).optional(),
    }),
    /**
     * The meeting's own fields (`set`): its project (a known name: the caller resolves it first), its title, labels
     * to add and labels to remove.
     */
    setFieldsAction,
] as const;

/** A decision to apply now: an add's new findings give their reasons in plain words (U18); a saved line need not. */
export const decisionActionSchema = z
    .discriminatedUnion("kind", [...DECISION_ACTION_OPTIONS])
    .overwrite((action) =>
        action.kind === "add" ? { ...action, findings: action.findings.map(normalizeFindingReason) } : action
    )
    .superRefine((action, ctx) => {
        if (action.kind === "set" && action.unset?.includes("seats") && (action.seats || action.seatsIfAbsent)) {
            ctx.addIssue({ code: "custom", message: "Cannot both set and unset seats.", path: ["unset"] });
        }
        if (action.kind === "assign") {
            if ((action.person === undefined) !== (action.several === true)) {
                ctx.addIssue({
                    code: "custom",
                    message: 'give one person, or "several": true when several voices speak there, never both',
                    path: ["person"],
                });
            }

            if (action.several && (action.samples || action.email)) {
                ctx.addIssue({
                    code: "custom",
                    message: "A line of several voices has no email and no sample of one person's voice",
                    path: ["several"],
                });
            }
        }

        if (action.kind !== "add") {
            return;
        }

        for (const [index, finding] of action.findings.entries()) {
            refinePlainReason(finding, ctx, ["findings", index]);
        }
    });
export type DecisionAction = z.infer<typeof decisionActionSchema>;

/** The Undo of one entry (`items`: only these of its items; a question named brings back its whole answer). */
export const revertActionSchema = z.object({
    kind: z.literal("revert"),
    token: z.string().min(1),
    items: z.array(itemRef).optional(),
});

/**
 * Comments sent to the listening agent (`comment.send`, G63): history only, the record does not change, and a sent
 * comment cannot be taken back.
 */
export const commentActionSchema = z.object({
    kind: z.literal("comment"),
    comments: z.array(sentCommentSchema).min(1),
});
export type CommentAction = z.infer<typeof commentActionSchema>;

/**
 * A voice-library correction (`voices move`, `reject`, `rename`, `undo`) opened voice suggestions of this meeting again
 * (I13 of the 2026-11-24 pass). The entry's token is the correction's own, so `voices undo <token>` finds it and puts
 * back every item its `changes` hold. `retired` names the suggestions that went away, which none does since 2026-12-22. `voices recheck` writes the same entry
 * for the corrections of the past, under a token of its own.
 */
export const voiceCorrectionActionSchema = z.object({
    kind: z.literal("voice-correction"),
    correction: z.string().min(1),
    retired: z.array(z.string()),
    /** The guesses that rest on the sample (ADR 0123), and the names an agent had confirmed from the voice alone (ADR 0118). */
    reopened: z.array(z.string()).optional(),
});
export type VoiceCorrectionAction = z.infer<typeof voiceCorrectionActionSchema>;

/**
 * `items recheck` took back what answers of the past had named outside the clip of their question (ADR 0116). The entry has the same
 * token in every meeting of one run, and `items recheck --undo <token>` finds it.
 */
export const answerRecheckActionSchema = z.object({
    kind: z.literal("answer-recheck"),
    /** The ranges that an answer had confirmed and that hold only their played lines now, or none. */
    opened: z.array(z.string()),
    /** The guesses that an answer had raised, back in their state before it. */
    lowered: z.array(z.string()),
    /** The questions that are open again: an answer had settled them, or its own clip plays none of their lines. */
    asked: z.array(z.string()),
});
export type AnswerRecheckAction = z.infer<typeof answerRecheckActionSchema>;

export const journalActionSchema = z.discriminatedUnion("kind", [
    ...DECISION_ACTION_OPTIONS,
    revertActionSchema,
    commentActionSchema,
    voiceCorrectionActionSchema,
    answerRecheckActionSchema,
]);
export type JournalAction = z.infer<typeof journalActionSchema>;

const knownJournalKinds = new Set<string>([
    ...journalActionSchema.options.map((option) => option.shape.kind.value),
    "unsupported",
]);
const unsupportedJournalAction = z.object({ kind: z.literal("unsupported"), name: z.string().min(1) });
/** Reading a newer action preserves its history without pretending this build can execute or undo it. */
const savedJournalActionSchema = z.preprocess(
    (value) => {
        if (
            typeof value === "object" &&
            value !== null &&
            "kind" in value &&
            typeof value.kind === "string" &&
            value.kind.length > 0 &&
            !knownJournalKinds.has(value.kind)
        ) {
            return { kind: "unsupported", name: value.kind };
        }
        return value;
    },
    z.union([
        journalActionSchema,
        setFieldsAction.extend({ seats: storedMeetingSeatsSchema.optional() }),
        unsupportedJournalAction,
    ])
);

/** One item a decision changed: its state before (absent: the decision made it) and after (absent: it removed it). */
export const itemChangeSchema = z.object({
    id: z.string(),
    before: meetingItemSchema.optional(),
    after: meetingItemSchema.optional(),
});
export type ItemChange = z.infer<typeof itemChangeSchema>;

/** A speaker label's name before and after (absent: the source's own label). */
export const labelChangeSchema = z.object({
    label: z.string(),
    before: z.string().optional(),
    after: z.string().optional(),
});
export type LabelChange = z.infer<typeof labelChangeSchema>;

/** A speaker assignment a decision added, changed or removed: before (absent: it made it) and after (absent: gone). */
export const assignmentChangeSchema = z.object({
    id: z.string(),
    before: speakerAssignmentSchema.optional(),
    after: speakerAssignmentSchema.optional(),
});
export type AssignmentChange = z.infer<typeof assignmentChangeSchema>;

/** The meeting fields a `set` changes; each is one value of the record, put back whole by an Undo. */
export const MEETING_FIELDS = ["project", "title", "labels", "seats"] as const;

/** One meeting field a decision changed, before and after (absent: no value). */
export const fieldChangeSchema = z.object({
    field: z.enum(MEETING_FIELDS),
    before: z.union([z.string(), z.array(z.string()), storedMeetingSeatsSchema]).optional(),
    after: z.union([z.string(), z.array(z.string()), storedMeetingSeatsSchema]).optional(),
});
export type FieldChange = z.infer<typeof fieldChangeSchema>;

export const SKIP_NEEDS = ["speaker", "proposed", "listen", "nothing"] as const;

/**
 * An item a decision named and left, with the reason. `needs`: what decides it, a `speaker` or `proposed` value, or an
 * answer by ear (`listen`); `nothing` when it is decided that way already, which is no failure.
 */
export const skipSchema = z.object({ id: z.string(), reason: z.string(), needs: z.enum(SKIP_NEEDS).optional() });
export type DecisionSkip = z.infer<typeof skipSchema>;

/** A dictionary level, as `MeetingsConfigStore` names it (`DictionaryScope`). */
const dictionaryScopeSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("global") }),
    z.object({ kind: z.literal("project"), project: z.string().min(1) }),
]);

/** One dictionary entry a decision wrote (`after`) or took back (`before`), so its Undo can do the reverse. */
export const dictionaryChangeSchema = z.object({
    scope: dictionaryScopeSchema,
    before: dictionaryEntrySchema.optional(),
    after: dictionaryEntrySchema.optional(),
});
export type DictionaryChange = z.infer<typeof dictionaryChangeSchema>;

/**
 * One line of the journal: who decided what on a meeting, when and why, and everything it changed, so its token
 * undoes exactly it. `decided`: the items it decided (their status or decision time changed); `settled`: the
 * look-alike questions an answer settled; `corrections`: the ledger lines it wrote; `fields`: the meeting's own fields
 * it changed (`set`); `assignments`: the speaker assignments it changed (`assign`).
 */
export const journalEntrySchema = z.object({
    token: z.string().min(1),
    at: z.string().min(1),
    meeting: z.string().min(1),
    /** The immediate source record of a copied journal entry; older entries have no copy provenance. */
    copiedFrom: z.string().min(1).optional(),
    /** An actor kind a newer build wrote reads as `unknown`, so its entry still reads and its token still reverts. */
    actor: savedDecisionActorSchema,
    reason: z.string().optional(),
    action: savedJournalActionSchema,
    /** The question it decided (an answer, a skip, a split) or gave back (the Undo of one). */
    question: z.string().optional(),
    decided: z.array(z.string()).default([]),
    settled: z.array(z.string()).default([]),
    skipped: z.array(skipSchema).default([]),
    changes: z.array(itemChangeSchema).default([]),
    labels: z.array(labelChangeSchema).default([]),
    fields: z.array(fieldChangeSchema).optional(),
    /** The speaker assignments it changed (`assign`, or the Undo of one); absent when it changed none. */
    assignments: z.array(assignmentChangeSchema).optional(),
    corrections: z.array(correctionSchema).default([]),
    /** The dictionary entries it wrote or took back; absent when it changed none (and in entries older than it). */
    dictionary: z.array(dictionaryChangeSchema).optional(),
    voices: z
        .array(
            z.object({
                project: z.string(),
                person: z.string(),
                model: z.string(),
                source: sourceSchema.optional(),
                owner: ownerSchema.optional(),
                id: idSchema.optional(),
                token: z.string().optional(),
                item: z.string().optional(),
                origin: z.enum(["answer", "confirm", "assign"]).optional(),
                acquiredBy: z.enum(["live", "backfill"]).optional(),
                before: voicePrintSchema.optional(),
                after: voicePrintSchema,
            })
        )
        .optional(),
});
export type JournalEntry = z.infer<typeof journalEntrySchema>;

/** An entry as `read` lists it: `revertedBy` names the later entry that gave back every item it decided. */
export type JournalReadEntry = JournalEntry & { revertedBy?: string };

/**
 * What a saved answer leaves to ask back, once: a short question and its choices. A choice with an `action` is made by
 * sending that action as a decision; the choice without one keeps what was saved, so nothing has to be sent for it.
 * `as-suggested`: the comment agrees with the suggestion, and the answer picks something else. `new-person`: the answer
 * is a one-word name of nobody known, so it stayed a comment.
 */
export const answerCheckSchema = z.object({
    kind: z.enum(["as-suggested", "new-person"]),
    message: z.string(),
    choices: z.array(z.object({ label: z.string(), action: answerActionSchema.optional() })).min(2),
});
export type AnswerCheck = z.infer<typeof answerCheckSchema>;

/** What a decision did: its saved entry, or none when it changed nothing; and what it left, with the reason. */
export interface Decided {
    entry?: JournalEntry;
    skipped: DecisionSkip[];
    /** Notes the action wrote besides its skips (an added finding's transcript anchor that did not match). */
    warnings?: string[];
    /** What the saved answer leaves to ask back, once: the client shows it and sends the picked choice's action. */
    check?: AnswerCheck;
}
