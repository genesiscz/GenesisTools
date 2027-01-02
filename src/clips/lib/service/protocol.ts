import { defineApi, defineMethod } from "@genesiscz/utils/api-descriptor";
import { STYLE_METHODS } from "@genesiscz/utils/recording-editor/style-library/methods";
import { z } from "zod";
import { activitySchema } from "../activity";
import { AUDIENCES } from "../audience/levels";
import { CANDIDATE_STATES, candidateSchema, candidatesFileSchema } from "../candidates";
import { wordsStateSchema } from "../caption-hear";
import { CLIP_PLATFORMS, clipChannelSchema, publicationSchema } from "../channels";
import { clipSchema } from "../clip";
import { dangerSchema } from "../danger";
import { EFFECT_GROUPS } from "../effect-groups";
import { COMES } from "../effect-settings";
import { exportSoundSchema } from "../export-loudness";
import { boxSchema } from "../facts";
import { MEASURE_GROUPS, measurePlanSchema } from "../measure/plan";
import { signalsFileSchema } from "../measure/results";
import { notesSchema } from "../notes";
import { NOTE_KINDS } from "../notes-ask";
import { postChoiceChangeSchema, postChoiceSchema } from "../post-choice";
import { draftRowSchema, missingWordsSchema, prepareRunSchema } from "../prepare/state";
import { previewSpanSchema } from "../preview";
import { publisherRowSchema } from "../publishers/accounts";
import { postViewSchema } from "../publishers/post-place";
import { postPreviewSchema, postRequestSchema } from "../publishers/post-preview";
import { toldSchema } from "../reader/reader-check";
import { shownSceneSchema } from "../scenes/shown";
import { titlesSchema } from "../titles";
import { audienceMethods } from "./areas/audience/protocol";
import { shownAudienceSchema } from "./areas/audience/shape";
import { browseMethods } from "./areas/browse/protocol";
import { clipsMethods } from "./areas/clips/protocol";
import { compilationMethods } from "./areas/compilation/protocol";
import { exportMethods } from "./areas/export/protocol";
import { jobMethods } from "./areas/job/protocol";
import { momentsMethods } from "./areas/moments/protocol";
import { postPlanMethods } from "./areas/post-plan/protocol";
import { recordingMethods } from "./areas/recording/protocol";
import { settingsMethods } from "./areas/settings/protocol";
import { shapeMethods } from "./areas/shape/protocol";
import { todayMethods } from "./areas/today/protocol";
import { videoPostMethods } from "./areas/video-post/protocol";
import { watchMethods } from "./areas/watch/protocol";
import { wordsMethods } from "./areas/words/protocol";
import { captionMethods } from "./captions-protocol";
import { itemMethods } from "./item-protocol";
import { layoutMethods } from "./layout-protocol";
import { pieceMethods } from "./piece-protocol";
import { shape } from "./shape";
import { studioMethods } from "./studio-protocol";
import { shownTrimSchema, trimMethods } from "./trim-protocol";
import { effectReportSchema, shownLookSchema, shownProposalSchema, tuneMethods } from "./tune-protocol";

/**
 * The protocol of the Clips window: newline-delimited JSON-RPC 2.0 on `<clips-service>/service.sock`
 * (`tools clips serve`). A client says `hello`, then `subscribe` (the transport answers it) to hear the
 * notifications, `job`, `changed` and `prepare`. `__fixtures__/protocol.json` holds one example reply per method and event.
 */

export const CLIPS_PROTOCOL = 1;

export const CLIPS_ERRORS = { notFound: -32001, refused: -32002, notReady: -32003, changedInEditor: -32004 } as const;

export const JOB_KINDS = [
    "recording.open",
    /** Reads what the streamer does. A cancelled one goes on where it was when it is asked for again. */
    "recording.measure",
    /** Claude reads its words. A cancelled one goes on with the next piece when it is asked for again. */
    "recording.read",
    /** This Mac writes down the whole recording, part by part. A stopped one goes on with the next part. */
    "recording.transcribe",
    "clip.cut",
    /** Makes a clip of a file or of the address of a clip. Its steps come as a job "prepare" of their own. */
    "clip.add",
    /** The parts of what was chosen in Browse, one after the other. Its `target.url` is the take. */
    "browse.take",
    "clip.scan",
    "clip.propose",
    "clip.transcribe",
    "clip.export",
    "clip.preview",
    /** The chat of a recording, and its moments again with it. An hour for a long stream on Kick. */
    "recording.chat",
    /** Two seconds of the clip with a caption style; the style is in `target.url`. */
    "captions.preview",
    /** Two seconds of the clip with a word hidden by a mix; the mix is in `target.url`. */
    "audience.preview",
    /** The pictures of the styles, for all clips. */
    "captions.pictures",
    "clip.titles",
    "clip.notes",
    "clip.pair",
    "clip.point",
    /** A whole preparation. `target` and `message` say its step now, and the event `prepare` tells the rest. */
    "prepare",
    "clip.quality",
    /** Loads the movie of a clip again, after it was moved or deleted. */
    "clip.movie",
    /** Some seconds more of the recording for a clip that a person opened. It runs when nothing else is to do. */
    "clip.ahead",
    /** One part of a video that is made from a script. Its `target.url` is `<video>/<sentence>/<part>`. */
    "studio.part",
    /** Joins the parts to the movie of a clip. */
    "studio.build",
    /** The writer and the reading judge of a video that is made from a script. Both ask the model of the subscription. */
    "studio.write",
    "studio.judge",
    /** Loads the model of a voice to this Mac. Its `target.url` is `<provider>/<model>`. */
    "voice.load",
    /** Renders the clips of a compilation that changed and joins all of them. Its `target.url` is the compilation. */
    "compilation.build",
    /** The finished file of a compilation. */
    "compilation.export",
    /** Waits for the person in the browser. Its `target.url` is `<channel>/<platform>`. */
    "publisher.connect",
    /** Its `target.url` is the platform. */
    "post.start",
    /** The clock found a post whose time has come. It names the clip and the site, and the record of the post says the rest. */
    "post.due",
] as const;
export type JobKind = (typeof JOB_KINDS)[number];

/** `queued` waits for the heavy job before it: one runs at a time. */
export const JOB_STATES = ["queued", "running", "done", "failed", "cancelled"] as const;
export type JobState = (typeof JOB_STATES)[number];

export const jobSchema = z.object({
    id: z.string(),
    kind: z.enum(JOB_KINDS),
    label: z.string(),
    /** 0..1, or null while nothing measures it. */
    progress: z.number().min(0).max(1).nullable(),
    state: z.enum(JOB_STATES),
    /** What happens now, why it waits, or why it failed: a sentence for a person. */
    message: z.string().nullable(),
    /** The words of the program or the site about a failure, for "Details". Null when the message says all of it. */
    details: z.string().nullable().default(null),
    /** What the job is about, so a window can mark the row. */
    target: z.object({ vodId: z.string().optional(), clipId: z.string().optional(), url: z.string().optional() }),
    /** What it made, when it is done. */
    result: z
        .object({
            vodId: z.string().optional(),
            clipId: z.string().optional(),
            path: z.string().optional(),
            /** An export says how loud the clip was and how loud its file is now. */
            loudness: exportSoundSchema.optional(),
            /** An export of a movie that lost parts says so in one sentence. */
            lost: z.string().optional(),
        })
        .nullable(),
    createdAt: z.string(),
    finishedAt: z.string().nullable(),
});
export type Job = z.infer<typeof jobSchema>;

export const CHANGED_WHAT = [
    ...(["recording", "clip", "channels", "effects", "post", "work", "streamer", "studio", "compilation"] as const),
] as const;

export const changedSchema = z.object({ what: z.enum(CHANGED_WHAT), id: z.string().nullable() });
export type Changed = z.infer<typeof changedSchema>;

export const SERVICE_EVENTS = ["job", "changed", "prepare"] as const;
export const NOTIFICATION_SCHEMAS = { job: jobSchema, changed: changedSchema, prepare: prepareRunSchema } as const;

const count = z.number().int().nonnegative();
const id = z.string().min(1);
/** A rendition of the site ("480p"); left out, the best one is loaded. */
const quality = z.string().min(1).optional();
const jobAnswer = z.object({ job: jobSchema });
const empty = z.object({}).strict();

export const overviewSchema = z.object({
    streamers: z.array(
        z.object({
            slug: z.string(),
            name: z.string(),
            /** The profile's clipping policy; null without a profile folder or a profile. */
            verdict: z.string().nullable(),
            program: z.string().nullable(),
            recordings: count,
            /** Candidates nobody decided yet. */
            candidates: count,
            clips: count,
        })
    ),
    channels: z.array(clipChannelSchema),
    publications: z.array(publicationSchema),
    recordings: z.array(
        z.object({
            id: z.string(),
            url: z.string(),
            title: z.string(),
            streamer: z.string().nullable(),
            site: z.enum(["twitch", "kick", "youtube"]),
            durationSec: z.number(),
            /** Candidates that are not dropped: the numbered spikes of the timeline. */
            spikes: count,
            candidates: z.object({ new: count, kept: count, dropped: count }),
            foundAt: z.string(),
        })
    ),
    clips: z.array(
        z.object({
            id: z.string(),
            title: z.string(),
            streamer: z.string().nullable(),
            durationSec: z.number(),
            movie: z.string(),
            createdAt: z.string(),
            /** Where it starts in its recording; null for a clip that came as a file. */
            fromSec: z.number().nullable(),
            proposals: z.object({ proposed: count, accepted: count, dropped: count }),
        })
    ),
    /** The clips that `prepare` made, the newest source first and in it the best first. They are in `clips` too. */
    drafts: z.array(draftRowSchema),
});
export type Overview = z.infer<typeof overviewSchema>;

const postSchema = postChoiceSchema.omit({ version: true });
const notesAnswer = notesSchema.omit({ version: true });

export const clipDetailSchema = z.object({
    clip: clipSchema,
    /** A word that can get the channel punished (danger.ts); null when nothing was found. */
    danger: dangerSchema.nullable().default(null),
    facts: z.object({
        scanned: z.boolean(),
        sensors: z.array(z.object({ id: z.string(), version: z.number().int() })),
        /** Facts per kind (`head`, `word`, …). */
        counts: z.record(z.string(), count),
        webcam: boxSchema.nullable(),
        /** A second at which his face is seen well, for small pictures of the clip. */
        faceSec: z.number().nullable().optional(),
    }),
    /** The saved list; empty until `clip.propose` or `proposal.set` ran. */
    proposals: z.array(shownProposalSchema),
    /** Where the camera, the game and the overlays stand over the clip. Empty until the clip was scanned. */
    spans: z.array(shownSceneSchema),
    /** The big switches, with what each can be in this clip. */
    look: shownLookSchema,
    /**
     * Every effect that is switched on: why it came or not. Null: ask clip.explain. To work it out takes up to two seconds
     * on a busy Mac, and the page of the clip and each change of it waited for that (2026-12-28).
     */
    effects: z.array(effectReportSchema).nullable(),
    /** What an undo would take back and a redo would do again, in words; null when the tool does not know. */
    undo: z.string().nullable(),
    redo: z.string().nullable(),
    /** Goes up with each save of the edit, whoever made it. Null: the clip has no edit that was read. */
    revision: z.number().int().nullable().default(null),
    /** The ends of the clip; null when its movie cannot be read. */
    trim: shownTrimSchema.nullable(),
    transcript: z.boolean(),
    /** The words of the clip are broken. `clip.transcribe` hears it again, after a person's yes. Null: they are good. */
    words: wordsStateSchema.nullable().default(null),
    exports: z.array(z.string()),
    /** The saved hooks and title; null until `clip.titles` ran. */
    titles: titlesSchema.nullable(),
    /** The words that stand over the first seconds now, whoever wrote them. Null: none. */
    hook: z.object({ text: z.string(), fromSec: z.number(), toSec: z.number() }).nullable().default(null),
    /** What a person chose instead. */
    post: postSchema,
    /** What Claude wrote down about the clip, and the claims that a person checked. */
    notes: notesAnswer,
    /** The story that a reader found in his words: what carries it, and the parts that tell it short. Null: none. */
    told: toldSchema.nullable().default(null),
    /** Who may watch it, and every rude word by itself. Null: nobody scanned the clip. */
    audience: shownAudienceSchema.nullable().default(null),
    /** A window that the scan found and nobody has judged yet: is it the webcam of this streamer? */
    webcam: z.object({ streamer: z.string(), box: boxSchema, fromSec: z.number(), toSec: z.number() }).nullable(),
    /** The other shape that was asked for with a `format`. Everything above is as it is in that one. Null: the clip itself. */
    shape: z
        .object({
            format: z.string(),
            /** Its edit file, which the tools of the recording editor open. */
            edit: z.string(),
            /** What somebody changed on it by himself, so it does not follow the clip any more: "the zooms". */
            byHand: z.array(z.string()),
            /** Effects of the clip that have no place in this shape, with the reason. */
            left: z.array(z.string()),
        })
        .nullable()
        .default(null),
});
export type ClipDetail = z.infer<typeof clipDetailSchema>;

export const effectRowSchema = z.object({
    id: z.string(),
    title: z.string(),
    about: z.string(),
    group: z.enum(EFFECT_GROUPS),
    kind: z.enum(["effect", "warning"]),
    on: z.boolean(),
    /** "always": in every clip, at its best place, also where its condition does not hold. */
    comes: z.enum(COMES).default("when-it-fits"),
    /** Whether "always" can be chosen: a warning, a layout and a cut only come where they fit. */
    mayAlways: z.boolean().default(false),
    offAtFirst: z.boolean(),
    /** Why it is off at first; null for an effect that is on from the start. */
    whyOff: z.string().nullable(),
    /** What the drops taught it for the streamer of the request; null without a streamer. */
    learned: z.object({ accepted: count, dropped: count, droppedInARow: count }).nullable(),
    silent: z.boolean(),
});
export type EffectRow = z.infer<typeof effectRowSchema>;

const webcamSchema = z.object({ streamer: z.string(), box: boxSchema.nullable() });
const webcamSeenSchema = z.object({
    clipId: z.string(),
    movie: z.string(),
    atSec: z.number(),
    box: boxSchema.nullable(),
});

export const clipsApi = defineApi({
    id: "clips-service",
    global: "clips",
    title: "Clips service",
    summary: "What the Clips window reads and does: recordings, candidates, clips, proposals, exports, channels.",
    methods: [
        ...tuneMethods(clipDetailSchema, jobSchema),
        ...captionMethods(clipDetailSchema, jobSchema),
        ...trimMethods(clipDetailSchema),
        ...pieceMethods(clipDetailSchema),
        ...itemMethods(clipDetailSchema),
        ...layoutMethods(clipDetailSchema, jobSchema),
        ...clipsMethods(jobSchema),
        ...todayMethods,
        ...browseMethods(jobSchema),
        ...watchMethods,
        ...wordsMethods,
        ...audienceMethods(clipDetailSchema, jobSchema),
        ...shapeMethods(clipDetailSchema),
        ...jobMethods(jobSchema),
        ...recordingMethods(jobSchema),
        ...momentsMethods,
        ...settingsMethods,
        ...studioMethods,
        ...compilationMethods,
        ...videoPostMethods,
        ...postPlanMethods(jobSchema),
        ...exportMethods,
        ...STYLE_METHODS,
        defineMethod({
            name: "hello",
            params: z.object({ protocol: z.number().int() }),
            result: z.object({ protocol: z.number().int(), methods: z.array(z.string()), version: z.string() }),
            doc: "Checks the protocol number; another one is refused.",
            effect: "read",
        }),
        defineMethod({
            name: "overview",
            params: empty,
            result: overviewSchema,
            doc: "Streamers, channels, recordings and clips.",
            effect: "read",
        }),
        defineMethod({
            name: "recording.open",
            params: z.object({ url: z.string().url() }),
            result: jobAnswer,
            doc: "Finds the moments of a recording and builds its activity timeline, as a job.",
            effect: "reversible",
        }),
        defineMethod({
            name: "recording.activity",
            params: z.object({ vodId: id }),
            result: activitySchema,
            doc: "The saved activity file. Without one the call fails with notFound: run recording.open.",
            effect: "read",
        }),
        defineMethod({
            name: "recording.measure",
            params: z.object({
                vodId: id,
                groups: z.array(z.enum(MEASURE_GROUPS)).min(1),
                /** Only says how long it would take, also when that is less than a minute. */
                planOnly: z.literal(true).optional(),
                confirmed: z.literal(true).optional(),
            }),
            result: z.object({ plan: measurePlanSchema.extend({ say: z.string() }), job: jobSchema.nullable() }),
            doc: "Reads the voice, the game or the face of the streamer over the whole recording. A run of a minute or more answers its plan and no job until the call says confirmed; plan.say is the sentence for the person. Stop it with job.cancel; the same call goes on where it was.",
            effect: "reversible",
        }),
        defineMethod({
            name: "recording.signals",
            params: z.object({ vodId: id }),
            result: signalsFileSchema,
            doc: "What was measured: every signal with its moments, or with the reason why it is missing. Without a measurement the call fails with notFound.",
            effect: "read",
        }),
        defineMethod({
            name: "recording.stream",
            params: z.object({ vodId: id }),
            result: z.object({ url: z.string().url(), previewUrl: z.string().url() }),
            doc: "The HLS address the window plays the recording from, asked anew each time because sites sign it for hours. A site without one (YouTube) is refused.",
            effect: "read",
        }),
        defineMethod({
            name: "recording.candidates",
            params: z.object({ vodId: id }),
            result: candidatesFileSchema.extend({ nothingBecause: z.string().nullable() }),
            doc: "The candidates of a recording. nothingBecause is the sentence for the person when it can have none, as with a stream that shows only a poster.",
            effect: "read",
        }),
        defineMethod({
            name: "candidate.set",
            params: z.object({ vodId: id, id, state: z.enum(CANDIDATE_STATES) }),
            result: z.object({ candidate: candidateSchema }),
            doc: "Keeps, drops or reopens a candidate.",
            effect: "reversible",
        }),
        defineMethod({
            name: "clip.cut",
            params: z.union([
                z.object({ vodId: id, candidateId: id, quality }).strict(),
                z
                    .object({ vodId: id, fromSec: z.number().nonnegative(), toSec: z.number().positive(), quality })
                    .strict(),
            ]),
            result: jobAnswer,
            doc: "Loads one moment as a clip, as a job. A range that is no candidate becomes one. Never transcribes.",
            effect: "reversible",
        }),
        defineMethod({
            name: "clip.get",
            params: z.object({ clipId: id, format: shape }),
            result: clipDetailSchema,
            doc: "A clip with its facts summary, proposals, exports and whether it has words.",
            effect: "read",
        }),
        defineMethod({
            name: "clip.scan",
            params: z.object({ clipId: id }),
            result: jobAnswer,
            doc: "Runs the sensors on the clip, as a job.",
            effect: "reversible",
        }),
        defineMethod({
            name: "clip.point",
            params: z.object({
                clipId: id,
                /** The click, 0..1 of the source picture from its top left corner. */
                x: z.number().min(0).max(1),
                y: z.number().min(0).max(1),
                atSec: z.number().nonnegative(),
                /** The height of the thing, a share of the picture's height; 0.12 without it. */
                size: z.number().min(0.02).max(0.9).optional(),
                forSec: z.number().min(0.5).max(60).optional(),
            }),
            result: jobAnswer,
            doc: "Follows the thing under a click, as a job, and asks the director again: a circle or an arrow can go with it.",
            effect: "reversible",
        }),
        defineMethod({
            name: "clip.propose",
            params: z.object({ clipId: id }),
            result: jobAnswer,
            doc: "Asks the director for proposals, as a job.",
            effect: "reversible",
        }),
        defineMethod({
            name: "proposal.set",
            params: z.object({
                clipId: id,
                format: shape,
                ids: z.array(id).min(1),
                state: z.enum(["accepted", "dropped", "proposed"]),
                replace: z.literal(true).optional(),
            }),
            result: clipDetailSchema.extend({
                changed: z.array(z.string()),
                unchanged: z.array(z.string()),
                warnings: z.array(z.string()),
            }),
            doc: "Accepts proposals (writes them into the edit) or puts them aside. An accepted one that is dropped or proposed again goes out of the edit. An id may name a version as <id>:<version>; `replace` writes it over what somebody changed in the editor.",
            effect: "reversible",
        }),
        defineMethod({
            name: "clip.undo",
            params: z.object({ clipId: id, format: shape }),
            result: clipDetailSchema.extend({ warnings: z.array(z.string()) }),
            doc: "Takes back the last change of the clip's edit, with the switches and values that belonged to it. With a format it is the last change of the clip in that shape.",
            effect: "reversible",
        }),
        defineMethod({
            name: "clip.transcribe",
            params: z.object({ clipId: id, confirmed: z.literal(true).optional() }),
            result: z.discriminatedUnion("status", [
                z.object({ status: z.literal("present") }),
                z.object({ status: z.literal("confirm"), durationSec: z.number(), reason: z.string() }),
                z.object({ status: z.literal("started"), job: jobSchema }),
            ]),
            doc: "Transcribes the clip's sound on this Mac, only with confirmed: true, which a person gives. With broken words (`words.hearAgain` of the clip) it hears the clip again and takes the better words.",
            effect: "reversible",
            reaches: ["user"],
        }),
        defineMethod({
            name: "clip.check",
            params: z.object({
                clipId: id,
                channelId: id,
                platform: z.enum(CLIP_PLATFORMS).optional(),
                caption: z.string().optional(),
            }),
            result: z.object({
                verdict: z.enum(["ready", "refused", "no-rules"]),
                findings: z.array(
                    z.object({
                        rule: z.string(),
                        status: z.enum(["ok", "missing", "check"]),
                        message: z.string(),
                        submit: z.object({ how: z.enum(["form", "email"]), to: z.string() }).optional(),
                    })
                ),
                suggestedCaption: z.string(),
                /** The file that was checked: the newest export, else the clip's movie. */
                movie: z.string(),
            }),
            doc: "Checks a clip against the programme rules of its streamer.",
            effect: "read",
        }),
        defineMethod({
            name: "clip.titles",
            params: z.object({ clipId: id, again: z.boolean().optional() }),
            result: jobAnswer,
            doc: "Three hooks and a title from Claude on a subscription account, as a job; `clip.get` reads them.",
            effect: "reversible",
            reaches: ["user"],
        }),
        defineMethod({
            name: "clip.pair",
            params: z
                .object({ clipId: id, others: z.array(id).min(1).max(4), as: z.enum(["same-moment", "earlier-try"]) })
                .strict(),
            result: jobAnswer,
            doc: "Puts other clips beside this one, as a job, and proposes anew: the same moment from other streamers (lined up by clock and sound), or an earlier try of the same thing (the first of `others`).",
            effect: "reversible",
        }),
        defineMethod({
            name: "clip.notes",
            params: z.object({ clipId: id, kind: z.enum(NOTE_KINDS) }).strict(),
            result: jobAnswer,
            doc: "Asks Claude on a subscription account for rare words (cards), a joke in a pause (voice) or sentences to check (claims), as a job, and proposes anew; `clip.get` reads them.",
            effect: "reversible",
            reaches: ["user"],
        }),
        defineMethod({
            name: "clip.notes.check",
            params: notesSchema.shape.checks.unwrap().element.extend({ clipId: id }).strict(),
            result: z.object({ notes: notesAnswer }),
            doc: "Saves what a person found about a claim, with the page that shows it; the effect fact-check stamps it. A second answer for the same claim replaces the first.",
            effect: "reversible",
        }),
        defineMethod({
            name: "clip.post.set",
            params: postChoiceChangeSchema.extend({ clipId: id }).strict(),
            result: z.object({ post: postSchema }),
            doc: "Saves the title that a person typed the words of the hook that they picked, and the draft of the post while they type. A field that is left out stays; null gives the model's title back.",
            effect: "reversible",
        }),
        defineMethod({
            name: "streamer.webcam.get",
            params: z.object({ streamer: id }).strict(),
            result: webcamSchema.extend({ seen: webcamSeenSchema.nullable() }),
            doc: "Where the webcam of a streamer stands in the picture, as a person confirmed it; null when nobody did. `seen`: a second of his newest clip, with the window that the app takes for his webcam.",
            effect: "read",
        }),
        defineMethod({
            name: "streamer.webcam.set",
            params: z.object({ streamer: id, box: boxSchema.nullable(), clipId: id.optional() }).strict(),
            result: webcamSchema.extend({ rescan: z.boolean() }),
            doc: "Saves where the webcam stands. With the clip that asked, null says that its window is no webcam, and its facts follow; without a clip, null forgets every answer. `rescan`: the person pointed at another place, so run clip.scan and then clip.propose.",
            effect: "reversible",
        }),
        defineMethod({
            name: "clip.export",
            params: z.object({
                clipId: id,
                variant: z.string().optional(),
                /** The level of the account that it is for. */
                audience: z.enum(AUDIENCES).optional(),
            }),
            result: jobAnswer,
            doc: "Renders the edit at 1080x1920, as a job. `variant` (<proposal>:<version>) is accepted into the edit first. With `audience` it makes the version for an account of that level beside the clip's own movie, and the clip does not change; a clip that is strict enough is exported as it is.",
            effect: "reversible",
        }),
        defineMethod({
            name: "clip.preview",
            params: z.object({ clipId: id, proposalId: id.optional() }),
            result: z.discriminatedUnion("status", [
                z.object({ status: z.literal("ready"), path: z.string(), spans: z.array(previewSpanSchema) }),
                z.object({ status: z.literal("started"), job: jobSchema }),
            ]),
            doc: "The edit as a small 9:16 movie, or the part around one proposal with that proposal in it. Ready from the cache while the edit is the same, else a job; ask again when it is done. The edit never changes.",
            effect: "read",
        }),
        defineMethod({
            name: "prepare.start",
            params: z.object({
                source: z.string().min(1),
                count: z.number().int().min(1).max(20).optional(),
                fromSec: z.number().nonnegative().optional(),
                toSec: z.number().positive().optional(),
                maxMinutes: z.number().positive().optional(),
            }),
            result: z.object({ run: prepareRunSchema }),
            doc: "Makes drafts from the best moments of a source: a streamer's name or slug (the newest recording), a channel, a recording's address, or a folder of downloaded clips. A stopped or failed one goes on, and nothing is made twice. Follow it with the event prepare.",
            effect: "reversible",
            reaches: ["user"],
        }),
        defineMethod({
            name: "prepare.status",
            params: empty,
            result: z.object({ runs: z.array(prepareRunSchema) }),
            doc: "The preparations of this service run, then the saved ones (their id is the source's id).",
            effect: "read",
        }),
        defineMethod({
            name: "prepare.stop",
            params: z.object({ runId: id }),
            result: z.object({ run: prepareRunSchema }),
            doc: "Stops a running preparation. What is done stays, and prepare.start goes on from there.",
            effect: "reversible",
        }),
        defineMethod({
            name: "prepare.words",
            params: z.object({
                sourceId: id,
                also: z.array(id).max(200).optional(),
                confirmed: z.literal(true).optional(),
            }),
            result: z.discriminatedUnion("status", [
                z.object({ status: z.literal("present") }),
                z.object({ status: z.literal("confirm"), words: missingWordsSchema, question: z.string() }),
                z.object({ status: z.literal("started"), run: prepareRunSchema }),
            ]),
            doc: "The words of all prepared clips that have none, as one question, also for the other sources in `also`; with confirmed: true, which a person gives, it transcribes them one after the other and adds the titles, hooks and captions to clips nobody changed.",
            effect: "reversible",
            reaches: ["user"],
        }),
        defineMethod({
            name: "draft.set",
            params: z.object({ clipId: id, state: z.enum(["draft", "picked", "dropped"]) }),
            result: z.object({ draft: draftRowSchema }),
            doc: "Picks or drops a prepared clip, or puts it back. A picked one gets its best picture as a job clip.quality; clip.export waits for that too.",
            effect: "reversible",
        }),
        defineMethod({
            name: "publication.add",
            params: z.object({
                clipId: id,
                channelId: id,
                platform: z.enum(CLIP_PLATFORMS),
                url: z.string().url().optional(),
                submitted: z.boolean().optional(),
            }),
            result: z.object({ publication: publicationSchema }),
            doc: "Records by hand that a clip was published. Nothing is posted.",
            effect: "reversible",
        }),
        defineMethod({
            name: "publication.count",
            params: z.object({ clipId: id, platform: z.enum(CLIP_PLATFORMS) }),
            result: z.object({ publication: publicationSchema, counted: z.boolean() }),
            doc: "Reads the views of one published clip now, from its public link. counted is false when the site gives no number; then a person writes it with publication.views.",
            effect: "reversible",
        }),
        defineMethod({
            name: "publication.views",
            params: z.object({ clipId: id, platform: z.enum(CLIP_PLATFORMS), count: z.number().int().nonnegative() }),
            result: z.object({ publication: publicationSchema }),
            doc: "Writes the view count that somebody read on the page of the post, for a site that gives none.",
            effect: "reversible",
        }),
        defineMethod({
            name: "channel.add",
            params: z
                .object({
                    name: z.string().trim().min(1),
                    accounts: z.array(z.object({ platform: z.enum(CLIP_PLATFORMS), url: z.url() })).min(1),
                })
                .strict(),
            result: z.object({ channel: clipChannelSchema }),
            doc: "Makes an account that clips can go to: its name and the address of its page on each site. It signs nobody in.",
            effect: "reversible",
        }),
        defineMethod({
            name: "publisher.list",
            params: empty,
            result: z.object({ publishers: z.array(publisherRowSchema) }),
            doc: "The ways to post, what each can do, how an account is connected and which channels are. Reads saved data only.",
            effect: "read",
        }),
        defineMethod({
            name: "publisher.connect",
            params: z.object({
                publisher: id,
                channelId: id,
                /** Absent: the publisher's first platform. */
                platform: z.enum(CLIP_PLATFORMS).optional(),
                method: id,
                /** The answers to the method's fields. An app field that is saved already can stay out. */
                values: z.record(z.string(), z.string()),
            }),
            result: jobAnswer,
            doc: "Signs a channel's account in, as a job that waits for the person in the browser. The login goes into the vault.",
            effect: "reversible",
            reaches: ["user"],
        }),
        defineMethod({
            name: "publisher.disconnect",
            params: z.object({ channelId: id, platform: z.enum(CLIP_PLATFORMS) }),
            result: z.object({ removed: z.boolean() }),
            doc: "Forgets the login of a channel's account.",
            effect: "reversible",
        }),
        defineMethod({
            name: "post.preview",
            params: postRequestSchema,
            result: z.object({ preview: postPreviewSchema }),
            doc: "Exactly what would go out: picture, caption, choices, account and every check. Sends nothing. Ask again after each change.",
            effect: "read",
        }),
        defineMethod({
            name: "post.start",
            params: postRequestSchema.extend({ fingerprint: id, confirmed: z.literal(true) }),
            result: jobAnswer,
            doc: "Posts the shown preview, as a job. confirmed: true comes from a person's click on that preview, never from an agent. Another post than the shown one, a clip that is there already and a failed check are refused. A stopped upload goes on.",
            effect: "destructive",
            reaches: ["user"],
        }),
        defineMethod({
            name: "post.status",
            params: z.object({ clipId: id.optional(), ask: z.literal(true).optional() }),
            result: z.object({ posts: z.array(postViewSchema) }),
            doc: "What happened to the posts. With ask: true it asks the sites, which may renew a login; it never sends anything.",
            effect: "reversible",
        }),
        defineMethod({
            name: "post.finish",
            params: z.object({ clipId: id, platform: z.enum(CLIP_PLATFORMS), url: z.string().url().nullable() }),
            result: z.object({ post: postViewSchema }),
            doc: "The person posted it by hand; url is the public link, or null when it is not known yet. It becomes a publication.",
            effect: "reversible",
        }),
        defineMethod({
            name: "post.forget",
            params: z.object({ clipId: id, platform: z.enum(CLIP_PLATFORMS) }),
            result: z.object({ post: postViewSchema }),
            doc: "The person looked and the clip is not on the site, so it may be posted again. The next preview says that it can be there twice then. Refused for a published one.",
            effect: "reversible",
        }),
        defineMethod({
            name: "post.move",
            params: z.object({
                clipId: id,
                platform: z.enum(CLIP_PLATFORMS),
                at: z.string().datetime({ offset: true }),
                confirmed: z.literal(true),
            }),
            result: z.object({ post: postViewSchema }),
            doc: "A new time for a post that the site keeps (state scheduled). confirmed: true comes from a person's click. A post that waits on this Mac is moved by post.preview and post.start with the new time.",
            effect: "destructive",
            reaches: ["user"],
        }),
        defineMethod({
            name: "post.cancel",
            params: z.object({ clipId: id, platform: z.enum(CLIP_PLATFORMS), confirmed: z.literal(true) }),
            result: z.object({ post: postViewSchema }),
            doc: "Ends a post that waits or that is on its way. It answers only when nothing can go out any more; when the site may have the post already, it is refused with that sentence. A video that a site keeps stays there as private.",
            effect: "reversible",
        }),
        defineMethod({
            name: "effects.list",
            params: z.object({ streamer: z.string().optional() }),
            result: z.object({ effects: z.array(effectRowSchema) }),
            doc: "The effects, which are on, and what the drops taught about a streamer.",
            effect: "read",
        }),
        defineMethod({
            name: "effects.set",
            params: z
                .object({
                    effect: z.string().optional(),
                    comes: z.enum(COMES).optional(),
                    /** The switch from before `comes`: false is "never". */
                    on: z.boolean().optional(),
                    streamer: z.string().optional(),
                    reset: z.literal(true).optional(),
                })
                .strict(),
            result: z.object({ effects: z.array(effectRowSchema) }),
            doc: "Says when an effect comes into the clips: never, when it fits, or always. Or forgets what was learned for a streamer. Clips that are made already stay as they are.",
            effect: "reversible",
        }),
        defineMethod({
            name: "effects.fit",
            params: z.object({ effect: id }).strict(),
            result: z.object({ fits: count, of: count, unknown: count }),
            doc: "In how many of his clips an effect comes by itself, from what the scans saved: `fits` of `of`. `unknown`: clips that nobody has looked at yet. Dropped clips do not count.",
            effect: "read",
        }),
        defineMethod({
            name: "job.list",
            params: empty,
            result: z.object({ jobs: z.array(jobSchema) }),
            doc: "Every job of this service run, the oldest first, so a window can reconnect.",
            effect: "read",
        }),
        defineMethod({
            name: "job.cancel",
            params: z.object({ jobId: id }),
            result: jobAnswer,
            doc: "Cancels a queued or running job; its child processes end.",
            effect: "reversible",
        }),
    ],
});

export type ClipsMethod = (typeof clipsApi.methods)[number]["name"];
export type ClipsResult<M extends ClipsMethod> = z.infer<
    Extract<(typeof clipsApi.methods)[number], { name: M }>["result"]
>;
export type ClipsParams<M extends ClipsMethod> = z.output<
    Extract<(typeof clipsApi.methods)[number], { name: M }>["params"]
>;
