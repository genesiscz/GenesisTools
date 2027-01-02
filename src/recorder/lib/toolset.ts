import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { RecordingTarget } from "@app/control/lib/recording-targets";
import { assertReach, defineApi, defineMethod } from "@genesiscz/utils/api-descriptor";
import { convertFileToMonoMp3 } from "@genesiscz/utils/audio/converter";
import { execTool, spawnToolDetached } from "@genesiscz/utils/cli";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import type { FlockState } from "@genesiscz/utils/fs/flock";
import { fileIdentity } from "@genesiscz/utils/fs/identity-cache";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { awaitStart, startGatePath, stopPassedChild, sweepStartGates } from "@genesiscz/utils/process/start-gate";
import { type AudioLane, audioLanesOf } from "@genesiscz/utils/recording-editor/audio-lanes";
import {
    checkProject,
    type EditFacts,
    type EditIssue,
    fixOps,
    groupIssues,
    issueSummary,
} from "@genesiscz/utils/recording-editor/check";
import { audioTrackCount } from "@genesiscz/utils/recording-editor/denoise";
import { MOVIE_EVENT_KINDS, type MovieEventKind, type Tap, tapSchema } from "@genesiscz/utils/recording-editor/events";
import { findIdle } from "@genesiscz/utils/recording-editor/idle";
import { arrowTail } from "@genesiscz/utils/recording-editor/item-ops";
import { DEFAULT_LANES, EFFECT_KINDS, type EffectLane } from "@genesiscz/utils/recording-editor/lanes";
import { missingLayers } from "@genesiscz/utils/recording-editor/layer-files";
import { layerOrderOf, type MediaLayer } from "@genesiscz/utils/recording-editor/layers";
import {
    recordingLaneInputs,
    recordingLanesToMonoMp3,
    transcribedTracks,
} from "@genesiscz/utils/recording-editor/loudness";
import { cardsLeadUs, TEXT_ANIMATIONS } from "@genesiscz/utils/recording-editor/overlays";
import {
    outputTimeSchema,
    sourceTimeSchema,
    type TimeValue,
    timeSchema,
    timeToUs,
} from "@genesiscz/utils/recording-editor/plan";
import { type FractionBox, HIDE_UNITS } from "@genesiscz/utils/recording-editor/private-data";
import {
    captionAt,
    describeProject,
    EDIT_CLOCKS,
    type EditClock,
    type EditOp,
    type EditProject,
    type EditZoom,
    editOpFields,
    editOpSchema,
    effectsOnSourceTime,
    findInTranscript,
    hidingOf,
    markerTitleOps,
    outputDurationUs,
    outputTimeOf,
    replaceWordsInLines,
    SHAPE_APPEARS,
    shortcutsOf,
    snappedRedactionSpans,
    sourceTimeOf,
    spokenLineAt,
    type TranscriptLine,
    transcriptCachePath,
    transcriptLines,
    wholeProject,
    writeProject,
    zoomShownAt,
} from "@genesiscz/utils/recording-editor/project";
import { addFont, listOwnFonts, removeFont } from "@genesiscz/utils/recording-editor/style-library/fonts";
import { SUBTITLE_FORMATS, type SubtitleFormat } from "@genesiscz/utils/recording-editor/subtitles";
import { missingFontWarnings } from "@genesiscz/utils/recording-editor/text-fonts";
import { type CutMatch, type FillerLevel, lineSpokenAt } from "@genesiscz/utils/recording-editor/transcript-cuts";
import { VOICEOVER_CARDS, type VoiceoverCard } from "@genesiscz/utils/recording-editor/voiceovers";
import { ReplToolset, type ToolsetContext } from "@genesiscz/utils/repl/toolset";
import { recorderSetSchema, settingsPatchOf } from "@genesiscz/utils/repl/toolsets/recorder";
import { readRecordingManifest, renameRecording } from "@genesiscz/utils/screen-recorder/library";
import { callRecorder, type LiveEntry, listLiveRecordings, pauseCaller } from "@genesiscz/utils/screen-recorder/live";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { hasAudio, type MediaFacts, readMediaFacts } from "@genesiscz/utils/video/media-facts";
import { probeVideo } from "@genesiscz/utils/video/probe";
import { z } from "zod";
import { cameraRefusal, recorderFaceState } from "./camera-recorder";
import { type DemoDriver, type DemoStep, demoEditSchema, runDemo } from "./demo";
import { applyDisplayOps, displayFramesFolder, readDisplayTimeline } from "./display-ops";
import { duplicateRecording } from "./duplicate";
import {
    audioFactsOf,
    defaultExportName,
    EDITOR_VIDEO_LIMITS,
    EXPORT_FORMATS,
    type ExportFormat,
    type ExportRun,
    editPathOf,
    editProject,
    exportAs,
    exportProgressPrinter,
    openProject,
    previewDenoise,
    previewTranscriptCuts,
    recordingLaneFacts,
    transcriptWords,
    undoDepth,
    writeSubtitles,
} from "./edit";
import { withEditSession } from "./edit-session";
import { stepDisplaySwitch } from "./frames-movie";
import {
    cachedScreenText,
    eventsOf,
    eventsOut,
    findOnScreenOf,
    findText,
    privateData,
    snapOf,
    type TextQuery,
    verifyHidden,
    waits,
} from "./fx-analysis";
import { type ImportMovieOptions, importMovie } from "./import";
import {
    EDITOR_TABS,
    type EditorTab,
    type LibraryRow,
    listLibrary,
    requireRecorderPart,
    resolveRecording,
} from "./library";
import {
    chapterLines,
    clickGroupsOf,
    exportChapterPoints,
    markersOf,
    recordedMarkersOf,
    recordingFolderOf,
    searchLibrary,
    spreadTimes,
} from "./moments";
import { serviceRoutedMovie } from "./movie-client";
import { recordingAudioIssues } from "./proxy";
import { copyRecording, revealRecording, trashRecording } from "./quick-actions";
import { commentOn, commentsOf, importBoardComments, resolveComment, uncomment } from "./review";
import { type ScreenHitWithOps, screenHitsWithOps } from "./screen-ops";
import { hostCloseEditor, hostOpenEditor, hostSheet, hostStill } from "./service-client";
import {
    checkTargetOnScreen,
    parseStartFlags,
    type RecordOptions,
    readStartArgs,
    recordOptionsSchema,
    startArgsOf,
} from "./start-options";

const { log } = logger.scoped("recorder-toolset");

/**
 * How long record() waits for the recording to run. A fresh checkout compiles ax-tool first (30 to 60 s, measured
 * 2026-11-05 in a new worktree), as GenesisKit's picker allows for with its own 120 s; a 20 s wait gave up while the
 * child went on and then recorded with no one to stop it.
 */
const START_TIMEOUT_MS = 120_000;
/** How long a recorder that passed its start gate before the wait ended may still take to record. */
const START_GRACE_MS = 30_000;
/** A gate a recorder never read (it died first) is swept after a day. */
const START_GATE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const FINISH_TIMEOUT_MS = 120_000;
const POLL_MS = 250;
/** The most cells one sheet() draws: a 0.5 s survey of 24 s, still readable as one picture. */
export const SHEET_MAX_CELLS = 48;

/** A survey time: OUTPUT seconds, or SOURCE seconds with `source: true`. */
const surveyTimeSchema = timeSchema.meta({ title: "Time" });
const range = { from: sourceTimeSchema, to: sourceTimeSchema };
const focusSchema = z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) });
const zoomSchema = z
    .object({
        ...range,
        scale: z.number().min(1).max(4).optional(),
        focus: focusSchema.optional(),
        follow: z.boolean().optional(),
        lane: z.string().optional(),
        easeInMs: z.number().int().nonnegative().optional(),
        easeOutMs: z.number().int().nonnegative().optional(),
        // R5 4 canvas zoom
        target: z.enum(["picture", "canvas"]).optional(),
    })
    .strict();

const demoParamsSchema = z
    .object({
        title: z.string().optional(),
        record: recordOptionsSchema.optional(),
        steps: z
            .array(
                z.object({
                    caption: z.string().trim().min(1).max(200),
                    run: z
                        .custom<() => unknown>((value) => typeof value === "function", "run must be a function")
                        .optional(),
                    holdSeconds: z.number().min(0).max(60).optional(),
                })
            )
            .min(1),
        edit: demoEditSchema.partial().optional(),
        settleSeconds: z.number().min(0).max(30).optional(),
        holdSeconds: z.number().min(0).max(60).optional(),
        export: z.boolean().optional(),
    })
    .strict();

const movieDoc =
    "{ path, revision, updatedBy, video, sourceSeconds, outputSeconds, clips, zooms, redactions, audio, export, clicks, frame, cursor, camera, captions, keys, transcriptFixes, motion, shapes, texts, lanes, layers?, transitions, lenses, tilt, grade?, warnings? }";

/** What every edit method returns, short: the full field list once, on info(), keeps describe()'s lines readable. */
const editResult =
    "{ summary, changed, path, revision, outputSeconds, warnings? } (summary: the edit after this call; changed: what this call did; info() lists the whole edit)";

/** A transcript cut as an agent reads it: source seconds, not microseconds. */
function cutsOut(cuts: ReadonlyArray<CutMatch & { plays: number | null }>) {
    return cuts.map((cut) => ({
        from: cut.fromUs / 1_000_000,
        to: cut.toUs / 1_000_000,
        text: cut.text,
        line: cut.line,
        estimated: cut.estimated,
        plays: cut.plays,
    }));
}

/** A rectangle as fractions of the picture from its top left (fx B: areas a hidden part leaves visible). */
const boxParamSchema = z
    .object({
        x: z.number().min(0).max(1),
        y: z.number().min(0).max(1),
        width: z.number().min(0).max(1),
        height: z.number().min(0).max(1),
    })
    .strict();

const edit = (name: string, params: z.ZodType, doc: string, positional?: string[]) =>
    defineMethod({ name, params, positional, result: z.unknown(), resultName: editResult, doc, effect: "reversible" });

const editOpVariants = new Map<string, z.ZodObject>(
    editOpSchema.options.map((variant) => [variant.shape.op.value, variant])
);

/**
 * The params of a movie method named after an edit op: the op's `editOpSchema` variant without the tag, so a field
 * the op gains is a field the REPL, MCP and the recorder service take. A method keeps only its doc, its positional
 * names and a named override (`cutWords`' dryRun); service.test.ts names every op whose method differs on purpose.
 */
function opParams(tag: EditOp["op"]): z.ZodObject {
    const variant = editOpVariants.get(tag);

    if (!variant) {
        throw new Error(`no edit op "${tag}" in editOpSchema`);
    }

    return editOpFields(variant);
}

/** The method of a plain edit op: `edit()` with the op's own params. */
const opEdit = (tag: EditOp["op"], doc: string, positional?: string[]) => edit(tag, opParams(tag), doc, positional);

function editById(tag: "audioLane" | "layer", doc: string) {
    const fields = opParams(tag);
    return edit(tag, fields.pick({ id: true }).extend({ changes: fields.omit({ id: true }) }), doc, ["id", "changes"]);
}

/** `addLayer` takes a file; a part of the movie itself (source "movie") goes through `apply`. */
const layerAddFields = opParams("layerAdd").omit({ source: true });
type LayerAddOptions = Omit<Extract<EditOp, { op: "layerAdd" }>, "op" | "file" | "kind" | "source"> & {
    kind?: MediaLayer["kind"];
};

const displayOpsResult =
    "{ path, frames, plan: { policy, windowSec, ranges: { fromUs, toUs, displayId }[] }, displays: { displays, segments, switches } }";

const movieMethods = [
    defineMethod({
        name: "info",
        params: z.object({}).strict(),
        result: z.unknown(),
        resultName: movieDoc.replace(" }", ", title, folder }"),
        doc: "The edit as it is on disk now (the window may have changed it), with the recording's title and folder (null for a plain movie).",
        effect: "read",
    }),
    defineMethod({
        name: "check",
        params: z.object({}).strict(),
        result: z.unknown(),
        resultName:
            '{ ok, clean, counts: { fix, check, note }, summary: string[], groups: { kind, severity, count, message, items, at, fix?, fixable }[], issues: { severity: "fix" | "check" | "note", kind, item, message, fix?, at?, target?, action?: { label, ops } }[] }',
        doc: 'What to look at before export(): items whose whole time is cut (they never show), a marker in cut time (no chapter: an edit marker comes with a move to the nearest kept moment, one set while it recorded is stood in for by an edit marker of its name), a text a cut shortens, a missing music file, captions, subtitles or ducking without a transcript, a part that follows a cursor the movie lacks, items too short to read, texts drawn over each other, and every op time past the end of the source that an edit clamped (until undo() or reset()). "fix" issues come first, each with a call that fixes it when one does (`fix`, and the same as edit ops in `action.ops` for apply()); "note" issues are holes the export closes by itself (redactionJoins), said only so nothing is hidden. Read `summary` first: one line per kind of issue with its count ("check ×40 hiding-starts-after-cut: …"); `groups` holds the same with the items and source times (at most 20 each), `issues` every single one. ok is true when there is no "fix" issue (the export works), clean when there is no "fix" or "check" issue. A picture zoom whose view cuts screen text at its edge (read from the screen text that findText or hideText already read; check() never runs an OCR) is a "zoom-cuts-text" issue, judged on what the viewer sees: the view of the zoom after the cover or grown-layout crop of the frame (a line the frame alone cuts is not counted; a cover crop follows the cursor in the export, and with a cursor track check() puts the cursor at the focus of the zoom). It comes with a setZoom that keeps the lines whole there when a smaller zoom (1.05x or more) does; when none does, its message names the crop of the frame instead. Two texts count as "same time, same place" only when their rendered plates overlap (font size, wrap and the shape of the canvas). It changes nothing. An edit call whose cut hides an item or a marker, or shortens a text, says so in its own warnings too.',
        effect: "read",
    }),
    defineMethod({
        name: "fix",
        params: z.object({}).strict(),
        result: z.unknown(),
        resultName:
            "{ summary, path, revision, outputSeconds, warnings? } plus fixed (the issues check() no longer finds) and unchanged (the issues whose action changed nothing)",
        doc: "Runs every fix check() offers (each issue's action.ops: remove what never shows, move an edit marker a cut hides to the nearest kept moment, lengthen what is too short to read, move a text off another) in one save and one undo() step. Issues with no fix (a missing transcript or music file) stay; check() again lists them. An issue its action did not remove is reported as no change, never as fixed.",
        effect: "reversible",
    }),
    opEdit("split", "Splits the clip at a source time.", ["at"]),
    opEdit("cut", "Removes a source range from the movie.", ["from", "to"]),
    opEdit("keep", "Keeps only a source range (trims both ends).", ["from", "to"]),
    opEdit("speed", "Plays a source range faster (2) or slower (0.5).", ["from", "to", "factor"]),
    opEdit(
        "zoom",
        'Zooms over a source range: scale 1–4, focus {x,y} 0..1 from the top left, or follow: true for the cursor (a picture zoom only). target "canvas" zooms the whole framed export instead of the picture inside it (focus is then 0..1 of the canvas, and it holds that focus: the cursor moves inside the picture, so follow with target "canvas" is refused). A canvas zoom shows 1/scale of the width and the height of the canvas, and the view stays inside the canvas: a focus nearer an edge than 0.5 / scale moves in to that distance (scale 2.5 at x 0.15 is shown at x 0.2). So a whole portrait phone never fills a 16:9 frame; to make the phone bigger beside its texts, use frame({ layout: { scale } }). On a phone-left frame, zoom({ from, to, scale: 4, focus: { x: 0.14, y: 0.5 }, target: "canvas" }) keeps its focus and moves in on the phone. A canvas zoom may overlap a picture zoom; texts, captions and keys stay where they are. easeInMs / easeOutMs (450 each when absent) set how long it grows and shrinks (track [{ at, scale, x, y, ease }] changes how close and where in between), in the movie as it plays (a sped-up part does not shorten them; the part of an ease that falls in a cut is not seen); an ease in as long as the zoom is a slow push over a still screen. Two zooms that play closer than one ease out and one ease in, a cut between them included, glide from one to the other.'
    ),
    opEdit("unzoom", "Removes a zoom by its id.", ["id"]),
    opEdit(
        "key",
        'A key over time of a text, a layer or a zoom: what it has at that source second, so that it moves, fades or turns from one key to the next. x, y (0...1), size (a text), width (a layer) or scale (a zoom), opacity (0...1) and turn (degrees, clockwise; a zoom has neither); what is left out is what the thing has at that second. ease says how it comes to this key: "smooth" (default), "linear" or "cut". A picture that fades in and turns: key({ id, at: 0, opacity: 0 }), then key({ id, at: 1, opacity: 1, turn: 10 }). A key within 0.02 s is changed and not doubled. A new place without keys ends the movement.'
    ),
    opEdit(
        "unkey",
        "Takes the key at a second away, or without `at` all keys; the thing then stays as that key (or its first one) had it.",
        ["id", "at"]
    ),
    opEdit("moveKey", "Puts a key at another source second, inside the time of its text, layer or zoom.", [
        "id",
        "at",
        "to",
    ]),
    opEdit(
        "redact",
        'Hides a rectangle of the SOURCE picture from `from` to `to` (source seconds or "m:ss"): rect { x, y, width, height } as 0...1 of the picture from its top left, style "blur" (default) | "pixelate" | "black" | "spotlight" (the rectangle stays sharp and the rest of the picture dims, to point at something), label (what it hides, "API token"), follow: true (it moves with the drawn cursor, centred on it; rect gives its size). dim (0.2 to 0.95, 0.5 when absent) and cutout ("rounded" when absent, "rect" or "circle") are for style "spotlight" only, as in spotlight(); cell is for style "pixelate" only; such an option with another style is refused. track [{ at, x, y, width, height }] (2 or more keys, source seconds) moves it straight from key to key and holds before the first and after the last (the fixOps of verifyHidden use it). It moves with a zoom. The result lists redactions with their ids. Edges: blur, pixelate and black never fade; they cover fully from the first frame of `from` to the last frame of `to`. The export keeps a part on while a frame from its time stays on screen (a screen recording writes no frame while nothing moves), draws a part that ends up to 250 ms before a cut up to the cut (and one that starts up to 250 ms after a cut from it), and joins two parts with a gap up to 250 ms (redactionJoins({ snapMs }) changes it, 0 turns it off); check() names every such hole and every part under 0.15 s. cell (pixelate only): a block\'s side in source pixels, 2 to 256 (default 1.8 % of the height, about 19 px at 1080p; a cell under about half the text\'s height leaves the text readable: 6 px blocks left a 48 px heading legible on a test movie, so keep cells at least as large as the default for anything private, and smaller only for a soft look over non-private parts).'
    ),
    opEdit(
        "unredact",
        "Removes a redaction by its id. A part hideText() or hidePrivate() made is forgotten as hidden too, so the same hide adds it again; unhide({ text }) takes back a whole hide at once.",
        ["id"]
    ),
    opEdit(
        "text",
        `animate { kind: "typewriter" | "slideUp" | "fade", ms (600) } is how it comes in (a fade by default). Puts a line of text over the picture from \`from\` to \`to\` (source seconds or "m:ss"): a title or a step's name. x, y is its centre (the centre of its block, below) as 0...1 of the CANVAS from the top left (0.5, 0.12, top middle, by default), so it stays put through a zoom; size is the text height as a fraction of the short side (0.055); style "plate" (white on a dark plate, default) | "plain" (white with a shadow). It fades in and out. The result lists texts with their ids. Several lines: "\\n" starts a new line (text: "Step 1\\nOpen the inbox"), and a line longer than the block wraps; the whole text is drawn, up to 500 characters (a longer one is refused, never cut). block { width: 0.15–0.95 of the canvas width (0.8), align: "left" | "center" | "right" } is the box the text sits in, centred on x: its lines wrap at its width, and align lines them up and places the text in the box by what shows of it: a "plate" text's plate, a "plain" text's letters (it draws no plate). "left" puts that left edge at the block's left edge (x - width / 2), "right" puts its right edge at the block's right edge (x + width / 2), and "center" (the default) centres the text on x; the plate, or a plain text's letters, stays inside the canvas. So texts with the same x, block and style line up whatever their lengths and sizes: with block: { width: 0.35, align: "left" } beside a phone (frame({ preset: "phone-left" }), x 0.62), a title and its subtitle both start at 0.445 of the width. info().texts[].lines counts the lines it was written with. behind: "person" puts it behind the person of the movie and under the captions, and its size may then go up to 0.4 (0.15 in front); the person is cut out by the matte that \`${toolCommand("clips scan")} --matte\` writes beside the movie, and check() says when that file is missing. look is a look of the library or of the edit (look()) in place of style: letters, box, how the words come and go. color colours the letters, accent { word (from 0), color } one word; without a look they keep the style as a look. words [{ from, to }] says when each word is said (a look can light it up then), voice "shout" and speaker (from 0) how and by whom, and track [{ at, x, y, size, opacity, turn, ease }] moves the centre over time, with its size, opacity and turn (x or y in setText ends that; the op key puts one key). opacity (0 to 1) and turn (degrees, clockwise) are for the whole text.`
    ),
    opEdit(
        "look",
        "The edit's own version of a look, for every text and caption that names it: how the letters look (type, fill, outline, shadow, glow, box), what a note adds (rows: other letters for each line as it was typed; box.bar; box.come and box.leave: the box moves by itself), how many words stand together (card), how the words come, light up and go (show, come, stay, said, accent, shout, leave) and the colours of the speakers. Each length is a share of the letters' size. A look of the library needs no such call: text({ look: \"outline\" }) copies it into the edit, and look() with the same id then changes it here only. info().looks lists the ids this edit has.",
        ["id", "look"]
    ),
    opEdit("untext", "Removes a text by its id.", ["id"]),
    opEdit(
        "retime",
        'Moves or trims a zoom, hidden part, text or shape by its id (info() lists them). To MOVE it with its length kept: `at` (its new start) or `by` (seconds, negative is earlier). To TRIM it: `from` and/or `to` set a new start or end, so `from` alone makes it longer or shorter. Source seconds or "m:ss". A zoom meets only zooms of its own target (a canvas zoom may overlap a picture zoom): moved onto one, it goes past it with its length kept and a warning says where, or it is refused when no room is left after it; trimmed into one, it stops at it. retime({ id: "z1", at: 1 }), retime({ id: "t1", by: 2 }), retime({ id: "s1", to: 9 }).'
    ),
    opEdit(
        "fixLine",
        'Corrects the transcript line spoken at `from` (any source time inside it, e.g. a line\'s from from transcript() or find()): text is the right words ("" hides the line). Kept in the edit, so captions, transcript(), find() and movies.search() read the fixed words, and a new transcription keeps them.',
        ["from", "text"]
    ),
    edit(
        "replaceWords",
        z
            .object({
                find: z.string().min(1).max(100),
                replace: z.string().max(100),
                matchCase: z.boolean().optional(),
                wholeWord: z.boolean().optional(),
            })
            .strict(),
        'Replaces a word or phrase in every transcript line (captions, subtitles and the search all use the fixed words), saved once and undone with one undo(): e.g. { find: "genesis tolls", replace: "GenesisTools" }. Case is ignored unless matchCase; whole words only unless wholeWord: false. The result lists replaced: [{ from, was, now }]. Throws, saving nothing, when no line has it.'
    ),
    edit(
        "fixLines",
        z
            .object({
                fixes: z
                    .array(z.object({ at: sourceTimeSchema, text: z.string().max(300) }).strict())
                    .min(1)
                    .max(500),
            })
            .strict(),
        "Corrects many transcript lines at once, saved once and undone with one undo(): [{ at, text }] where at is any source time inside the line (a line's from from transcript()). Use it to polish a whole transcript: read transcript(), then send only the lines whose words change. A time where nobody speaks is refused with the nearest lines, and nothing is saved.",
        ["fixes"]
    ),
    opEdit("unfixLine", "Drops the correction of the line that starts at `from`.", ["from"]),
    opEdit(
        "autoZoom",
        'One zoom per group of recorded clicks (the groups clickGroups() lists), following the cursor; its zooms carry origin "auto" and a later run replaces only those, keeping every zoom you made (follow and canvas zooms too); a picture zoom you made blocks a group, a canvas zoom does not; throws when there are no clicks.'
    ),
    edit(
        "titleMarkers",
        z
            .object({
                seconds: z.number().min(0.5).max(15).optional(),
                numbered: z.boolean().optional(),
                y: z.number().min(0).max(1).optional(),
                // R4 6 animated texts
                animate: z
                    .object({ kind: z.enum(TEXT_ANIMATIONS), ms: z.number().int().min(100).max(5000).optional() })
                    .strict()
                    .optional(),
            })
            .strict(),
        "Puts each marker's label on screen as a step title that plays for `seconds` (2.5) of the finished movie (a cut or a speed-up after the marker moves its end later in source time; it ends by the next marker's title), \"1. Open the settings\" (numbered: false drops the number), at the top middle (y 0...1 of the canvas, 0.12): one text per marker in the kept movie, saved once, one undo(). A marker that has a text already is left alone, so running it again adds nothing. Throws when there is no marker."
    ),
    opEdit(
        "annotateClicks",
        'Marks every recorded click from `from` to `to` (source seconds; the whole recording by default) with a shape for `seconds` (1.2): kind "circle" (default) round the point, "box", or "arrow" pointing at it. A double click is one mark; a click that already has a mark of that kind is left alone, so running it again adds nothing. One undo takes them all back. Throws when the range has no clicks.'
    ),
    opEdit("volume", "Sets the volume, 0 to 2.", ["volume"]),
    opEdit(
        "mute",
        `Mutes an audio track (0 is the first), including its saved movie-track lane. Use audioLane(id, { muted: true }) for a separate microphone or system file. A missing track or a movie without sound is refused. Pass false to unmute, as unmute(track) does. Returns the edit summary from the mute op in ${toolCommand("recorder apply")}.`,
        ["track", "muted"]
    ),
    edit("unmute", z.object({ track: z.number().int().nonnegative() }).strict(), "Unmutes an audio track.", ["track"]),
    defineMethod({
        name: "audioLanes",
        params: z.object({}).strict(),
        result: z.unknown(),
        resultName: "{ id, source, file?, track?, offsetMs, muted, volume, name }[]",
        doc: `Lists the sound lanes with their display names and mix settings. Reading an old edit leaves its mix unwritten. Use an id with audioLane or ${toolCommand("recorder apply")} with the audioLane op.`,
        effect: "read",
    }),
    editById(
        "audioLane",
        `Mutes, sets volume (0–2), renames one sound lane, or with file plays a sound file instead of the movie's own track ("" goes back). Returns the edit summary from the audioLane op in ${toolCommand("recorder apply")}.`
    ),
    opEdit(
        "audioMute",
        "Mutes one sound lane (an id from audioLanes()) from `from` to `to` (SOURCE seconds, so it moves with a cut): a cough or a doorbell without muting the whole lane. Each call adds a muted part of its own (mutedRanges on the lane, with an id).",
        ["id", "from", "to"]
    ),
    opEdit(
        "audioUnmute",
        "Plays a sound lane again from `from` to `to`: its muted parts lose that stretch (one may split in two). audioUnmute({ id, part }) deletes one muted part by its id instead.",
        ["id", "from", "to", "part"]
    ),
    defineMethod({
        name: "layers",
        params: z.object({}).strict(),
        result: z.unknown(),
        resultName: '{ id, kind: "camera" | "image" | "video" }[]',
        doc: `Lists camera, image and video layer ids from bottom to top. Use an id with layer or ${toolCommand("recorder apply")} with the layer op.`,
        effect: "read",
    }),
    defineMethod({
        name: "addLayer",
        // The service resolves a param named "file" against the caller's cwd. A layer's bare file lives beside the movie.
        params: z.strictObject({
            layerFile: z.string().min(1),
            options: layerAddFields.omit({ file: true }).partial({ kind: true }).optional(),
        }),
        positional: ["layerFile", "options"],
        result: z.string(),
        resultName: "string",
        doc: `Adds an image or video above the existing layers and returns its id. A bare file name is beside the movie. Set options.kind when the extension does not identify the media. startUs and endUs are source microseconds. crop { x, y, width, height } (0..1 of the source from its top left) shows a part of it. A part of the movie itself, such as a webcam above the game, is apply([{ op: "layerAdd", kind: "video", source: "movie", crop, x, y, width }]): it plays with the movie and lies under the captions. behind: "texts" puts a layer under the captions and texts (a new video stands there unless you say otherwise), behind: "person" also behind the person of the movie (it needs the matte of ${toolCommand("clips scan")} --matte). With source "movie" and behind "person" the whole picture goes grey and the person keeps the colour; look: "depth" moves the camera towards the person instead, who comes nearer than the room (x and y are the point it goes to). track [{ atUs, x, y, width, crop }] moves a layer evenly from place to place over its time. Runs the layerAdd op from ${toolCommand("recorder apply")}.`,
        effect: "reversible",
    }),
    editById(
        "layer",
        `Changes a layer's placement, visibility, shape, name or source times (microseconds); changes.file replaces its source in one undo step, keeping its id and place; a bare file name is beside the movie, and changes.kind is needed when the new file is another kind (a picture for a video, or a video for a picture). Hiding the camera keeps its recording. Returns the edit summary from the layer op in ${toolCommand("recorder apply")}.`
    ),
    edit(
        "moveLayer",
        opParams("layerMove"),
        `Moves a layer to top, bottom, up, down or a numeric index (0 is the bottom). Returns the edit summary from the layerMove op in ${toolCommand("recorder apply")}.`,
        ["id", "to"]
    ),
    opEdit(
        "moveClip",
        `Puts one clip of the timeline at another place in the playing order; 0 is the first. Returns the edit summary from the moveClip op in ${toolCommand("recorder apply")}.`,
        ["clip", "to"]
    ),
    opEdit(
        "splitText",
        `Splits a text where a cut goes through it: it ends at "at" and its rest starts at "resume" (source seconds); into names the second piece. Returns the edit summary from the splitText op in ${toolCommand("recorder apply")}.`,
        ["id", "at", "resume", "into"]
    ),
    edit(
        "removeLayer",
        opParams("layerRemove"),
        `Removes a media layer. For the camera use layer("camera", { hidden: true }). Returns the edit summary from the layerRemove op in ${toolCommand("recorder apply")}.`,
        ["id"]
    ),
    edit(
        "apply",
        z.object({ ops: z.array(editOpSchema).min(1) }).strict(),
        "Several ops at once, saved once. A single layerAdd also returns the new layerId.",
        ["ops"]
    ),
    edit(
        "undo",
        z.object({ all: z.boolean().optional() }).strict(),
        "Puts back the edit as it was before its last change made through the REPL or " +
            toolCommand("recorder apply") +
            ' (kept in <edit>.undo.json, so it works across runs; 30 steps); undo({ all: true }) goes back through every saved step. The result names the ops it took back (undone: ["text"]) and stepsLeft, how many more undo() calls there are. The revision number still rises: an undo is a new save of the older content. Refused when the editor window changed it since: undo that with ⌘Z there.'
    ),
    opEdit(
        "shape",
        'Draws an "arrow", a "box" or a "circle" over the SOURCE picture from `from` to `to` (source seconds), so it moves with a zoom: an arrow from start { x, y } to its head at end (where it points), a box or circle between the two corners; 0...1 of the picture from its top left. Without start and end, at { x, y } is the point it marks (an arrow points at it, a box or circle goes round it; absent: the pointer at `from`, else the middle). color "#RRGGBB" (red #FF3B30), width 0.002 to 0.03 of the short side (0.006). It draws itself on and fades out; appear "fade" fades it in instead and "none" shows it at once. track [{ at, x, y, width, height }] is where the marked thing is over time: a box or circle takes that place, an arrow points at its edge. unshape(id) removes it.'
    ),
    edit(
        "arrow",
        z
            .object({
                from: sourceTimeSchema,
                to: sourceTimeSchema,
                at: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).strict(),
                tail: z
                    .object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) })
                    .strict()
                    .optional(),
                color: z
                    .string()
                    .regex(/^#[0-9a-fA-F]{6}$/)
                    .optional(),
                appear: z.enum(SHAPE_APPEARS).optional(),
            })
            .strict(),
        'An arrow pointing at `at` (0...1 of the source picture, e.g. a button you found in a still) from `from` to `to`; its tail is `tail`, or 12 % of the picture away towards the centre; appear "draw" (default: it draws itself on), "fade" or "none". The same as shape with kind "arrow".'
    ),
    opEdit("unshape", "Removes the arrow, box or circle with this id.", ["id"]),
    opEdit(
        "music",
        "Music under the movie: file (an mp3, m4a, wav… path; needed the first time), from startMs into the file (0), looped to the movie's length (loop: false plays it once), volume 0 to 1 (0.25), fading in and out over fadeMs (1500). While a transcript line plays it drops by duck (0.6 = to 40 %), so speech stays clear; without transcript() nothing ducks (audio.music.ducks in the result says which). While ducking() is set its dB alone decides the drop: a new duck is saved for ducking({ enabled: false }) and a warning says it does nothing until then. enabled: false removes it."
    ),
    opEdit(
        "spotlight",
        'Points at a part of the picture from `from` to `to` (source seconds or "m:ss"): rect { x, y, width, height } (0...1 of the picture from its top left) stays as it is and everything around it dims; follow: true moves it with the cursor (a light on the pointer); dim 0.2 to 0.95 is how much black covers the rest (0.5, so the rest stays readable; 0.7 is a strong dim), dimAround 0 to 0.5 (a share of the shorter side of the picture) makes the dim rise softly from the lit shape to full at that distance, so the frame around it stays readable (0.1 is a good start; absent is a sharp edge), cutout "rounded" (default), "rect" or "circle" its lit shape (a circle is the ellipse inside rect, so give a square rect in pixels for a round one). The dim fades in after `from` and out before `to` over fadeMs (200, at most a third of its length, linear); fadeMs: 0 is a hard cut. The same as redact with style "spotlight" (op "spotlight" in apply); unredact(id) removes it.'
    ),
    opEdit(
        "addLane",
        `Adds an effect lane under the others on the editor's timeline: kinds is what it holds (${EFFECT_KINDS.join(", ")}; absent holds every kind), name its label. info().lanes lists the lanes top to bottom with the ids of their items; zoom, redact, spotlight, text and shape take lane: <id> to put the new item there. A speed lane shows the clips played at another speed.`
    ),
    opEdit(
        "removeLane",
        "Removes an effect lane; its items move to the next lane that holds their kind. The last lane that holds zooms is refused.",
        ["id"]
    ),
    opEdit("moveLane", "Moves an effect lane to a place in the list (0 is the top); every item stays on its lane.", [
        "id",
        "to",
    ]),
    opEdit(
        "moveToLane",
        "Puts a zoom, hidden part, spotlight, text or shape (by its id) on another effect lane that holds its kind.",
        ["id", "lane"]
    ),
    opEdit(
        "range",
        'Does what the editor\'s range popover does over `from`..`to` in OUTPUT seconds or "m:ss" (what plays, as the ruler shows it, so after cuts and speed changes): action "cut", "speed" (factor, 2), "zoom" (scale), "hide" or "spotlight" (the middle of the picture; redact and spotlight take a rect), or "text" (text, "Title"), or "marker" (a marker at from, named text or "Marker <n>"). lane puts the new item on an effect lane. Export such a part with export({ from, to }).'
    ),
    opEdit(
        "marker",
        'A marker in the edit at `at` (SOURCE seconds or "m:ss"), named label or "Marker <n>": the marks lane, step titles and chapters show it beside the recording\'s own markers; markers() lists it with its id.',
        ["at", "label"]
    ),
    opEdit(
        "unmarker",
        "Removes a marker set while editing, by the id markers() gives it; the recording's own markers stay.",
        ["id"]
    ),
    opEdit(
        "reset",
        "Starts over: the whole movie with default audio and export. Everything else goes too: cuts, zooms, texts, hidden parts, music, voiceovers, cards, frame, markers of the edit; undo() takes a reset back."
    ),
    opEdit(
        "clicks",
        'Draws each recorded click as a disc that grows and fades: highlight, color "#RRGGBB", radius (a fraction of the recorded picture\'s height, 0.03; drawn on the picture before the zoom and the frame, so it zooms and frames with it), durationMs (450); sound: true adds a soft tick at each click to the sound (off by default). It draws the clicks; clickGroups() reads them.'
    ),
    opEdit(
        "keys",
        'Draws the ⌘/⌃ shortcuts the recording kept as they were pressed: show, size (0.05 of the short side), position "bottom" | "top", durationMs (1200, of the movie as it plays; a press inside a cut shows nothing). Throws when the recording kept none.'
    ),
    opEdit(
        "captions",
        'Draws the spoken lines over the picture from the cached transcript (call transcript() first): show, size (text height, a fraction of the short side, 0.038), position "bottom" | "top". Captions follow every cut.'
    ),
    opEdit(
        "cursor",
        "The cursor the editor draws (a movie recorded without the system cursor; info() shows cursor: null otherwise): show, size (times the recorded size, 1), smoothing (0 raw path, 1 smoothest, 0.5), hideAfterMs (fade out after standing still this long of the movie as it plays, 0 never). It still sits on every click."
    ),
    opEdit(
        "motion",
        "How the picture moves through a zoom: blur 0 (every frame sharp) to 1 smears it along a pan or a change of scale, as a camera shutter would; 0.5 when never set. A still zoom is never blurred."
    ),
    opEdit(
        "camera",
        'The camera bubble (a recording made with the camera on has one from its camera.json; info() shows camera): corner "bottomRight" | "bottomLeft" | "topRight" | "topLeft", or x and y (the centre, 0–1, makes it "custom"; one of them alone keeps the other where the bubble is drawn now); size (its side over the canvas\'s short side, 0.08–0.6, 0.24); shape "circle" | "rounded" | "square"; mirror; show; offsetMs (camera time = source time - offsetMs); file for an edit without one; enabled: false removes it.'
    ),
    opEdit(
        "cameraHide",
        "Hides the camera bubble from `from` to `to` (SOURCE seconds, so it moves with a cut). Each call adds a hidden part of its own: parts that touch stay separate items, and the bubble stays hidden across the join. lane: the effect lane to put it on (an id from info().lanes; absent: the first that holds camera parts).",
        ["from", "to", "lane"]
    ),
    opEdit(
        "cameraShow",
        "Shows the camera bubble again from `from` to `to`: hidden parts lose that stretch. cameraShow({ id }) deletes one hidden part by its id instead.",
        ["from", "to", "id"]
    ),
    opEdit(
        "frame",
        'Puts the movie on a background: aspect (the canvas: "16:9", "4:3", "1:1", "9:16" or "source"; its short side is the movie height, and an upright movie at "9:16" keeps its own pixels), fit ("contain" the whole movie, or "cover": cropped to fill the room inside the padding, following the cursor; padding 0 for edge to edge), padding (0.06 of the canvas\'s short side), cornerRadius (0.012 of the canvas\'s short side), shadow, background { kind: "gradient" | "color" | "image" | "none", colors, image (a picture file; kind image), blur (0–1) }; enabled: false removes it. layout { align: "center" | "left" | "right" | "top" | "bottom", scale: 0.5–3 } places the picture against one edge (inside the padding) and sizes it. Above 1 the picture grows inside the padding and is cropped to it, and layout.focus { x, y } (0..1 of the picture from its top left, the centre by default) picks the part that stays in view: a whole phone is at most about 0.27 of a 16:9 width, so layout { scale: 1.5, focus: { x: 0.5, y: 1 } } makes it about 0.36 wide and keeps its bottom (a tab bar) in view while a third of its top is out. layout.focusTrack [{ atUs, x, y, ease }] moves that part over time (a camera that follows a head; also under fit "cover", where it replaces the cursor): atUs are source microseconds, ease is how the view reaches the point ("smooth" by default, "linear" or "cut"), two points with the same place hold it, and [] removes the track. preset sets aspect, fit (contain, the whole phone), padding, corner radius and layout for a phone recording, and the call\'s own fields win: "phone-left" / "phone-right" (16:9, the whole phone against one side, about 0.24 to 0.27 of the width, the rest free for texts at x 0.62 or 0.38), "phone-portrait" (9:16, the phone from the top with the bottom eighth free for captions, for Shorts). Example: frame({ preset: "phone-left", layout: { scale: 1.1 } }), then text({ from, to, text: "Line one\\nLine two", x: 0.64 }).'
    ),
    opEdit(
        "removeIdle",
        "Cuts every stretch where the picture does not change AND nothing is heard for minSeconds (default 2), keeping keepSeconds (0.3) at each end; a still picture under speech stays. speed (2–16) plays those stretches that much faster instead of cutting them. The result adds removed: [[from, to], …] in source seconds."
    ),
    defineMethod({
        name: "polish",
        params: z
            .object({
                removeIdle: z.boolean().optional(),
                autoZoom: z.boolean().optional(),
                normalize: z.boolean().optional(),
                frame: z.boolean().optional(),
            })
            .strict(),
        result: z.unknown(),
        resultName: "{ …info(), steps: { step, done, note }[] }",
        doc: "The usual clean-up in one call: removeIdle, autoZoom on the clicks, normalize to -16 LUFS and a gradient frame (pass false to skip one). A step that cannot run (no clicks, no audio) is reported in steps and the rest still run; one undo() puts it all back.",
        effect: "reversible",
    }),
    defineMethod({
        name: "cutWords",
        params: opParams("cutWords").extend({ dryRun: z.boolean().optional() }),
        result: z.unknown(),
        resultName: "{ …info() } | { from, to, text, line, estimated, plays }[] (dryRun)",
        doc: "Cuts words out of the transcript line spoken at `at` (any source time inside it, a line's from from transcript() or find()): words \"you know\" cuts every place the line says them, occurrence: 2 only the second place (the editor's word pick does this). A word's time comes from the provider's word times, else it is estimated from where its letters sit in the line (estimated: true; check with still() or sheet()). from and to (both or neither, source seconds as lineWords() times them) pick that place of the words whatever its count is now, and are refused when the line no longer says them there. dryRun: true lists the cuts and saves nothing. One undo() puts it back.",
        effect: "reversible",
    }),
    defineMethod({
        name: "lineWords",
        params: z.object({ at: sourceTimeSchema.optional() }).strict(),
        result: z.unknown(),
        resultName: "{ start, end, text, plays, words: { word, fold, start, end, estimated, filler? }[] }[]",
        doc: "The words of every transcript line (or of the line spoken at `at`) as cutWords splits and times them: pick words, then cutWords({ at: line.start, words, occurrence }), where occurrence counts the earlier places of the same folded words in that line.",
        effect: "read",
    }),
    defineMethod({
        name: "cutFillers",
        params: opParams("cutFillers").extend({ dryRun: z.boolean().optional() }),
        result: z.unknown(),
        resultName: "{ …info() } | { from, to, text, line, estimated, plays }[] (dryRun)",
        doc: 'Cuts every filler of the transcript in one step: language "cs", "sk" or "en" (absent: all of them), level "sounds" (default: ehm, hm, um, uh, éé) or "all" (also the fillers that are real words: jako, jakože, like, so check with dryRun first), or your own words. A run of fillers is one cut, padMs (40) off its edges. dryRun: true lists what it would cut. One undo() puts it all back.',
        effect: "reversible",
    }),
    opEdit(
        "denoise",
        "Turns the room and fan noise of the sound down on export (ffmpeg afftdn): reductionDb 12 by default (8 is gentle, 20+ starts to blur words), on every audio track or only tracks (0 is the first; a screen recording's microphone is its last); trackReductionDb { 1: 20 } gives a track (here the second) its own strength (merged with earlier ones). The export renders from a cleaned copy of the movie, made once per setting under .denoise/ beside it. enabled: false takes it away. A track the movie does not have is refused (a frames recording has one track, 0, with the mic and the system sound mixed), and so is a movie whose video has no audio track. One track, as the editor's Audio tab changes it: track with on (in or out of the cleaned tracks) or with reductionDb (its own strength); trackCount is the count used only when the movie cannot be measured. method is \"afftdn\", the only one."
    ),
    opEdit(
        "normalize",
        "Measures the loudness of what the export plays of the recording's own sound (EBU R128: the kept clips at their speed, the unmuted tracks mixed, the cleaned copy when denoise is on) and sets the volume so it plays at targetLufs (default -16, speech on the web; -14 music). Music and voiceovers keep their own volume. Normalize again after cutting. The volume tops out at 200 % (+6 dB). The result adds loudness: { measuredLufs, volume }."
    ),
    defineMethod({
        name: "export",
        params: z
            .object({
                out: z.string().optional(),
                format: z.enum(EXPORT_FORMATS).optional(),
                from: outputTimeSchema.optional(),
                to: outputTimeSchema.optional(),
                subtitles: z.enum(SUBTITLE_FORMATS).optional(),
                // R5 3 export overwrite, size, progress
                overwrite: z.boolean().optional(),
                size: z
                    .object({
                        width: z.number().int().min(16).max(8192).optional(),
                        height: z.number().int().min(16).max(8192).optional(),
                    })
                    .strict()
                    .optional(),
                fps: z.number().min(1).max(240).optional(),
                onProgress: z.custom<(fraction: number) => void>((value) => typeof value === "function").optional(),
            })
            .strict(),
        result: z.unknown(),
        resultName:
            "{ path, bytes, outputSeconds, exportSeconds, width, height, renderSeconds, replaced?, subtitles? }",
        doc: 'Renders the edit with the editor\'s renderer to format "mp4" (default), "gif" (10 fps, at most 960 wide) or "webm"; from/to (OUTPUT seconds, what plays) export only that part and leave the edit as it is. outputSeconds is the movie as info() names it (without its intro and end cards; the length of the part for a part), exportSeconds the length of the file with its cards. subtitles "srt" | "vtt" also writes the transcript beside it in the movie\'s time (default: the edit\'s export.subtitles). An MP4 gets the recording\'s markers as chapters (chapters: the count) unless exportSettings { chapters: false }. warnings also carries what check() says must be fixed (an item whose time is cut, missing music). Without overwrite it throws when the file exists; overwrite: true replaces out (or, without out, the usual "<title>.mp4" beside the movie) in one step, after the new movie is complete (replaced: true says it did). size { width } or { height } (or both, in the canvas\'s shape) sets the picture\'s exact pixels, e.g. { height: 1080 }; absent follows exportSettings({ maxHeight }) and keeps the frame rate H.264 can hold (a 2698×1516 export came from that budget). fps: at most this many frames a second, for a quick look. onProgress(fraction) is called about once a percent; the run also logs "export 30%" lines every 10 %. Example: await movie.export({ out: "demo.mp4", overwrite: true, size: { height: 1080 } }) (a relative out is taken from the current folder).',
        effect: "reversible",
    }),
    defineMethod({
        name: "subtitles",
        params: z
            .object({
                format: z.enum(SUBTITLE_FORMATS).optional(),
                out: z.string().optional(),
                clock: z.enum(["export", "output"]).optional(),
            })
            .strict(),
        result: z.unknown(),
        resultName: "{ path, cues, format }",
        doc: 'Writes the transcript as a subtitle file: format "srt" (default) or "vtt", lines that were cut left out, fixed lines as fixed, beside the movie under its export\'s name unless out is given. The cues are on the exported file\'s clock, so with an intro card they start the card\'s length later, as export({ subtitles }) writes them; clock: "output" gives the movie\'s own times (OUTPUT time, no card). Needs transcript() first.',
        effect: "reversible",
    }),
    defineMethod({
        name: "transcript",
        params: z
            .object({ provider: z.string().optional(), lang: z.string().optional(), refresh: z.boolean().optional() })
            .strict(),
        result: z.unknown(),
        resultName: "{ from, to, plays, text }[]",
        doc:
            "The spoken lines in source seconds (plays: where each starts in the edit, null when cut), from " +
            toolCommand("transcribe") +
            " of what the export plays: every audio track that is not muted, mixed, on the movie's clock (a microphone that starts late keeps its place). Cached beside the movie, refresh: true transcribes again (do so after muting a track). A run without the cache is a paid transcription and may ask the user for the AI vault key; a video recorded without sound, or with every track muted or the audio left out, is refused.",
        effect: "reversible",
        reaches: ["paid", "user"],
    }),
    defineMethod({
        name: "poster",
        params: z.object({ at: outputTimeSchema.optional(), out: z.string().optional() }).strict(),
        result: z.unknown(),
        resultName: "{ path, width, height }",
        doc: "One frame of the edit at OUTPUT seconds `at` (0), rendered at the export's full size with every look, as a PNG for a video thumbnail or a README: at out, or beside the movie as <export name>-poster.png (never over a file). still() is the quick preview-size look.",
        effect: "reversible",
    }),
    defineMethod({
        name: "sheet",
        params: z
            .object({
                from: surveyTimeSchema.optional(),
                to: surveyTimeSchema.optional(),
                count: z.number().int().min(1).max(SHEET_MAX_CELLS).optional(),
                at: z.array(surveyTimeSchema).min(1).max(SHEET_MAX_CELLS).optional(),
                out: z.string().optional(),
                // R5 survey: one time base, a dense grid
                every: z.number().positive().optional(),
                source: z.boolean().optional(),
                columns: z.number().int().min(1).max(SHEET_MAX_CELLS).optional(),
                // R6 10 effects sheet
                effects: z.boolean().optional(),
            })
            .strict(),
        result: z.unknown(),
        resultName:
            '{ path, width, height, columns, labels: "output" | "source", effects?: true, cells: { source, output, export, cut? }[] }',
        doc: "One picture of several frames on a grid, each labelled with its time: count (6, at most 48) frames spread over from…to, every (seconds) from…to (a dense survey: every: 0.5), or the times in at. Without source the frames are of the edit as it exports at OUTPUT seconds; with source: true they are of the recording as it was recorded (cut parts too, no effects) at SOURCE seconds, the seconds every op takes. source: true with effects: true draws those SOURCE seconds through the edit (zooms, hidden parts with the export's snap to a cut, texts, frame, cursor; no cuts or speeds, so every source moment has a cell, and no tilt or progress bar, which run on the export's clock: an output sheet shows them), and a cell whose time the edit cuts gets a red border and the word cut after its time (its cells entry has cut: true): the check of an effect's boundary (does the blur start before the text shows, does a zoom end where it should). Both come from the editor's own renderer, so a time read on a sheet is the time to put in an op; never survey with ffmpeg frame numbers. columns (default by the frames' shape, a near 16:9 grid). cells gives each cell's time on every clock: source, output (null where the edit cuts it) and export (the exported file's, after an intro card). out keeps the PNG at that path (the REPL's own copy goes when the run ends).",
        effect: "reversible",
    }),
    defineMethod({
        name: "itemsAt",
        params: z.object({ at: outputTimeSchema }).strict(),
        positional: ["at"],
        result: z.unknown(),
        resultName: "{ output, source, zoom, canvasZoom, redactions, texts, shapes, lenses, caption, spoken }",
        doc: "What plays at OUTPUT seconds `at` (as still() and show() take it), in words, as the export draws that frame: the source time there; zoom, the picture's zoom, and canvasZoom, the canvas's (each a zoom, null, or { glide: { from, to } } while the view moves between two linked zooms); the hidden parts and spotlights, texts, shapes and lenses on screen (as info() lists them, with their ids for retime() or untext(), plus `plays: { from, to }` in output seconds, null where cut). A hidden part counts as on screen while the export draws it: redactionJoins runs a part on to a cut or to the next part, and then it carries drawn: { from, to } in source seconds beside its own from and to (the hold on a still frame of a screen recording is not counted). caption is the caption line the export draws (null while captions are off), and spoken the transcript line said there, captions on or off. A cheap way to check an edit without a picture.",
        effect: "read",
    }),
    defineMethod({
        name: "still",
        params: z
            .object({
                at: surveyTimeSchema.optional(),
                out: z.string().optional(),
                full: z.boolean().optional(),
                source: z.boolean().optional(),
            })
            .strict(),
        positional: ["at", "out", "full", "source"],
        result: z.unknown(),
        resultName: "{ path, width, height, source, output, export }",
        doc: "Shows one frame of the edit as it exports (zoom, clicks, cursor, captions, shortcuts, frame style) at OUTPUT seconds (what plays), so you can look at a change. source: true shows the recording as it was recorded at SOURCE seconds (the seconds ops take) instead. Without `out` the PNG goes to the run's scratch folder and is gone after the run; give `out` (a .png path) to keep it. It renders at preview size (at most 1080 pixels tall) unless full: true, which renders at the export's size (the source's own pixels when the export keeps them), for reading small text. The answer gives the time on both clocks. Call it with an object for the flags: still({ at: 12.5, source: true, full: true }).",
        effect: "reversible",
    }),
    defineMethod({
        name: "denoisePreview",
        params: z.object({ at: surveyTimeSchema.optional(), seconds: z.number().min(1).max(30).optional() }).strict(),
        positional: ["at", "seconds"],
        result: z.unknown(),
        resultName: "{ path, fromSec, seconds, reductionDb, made, removed }",
        doc:
            "Makes the noise reduction audible before an export: 5 s (seconds) of the recording's sound from SOURCE seconds `at` (0), every lane the export mixes cleaned with the edit's noise reduction (the default strength when it is off) through the export's own filters, as one .m4a in the denoise cache beside the movie. Each new preview removes the earlier ones; the same start and strength reuse the file (made: false). The editor's Preview button beside the strength plays it; " +
            toolCommand("recorder denoise-preview") +
            " does the same.",
        effect: "reversible",
    }),
    defineMethod({
        name: "find",
        params: z.object({ text: z.string().min(1) }).strict(),
        positional: ["text"],
        result: z.unknown(),
        resultName: "{ from, to, plays, text }[]",
        doc: "The lines of the cached transcript that hold the text (case and accents ignored); cut one with cut(line.from, line.to). Without a transcript it throws: transcript() makes one (a paid run), find() never does.",
        effect: "read",
    }),
    defineMethod({
        name: "displays",
        params: z.object({}).strict(),
        result: z.unknown(),
        resultName:
            "{ policy, displays: { id, name, firstSec, shownSec, segments }[], segments: { from, to, display, name }[], switches: number[] } | null",
        doc: `A frames recording of several displays (a meeting, a library frames recording): which display its proxy movie shows when, in SOURCE seconds. displays: every display with frames (firstSec its first frame, shownSec how long the movie shows it); segments: the movie from start to end, one display each; switches: where the picture changes display. null when a frames recording has no proxy display plan yet; a one-display plan returns its timeline, and an ordinary video is refused because it has no display frames. The same as ${toolCommand("recorder displays")} <rec>; the editor draws each display as its own row with these segments and switch lines.`,
        effect: "read",
    }),
    defineMethod({
        name: "switchDisplay",
        params: z
            .object({ from: sourceTimeSchema, to: sourceTimeSchema, display: z.number().int().nonnegative() })
            .strict(),
        result: z.unknown(),
        resultName: displayOpsResult,
        doc: `A frames recording of several displays (a meeting): its proxy movie shows \`display\` from \`from\` to \`to\` (source seconds or "m:ss") and is made again, the rest of its display plan (proxy.json) kept. The answer's displays is the new timeline, as displays() gives it. The same as the op {"op":"switchDisplay","display":2,"from":10,"to":20} in ${toolCommand("recorder apply")}, ${toolCommand("recorder proxy")} <rec> --keep-plan --switch from-to=display, and the editor's display rows. undoDisplaySwitch() takes it back.`,
        effect: "reversible",
    }),
    defineMethod({
        name: "hideDisplay",
        params: z
            .object({
                display: z.number().int().nonnegative(),
                from: sourceTimeSchema.optional(),
                to: sourceTimeSchema.optional(),
            })
            .strict(),
        positional: ["display", "from", "to"],
        result: z.unknown(),
        resultName: displayOpsResult,
        doc: `Clips a display out of a frames recording's proxy movie: wherever \`display\` shows between \`from\` and \`to\` (source seconds; both absent: the whole recording), the display shown next to that segment shows instead (before it, else after it, else any other display with frames). Refused when no other display has frames there. The same as the op {"op":"hideDisplay","display":2,"from":10,"to":20} in ${toolCommand("recorder apply")}, and "Hide … Here" on a display's row in the editor. undoDisplaySwitch() takes it back.`,
        effect: "reversible",
    }),
    defineMethod({
        name: "moveDisplaySwitch",
        params: z.object({ at: sourceTimeSchema, to: sourceTimeSchema }).strict(),
        positional: ["at", "to"],
        result: z.unknown(),
        resultName: displayOpsResult,
        doc: `Moves the switch between two displays that is at \`at\` (source seconds, within 0.5 s; displays().switches lists them) to \`to\`: the display before it shows longer, or the one after it starts earlier. The same as the op {"op":"moveDisplaySwitch","at":10,"to":12.5} in ${toolCommand("recorder apply")}, and a drag of a switch line in the editor. undoDisplaySwitch() takes it back.`,
        effect: "reversible",
    }),
    defineMethod({
        name: "undoDisplaySwitch",
        params: z.object({}).strict(),
        result: z.unknown(),
        resultName: "{ path, frames, plan: { policy, windowSec, ranges: { fromUs, toUs, displayId }[] } }",
        doc: `Takes the last display switch back: the proxy movie is made again with the display plan from before it (proxy.undo.json keeps each switch). Refused when proxy.json changed since in another way. The same as ${toolCommand("recorder proxy")} <rec> --undo-switch, and the editor's ⌘Z after a switch.`,
        effect: "reversible",
    }),
    defineMethod({
        name: "redoDisplaySwitch",
        params: z.object({}).strict(),
        result: z.unknown(),
        resultName: "{ path, frames, plan: { policy, windowSec, ranges: { fromUs, toUs, displayId }[] } }",
        doc: `Makes the last undone display switch again. The same as ${toolCommand("recorder proxy")} <rec> --redo-switch, and the editor's ⇧⌘Z.`,
        effect: "reversible",
    }),
    defineMethod({
        name: "findOnScreen",
        params: z.object({ text: z.string().min(1), limit: z.number().int().positive().optional() }).strict(),
        result: z.unknown(),
        resultName:
            "{ sec, untilSec, displayId?, file?, lines, shown, boxes: { text, x, y, width, height }[], ops: { hide, mark, cut } }[]",
        doc: "Where a text was on the screen: each frame whose text holds it (case and accents ignored), at source seconds until untilSec (its next frame), with the matching lines. A frames recording or a meeting answers from its frames' OCR; a movie from the screen text findText and hideText read (the first search of a movie reads it once with Vision, which can take minutes; then the cache answers), with no displayId or file. shown: the proxy movie shows that display then; boxes: those lines over the movie as fractions of its picture. ops names what a hit can become, for apply({ ops }): ops.hide[i] blurs boxes[i] and ops.mark[i] draws a box round it while the frame shows, ops.cut cuts the frame's time (all empty when the movie does not show it); the editor's Find tab sends the same ops. Jump there with show({ at: sec }).",
        effect: "read",
    }),
    defineMethod({
        name: "markers",
        params: z.object({}).strict(),
        result: z.unknown(),
        resultName: "{ at, plays, label }[]",
        doc:
            "The moments marked while it recorded (recording.mark(label) or " +
            toolCommand("recorder mark") +
            "), at source seconds, plays: where each is in the edit (null when cut).",
        effect: "read",
    }),
    defineMethod({
        name: "clickGroups",
        params: z.strictObject(
            { gapSeconds: z.number().min(0.1).max(60).optional() },
            {
                // The CLI flag is --gap: say the REPL name instead of only "unrecognized key".
                error: (issue) =>
                    issue.code === "unrecognized_keys" && issue.keys.includes("gap")
                        ? 'Unrecognized key: "gap"; did you mean gapSeconds? (the CLI flag is --gap)'
                        : undefined,
            }
        ),
        result: z.unknown(),
        resultName: "{ from, to, count, plays: { from, to } | null, cut }[]",
        doc: "The recorded clicks in groups, as autoZoom() groups them (a click under gapSeconds, default 3, after the one before joins its group), in time order. from and to are SOURCE seconds of the first and last click; plays is where they play in OUTPUT seconds (the first and last click not cut, null when a cut hides all of them); cut counts the clicks in cut time. Sort by count for the part with the most clicking. Throws when the movie has no cursor track. Reads only.",
        effect: "read",
    }),
    defineMethod({
        name: "comments",
        params: z.object({}).strict(),
        result: z.unknown(),
        resultName: "{ path, comments: { id, text, from, to?, plays, exportPlays, author?, link?, resolved, at }[] }",
        doc: "The recording's review comments (comments.jsonl beside it) in time order: from/to in source seconds, plays where that moment plays in the edit now (OUTPUT seconds, null when cut), exportPlays where it plays in the exported file (after the intro card). The editor shows each as a marker on the timeline; a click there jumps to it.",
        effect: "read",
    }),
    defineMethod({
        name: "comment",
        params: z
            .object({
                at: outputTimeSchema,
                to: outputTimeSchema.optional(),
                text: z.string().min(1).max(2000),
                author: z.string().max(80).optional(),
                link: z.string().url().optional(),
                annotation: z.number().int().positive().optional(),
                clock: z.enum(EDIT_CLOCKS).optional(),
                source: z.boolean().optional(),
            })
            .strict(),
        result: z.unknown(),
        resultName: "{ path, comment }",
        doc: 'A review comment at `at` (to: the end of a range) in OUTPUT seconds or "m:ss", what plays on the editor\'s timeline (the movie without its cards). clock: "export" takes times of the exported file, as a reviewer reads them off its player (the intro card first; a time on a card goes onto the movie and the text says so); clock: "source" (or source: true) takes times of the recording itself. link: the page it came from (a vitrinka annotation\'s link, a board, a PR); annotation: that annotation\'s number on the board link names, so the comment opens it. The editor window shows it at once.',
        effect: "reversible",
    }),
    defineMethod({
        name: "resolveComment",
        params: z.object({ id: z.string(), resolved: z.boolean().optional() }).strict(),
        positional: ["id", "resolved"],
        result: z.unknown(),
        resultName: "{ path, comment }",
        doc: "Marks a review comment done (resolved: false opens it again); the timeline shows a resolved one dimmed.",
        effect: "reversible",
    }),
    defineMethod({
        name: "uncomment",
        params: z.object({ id: z.string() }).strict(),
        positional: ["id"],
        result: z.unknown(),
        resultName: "{ path, removed }",
        doc: "Removes a review comment (the file keeps the line that says so).",
        effect: "reversible",
    }),
    defineMethod({
        name: "importComments",
        params: z
            .object({
                board: z.string().min(1),
                card: z.number().int().positive().optional(),
                dryRun: z.boolean().optional(),
            })
            .strict(),
        result: z.unknown(),
        resultName:
            "{ path, board, card?, dryRun, added: comment[], wouldAdd: planned[], untimed, alreadyImported, notOnScreens }",
        doc:
            "Imports a vitrinka board's annotations as review comments (" +
            toolCommand("recorder comment import") +
            " does the same): board is its link (a ?card= link picks that card), <workspace>/<slug>, or a bare slug, which is looked up in the vitrinka CLI's default workspace (name the workspace for a board elsewhere); card: only that card. Each annotation on a shot, movie or step card lands at the time its text starts with (0:42, 1:02:03, 42s), read as a time of the exported file the board shows: the intro card's length comes off, and a time on the intro or end card goes to the movie's start or end with a note in its text. One without a time goes to 0:00 with a note that says so; a resolved one is resolved; wouldAdd keeps the times as the board has them. A second import adds nothing (each comment keeps the annotation's link). dryRun: true reads the board and writes nothing.",
        effect: "reversible",
    }),
    defineMethod({
        name: "copy",
        params: z.object({ gif: z.boolean().optional() }).strict(),
        result: z.unknown(),
        resultName: '{ path, kind: "movie" | "gif", exported }',
        doc:
            "Puts the recording's movie on the clipboard as a file (the newest export of the edit as it is now, exported first when the edit changed after the last one; the recording's own movie only when it has no edit), so a paste in Finder, Slack or Mail gets it; it replaces what the user's clipboard held. gif: true copies a GIF of the edit, exporting one when none is newer than the edit (exported says so for both). The menu bar's Recent list, the library window and " +
            toolCommand("recorder copy") +
            " do the same.",
        effect: "destructive",
        reaches: ["user"],
    }),
    defineMethod({
        name: "reveal",
        params: z.object({ meeting: z.boolean().optional() }).strict(),
        result: z.unknown(),
        resultName: "{ revealed }",
        doc: "Shows the recording's folder in a Finder window and brings Finder to the front; meeting: true shows its meeting's meeting.json (a meeting's screen recording only).",
        effect: "reversible",
        reaches: ["user"],
    }),
    defineMethod({
        name: "trash",
        params: z.object({}).strict(),
        result: z.unknown(),
        resultName: "{ trashed, batch?, drainAfter?, restore? }",
        doc: `Moves a library recording through the shared removal policy into the GenesisTools trash (not Finder's Trash): batch is its trash batch, drainAfter when the drain deletes it, and restore the command that puts it back before then (${toolCommand("rm", "trash")} lists it too). A meeting's screen recording is refused: its folder holds the whole meeting.`,
        effect: "destructive",
    }),
    defineMethod({
        name: "rename",
        params: z.object({ title: z.string().min(1).max(120) }).strict(),
        positional: ["title"],
        result: z.unknown(),
        resultName: "{ id, title, folder }",
        doc: "Gives the recording a new title (the library, the editor window, info() and movies.list() show it); a plain movie has no title and refuses.",
        effect: "reversible",
    }),
    defineMethod({
        name: "chapters",
        params: z
            .object({
                intro: z.string().optional(),
                minSeconds: z.number().positive().optional(),
                clock: z.enum(["export", "output"]).optional(),
            })
            .strict(),
        result: z.unknown(),
        resultName: "string[]",
        doc: 'The markers as video chapters, "0:00 Intro" lines for the YouTube or Vimeo description of the exported file, on its clock: none without markers; with markers a first chapter at 0:00 (named intro, by default the intro card\'s title, else "Intro"), every marker the intro card\'s length later, cut markers left out, a marker under minSeconds (10) after the one before it left out. clock: "output" gives the movie\'s own times (no card).',
        effect: "read",
    }),
    defineMethod({
        name: "shortcuts",
        params: z.object({}).strict(),
        result: z.unknown(),
        resultName: "{ at, plays, key }[]",
        doc: 'The ⌘/⌃ shortcuts the recording kept ("⌘C"), at source seconds, plays: where each shows in the edit (null when cut). keys() draws them.',
        effect: "read",
    }),
    defineMethod({
        name: "show",
        params: z
            .object({
                focus: z.boolean().optional(),
                at: z.number().nonnegative().optional(),
                tab: z.enum(EDITOR_TABS).optional(),
            })
            .strict(),
        result: z.unknown(),
        doc: 'Opens the edit in the recorder window (behind the front window unless focus: true), at OUTPUT seconds `at` and with the tool `tab` open ("cut", "frame", "zoom", "words", "captions", "text", "notes", "picture", "mark", "hide", "sound", "cursor", "find", "export"), so you can show the user a moment.',
        effect: "reversible",
        reaches: ["user"],
    }),
    defineMethod({
        name: "closeEditor",
        params: z.object({}).strict(),
        result: z.unknown(),
        resultName: "{ closed, window? }",
        doc: "Closes the edit's recorder window, as its close button does (show() opens it); closed: false when no window shows it. Refused (1021) while the window has a drag not saved yet or an export running.",
        effect: "reversible",
        reaches: ["user"],
    }),
    // R4 voiceover clips
    opEdit(
        "voiceover",
        'Plays a sound file (mp3, wav, aiff, m4a) from SOURCE time `at` (seconds or "m:ss") at its own speed, mixed into the preview and the export: a narration. volume 0 to 2 (1), label names it ("Intro"). With id (from info().voiceovers) it changes that clip instead: a new at moves it, a new file replaces it. The music drops under it (ducking()). unvoiceover(id) removes it. card: "intro" or "end" plays it over that card instead, `at` counting from the first frame of the card ({ card: "intro", at: 0.4, file }); an intro line may run on into the movie. A card line whose card is gone or ends before its at still takes a volume, label or file change; check() says it does not play. info().voiceovers lists each with plays (its OUTPUT second, null when its start is cut or it is on a card) and exportPlays (its second in the exported file).'
    ),
    opEdit("unvoiceover", "Removes a voiceover clip by its id.", ["id"]),
    defineMethod({
        name: "say",
        params: z
            .object({
                at: sourceTimeSchema,
                card: z.enum(VOICEOVER_CARDS).optional(),
                text: z.string().trim().min(1).max(2000),
                provider: z.enum(["xai", "openai", "macos"]).optional(),
                voice: z.string().optional(),
                rate: z.number().min(0).max(2).optional(),
                volume: z.number().min(0).max(2).optional(),
                label: z.string().max(200).optional(),
            })
            .strict(),
        result: z.unknown(),
        resultName: `${editResult.replace(" }", ", voiceover: { id, file, seconds } }")}`,
        doc: `Speaks \`text\` into a sound file with \`${toolCommand("say", "--output")}\` (provider "xai" by default, voice and rate as ${toolCommand("say")} takes them; it costs a cloud call) in the recording's voiceovers/ folder, then adds it as a voiceover at SOURCE time \`at\` (or with card, \`at\` seconds into that card), like voiceover(). Nothing plays aloud. A cloud failure throws (no fallback to the macOS voice).`,
        effect: "reversible",
    }),
    // R4 8 music ducking
    opEdit(
        "ducking",
        "How far the music drops while someone speaks: db quieter (12), reached over fadeMs (300), under the transcript's lines (transcript, true) and under the voiceover clips (voiceovers, true). Without it the music's older duck share applies (to both). enabled: false removes it."
    ),
    // R4 6 animated captions
    opEdit(
        "captionsStyle",
        `The look of the captions: look is an id of the library (${toolCommand("clips styles")} lists it) or one that apply([{ op: "look", id, look }]) defined. kind "karaoke" is the look of that name (the default once set): it colours each word as it is said, in color ("#FFD60A"), from the transcript's word times (cut-words uses the same; estimated from the letters when the transcription has none); "line" shows each line at once. Captions themselves are captions({ show: true }). enabled: false goes back to plain lines.`
    ),
    // R4 10 progress bar and chapter strip
    opEdit(
        "progress",
        'A thin bar along the bottom edge of the canvas (preview and export) showing how much has played, in color ("#FFFFFF"), height a share of the short side (0.008), divided at the markers (the recording\'s and the edit\'s, markers()) as the MP4\'s chapters are: a marker under 1 s after the one kept before it adds no divider and the earlier name stays, and a first marker under 1 s starts the first chapter at 0 with no divider; with chapters (true) each chapter\'s label shows for chapterMs (2000) when it starts, at chapterPlace: "auto" (default) puts it in the frame\'s free area (the padding, or the free side of a phone preset: below the phone with phone-portrait, on the free side with phone-left/right), never over the movie, and at the bottom left above the bar without a frame; "topLeft" | "topRight" | "bottomLeft" | "bottomRight" pin it to that corner of the canvas. show: false hides it and keeps the settings; enabled: false removes it.'
    ),
    // R4 9 intro and end cards
    opEdit(
        "introCard",
        'A title card the export plays BEFORE the movie for seconds (3): title (needed the first time), subtitle, logo (a picture file; "" removes it) and date (any text), on the frame\'s background (frame(); a gradient without one). The preview plays the movie alone; still({ card: "intro" }) is not a thing: export() shows it. A part export (from/to) leaves the cards out. Subtitles and chapters written with the export move by its length. enabled: false removes it.'
    ),
    opEdit(
        "endCard",
        "A card the export plays AFTER the movie for seconds (3): text (needed the first time), a link under it and, with qr: true, a QR code of the link, on the frame's background. enabled: false removes it."
    ),
    // Round 4 fx-render: transitions at cuts, the magnifier lens, the 3D tilt (src/utils/recording-editor/fx.ts).
    opEdit(
        "transition",
        'The transition at the joins of two clips (a cut; a split alone joins nothing): kind "none" (a hard cut, the default), "crossfade", "zoom" (zooms through) or "blur" (a blurred wipe), ms its whole length centred on the join (300), but each half plays inside at most half of its neighbouring clip, so a short clip shortens it: info().transitions.joins[].playsMs is the length that plays, and shortened: true marks such a join. Without clip it sets the edit-wide default; with clip (the id of the clip that starts at the join, from info().transitions.joins) only that join, and kind "default" gives it the default back. Every duration stays: the transition blends each side with a still of the other. The sound crosses over for the same time (sound "fade", the default): the leaving piece plays a little past its end and the next one starts a little before its start, as far as the movie has sound, so up to half the transition of what a cut removed is heard while it fades. sound "cut" changes the sound at once. A piece that cutWords or cutFillers left starts at once too (its clip says joinSound "cut"), unless that one join says sound "fade". Music and voiceovers never change at a join.'
    ),
    opEdit(
        "lens",
        'A round magnifier lens from `from` to `to` (SOURCE seconds): radius (a fraction of the picture\'s short side, 0.12), magnification 1.5 to 4 (2), ring "#RRGGBB" (white). It follows the cursor (a movie without a cursor track holds the middle) unless `at` { x, y } (0 to 1 of the source picture) or follow: false. A ring and a soft shadow; the rest of the picture stays visible. info().lenses lists them with their ids; id names a new lens (absent: one is made).'
    ),
    opEdit(
        "setLens",
        "Changes a lens by its id: its range, radius, magnification, ring, or where it stays (`at` stops it following the cursor unless follow: true)."
    ),
    opEdit("unlens", "Removes a lens by its id.", ["id"]),
    opEdit(
        "tilt",
        "The 3D tilt camera: a slight perspective tilt of the framed picture and its shadow (strength 0 to 1, 0.5), drifting slowly (drift, on), tilting in over the first inMs (1200) and out over the last outMs (1200). Best with a frame (frame()); without one the picture tilts over black. enabled: false removes it."
    ),
    // Colour (src/utils/recording-editor/grade.ts).
    opEdit(
        "grade",
        "Colour of the source picture: exposure (stops, -2 to 2, 0), contrast (0.5 to 1.5, 1), saturation (0 is grey, 1 as recorded, 2), warmth and tint (-1 to 1, 0). Numbers not given stay; reset: true starts from the movie as recorded. Without from/to/id it sets the whole movie; from and to (SOURCE seconds) make a stretch with its own colour that replaces the whole one for its time; id changes a stretch. Texts, layers and the frame keep their colour. info().grade shows it."
    ),
    opEdit("ungrade", "Removes a colour stretch by its id; without id, the colour of the whole movie."),
    // fx B (round 4): private data, smooth cursor, typing and waiting speed-ups.
    defineMethod({
        name: "privateData",
        params: z
            .object({
                names: z.array(z.string().trim().min(2).max(120)).max(50).optional(),
                exclude: z.array(boxParamSchema).max(20).optional(),
                excludeFixed: z.boolean().optional(),
            })
            .strict(),
        result: z.unknown(),
        resultName:
            "{ id, kind, label, masked, from, to, plays, box: { x, y, width, height }, moves, exclude?, hidden }[]",
        doc: 'The private data on the screen: emails, tokens and keys, phone numbers, IBANs and card numbers (and names you pass) in the text of its frames, read with Vision on this Mac (a movie: one frame a second, then five a second around each hit\'s edges and while it moves; cached once per movie content, so a copy of the movie reuses it; the first scan of a long movie takes minutes). One hit per value while it shows, at source seconds (plays: the OUTPUT seconds of its first kept moment, null when no part of it plays), tracked through a scroll (moves: true; its hidden part follows the text). masked shows only the first and last two characters. exclude: areas never searched and left visible (a toast); excludeFixed: true finds what stays still while the content scrolls and leaves it visible. hidePrivate({ ids }) hides them; kind is "email" | "token" | "phone" | "iban" | "card" | "name".',
        effect: "read",
    }),
    opEdit(
        "hidePrivate",
        'Hides the private data privateData() lists (pass the same names, exclude and excludeFixed): one blurred part per hit that starts and ends when the value shows and follows it through a scroll or a slide (style "pixelate" or "black" instead); hiding in the answer says how sure it is, as for hideText(). ids picks hits (absent: all), kinds picks kinds; a hit hidden before is skipped. A name no screen text matched is named in warnings (it hid nothing). Check the result with verifyHidden({ private: true }). One undo() puts it back.'
    ),
    defineMethod({
        name: "findText",
        params: z
            .object({
                text: z.string().trim().min(1).max(200).optional(),
                pattern: z.string().min(1).max(200).optional(),
                texts: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
                patterns: z.array(z.string().min(1).max(200)).max(50).optional(),
                exclude: z.array(boxParamSchema).max(20).optional(),
                excludeFixed: z.boolean().optional(),
                unit: z.enum(HIDE_UNITS).optional(),
                // R7 6
                from: sourceTimeSchema.optional(),
                to: sourceTimeSchema.optional(),
            })
            .strict(),
        result: z.unknown(),
        resultName:
            "{ id, label, masked, from, to, plays, box, moves, exclude?, uncertain?, hidden }[] & { warnings? }",
        doc: 'Every place a text (without case) or a pattern (a regular expression) shows on the screen, tracked as privateData() tracks a hit: what hideText() will hide, so you never guess coordinates or seconds. from/to (source seconds) keep the places that show between them, as hideText() takes them, and read only that part of the screen (1 s more each side) when the whole movie was not read yet, so a short range takes seconds, not a whole-movie scan. texts and patterns (arrays) look for several in one scan of the screen, each its own hit. Each OCR line (a run of text Vision reads on one baseline; a column far away is its own line) is matched on its own: ^ and $ anchor to that line, the match ignores case, a space OCR reads next to . @ _ - is dropped first, and a literal text also matches with spaces OCR adds or drops between its letters. unit: "line" covers the whole OCR line of a match (a name and the number beside it); "match" (the default) only the matched words. A pattern knows every script (the u and i flags): \\w and \\b take Czech and other letters, \\p{L} is any letter, \\p{Lu} a capital; a text or pattern no screen text matches is named in warnings on the answer (found.warnings, beside the hits; absent when every one matched), so a miss is never silent.',
        effect: "read",
    }),
    opEdit(
        "hideText",
        'Hides every place a text or a pattern shows (between from and to, source seconds; absent: all; a range reads only that part of the screen): one hidden part per place, found by OCR, that starts and ends when the text shows and follows it through a scroll or a slide frame by frame (the content\'s measured motion, also where OCR cannot read the blurred text). Where a moving text cannot be followed, the band it may cross is hidden for that time instead. unit: "line" hides the whole OCR line of each match (how a pattern matches: findText()); texts and patterns (arrays) hide several in one scan. hiding in the answer says how sure it is: parts, moving { parts, seconds, minKeysPerSecond } and uncertain [{ from, to }] (source seconds of the bands; check() lists them too). exclude and excludeFixed leave a toast or a tab bar over it visible. Refused when the screen never shows any of them; one of several that never shows is named in warnings (it hid nothing). Check with verifyHidden({ text }).'
    ),
    defineMethod({
        name: "verifyHidden",
        params: z
            .object({
                text: z.string().trim().min(1).max(200).optional(),
                pattern: z.string().min(1).max(200).optional(),
                texts: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
                patterns: z.array(z.string().min(1).max(200)).max(50).optional(),
                private: z.boolean().optional(),
                names: z.array(z.string().trim().min(2).max(120)).max(50).optional(),
                everySeconds: z.number().min(0.1).max(5).optional(),
                aroundSeconds: z.number().min(0).max(1).optional(),
                movie: z.string().min(1).optional(),
                keepExport: z.boolean().optional(),
                onProgress: z.custom<(line: string) => void>((value) => typeof value === "function").optional(),
                // R8 5 range
                from: sourceTimeSchema.optional(),
                to: sourceTimeSchema.optional(),
                timeBase: z.enum(["source", "output"]).optional(),
            })
            .strict(),
        result: z.unknown(),
        resultName:
            "{ ok, movie, frames, leaks: { at, until, output: { at, until } | null, source: { at, until } | null, label, masked, box, sourceBox, sourceKeys, overlay? }[], fixOps, notes?, exportRemoved? }",
        doc: 'Checks the OUTPUT: exports the edit (or reads movie, an export you made; pass movie: (await export({ out })).path so the movie is exported once), reads its frames with Vision every everySeconds (0.25) and lists every moment where text, pattern, texts, patterns (several in one read) or the private data (private: true, the default without text or pattern; names too) is still readable. Each leak has at/until (seconds of the export file, an intro card included), output { at, until } (what plays) and source { at, until } (the movie, the time hideText({ from, to }) takes); both null inside a card. box is where it was read on the EXPORT frame (fractions of the export picture, a frame and zoom included); sourceBox is the same text in the SOURCE picture (fractions of the movie, what redact() takes), null when it cannot be placed. sourceKeys is its place in the source at each frame it was read (source seconds and fractions). overlay ({ kind: "text", id } or { kind: "caption", at }) names the edit\'s own text or caption line that draws it, absent when the picture shows it. fixOps are redact ops in source time and space, one per leak, that follow its sourceKeys frame by frame (a track, half a line of margin), never a box over the path of a moving line: apply them with apply(fixOps), or hide the text better and check again. A leak with no place in the source, inside an intro or end card, or drawn by the edit\'s own text or caption (the export draws texts and captions over every redact op; a value the picture also shows there keeps its op) gets no op and a line in notes instead: change the text with setText or untext, the caption with replaceWords() or fixLine, or turn captions off. The export it makes itself (without movie) is removed after the check (exportRemoved: true); keepExport: true keeps it. Besides every everySeconds it reads every frame within aroundSeconds (0.2) of each cut, transition, zoom and hidden part edge and scene change. A part of a value the movie shows is a leak of that value too: a line that is only its head or tail (3 characters with a digit, or 5), labelled "(part at an edge)", and anywhere in a line 4 or more of its digits in a row or a word of 4 or more of its letters that starts or ends it (6 from its middle), labelled "(part of a hidden value)": a box that covers only the left part of a line leaves the tail readable. It logs "verifyHidden: export 30%" and "verifyHidden: read 40 of 150 frames" lines as it goes (onProgress(line) gets them too). from/to (source seconds; timeBase: "output" takes what plays) check only that part of the edit. Each frame of an export it read is kept by the content of the export file and the frame time, so a second run over the same movie reads nothing again and a run that failed late goes on from what it read. ok: true means nothing leaked. Run it before you hand an export over.',
        effect: "read",
    }),
    edit(
        "smoothCursor",
        opParams("cursorSmooth"),
        "The smooth cursor (a movie with a drawn cursor): the path follows an averaged curve, strength 0 to 1 (0.6; 1 averages over ±400 ms), moves under jitterPx points (3) are dropped, and the cursor fades after idleFadeSeconds (2; 0 keeps it) without a move, of the movie as it plays. The cursor still sits exactly on each click. enabled: false turns it off (the cursor's own smoothing applies again)."
    ),
    defineMethod({
        name: "waits",
        params: z
            .object({
                minSeconds: z.number().min(1).max(600).optional(),
                maxArea: z.number().min(0).max(0.5).optional(),
            })
            .strict(),
        result: z.unknown(),
        resultName: '{ id, kind: "still" | "typing", from, to, seconds, speed, saves, plays, region }[]',
        doc: "The typing and waiting stretches: where only a small part of the picture changes (at most maxArea of it per quarter second, 0.06: typing, a spinner, a progress bar) or nothing does, for at least minSeconds (4), inside the kept parts at normal speed and away from clicks, cursor moves and speech. Each has a proposed speed (4x to 8x, longer is faster), the seconds it saves and the region that changed. The picture is compared once per movie and cached by its content, so a copy of the movie reuses it. speedUpWaits({ ids }) applies them.",
        effect: "read",
    }),
    opEdit(
        "speedUpWaits",
        'Speeds up the stretches waits() lists, each at its proposed speed (or at speed), and turns on the "⏩ 6x" badge over them. ids picks stretches (absent: all; the same minSeconds and maxArea as the list). One undo() puts it back.'
    ),
    edit(
        "speedBadge",
        opParams("autoSpeed"),
        'The "⏩ 6x" badge drawn while a part plays at 1.5x or faster: badge false hides it, position "top-right" (default), "top-left", "bottom-right" or "bottom-left".'
    ),
    defineMethod({
        name: "duplicate",
        params: z
            .object({ title: z.string().trim().min(1).max(120).optional(), to: z.string().min(1).optional() })
            .strict(),
        result: z.unknown(),
        resultName: "{ path, folder, id?, title }",
        doc: 'A copy of the recording with its edit, so a before and an after live side by side: a new library recording titled "<title> (copy)" (or title), or the folder `to`. Its files are APFS clones (no disk until one side changes), every path in its edit points into the copy, and the undo history stays behind. movies.open(id) opens the copy.',
        effect: "reversible",
    }),
    // fx B (round 4): events, so effects land on what happens on screen instead of on guessed seconds.
    defineMethod({
        name: "events",
        params: z
            .object({ kinds: z.array(z.enum(MOVIE_EVENT_KINDS)).optional(), taps: z.array(tapSchema).optional() })
            .strict(),
        result: z.unknown(),
        resultName: '{ kind: "scene" | "scroll" | "still" | "click" | "tap", index, at, to?, plays, shift?, x?, y? }[]',
        doc: 'What happens on screen, at source seconds: scene changes (most of the picture changes at once), scrolls (shift: the share of the picture\'s height the content moved, down positive), still stretches (1 s or more), clicks from the cursor track, and taps you pass ({ at, x?, y? }, for a movie without a cursor track such as a simulator). index counts per kind from 1. Place an effect on one: zoom({ from: (await snap({ event: "scene", index: 3, lead: -0.2 })).at, … }). The picture is compared once per movie and cached by its content, so a copy of the movie reuses it.',
        effect: "read",
    }),
    defineMethod({
        name: "snap",
        params: z
            .object({
                at: z.number().nonnegative().optional(),
                event: z.enum(MOVIE_EVENT_KINDS).optional(),
                index: z.number().int().optional(),
                lead: z.number().min(-60).max(60).optional(),
                end: z.boolean().optional(),
                kinds: z.array(z.enum(MOVIE_EVENT_KINDS)).optional(),
                taps: z.array(tapSchema).optional(),
            })
            .strict(),
        result: z.unknown(),
        resultName: "{ at, event, edge? }",
        doc: "A source time on screen: { at } moves a guessed second to the nearest event (of kinds, when given; a stretch counts by its start or its end); { event, index } names one (index 1 is the first, -1 the last). lead and end work with both: lead -0.2 starts 0.2 s before the event, end takes a stretch's end (with at: the nearest stretch end). at with event, index without event and kinds with event are refused. Use the answer's at in zoom(), spotlight(), text(), shape() or hideText().",
        effect: "read",
    }),
    // R5 5 redaction edges
    opEdit(
        "redactionJoins",
        "How the export closes small holes around the hiding parts (blur, pixelate, black): a part that ends up to snapMs (250) before a cut is drawn to the cut, one that starts up to snapMs after a cut is drawn from it, and two parts with a gap up to snapMs meet. snapMs: 0 draws every part exactly as placed. Whatever it says, a part stays on while a frame from its time stays on screen. info().redactionJoins reads it.",
        ["snapMs"]
    ),
    // R6 6 unhide
    opEdit(
        "unhide",
        "Takes back what hideText() or hidePrivate() hid and forgets it, so the same hide runs again: { text } or { pattern } removes every part a request with that text or pattern made (info().redactions[].hide.request says which), { ids } removes parts by their id or by the hit id (findText, privateData), { all: true } every part a hide made. Hand-drawn redact() parts and spotlights stay. unredact(id) removes one part and forgets it too. One undo() puts them back."
    ),
];

const recordingMethods = [
    defineMethod({
        name: "status",
        params: z.object({}).strict(),
        result: z.unknown(),
        resultName: "{ state, elapsedMs, limitMs, segments }",
        doc: "The recording's state.",
        effect: "read",
    }),
    defineMethod({
        name: "pause",
        params: z.object({}).strict(),
        result: z.unknown(),
        doc: "Pauses.",
        effect: "reversible",
    }),
    defineMethod({
        name: "resume",
        params: z.object({}).strict(),
        result: z.unknown(),
        doc: "Resumes.",
        effect: "reversible",
    }),
    defineMethod({
        name: "mark",
        params: z.object({ label: z.string().min(1).max(80) }).strict(),
        positional: ["label"],
        result: z.unknown(),
        resultName: "{ atMs, label }",
        doc: 'Marks this moment with a label ("login done"); after stop(), movie.markers() lists it at its movie time (from the movie\'s first frame, without paused time; a mark made before the first frame is at 0), so you can cut or zoom by what you did.',
        effect: "reversible",
    }),
    defineMethod({
        name: "settings",
        params: z.object({}).strict(),
        result: z.unknown(),
        resultName: "{ settings, audio, fixed }",
        doc: "The movie's rates (activeFps, idleFps: the same as activeFps when it keeps one rate) and threshold, its audio, and fixed: the keys a movie keeps as they are, with why.",
        effect: "read",
    }),
    defineMethod({
        name: "setSettings",
        params: recorderSetSchema,
        result: z.unknown(),
        resultName: "{ settings, audio, applied, fixed }",
        doc: 'Changes fps, idleFps or threshold while it records: the running segment ends and the next one records with them (applied "restart", a gap of about a second while it arms; "next-piece" while paused). A movie keeps maxLongSide, heartbeatSec and ocr as they are, and refuses them by name.',
        effect: "reversible",
    }),
    defineMethod({
        name: "stop",
        params: z.object({}).strict(),
        result: z.unknown(),
        resultName: "Movie",
        doc: "Stops, waits for the movie, and returns it as a Movie to edit.",
        effect: "reversible",
    }),
];

export const moviesApi = defineApi({
    id: "movies",
    global: "movies",
    title: "Movie recorder and editor",
    summary:
        "Record the screen as a movie, then cut, speed up, zoom and export it; the recorder window shows each edit. Use it for a demo video; recorder and editor are the lower-level frames tools.",
    methods: [
        defineMethod({
            name: "list",
            params: z.object({ limit: z.number().int().positive().optional() }).strict(),
            result: z.unknown(),
            resultName: "{ id, title, folder, startedAt, seconds, bytes, movie?, edited }[]",
            doc: "The recordings library, newest first. `seconds` is the movie's length, as the library window shows it (null while it runs); `bytes` is its movie's size (null without a movie).",
            effect: "read",
        }),
        defineMethod({
            name: "search",
            params: z.object({ text: z.string().min(1) }),
            positional: ["text"],
            result: z.unknown(),
            resultName: "{ recording, title, folder, kind, at, to?, text }[]",
            doc: 'Finds a moment across the whole library (case and accents ignored): a recording\'s title, a marker\'s label, or a line of a transcript it already has (kind "title" | "marker" | "line", at and to in source seconds); open(hit.folder) then cuts or zooms there. It never transcribes.',
            effect: "read",
        }),
        defineMethod({
            name: "open",
            params: z.object({ recording: z.string() }),
            positional: ["recording"],
            result: z.unknown(),
            resultName: "Movie",
            doc: 'A library id, "last", a recording folder, a movie or an edit.json. Every method of the Movie it returns is async: await each call (an un-awaited one prints as "[a Promise: …]"). An edit may already hold zooms, shapes, texts or music: call info() first, whose summary line lists them, so you do not add a second copy.',
            effect: "read",
        }),
        defineMethod({
            name: "record",
            params: recordOptionsSchema,
            result: z.unknown(),
            resultName: "MovieRecording",
            doc: `Starts a movie recording in its own process: the screen in use (it follows the pointer and the focus from display to display; display: "follow" says so explicitly, as --display follow does), or display (an index), app, window (CG ids) or region ("x,y,width,height" in points). The options are the flags of ${toolCommand("recorder start")} with the same limits: fps, idleFps (the rate while nothing moves), threshold (the % that must change to leave it), countdown (seconds on screen before it records; true is 3), systemCursor, shortcuts (false: no keys overlay), micDevice (with audio: ["mic"]), systemAudioScope ("all" by default, or "app" for only the selected window or app's sound; requires audio: ["system"]), excludeWindowIds, keepOverlays (keep screen dimmers such as HazeOver, left out by default), camera (needs the menu bar recorder running), controls, indicator, maxSeconds, title. It records what the user's screen shows. It starts at once unless countdown is given (true is 3 s), and a red border marks what it records unless indicator is false. It resolves once the movie has its first frame, so what you do after await movies.record() is in the movie.`,
            effect: "reversible",
            reaches: ["user"],
        }),
        defineMethod({
            name: "demo",
            params: demoParamsSchema,
            result: z.unknown(),
            resultName:
                "{ movie: Movie, folder, steps: { caption, startMs, endMs }[], failed, ops, sourceSeconds, exported? }",
            doc: 'One call gives a finished demo: records the screen (record: the options of record()), runs each step ({ caption, run: async () => …, holdSeconds? }) between a marker at its start and a hold after it (holdSeconds, 1: the result stays on screen and is never cut), stops, cuts the waiting (still, silent stretches while the code of a step runs, and the time before the first and after the last step), adds the caption of each step while it plays, and exports (export: false skips it). A step that throws is listed in failed and the next one runs. edit takes cutIdle (true), idleMinSeconds (1), cutWaits (true), minWaitSeconds (0.8), keepSeconds (0.3), leadSeconds (0.5), tailSeconds (1), captions (true), captionPosition "bottom" | "top", captionMinSeconds (1.8: the least time a caption stays on screen in the finished demo; a cut wait starts after it, and it never runs into the next step), markers (true). Save a demo that worked with presets.save(name, script) to run it again.',
            effect: "reversible",
            reaches: ["user"],
        }),
        defineMethod({
            name: "import",
            params: z.object({
                path: z.string().min(1),
                options: z
                    .object({
                        title: z.string().trim().min(1).max(120).optional(),
                        markers: z
                            .array(z.object({ at: sourceTimeSchema, label: z.string().trim().min(1).max(80) }).strict())
                            .optional(),
                    })
                    .strict()
                    .optional(),
            }),
            positional: ["path", "options"],
            result: z.unknown(),
            resultName: "Movie",
            doc: `Makes a library recording of a movie file that exists already (a render, an export, a movie from another app: .mp4, .m4v or .mov) and returns it as a Movie to edit, as open() does: info() gives its title and folder, the folder's name is its library id. The library gets an APFS clone of the file where the disk can make one (no extra disk), else a whole copy; the file stays as it is. It is titled options.title or the file's name. options.markers ([{ at: SourceTime, label }]) are moments of the movie as it plays: movie.markers() lists them and the editor shows them; a marker outside the movie is refused. A movie with sound keeps it (the editor plays, exports and transcribes it). An HDR movie (PQ or HLG, such as an iPhone's HDR video; HDR is a wider range of brightness, not more pixels) is taken as it is, and the turn's text says so: the editor plays it, an H.264 export of it is SDR (AVFoundation maps the tones) and an HEVC export (the exportSettings op, codec "hevc") keeps HDR. A file the editor does not play is refused with the reason (and a way to convert it where ffmpeg has one), and nothing is made: another extension, a video codec AVFoundation does not decode (vp9, or HEVC tagged hev1), a turn that is not a quarter turn, and a movie over the editor's limits. ${toolCommand("recorder trash")} <id> removes the recording again.`,
            effect: "reversible",
        }),
        defineMethod({
            name: "fonts",
            params: z.object({}).strict(),
            result: z.unknown(),
            resultName: "{ family, title, weight, italic, file, licence, addedAt }[]",
            doc: `Your own font files, beside the bundled ones (CLI: ${toolCommand("recorder styles font list")}). A look names one by its family (own-…).`,
            effect: "read",
        }),
        defineMethod({
            name: "addFont",
            params: z
                .object({ path: z.string().min(1), licence: z.string(), title: z.string().min(1).optional() })
                .strict(),
            positional: ["path", "licence", "title"],
            result: z.unknown(),
            resultName: "{ font, warnings }",
            doc: `Adds a .ttf file of your own to this Mac; licence is the words of the person about the right to use it (CLI: ${toolCommand("recorder styles font add")} <file> --licence "<words>"). The same title is the same family. warnings names the Czech and Slovak letters that the file lacks.`,
            effect: "reversible",
        }),
        defineMethod({
            name: "removeFont",
            params: z.object({ family: z.string().min(1) }).strict(),
            positional: ["family"],
            result: z.unknown(),
            resultName: "{ removed }",
            doc: `Takes an own font family away (CLI: ${toolCommand("recorder styles font remove")} <family>). Looks that name it are drawn in Inter.`,
            effect: "reversible",
        }),
    ],
    handles: [
        { name: "Movie", summary: "One recording's edit (edit.json).", methods: movieMethods },
        { name: "MovieRecording", summary: "A movie recording that runs now.", methods: recordingMethods },
    ],
    notes: [
        'SourceTime is seconds (or "m:ss", "h:mm:ss") of the movie as recorded, before any cut or speed change: every edit op and every method that places an item takes it, and a cut never moves it.',
        'OutputTime is seconds (or "m:ss") of the edited movie, what plays after cuts and speed changes: range(), itemsAt(), poster(), export({ from, to }) and comment() take it (comment({ clock: "source" }) takes SourceTime, comment({ clock: "export" }) a time of the exported file).',
        "Time (still(), sheet()) is OutputTime, or SourceTime with source: true. Survey with these two, never with ffmpeg frame numbers: they read frames with the editor's own decoder, so a time read on a sheet is the time to put in an op. ffmpeg's fps filter picks the nearest frame, up to half a step later, and frame numbers of a variable-frame-rate screen recording drift by seconds.",
        "In an answer, from, to, at, start and end are source seconds and plays is output seconds (null where that moment is cut). The exceptions say so: itemsAt() gives output and source, info() gives sourceSeconds and outputSeconds, still() and sheet() cells give source and output, and a comment's at is when it was written. Output time is the movie without its cards: the exported file plays an intro card first, so info().exportTime gives introSeconds, endSeconds and exportSeconds, and a voiceover's exportPlays, a comment's exportPlays and a cell's export are times in the exported file. The doors that make something for the exported file use its clock: subtitles(), chapters(), the MP4's chapters and importComments() (a board shows the export); their clock: \"output\" gives the movie's own times.",
        "Every edit reads the file fresh and saves once, so the open window and you never overwrite each other.",
        'The edit is a file: it stays after the worker ends, and the next run starts from it. apply([{ op: "reset" }]) starts over; undo() takes back the last change, one of an earlier run too (<edit>.undo.json, 30 steps).',
        "Limits: speed 0.02–16 (silent below 0.25; one frame at 0.02 is a freeze), zoom scale 1–4, focus x and y 0–1, volume 0–2.",
    ],
});

/** The parts of the one-line summary, in order: the length and what the edit holds. */
function summaryParts(project: EditProject): string[] {
    const seconds = (us: number) => `${Math.round(us / 100_000) / 10} s`;
    const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
    const redactions = project.redactions ?? [];
    const spotlights = redactions.filter((redaction) => redaction.style === "spotlight").length;
    const cards = [project.cards?.intro ? "intro" : "", project.cards?.end ? "end" : ""].filter(Boolean);
    return [
        `${seconds(outputDurationUs(project))} long (source ${seconds(project.source.durationUs)})`,
        count(project.clips.length, "clip"),
        count(project.zooms.length, "zoom"),
        count(redactions.length - spotlights, "hidden part"),
        count(spotlights, "spotlight"),
        count((project.texts ?? []).length, "text"),
        count((project.shapes ?? []).length, "shape"),
        `captions ${project.captions?.show ? "on" : "off"}`,
        `frame ${project.frame ? (project.frame.aspect ?? "on") : "off"}`,
        `music ${project.audio.music ? `${project.audio.music.file.split(/[/\\]/).pop()}${project.audio.music.loop === false ? " once" : ""}` : "none"}`,
        `click rings ${project.clicks?.highlight ? "on" : "off"}${project.clicks?.sound ? ", click sound" : ""}`,
        count(Object.keys(project.transcript?.fixes ?? {}).length, "edited caption line"),
        // R5 6: what round 4 added, so the line names every kind an edit call can change.
        count((project.markers ?? []).length, "marker"),
        count((project.audio.voiceovers ?? []).length, "voiceover"),
        `cards ${cards.length ? cards.join(" and ") : "none"}`,
    ];
}

/** One line a reader takes in at a glance: the length and what the edit holds. */
function summarize(project: EditProject, title: string | undefined): string {
    return `${title ? `"${title}": ` : ""}${summaryParts(project).join(", ")}`;
}

/**
 * What one edit call changed, as summary parts "before → after", or "nothing" when the call left the edit as it was.
 * An agent read a summary taken after a reset() and before its next calls as "one call behind" (round 5, item 6); this
 * names what THIS call did, so the summary is never read as a lagging state.
 */
export function changedParts(before: EditProject, after: EditProject): string {
    const old = summaryParts(before);
    const changed = summaryParts(after).flatMap((part, index) =>
        part === old[index] ? [] : [`${old[index]} → ${part}`]
    );

    if (changed.length > 0) {
        return changed.join("; ");
    }

    return after.revision === before.revision ? "nothing" : "settings only (the summary line shows no difference)";
}

/** What check() cannot read from the edit itself, looked up on the disk. */
function facts(opened: { path: string; project: EditProject }): EditFacts {
    const { project } = opened;
    return {
        hasTranscript: existsSync(transcriptCachePath(project.source.video)),
        hasCursorTrack: Boolean(project.source.cursor && existsSync(project.source.cursor)),
        musicFileExists: project.audio.music ? existsSync(project.audio.music.file) : true,
        recordedMarkers: recordedMarkersOf(opened),
        // R4 voiceover clips
        missingVoiceovers: (project.audio.voiceovers ?? [])
            .filter((clip) => !existsSync(clip.file))
            .map((clip) => clip.id),
        missingLayers: missingLayers(project),
        // R7 10 zoom edge text: only what was read already; check() never starts an OCR.
        screenText: screenTextForCheck(project),
        ...nominalFpsOf(opened),
    };
}

/** The movie's frame rate as recording.json saved it (settings.video.averageFps); nothing for a plain movie. */
function nominalFpsOf(opened: { path: string; project: EditProject }): { nominalFps?: number } {
    const folder = recordingFolderOf(opened);
    const video = folder ? readRecordingManifest(folder)?.settings.video : undefined;
    const parsed = z.object({ averageFps: z.number().positive() }).safeParse(video);
    return parsed.success ? { nominalFps: parsed.data.averageFps } : {};
}

function screenTextForCheck(project: EditProject): EditFacts["screenText"] {
    try {
        return cachedScreenText(project);
    } catch (error) {
        log.debug(
            { error, video: project.source.video },
            "the screen text cache does not read; check() skips zoom edges"
        );
        return undefined;
    }
}

/** Runs `tools transcribe` on the extracted sound into the transcript cache. */
async function transcribeInto(options: {
    input: string;
    cache: string;
    video: string;
    tracks: readonly number[];
    provider?: string;
    lang?: string;
}): Promise<void> {
    const { cache } = options;
    const args = ["transcribe", options.input, "--format", "json", "-o", cache];

    if (options.provider) {
        args.push("--provider", options.provider);
    }

    if (options.lang) {
        args.push("--lang", options.lang);
    }

    log.info(
        { video: options.video, tracks: options.tracks, provider: options.provider ?? "default", cache },
        "transcribing the movie"
    );
    const result = await execTool(args, { timeout: 60 * 60_000 });

    if (!result.success || !existsSync(cache)) {
        // The CLI's error lines start with ■; the last line alone is often only the suggested command.
        const lines = result.stderr.trim().split("\n").filter(Boolean);
        const marked = lines.filter((line) => line.includes("■")).map((line) => line.replace(/^.*■\s*/, ""));
        const reason = (marked.length > 0 ? marked.join("; ") : lines.at(-1)) ?? `exit ${result.exitCode}`;
        throw new Error(`the transcription failed: ${reason}`);
    }
}

/** True when a video recording's manifest lists no sound source, so a transcription would pay for silence. */
function recordedWithoutSound(opened: { path: string; project: EditProject }): boolean {
    const folder = recordingFolderOf(opened);
    const settings = folder ? readRecordingManifest(folder)?.settings : undefined;
    const audio = settings?.audio;

    if (settings?.kind !== "video" || typeof audio !== "object" || audio === null || !("sources" in audio)) {
        return false;
    }

    return Array.isArray(audio.sources) && audio.sources.length === 0;
}

/**
 * Why an edit of the sound cannot work on a movie whose video has no audio track, or undefined. denoise() saved such an
 * edit, check() said ok and every export then failed (NR36); mute(0) saved an edit with no effect (NR34). Unknown facts
 * (a probe that failed) refuse nothing.
 */
export function silentMovieReason(facts: MediaFacts | undefined, action: string): string | undefined {
    if (!facts || hasAudio(facts)) {
        return undefined;
    }

    return `this movie has no sound to ${action}: its video ${basename(facts.path)} has no audio track`;
}

/**
 * The movie's length as the library window and `tools recorder list` show it (durationMs, rounded to a second); the
 * wall time from start to stop only for a row without it, because a pause or a slow start makes that longer.
 */
function lengthSeconds(row: LibraryRow): number | null {
    if (row.durationMs !== undefined) {
        return Math.round(row.durationMs / 1000);
    }

    return row.endedAt ? Math.round((Date.parse(row.endedAt) - Date.parse(row.startedAt)) / 1000) : null;
}

/** A library row with its length and its movie's size: an agent that wants a short recording had to open each one (NR33). */
export function withLength(row: LibraryRow): LibraryRow & { seconds: number | null; bytes: number | null } {
    const seconds = row.recording ? null : lengthSeconds(row);
    const bytes = row.movie && existsSync(row.movie) ? statSync(row.movie).size : null;
    return { ...row, seconds, bytes };
}

/**
 * Why a lane cannot go, or undefined: the movie keeps one lane that holds zooms, as an edit that never saved its lanes
 * has. removeLane('zooms') removed it without a word, and the movie had no lane for zooms after it (NR37).
 */
export function laneRemovalReason(lanes: readonly EffectLane[], id: string): string | undefined {
    const holdsZooms = (lane: EffectLane) => !lane.kinds || lane.kinds.includes("zoom");
    const lane = lanes.find((candidate) => candidate.id === id);

    if (!lane || !holdsZooms(lane) || lanes.some((other) => other.id !== id && holdsZooms(other))) {
        return undefined;
    }

    return `the ${id} lane is the only lane that holds zooms, and a movie keeps one; addLane({ kinds: ["zoom"] }) first, then remove this one`;
}

/**
 * Which fixable issues an edit fixed: those check() no longer finds after it. An action that changed nothing used to be
 * counted as fixed (NR43); those are `unchanged`, reported as "no change".
 */
export function fixOutcome(
    before: readonly EditIssue[],
    after: readonly EditIssue[]
): { fixed: string[]; unchanged: string[] } {
    const remaining = new Set(after.map((issue) => issue.message));
    const fixable = before.filter((issue) => issue.action).map((issue) => issue.message);
    return {
        fixed: fixable.filter((message) => !remaining.has(message)),
        unchanged: fixable.filter((message) => remaining.has(message)),
    };
}

/** `every` microseconds from `fromUs` up to `toUs` (both ends in), at most SHEET_MAX_CELLS of them. */
export function everyTimes({ fromUs, toUs, everyUs }: { fromUs: number; toUs: number; everyUs: number }): number[] {
    if (!(everyUs > 0)) {
        throw new Error("every must be more than 0 seconds");
    }

    const count = Math.floor((toUs - fromUs) / everyUs + 1e-9) + 1;

    if (count > SHEET_MAX_CELLS) {
        throw new Error(
            `every ${everyUs / 1_000_000} s from ${fromUs / 1_000_000} to ${toUs / 1_000_000} s is ${count} cells; a sheet takes at most ${SHEET_MAX_CELLS}, so narrow from…to or take a longer step`
        );
    }

    return Array.from({ length: Math.max(1, count) }, (_, index) => fromUs + index * everyUs);
}

/**
 * One picture's time on every clock: `source` (the recording's own seconds, what ops take), `output` (the edited
 * movie's, what still() and sheet() take) and `export` (the exported file's, after the intro card); output and export
 * are null where the edit cuts that moment.
 */
export function cellTimes(
    project: EditProject,
    us: number,
    base: "source" | "output"
): { source: number; output: number | null; export: number | null } {
    const seconds = (value: number) => Math.round(value / 1000) / 1000;
    const outUs = base === "output" ? us : outputTimeOf(project, us);
    const sourceUs = base === "output" ? sourceTimeOf(project, us) : us;
    return {
        source: seconds(sourceUs),
        output: outUs === undefined ? null : seconds(outUs),
        // R5 7: the exported file plays the intro card first.
        export: outUs === undefined ? null : seconds(outUs + cardsLeadUs(project)),
    };
}

/**
 * What an edit answers: the movie in one line and where. The whole edit (every clip, lane, cursor and audio setting)
 * was about 1,500 characters per call, which an agent reads to find the summary (NR23, R2-NR4); info() has it.
 */
function briefOf(project: EditProject, path: string) {
    const described = describeProject(project, path);
    return {
        summary: summarize(project, undefined),
        path: described.path,
        revision: described.revision,
        outputSeconds: described.outputSeconds,
    };
}

function soundLaneName(lane: AudioLane): string {
    if (lane.name) {
        return lane.name;
    }

    switch (lane.source) {
        case "mic":
            return "Microphone";
        case "system":
            return "System sound";
        case "movie":
            return lane.track === undefined ? "Movie track" : `Movie track ${lane.track + 1}`;
        case "music":
            return "Music";
        case "voiceover":
            return "Voiceover";
    }
}

function layerKindOf(file: string): MediaLayer["kind"] {
    const kind = Bun.file(file).type.split("/")[0];
    if (kind === "image" || kind === "video") {
        return kind;
    }

    throw new Error('addLayer cannot infer the file type. Set options.kind to "image" or "video".');
}

export class Movie {
    /** `ctx`: the worker's scratch folder and `show`, for still(); absent outside a REPL. */
    constructor(
        readonly recording: string,
        private readonly ctx?: ToolsetContext
    ) {}

    /** Printed as what it names: the whole object showed the worker's context, its scratch path and private methods (NR11). */
    [Symbol.for("nodejs.util.inspect.custom")](): string {
        return `Movie ${SafeJSON.stringify(this.recording)} (info() reads its edit; help() lists its methods)`;
    }

    async info() {
        const opened = await openProject(this.recording);
        const folder = recordingFolderOf(opened);
        const manifest = folder ? readRecordingManifest(folder) : undefined;
        const described = describeProject(opened.project, opened.path);
        const fonts = missingFontWarnings(Object.values(opened.project.looks ?? {}));
        const said = "warnings" in described && Array.isArray(described.warnings) ? described.warnings : [];
        const warnings = [...said, ...fonts];
        return {
            summary: summarize(opened.project, manifest?.title),
            ...described,
            ...(warnings.length ? { warnings } : {}),
            title: manifest?.title ?? null,
            folder: folder ?? null,
        };
    }

    async check() {
        const opened = await openProject(this.recording);
        const issues = checkProject(opened.project, facts(opened));
        issues.push(...recordingAudioIssues(opened.project.source.video));
        log.debug({ recording: this.recording, issues: issues.length }, "edit checked");
        // ok: nothing that breaks the export; clean: nothing to look at either (a "note" is the export handling it).
        // R6 9: the groups (one per kind, with a count) and their lines come first; issues stays the full list.
        const { counts, lines } = issueSummary(issues);
        return {
            ok: counts.fix === 0,
            clean: counts.fix + counts.check === 0,
            counts,
            summary: lines,
            groups: groupIssues(issues),
            issues,
        };
    }

    async fix() {
        const opened = await openProject(this.recording);
        const before = checkProject(opened.project, facts(opened));
        const { ops } = fixOps(opened.project, facts(opened));

        if (ops.length === 0) {
            return {
                ...briefOf(opened.project, opened.path),
                fixed: [],
                unchanged: [],
                warnings: ["check() found nothing that fix() can fix"],
            };
        }

        log.debug({ recording: this.recording, ops: ops.length }, "fixing what check found");
        const edited = await this.change(ops);
        const after = await openProject(this.recording);
        const outcome = fixOutcome(before, checkProject(after.project, facts(after)));
        const warnings = [
            ...(edited.warnings ?? []),
            ...(outcome.unchanged.length > 0
                ? [`no change: fix() ran the action of ${outcome.unchanged.join("; ")}, and check() still finds it`]
                : []),
        ];
        return { ...edited, ...outcome, ...(warnings.length > 0 ? { warnings } : {}) };
    }

    /** One edit's answer (briefOf), with what the edit removed, measured or warns about. */
    private async change(ops: EditOp[]) {
        const before = await openProject(this.recording);
        const edited = await editProject(this.recording, ops);
        // layerAdd appends its layer. Take the id from this committed edit, before another writer can add one.
        const addedLayer =
            ops.length === 1 && ops[0].op === "layerAdd" ? edited.project.layers?.media.at(-1) : undefined;
        const seconds = (us: number) => Math.round(us / 1000) / 1000;
        return {
            ...briefOf(edited.project, edited.path),
            ...(addedLayer ? { layerId: addedLayer.id } : {}),
            // R5 6: the summary is the edit AFTER this call; changed says what this call did.
            changed: changedParts(before.project, edited.project),
            ...(edited.removedIdleUs
                ? { removed: edited.removedIdleUs.map(([from, to]) => [seconds(from), seconds(to)]) }
                : {}),
            ...(edited.loudness ? { loudness: edited.loudness } : {}),
            ...(edited.warnings ? { warnings: edited.warnings } : {}),
        };
    }

    async split(at: z.infer<typeof timeSchema>) {
        return this.change([{ op: "split", at }]);
    }

    async cut(from: z.infer<typeof timeSchema>, to: z.infer<typeof timeSchema>) {
        return this.change([{ op: "cut", from, to }]);
    }

    async keep(from: z.infer<typeof timeSchema>, to: z.infer<typeof timeSchema>) {
        return this.change([{ op: "keep", from, to }]);
    }

    async speed(from: z.infer<typeof timeSchema>, to: z.infer<typeof timeSchema>, factor: number) {
        return this.change([{ op: "speed", from, to, factor }]);
    }

    async zoom(options: z.infer<typeof zoomSchema>) {
        return this.change([{ op: "zoom", ...options }]);
    }

    async unzoom(id: string) {
        return this.change([{ op: "unzoom", id }]);
    }

    async redact(options: Omit<Extract<EditOp, { op: "redact" }>, "op">) {
        return this.change([{ op: "redact", ...options }]);
    }

    async unredact(id: string) {
        return this.change([{ op: "unredact", id }]);
    }

    async text(options: Omit<Extract<EditOp, { op: "text" }>, "op">) {
        return this.change([{ op: "text", ...options }]);
    }

    async retime(options: {
        id: string;
        at?: z.infer<typeof timeSchema>;
        from?: z.infer<typeof timeSchema>;
        to?: z.infer<typeof timeSchema>;
        by?: number;
    }) {
        return this.change([{ op: "retime", ...options }]);
    }

    async key(options: Omit<Extract<EditOp, { op: "key" }>, "op">) {
        return this.change([{ op: "key", ...options }]);
    }

    async unkey(id: string, at?: z.infer<typeof timeSchema>) {
        return this.change([{ op: "unkey", id, ...(at === undefined ? {} : { at }) }]);
    }

    async moveKey(id: string, at: z.infer<typeof timeSchema>, to: z.infer<typeof timeSchema>) {
        return this.change([{ op: "moveKey", id, at, to }]);
    }
    async look(id: string, look: Extract<EditOp, { op: "look" }>["look"]) {
        return this.change([{ op: "look", id, look }]);
    }

    async untext(id: string) {
        return this.change([{ op: "untext", id }]);
    }

    async marker(at: TimeValue, label?: string) {
        return this.change([{ op: "marker", at, ...(label ? { label } : {}) }]);
    }

    async unmarker(id: string) {
        return this.change([{ op: "unmarker", id }]);
    }

    // R4 voiceover clips
    async voiceover(options: Omit<Extract<EditOp, { op: "voiceover" }>, "op">) {
        return this.change([{ op: "voiceover", ...options }]);
    }

    async unvoiceover(id: string) {
        return this.change([{ op: "unvoiceover", id }]);
    }

    /** Speaks the text into a file beside the recording (never aloud) and adds it as a voiceover. */
    async say(options: {
        at: TimeValue;
        card?: VoiceoverCard;
        text: string;
        provider?: "xai" | "openai" | "macos";
        voice?: string;
        rate?: number;
        volume?: number;
        label?: string;
    }) {
        const { project } = await openProject(this.recording);
        const provider = options.provider ?? "xai";
        const folder = join(dirname(project.source.video), "voiceovers");
        mkdirSync(folder, { recursive: true });
        const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
        const file = join(
            folder,
            `say-${stamp}-${Math.random().toString(36).slice(2, 6)}.${provider === "macos" ? "aiff" : "mp3"}`
        );
        const args = ["say", "--output", file, "--provider", provider];

        if (provider !== "macos") {
            args.push("--format", "mp3", "--no-fallback");
        }

        if (options.voice) {
            args.push("--voice", options.voice);
        }

        if (options.rate !== undefined) {
            args.push("--rate", String(options.rate));
        }

        args.push(options.text);
        log.info({ provider, file, chars: options.text.length }, `movie.say: ${toolCommand("say", "--output")}`);
        const result = await execTool(args, { timeout: 120_000 });

        if (!result.success || !existsSync(file) || statSync(file).size === 0) {
            throw new Error(
                `${toolCommand("say", "--provider", provider)} wrote no sound (exit ${result.exitCode}): ${(result.stderr || result.stdout).slice(-400)}`
            );
        }

        const label = options.label ?? options.text.slice(0, 60);
        const before = new Set((project.audio.voiceovers ?? []).map((clip) => clip.id));
        const answer = await this.change([
            {
                op: "voiceover",
                at: options.at,
                ...(options.card === undefined ? {} : { card: options.card }),
                file,
                label,
                ...(options.volume === undefined ? {} : { volume: options.volume }),
            },
        ]);
        const after = await openProject(this.recording);
        const added = (after.project.audio.voiceovers ?? []).find((clip) => !before.has(clip.id) && clip.file === file);
        return {
            ...answer,
            voiceover: { id: added?.id ?? null, file, seconds: added ? added.durationUs / 1_000_000 : null },
        };
    }

    // R4 6 animated captions
    async captionsStyle(options: Omit<Extract<EditOp, { op: "captionsStyle" }>, "op"> = {}) {
        return this.change([{ op: "captionsStyle", ...options }]);
    }

    // R4 10 progress bar and chapter strip
    async progress(options: Omit<Extract<EditOp, { op: "progress" }>, "op"> = {}) {
        return this.change([{ op: "progress", ...options }]);
    }

    // R4 9 intro and end cards
    async introCard(options: Omit<Extract<EditOp, { op: "introCard" }>, "op">) {
        return this.change([{ op: "introCard", ...options }]);
    }

    async endCard(options: Omit<Extract<EditOp, { op: "endCard" }>, "op">) {
        return this.change([{ op: "endCard", ...options }]);
    }

    // R4 8 music ducking
    async ducking(options: Omit<Extract<EditOp, { op: "ducking" }>, "op"> = {}) {
        return this.change([{ op: "ducking", ...options }]);
    }

    /** Fixes the line spoken at `at` (any time inside it, so a time from find() or a still works). */
    async fixLine(at: number | string, text: string) {
        return this.fixLines([{ at, text }]);
    }

    async fixLines(fixes: Array<{ at: number | string; text: string }>) {
        const opened = await openProject(this.recording);
        const cache = transcriptCachePath(opened.project.source.video);

        if (!existsSync(cache)) {
            throw new Error("this movie has no transcript yet; call transcript() first, then fix its lines");
        }

        const raw = z
            .object({ segments: z.array(z.object({ text: z.string(), start: z.number(), end: z.number() })) })
            .parse(SafeJSON.parse(readFileSync(cache, "utf8"), { strict: true }));
        const ops = fixes.map(({ at, text }): EditOp => {
            const seconds = timeToUs(at) / 1_000_000;
            const line = lineSpokenAt(raw.segments, seconds);

            if (!line) {
                const near = raw.segments
                    .map((segment) => segment.start)
                    .sort((a, b) => Math.abs(a - seconds) - Math.abs(b - seconds))
                    .slice(0, 3);
                throw new Error(
                    `no line is spoken at ${seconds} s, nothing was saved; the nearest lines start at ${near.join(", ")} s`
                );
            }

            return { op: "fixLine", from: line.start, text };
        });
        return this.change(ops);
    }

    async replaceWords(options: { find: string; replace: string; matchCase?: boolean; wholeWord?: boolean }) {
        const opened = await openProject(this.recording);
        const cache = transcriptCachePath(opened.project.source.video);

        if (!existsSync(cache)) {
            throw new Error("this movie has no transcript yet; call transcript() first, then replace words in it");
        }

        const raw = z
            .object({ segments: z.array(z.object({ text: z.string(), start: z.number(), end: z.number() })) })
            .parse(SafeJSON.parse(readFileSync(cache, "utf8"), { strict: true }));
        const lines = replaceWordsInLines(raw.segments, opened.project.transcript?.fixes ?? {}, options);

        if (!lines.length) {
            throw new RangeError(
                `"${options.find}" is in no line${options.wholeWord === false ? "" : " as a whole word"}; nothing was saved (find(text) searches the transcript)`
            );
        }

        const result = await this.change(lines.map(({ from, text }): EditOp => ({ op: "fixLine", from, text })));
        return { ...result, replaced: lines.map(({ from, was, text }) => ({ from, was, now: text })) };
    }

    async unfixLine(from: number | string) {
        return this.change([{ op: "unfixLine", from }]);
    }

    async autoZoom(options: { scale?: number } = {}) {
        return this.change([{ op: "autoZoom", ...options }]);
    }

    async annotateClicks(options: Omit<Extract<EditOp, { op: "annotateClicks" }>, "op"> = {}) {
        const result = await this.change([{ op: "annotateClicks", ...options }]);
        // Say why nothing was added, not only that nothing changed.
        const warnings = (result.warnings ?? []).map((warning) =>
            warning === "nothing changed, so nothing was saved"
                ? "every click in the range has its mark already, so nothing was saved"
                : warning
        );
        return warnings.length ? { ...result, warnings } : result;
    }

    async volume(volume: number) {
        return this.change([{ op: "volume", volume }]);
    }

    async mute(track: number, muted = true) {
        if (muted) {
            await this.requireSound("mute");
        }

        return this.change([{ op: "mute", track, muted }]);
    }

    /** Throws `silentMovieReason` for a movie whose video has no audio track; a probe that fails refuses nothing. */
    private async requireSound(action: string): Promise<void> {
        const opened = await openProject(this.recording);
        const facts = await readMediaFacts({ input: opened.project.source.video }).catch((error: unknown) => {
            log.debug({ error, recording: this.recording }, "no media facts to check the movie's sound against");
            return undefined;
        });
        const reason = silentMovieReason(facts, action);

        if (reason) {
            throw new Error(reason);
        }
    }

    async unmute(track: number) {
        return this.change([{ op: "mute", track, muted: false }]);
    }

    async audioLanes() {
        const { project, audioFacts } = await openProject(this.recording, { prepareAudio: true });
        const lanes =
            project.audio.lanes ??
            audioLanesOf(project, audioFacts ?? (await audioFactsOf(project.source.video, { prepare: true })));
        return lanes.map((lane) => ({ ...lane, name: soundLaneName(lane) }));
    }

    async audioLane(id: string, changes: Omit<Extract<EditOp, { op: "audioLane" }>, "op" | "id">) {
        return this.apply([{ ...changes, op: "audioLane", id }]);
    }

    async audioMute(id: string, from: z.infer<typeof timeSchema>, to: z.infer<typeof timeSchema>) {
        return this.apply([{ op: "audioMute", id, from, to }]);
    }

    async audioUnmute(id: string, from?: z.infer<typeof timeSchema>, to?: z.infer<typeof timeSchema>, part?: string) {
        return this.apply([
            {
                op: "audioUnmute",
                id,
                ...(from === undefined ? {} : { from }),
                ...(to === undefined ? {} : { to }),
                ...(part === undefined ? {} : { part }),
            },
        ]);
    }

    async layers() {
        const { project } = await openProject(this.recording);
        return layerOrderOf(project);
    }

    async addLayer(file: string, options: LayerAddOptions = {}): Promise<string> {
        const kind = options.kind ?? layerKindOf(file);
        const result = await this.apply([{ ...options, op: "layerAdd", file, kind }]);
        if (!result.layerId) {
            throw new Error("layerAdd returned an edit without the new layer");
        }

        return result.layerId;
    }

    async layer(id: string, changes: Omit<Extract<EditOp, { op: "layer" }>, "op" | "id">) {
        return this.apply([{ ...changes, op: "layer", id }]);
    }

    async moveLayer(id: string, to: Extract<EditOp, { op: "layerMove" }>["to"]) {
        return this.apply([{ op: "layerMove", id, to }]);
    }

    async moveClip(clip: string, to: number) {
        return this.change([{ op: "moveClip", clip, to }]);
    }

    async splitText(id: string, at: z.infer<typeof timeSchema>, resume: z.infer<typeof timeSchema>, into?: string) {
        return this.change([{ op: "splitText", id, at, resume, ...(into === undefined ? {} : { into }) }]);
    }

    async removeLayer(id: string) {
        return this.apply([{ op: "layerRemove", id }]);
    }

    async apply(ops: EditOp[]) {
        return this.change(ops);
    }

    async reset() {
        return this.change([{ op: "reset" }]);
    }

    async clicks(options: Omit<Extract<EditOp, { op: "clicks" }>, "op"> = {}) {
        return this.change([{ op: "clicks", ...options }]);
    }

    async keys(options: Omit<Extract<EditOp, { op: "keys" }>, "op"> = {}) {
        return this.change([{ op: "keys", ...options }]);
    }

    async captions(options: Omit<Extract<EditOp, { op: "captions" }>, "op"> = {}) {
        return this.change([{ op: "captions", ...options }]);
    }

    async cursor(options: Omit<Extract<EditOp, { op: "cursor" }>, "op"> = {}) {
        return this.change([{ op: "cursor", ...options }]);
    }

    async motion(options: Omit<Extract<EditOp, { op: "motion" }>, "op"> = {}) {
        return this.change([{ op: "motion", ...options }]);
    }

    async camera(options: Omit<Extract<EditOp, { op: "camera" }>, "op"> = {}) {
        return this.change([{ op: "camera", ...options }]);
    }

    async cameraHide(from: z.infer<typeof timeSchema>, to: z.infer<typeof timeSchema>, lane?: string) {
        return this.change([{ op: "cameraHide", from, to, ...(lane === undefined ? {} : { lane }) }]);
    }

    async cameraShow(from?: z.infer<typeof timeSchema>, to?: z.infer<typeof timeSchema>, id?: string) {
        return this.change([
            {
                op: "cameraShow",
                ...(from === undefined ? {} : { from }),
                ...(to === undefined ? {} : { to }),
                ...(id === undefined ? {} : { id }),
            },
        ]);
    }

    async frame(options: Omit<Extract<EditOp, { op: "frame" }>, "op"> = {}) {
        return this.change([{ op: "frame", ...options }]);
    }

    /**
     * The usual clean-up in one call, each step on its own so one that cannot run (no clicks, no audio) is reported
     * and the rest still run; one undo() puts the whole polish back.
     */
    async polish(options: { removeIdle?: boolean; autoZoom?: boolean; normalize?: boolean; frame?: boolean } = {}) {
        const before = await openProject(this.recording);
        const depth = undoDepth(before.path);
        const plan: Array<[string, EditOp[]]> = [];

        if (options.removeIdle !== false) {
            plan.push(["removeIdle", [{ op: "removeIdle", minSeconds: 2, keepSeconds: 0.3 }]]);
        }

        if (options.autoZoom !== false) {
            plan.push(["autoZoom", [{ op: "autoZoom" }]]);
        }

        if (options.normalize !== false) {
            plan.push(["normalize", [{ op: "normalize", targetLufs: -16 }]]);
        }

        if (options.frame !== false && !before.project.frame) {
            plan.push(["frame", [{ op: "frame" }]]);
        }

        const steps: Array<{ step: string; done: boolean; note: string }> = [];

        for (const [step, ops] of plan) {
            try {
                const edited = await editProject(this.recording, ops);
                const seconds = (us: number) => Math.round(us / 1000) / 1000;
                const note =
                    step === "removeIdle"
                        ? `${edited.removedIdleUs?.length ?? 0} still part(s) cut, ${seconds(outputDurationUs(edited.project))} s left`
                        : step === "autoZoom"
                          ? `${edited.project.zooms.filter((zoom) => zoom.origin === "auto").length} zoom(s) on the clicks`
                          : step === "normalize"
                            ? `volume ${Math.round(edited.project.audio.volume * 100)} % (measured ${edited.loudness?.measuredLufs} LUFS)`
                            : "gradient frame with padding and a shadow";
                steps.push({ step, done: true, note });
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                log.debug({ error, step }, "polish step skipped");
                steps.push({ step, done: false, note: message.replace(/^\w+ refused, nothing was saved: /, "") });
            }
        }

        // Its steps undo as one.
        await withEditSession(before.path, (session) => session.collapseUndo(depth));
        const opened = await openProject(this.recording);
        return { ...describeProject(opened.project, opened.path), steps };
    }

    async removeIdle(options: { minSeconds?: number; keepSeconds?: number; speed?: number } = {}) {
        return this.change([
            {
                op: "removeIdle",
                minSeconds: options.minSeconds ?? 2,
                keepSeconds: options.keepSeconds ?? 0.3,
                ...(options.speed ? { speed: options.speed } : {}),
            },
        ]);
    }

    async cutWords(options: Omit<Extract<EditOp, { op: "cutWords" }>, "op"> & { dryRun?: boolean }) {
        const { dryRun, ...rest } = options;
        const op = { op: "cutWords" as const, ...rest };
        return dryRun ? cutsOut(await previewTranscriptCuts(this.recording, op)) : this.change([op]);
    }

    async lineWords(options: { at?: TimeValue } = {}) {
        return transcriptWords(this.recording, options);
    }

    async cutFillers(
        options: { language?: string; level?: FillerLevel; words?: string[]; padMs?: number; dryRun?: boolean } = {}
    ) {
        const { dryRun, ...rest } = options;
        const op = { op: "cutFillers" as const, ...rest };
        return dryRun ? cutsOut(await previewTranscriptCuts(this.recording, op)) : this.change([op]);
    }

    async denoise(options: Omit<Extract<EditOp, { op: "denoise" }>, "op"> = {}) {
        if (options.enabled !== false) {
            await this.requireSound("clean");
        }

        return this.change([{ op: "denoise", ...options }]);
    }

    async normalize(options: { targetLufs?: number } = {}) {
        return this.change([{ op: "normalize", targetLufs: options.targetLufs ?? -16 }]);
    }

    async undo(options: { all?: boolean } = {}) {
        const path = editPathOf(this.recording);
        return withEditSession(path, async (session) => {
            const ops = [...(await session.undo({ by: "agent" })).undone];

            while (options.all && session.undoDepth > 0) {
                ops.push(...(await session.undo({ by: "agent" })).undone);
            }

            return { undone: ops, stepsLeft: session.undoDepth, ...briefOf(session.current.project, path) };
        });
    }

    async shape(options: Omit<Extract<EditOp, { op: "shape" }>, "op">) {
        return this.change([{ op: "shape", ...options }]);
    }

    async arrow(options: {
        from: z.infer<typeof timeSchema>;
        to: z.infer<typeof timeSchema>;
        at: { x: number; y: number };
        tail?: { x: number; y: number };
        color?: string;
        appear?: (typeof SHAPE_APPEARS)[number];
    }) {
        return this.change([
            {
                op: "shape",
                kind: "arrow",
                from: options.from,
                to: options.to,
                // Where an arrow starts when only its head is given: the editor window's arrow tail.
                start: options.tail ?? arrowTail(options.at),
                end: options.at,
                ...(options.color ? { color: options.color } : {}),
                ...(options.appear ? { appear: options.appear } : {}),
            },
        ]);
    }

    async unshape(id: string) {
        return this.change([{ op: "unshape", id }]);
    }

    async range(options: Omit<Extract<EditOp, { op: "range" }>, "op">) {
        return this.change([{ op: "range", ...options }]);
    }

    async addLane(options: Omit<Extract<EditOp, { op: "addLane" }>, "op"> = {}) {
        return this.change([{ op: "addLane", ...options }]);
    }

    async removeLane(id: string) {
        const opened = await openProject(this.recording);
        const reason = laneRemovalReason(opened.project.lanes ?? DEFAULT_LANES, id);

        if (reason) {
            throw new Error(reason);
        }

        return this.change([{ op: "removeLane", id }]);
    }

    async moveLane(id: string, to: number) {
        return this.change([{ op: "moveLane", id, to }]);
    }

    async moveToLane(id: string, lane: string) {
        return this.change([{ op: "moveToLane", id, lane }]);
    }

    async music(options: Omit<Extract<EditOp, { op: "music" }>, "op"> = {}) {
        return this.change([{ op: "music", ...options }]);
    }

    /** A redaction with the spotlight style: the rectangle stays sharp and the rest of the picture dims. */
    async spotlight(options: Omit<Extract<EditOp, { op: "spotlight" }>, "op">) {
        return this.change([{ op: "spotlight", ...options }]);
    }

    async export(
        options: {
            out?: string;
            format?: ExportFormat;
            from?: z.infer<typeof timeSchema>;
            to?: z.infer<typeof timeSchema>;
            subtitles?: SubtitleFormat;
        } & ExportRun = {}
    ) {
        const opened = await openProject(this.recording);

        if (opened.fresh) {
            writeProject(opened.path, opened.project);
        }

        const part =
            options.from === undefined && options.to === undefined
                ? undefined
                : {
                      fromUs: options.from === undefined ? 0 : timeToUs(options.from),
                      toUs: options.to === undefined ? outputDurationUs(opened.project) : timeToUs(options.to),
                  };
        requireRecorderPart("movie.export()");
        // R5 3: progress lines in the run's log (stderr), and the caller's own callback.
        const logged = exportProgressPrinter((line) => log.info({ recording: this.recording }, line));
        const answer = await exportAs(opened.path, {
            out: options.out,
            format: options.format,
            part,
            subtitles: options.subtitles,
            overwrite: options.overwrite,
            size: options.size,
            fps: options.fps,
            onProgress: (fraction) => {
                logged(fraction);
                options.onProgress?.(fraction);
            },
        });

        if (!answer.ok || !answer.path) {
            throw new Error(answer.error ?? "the export failed without a reason");
        }

        // An HEVC export of an HDR movie is HDR itself.
        const info = await probeVideo({ input: answer.path, limits: EDITOR_VIDEO_LIMITS, hdr: "allow" });
        // outputSeconds is the movie as info() names it (without its cards, or the part asked); exportSeconds is the
        // file's own length, intro and end cards included (a part has none).
        const movieUs = outputDurationUs(opened.project);
        const playsUs = part ? Math.max(0, Math.min(part.toUs, movieUs) - Math.max(0, part.fromUs)) : movieUs;
        // What check() would say must be fixed rides along, so an export never hides it.
        const { issues } = await this.check();
        const warnings = [
            ...(answer.warnings ?? []),
            ...issues
                .filter((issue) => issue.severity === "fix")
                .map((issue) => `${issue.message}${issue.fix ? ` (${issue.fix})` : ""}`),
        ];
        return {
            path: answer.path,
            bytes: answer.bytes,
            outputSeconds: Math.round(playsUs / 1000) / 1000,
            exportSeconds: Math.round(info.durationUs / 1000) / 1000,
            width: info.width,
            height: info.height,
            renderSeconds: answer.seconds,
            ...(answer.replaced ? { replaced: true } : {}),
            ...(answer.subtitles ? { subtitles: answer.subtitles } : {}),
            ...(answer.chapters ? { chapters: answer.chapters } : {}),
            ...(warnings.length ? { warnings } : {}),
        };
    }

    async subtitles(options: { format?: SubtitleFormat; out?: string; clock?: Exclude<EditClock, "source"> } = {}) {
        return writeSubtitles({
            value: this.recording,
            format: options.format ?? "srt",
            out: options.out,
            clock: options.clock,
        });
    }

    /** `<movie>.transcript.json` beside the movie: the raw result, so a later edit maps it again for free. */
    async transcript(options: { provider?: string; lang?: string; refresh?: boolean } = {}): Promise<TranscriptLine[]> {
        const opened = await openProject(this.recording);
        const video = opened.project.source.video;
        const cache = transcriptCachePath(video);

        const { audio } = opened.project;
        const selectionPath = `${cache}.lanes.json`;
        const explicit = audio.lanes;
        const lanes =
            explicit && audio.include && audio.volume > 0
                ? recordingLaneInputs({
                      video,
                      lanes: explicit,
                      facts: opened.audioFacts ?? (await recordingLaneFacts(opened.project)),
                  })
                : [];
        const selection = explicit
            ? {
                  durationUs: opened.project.source.durationUs,
                  lanes: lanes.map((lane) => ({ ...lane, source: fileIdentity(lane.path) })),
              }
            : undefined;
        const stamp = (transcript: string) =>
            SafeJSON.stringify({ selection, transcript: createHash("sha256").update(transcript).digest("hex") });

        if (!options.refresh && existsSync(cache)) {
            const transcript = readFileSync(cache, "utf8");
            const previous = existsSync(selectionPath) ? readFileSync(selectionPath, "utf8") : undefined;

            if (previous ? previous === stamp(transcript) : !explicit) {
                return transcriptLines(SafeJSON.parse(transcript, { strict: true }), opened.project);
            }
        }

        if (explicit && !lanes.length) {
            throw new Error(`${video} has no audible recording lanes, so there is nothing to transcribe`);
        }

        if (!explicit && recordedWithoutSound(opened)) {
            throw new Error(`${video} was recorded without sound, so there is nothing to transcribe`);
        }

        // What the export plays, on the movie's clock, before edits to the timeline.
        const tracks = explicit ? [] : transcribedTracks(await audioTrackCount(video), audio);
        // The guard sits on the paid call itself: a method declared read that reaches here is refused (NR1).
        assertReach("paid", "start a transcription", "Call movie.transcript() first; it declares the paid run.");
        const scratch = mkdtempSync(join(tmpdir(), "gt-transcript-"));
        const heard = join(scratch, "heard.mp3");
        const written = join(scratch, "transcript.json");
        try {
            if (explicit) {
                await recordingLanesToMonoMp3({ lanes, durationUs: opened.project.source.durationUs, output: heard });
            } else {
                await convertFileToMonoMp3(video, heard, { tracks, timeoutMs: 10 * 60_000 });
            }
            await transcribeInto({
                input: heard,
                cache: written,
                provider: options.provider,
                lang: options.lang,
                video,
                tracks,
            });
            const transcript = readFileSync(written, "utf8");
            // Pair the stamp with the bytes this request wrote, even if another request replaces the cache.
            atomicWriteFileSync(selectionPath, stamp(transcript));
            atomicWriteFileSync(cache, transcript);
            return transcriptLines(SafeJSON.parse(transcript, { strict: true }), opened.project);
        } finally {
            rmSync(scratch, { recursive: true, force: true });
        }
    }

    /** One frame of the edit as it exports, shown to the model; `at` is OUTPUT seconds (what plays). */
    async poster(options: { at?: z.infer<typeof timeSchema>; out?: string } = {}) {
        const opened = await openProject(this.recording);

        if (opened.fresh) {
            writeProject(opened.path, opened.project);
        }

        const atUs = timeToUs(options.at ?? 0);
        const lengthUs = outputDurationUs(opened.project);

        if (atUs > lengthUs) {
            throw new Error(
                `at (${atUs / 1_000_000} s) is after the end of the edit (${Math.round(lengthUs / 1000) / 1000} s); poster() takes OUTPUT seconds`
            );
        }

        const video = opened.project.source.video;
        const out = options.out ? resolve(options.out) : join(dirname(video), `${defaultExportName(video)}-poster.png`);

        if (existsSync(out)) {
            throw new Error(`${out} exists already; poster() never overwrites a file, so pass another out`);
        }

        requireRecorderPart("movie.poster()");
        const answer = await hostStill({ path: opened.path, atSeconds: atUs / 1_000_000, out, full: true });

        if (!answer.ok || !answer.path) {
            throw new Error(answer.error ?? "the poster failed without a reason");
        }

        await this.ctx?.show({ path: answer.path });
        return { path: answer.path, width: answer.width, height: answer.height };
    }

    async sheet(
        options: {
            from?: z.infer<typeof timeSchema>;
            to?: z.infer<typeof timeSchema>;
            count?: number;
            every?: number;
            at?: z.infer<typeof timeSchema>[];
            source?: boolean;
            columns?: number;
            out?: string;
            effects?: boolean;
        } = {}
    ) {
        // The REPL's schema keeps these in range; `tools recorder sheet` calls here directly, and --count 100000 ran
        // for minutes on 100000 frames.
        const count = options.count;

        if (count !== undefined && (!Number.isInteger(count) || count < 1 || count > SHEET_MAX_CELLS)) {
            throw new Error(`the count must be a whole number from 1 to ${SHEET_MAX_CELLS} (got ${count})`);
        }

        if (options.at && (options.at.length < 1 || options.at.length > SHEET_MAX_CELLS)) {
            throw new Error(`a sheet takes 1 to ${SHEET_MAX_CELLS} times (got ${options.at.length})`);
        }

        if (options.columns !== undefined && (!Number.isInteger(options.columns) || options.columns < 1)) {
            throw new Error(`columns must be a whole number from 1 (got ${options.columns})`);
        }

        const opened = await this.openForPicture();
        const base = options.source ? "source" : "output";
        const lengthUs = base === "source" ? opened.project.source.durationUs : outputDurationUs(opened.project);
        const fromUs = options.from === undefined ? 0 : timeToUs(options.from);
        const toUs = options.to === undefined ? lengthUs : timeToUs(options.to);
        const times = options.at
            ? options.at.map((time) => timeToUs(time))
            : options.every !== undefined
              ? everyTimes({ fromUs, toUs, everyUs: Math.round(options.every * 1_000_000) })
              : spreadTimes({ fromUs, toUs, count: count ?? 6 });
        const late = times.find((us) => us > lengthUs);

        if (late !== undefined) {
            throw new Error(
                `${late / 1_000_000} s is after the end of the ${base === "source" ? "recording" : "edit"} (${Math.round(lengthUs / 1000) / 1000} s); sheet() takes ${base.toUpperCase()} seconds${base === "output" ? " (source: true takes the recording's own seconds)" : ""}`
            );
        }

        requireRecorderPart("movie.sheet()");
        const out = options.out ?? join(this.ctx?.scratchDir ?? tmpdir(), `sheet-${Date.now()}.png`);
        // R6 10: source time through the edit's effects, cut moments marked.
        const effects = base === "source" && options.effects === true;
        const cut = effects ? times.map((us) => outputTimeOf(opened.project, us) === undefined) : undefined;
        const answer = await hostSheet({
            path:
                base === "source"
                    ? effects
                        ? this.effectsSourceEdit(opened.project)
                        : this.sourceEdit(opened.project)
                    : opened.path,
            times: times.map((us) => us / 1_000_000),
            out,
            ...(options.columns ? { columns: options.columns } : {}),
            ...(cut?.some(Boolean) ? { cut } : {}),
        });

        if (!answer.ok || !answer.path) {
            throw new Error(answer.error ?? "the sheet failed without a reason");
        }

        await this.ctx?.show({ path: answer.path });
        return {
            path: answer.path,
            width: answer.width,
            height: answer.height,
            ...(answer.columns ? { columns: answer.columns } : {}),
            labels: base,
            ...(effects ? { effects: true as const } : {}),
            cells: times.map((us, index) => ({
                ...cellTimes(opened.project, us, base),
                ...(cut?.[index] ? { cut: true } : {}),
            })),
        };
    }

    async itemsAt(at: z.infer<typeof timeSchema>) {
        const opened = await openProject(this.recording);
        const project = opened.project;
        const askedUs = timeToUs(at);
        const outUs = Math.min(Math.max(0, askedUs), outputDurationUs(project));
        const sourceUs = sourceTimeOf(project, outUs);
        const live = (item: { startUs: number; endUs: number }) => item.startUs <= sourceUs && sourceUs < item.endUs;
        // A hidden part is on screen while the export draws it, which redactionJoins can run on to a cut or the next part.
        const drawn = new Map(snappedRedactionSpans(project).map((part) => [part.id, part] as const));
        const spans = new Map(
            [
                ...(project.redactions ?? []).filter((part) => live(drawn.get(part.id) ?? part)),
                ...[...(project.texts ?? []), ...(project.shapes ?? []), ...(project.lens?.items ?? [])].filter(live),
            ].map((item) => [item.id, item] as const)
        );
        const described = describeProject(project, opened.path);
        const playsAt = (us: number) => {
            const out = outputTimeOf(project, us);
            return out === undefined ? null : Math.round(out / 1000) / 1000;
        };
        const seconds = (us: number) => Math.round(us / 1000) / 1000;
        const withPlays = <T extends object>(item: T, span: { startUs: number; endUs: number }) => ({
            ...item,
            plays: { from: playsAt(span.startUs), to: playsAt(span.endUs) },
        });
        // Each item as info() lists it (source seconds), plus `plays`: its OUTPUT start and end, null where cut.
        const onScreen = <T extends { id: string }>(list: T[] | undefined) =>
            (list ?? []).flatMap((item) => {
                const span = spans.get(item.id);
                return span ? [withPlays(item, span)] : [];
            });
        const redactions = onScreen(described.redactions).map((part) => {
            const own = spans.get(part.id);
            const shown = drawn.get(part.id);
            return own && shown && (shown.startUs !== own.startUs || shown.endUs !== own.endUs)
                ? { ...part, drawn: { from: seconds(shown.startUs), to: seconds(shown.endUs) } }
                : part;
        });
        // The picture's and the canvas's view each show one zoom, or glide between two linked zooms.
        const listedZoom = (zoom: EditZoom) => withPlays(described.zooms[project.zooms.indexOf(zoom)], zoom);
        const view = (target: NonNullable<EditZoom["target"]>) => {
            const shown = zoomShownAt(project, sourceUs, target);

            if (!shown) {
                return null;
            }

            return "glide" in shown
                ? { glide: { from: listedZoom(shown.glide.from), to: listedZoom(shown.glide.to) } }
                : listedZoom(shown.zoom);
        };
        const cache = transcriptCachePath(project.source.video);
        const transcript = existsSync(cache) ? SafeJSON.parse(readFileSync(cache, "utf8"), { strict: true }) : null;
        return {
            output: seconds(outUs),
            source: seconds(sourceUs),
            zoom: view("picture"),
            canvasZoom: view("canvas"),
            redactions,
            texts: onScreen(described.texts),
            shapes: onScreen(described.shapes),
            lenses: onScreen(described.lenses),
            caption: captionAt(project, transcript, sourceUs),
            spoken: spokenLineAt(project, transcript, sourceUs),
            ...(outUs === askedUs
                ? {}
                : {
                      warnings: [`${seconds(askedUs)} s is past the end; this is the last moment, ${seconds(outUs)} s`],
                  }),
        };
    }

    async denoisePreview(at: z.infer<typeof timeSchema> = 0, seconds?: number) {
        return previewDenoise(this.recording, { atSec: timeToUs(at) / 1_000_000, seconds });
    }

    async still(at: z.infer<typeof timeSchema> = 0, keep?: string, full?: boolean, source?: boolean) {
        const opened = await this.openForPicture();
        const base = source ? "source" : "output";
        const atUs = timeToUs(at);
        const lengthUs = base === "source" ? opened.project.source.durationUs : outputDurationUs(opened.project);

        if (atUs > lengthUs) {
            throw new Error(
                `at (${atUs / 1_000_000} s) is after the end of the ${base === "source" ? "recording" : "edit"} (${Math.round(lengthUs / 1000) / 1000} s); still() takes ${base.toUpperCase()} seconds, 0 to its length`
            );
        }

        requireRecorderPart("movie.still()");
        const out = keep ? resolve(keep) : join(this.ctx?.scratchDir ?? tmpdir(), `still-${Date.now()}.png`);
        const answer = await hostStill({
            path: base === "source" ? this.sourceEdit(opened.project) : opened.path,
            atSeconds: atUs / 1_000_000,
            out,
            ...(full ? { full: true } : {}),
        });

        if (!answer.ok || !answer.path) {
            throw new Error(answer.error ?? "the still failed without a reason");
        }

        await this.ctx?.show({ path: answer.path });
        return {
            path: answer.path,
            width: answer.width,
            height: answer.height,
            ...cellTimes(opened.project, atUs, base),
        };
    }

    /** The edit, saved first when it has no file yet: the renderer reads the file. */
    private async openForPicture() {
        const opened = await openProject(this.recording);

        if (opened.fresh) {
            writeProject(opened.path, opened.project);
        }

        return opened;
    }

    /**
     * The recording as it was recorded (one clip, no effects) as an edit file in the scratch folder: a source-time
     * still or sheet renders it, so its frames come from the editor's own decoder at the recording's own seconds, the
     * time base every op takes. Never the recording's edit: that stays as it is.
     */
    // R6 10 effects sheet
    /** The edit with every effect and one whole clip at speed 1, so its output seconds are the source's. */
    private effectsSourceEdit(project: EditProject): string {
        const path = join(this.ctx?.scratchDir ?? tmpdir(), `effects-${basename(project.source.video)}.edit.json`);
        writeProject(path, effectsOnSourceTime(project));
        return path;
    }

    private sourceEdit(project: EditProject): string {
        const path = join(this.ctx?.scratchDir ?? tmpdir(), `source-${basename(project.source.video)}.edit.json`);
        writeProject(path, wholeProject({ ...project.source, cursor: undefined }));
        return path;
    }

    /** Reads the cached transcript only: a search must never start the paid transcription transcript() runs. */
    async find(text: string): Promise<TranscriptLine[]> {
        const opened = await openProject(this.recording);
        const cache = transcriptCachePath(opened.project.source.video);

        if (!existsSync(cache)) {
            throw new Error(
                "this movie has no transcript yet; call movie.transcript() first (a paid transcription), then find()"
            );
        }

        return findInTranscript(
            transcriptLines(SafeJSON.parse(readFileSync(cache, "utf8"), { strict: true }), opened.project),
            text
        );
    }

    async displays() {
        return readDisplayTimeline(await this.framesFolder("read")) ?? null;
    }

    async switchDisplay(input: { from: z.infer<typeof timeSchema>; to: z.infer<typeof timeSchema>; display: number }) {
        return applyDisplayOps(await this.framesFolder("switch between"), [{ op: "switchDisplay", ...input }]);
    }

    async hideDisplay(display: number, from?: z.infer<typeof timeSchema>, to?: z.infer<typeof timeSchema>) {
        return applyDisplayOps(await this.framesFolder("hide"), [{ op: "hideDisplay", display, from, to }]);
    }

    async moveDisplaySwitch(at: z.infer<typeof timeSchema>, to: z.infer<typeof timeSchema>) {
        return applyDisplayOps(await this.framesFolder("move a switch of"), [{ op: "moveDisplaySwitch", at, to }]);
    }

    async undoDisplaySwitch() {
        return stepDisplaySwitch(await this.framesFolder("undo a display switch"), "undo");
    }

    async redoDisplaySwitch() {
        return stepDisplaySwitch(await this.framesFolder("redo a display switch"), "redo");
    }

    /** The frames folder of this recording; a plain movie has no displays to switch. */
    private framesFolder(doing: string): Promise<string> {
        return displayFramesFolder(this.recording, doing);
    }

    async findOnScreen(input: { text: string; limit?: number }): Promise<ScreenHitWithOps[]> {
        const opened = await openProject(this.recording);
        const hits = await findOnScreenOf(
            recordingFolderOf(opened),
            async () => opened.project,
            input.text,
            input.limit !== undefined ? { limit: input.limit } : {}
        );
        return screenHitsWithOps(hits, opened.project.source.durationUs / 1_000_000);
    }

    async shortcuts() {
        return shortcutsOf((await openProject(this.recording)).project);
    }

    /** The moments marked while it recorded (`recording.mark()`, `tools recorder mark`), with where each plays. */
    async markers() {
        return markersOf(await openProject(this.recording));
    }

    /** The recorded clicks in groups, as autoZoom groups them, with where each group plays. */
    async clickGroups(options: { gapSeconds?: number } = {}) {
        return clickGroupsOf((await openProject(this.recording)).project, options);
    }

    async titleMarkers(
        options: {
            seconds?: number;
            numbered?: boolean;
            y?: number;
            animate?: { kind: (typeof TEXT_ANIMATIONS)[number]; ms?: number };
        } = {}
    ) {
        const opened = await openProject(this.recording);
        const marks = markersOf(opened).filter((mark) => mark.plays !== null);

        if (!marks.length) {
            throw new RangeError(
                "the recording has no marker in the kept movie; mark moments while recording (recording.mark(), " +
                    toolCommand("recorder mark") +
                    "), or add texts with text()"
            );
        }

        const ops = markerTitleOps(opened.project, marks, options);

        if (!ops.length) {
            throw new RangeError(`every marker has its title already (${marks.length}); nothing was saved`);
        }

        return this.change(ops);
    }

    /** The recording's folder, for the quick actions; a plain movie has none. */
    private async folder(what: string): Promise<string> {
        const opened = await openProject(this.recording);
        const folder = recordingFolderOf(opened);

        if (!folder) {
            throw new Error(`${opened.project.source.video} is a plain movie, not a recording folder, so ${what}`);
        }

        return folder;
    }

    async comments() {
        return commentsOf(this.recording);
    }

    async comment(options: {
        at: z.infer<typeof timeSchema>;
        to?: z.infer<typeof timeSchema>;
        text: string;
        author?: string;
        link?: string;
        annotation?: number;
        clock?: EditClock;
        source?: boolean;
    }) {
        return commentOn(this.recording, options);
    }

    async resolveComment(id: string, resolved = true) {
        return resolveComment(this.recording, id, resolved);
    }

    async uncomment(id: string) {
        return uncomment(this.recording, id);
    }

    async importComments(options: { board: string; card?: number; dryRun?: boolean }) {
        return importBoardComments(this.recording, options);
    }

    async copy(options: { gif?: boolean } = {}) {
        requireRecorderPart("movie.copy()");
        return copyRecording(await this.folder("it has no library copy"), options);
    }

    async reveal(options: { meeting?: boolean } = {}) {
        return revealRecording(await this.folder("Finder shows the movie itself"), options);
    }

    async trash() {
        return trashRecording(await this.folder("move the movie to the Trash in Finder"));
    }

    async rename(title: string) {
        const opened = await openProject(this.recording);
        const folder = recordingFolderOf(opened);

        if (!folder) {
            throw new Error(
                `${opened.project.source.video} is a plain movie, not a recording folder, so it has no title to change`
            );
        }

        const manifest = renameRecording(folder, title);
        return { id: manifest.id, title: manifest.title, folder };
    }

    async chapters(options: { intro?: string; minSeconds?: number; clock?: Exclude<EditClock, "source"> } = {}) {
        return chapterLines(exportChapterPoints(await openProject(this.recording), options));
    }

    async show(options: { focus?: boolean; at?: number; tab?: EditorTab } = {}) {
        const opened = await openProject(this.recording);

        if (opened.fresh) {
            writeProject(opened.path, opened.project);
        }

        requireRecorderPart("movie.show()");
        const shown = await hostOpenEditor(opened.path, {
            focus: options.focus === true,
            atSeconds: options.at,
            tab: options.tab,
        });
        return {
            opened: opened.path,
            window: shown.window,
            ...(options.at === undefined ? {} : { at: options.at }),
            ...(options.tab ? { tab: options.tab } : {}),
        };
    }

    async closeEditor() {
        return hostCloseEditor({ path: (await openProject(this.recording)).path });
    }

    // Round 4 fx-render: transitions at cuts, the magnifier lens, the 3D tilt.
    async transition(options: Omit<Extract<EditOp, { op: "transition" }>, "op"> = {}) {
        return this.change([{ op: "transition", ...options }]);
    }

    async lens(options: Omit<Extract<EditOp, { op: "lens" }>, "op">) {
        return this.change([{ op: "lens", ...options }]);
    }

    async setLens(options: Omit<Extract<EditOp, { op: "setLens" }>, "op">) {
        return this.change([{ op: "setLens", ...options }]);
    }

    async unlens(id: string) {
        return this.change([{ op: "unlens", id }]);
    }

    async tilt(options: Omit<Extract<EditOp, { op: "tilt" }>, "op"> = {}) {
        return this.change([{ op: "tilt", ...options }]);
    }

    async grade(options: Omit<Extract<EditOp, { op: "grade" }>, "op"> = {}) {
        return this.change([{ op: "grade", ...options }]);
    }

    async ungrade(options: Omit<Extract<EditOp, { op: "ungrade" }>, "op"> = {}) {
        return this.change([{ op: "ungrade", ...options }]);
    }

    // fx B (round 4): private data, smooth cursor, typing and waiting speed-ups.

    async privateData(options: { names?: string[]; exclude?: FractionBox[]; excludeFixed?: boolean } = {}) {
        return privateData((await openProject(this.recording)).project, options);
    }

    async findText(
        options: TextQuery & {
            exclude?: FractionBox[];
            excludeFixed?: boolean;
            from?: z.infer<typeof sourceTimeSchema>;
            to?: z.infer<typeof sourceTimeSchema>;
        }
    ) {
        return findText((await openProject(this.recording)).project, options);
    }

    async hideText(options: Omit<Extract<EditOp, { op: "hideText" }>, "op">) {
        return this.hideAnd([{ op: "hideText", ...options }]);
    }

    /** R6 1: a hide's answer says how sure it is: the parts it added, how they follow motion, and where they could not. */
    private async hideAnd(ops: EditOp[]) {
        const before = await openProject(this.recording);
        const edited = await this.change(ops);
        const after = await openProject(this.recording);
        return { ...edited, hiding: hidingOf(before.project, after.project) };
    }

    async verifyHidden(
        options: {
            text?: string;
            pattern?: string;
            texts?: string[];
            patterns?: string[];
            private?: boolean;
            names?: string[];
            everySeconds?: number;
            aroundSeconds?: number;
            movie?: string;
            keepExport?: boolean;
            onProgress?: (line: string) => void;
            // R8 5 range
            from?: z.infer<typeof sourceTimeSchema>;
            to?: z.infer<typeof sourceTimeSchema>;
            timeBase?: "source" | "output";
        } = {}
    ) {
        // R6 5: progress lines in the run's log (stderr) while it exports and reads, and the caller's own callback.
        return verifyHidden(this.recording, {
            ...options,
            onProgress: (line) => {
                log.info({ recording: this.recording }, line);
                options.onProgress?.(line);
            },
        });
    }

    async hidePrivate(options: Omit<Extract<EditOp, { op: "hidePrivate" }>, "op"> = {}) {
        return this.hideAnd([{ op: "hidePrivate", ...options }]);
    }

    async smoothCursor(options: Omit<Extract<EditOp, { op: "cursorSmooth" }>, "op"> = {}) {
        return this.change([{ op: "cursorSmooth", ...options }]);
    }

    async waits(options: { minSeconds?: number; maxArea?: number } = {}) {
        return waits((await openProject(this.recording)).project, options);
    }

    async speedUpWaits(options: Omit<Extract<EditOp, { op: "speedUpWaits" }>, "op"> = {}) {
        return this.change([{ op: "speedUpWaits", ...options }]);
    }

    async speedBadge(options: Omit<Extract<EditOp, { op: "autoSpeed" }>, "op"> = {}) {
        return this.change([{ op: "autoSpeed", ...options }]);
    }

    // R5 5 redaction edges
    async redactionJoins(options: Omit<Extract<EditOp, { op: "redactionJoins" }>, "op">) {
        return this.change([{ op: "redactionJoins", ...options }]);
    }

    // R6 6 unhide
    async unhide(options: Omit<Extract<EditOp, { op: "unhide" }>, "op">) {
        return this.change([{ op: "unhide", ...options }]);
    }

    /** A copy of the recording and its edit (APFS clones), as a new library recording or in `to`. */
    async duplicate(options: { title?: string; to?: string } = {}) {
        return duplicateRecording(this.recording, options);
    }

    async events(options: { kinds?: MovieEventKind[]; taps?: Tap[] } = {}) {
        const { project } = await openProject(this.recording);
        const events = await eventsOf(project, { taps: options.taps });
        return eventsOut(
            project,
            options.kinds ? events.filter((event) => options.kinds?.includes(event.kind)) : events
        );
    }

    async snap(
        options: {
            at?: number;
            event?: MovieEventKind;
            index?: number;
            lead?: number;
            end?: boolean;
            kinds?: MovieEventKind[];
            taps?: Tap[];
        } = {}
    ) {
        const { project } = await openProject(this.recording);
        return snapOf(project, options);
    }
}

export class MovieRecording {
    constructor(
        readonly entry: LiveEntry,
        private readonly ctx?: ToolsetContext
    ) {}

    get id(): string {
        return this.entry.id;
    }

    get folder(): string | undefined {
        return this.entry.folder;
    }

    status() {
        return callRecorder({ id: this.id, method: "status" });
    }

    pause() {
        return callRecorder({ id: this.id, method: "pause", params: pauseCaller() });
    }

    resume() {
        return callRecorder({ id: this.id, method: "resume" });
    }

    mark(label: string) {
        return callRecorder({ id: this.id, method: "marker.add", params: { label } });
    }

    settings() {
        return callRecorder({ id: this.id, method: "settings.get" });
    }

    async setSettings(patch: z.input<typeof recorderSetSchema>) {
        return await callRecorder({ id: this.id, method: "settings.set", params: settingsPatchOf(patch) });
    }

    /** Stops, then waits until the recorder wrote the final manifest, so the movie is complete. */
    async stop(): Promise<Movie> {
        const folder = this.folder;

        if (!folder) {
            throw new Error(`the recording ${this.id} names no folder`);
        }

        if (listLiveRecordings().some((entry) => entry.id === this.id)) {
            await callRecorder({ id: this.id, method: "stop", params: { wait: true } });
        }

        const deadline = Date.now() + FINISH_TIMEOUT_MS;

        while (!readRecordingManifest(folder)?.endedAt) {
            if (Date.now() > deadline) {
                throw new Error(`the recording stopped but ${folder} has no finished manifest after 120 s`);
            }

            await Bun.sleep(POLL_MS);
        }

        return recordingMovie(folder, this.ctx);
    }
}

/** What `movies.record()` reaches outside the process; a test passes a fake recorder and a face state. */
export interface MovieRecorderDeps {
    /** Starts `tools recorder start <args>`: detached, so a REPL reset does not end the recording. */
    start: (args: string[]) => void;
    /** Whether the menu bar recorder, the camera's only writer, runs. */
    recorderFace: () => FlockState;
    /** Refuses a display that is not connected or an area off every display (`ax-tool screens`). */
    checkTarget: (target: RecordingTarget) => Promise<void>;
}

const REAL_DEPS: MovieRecorderDeps = {
    start: (args) => {
        spawnToolDetached(args, { reparent: true });
    },
    recorderFace: recorderFaceState,
    checkTarget: checkTargetOnScreen,
};

/** Starts `tools recorder start` in its own process and waits for its entry. */
async function record({
    options,
    ctx,
    deps = REAL_DEPS,
}: {
    options: RecordOptions;
    ctx?: ToolsetContext;
    deps?: MovieRecorderDeps;
}): Promise<MovieRecording> {
    const flags = startArgsOf(options);
    // The CLI's own checks, here: the child runs detached, so a refusal there would only show as a start that timed out.
    const request = parseStartFlags(readStartArgs(flags));

    if (request.target) {
        await deps.checkTarget(request.target);
    }

    const cameraProblem = request.camera ? cameraRefusal(deps.recorderFace()) : undefined;

    if (cameraProblem) {
        throw new Error(cameraProblem);
    }

    const before = new Set(listLiveRecordings().map((entry) => entry.id));
    const args = ["recorder", "start", ...flags];

    // The recorder passes this gate right before it records; when the wait below ends first, it closes the gate, so a
    // recorder that starts later records nothing instead of running with no one to stop it.
    const gates = toolDataDir("recorder", "start-gates");
    mkdirSync(gates, { recursive: true });
    sweepStartGates(gates, START_GATE_MAX_AGE_MS);
    const gate = startGatePath(gates);
    args.push("--start-gate", gate);
    log.info({ args }, "movie recording requested");
    deps.start(args);
    const outcome = await awaitStart({
        gate,
        find: () =>
            listLiveRecordings().find(
                // Its first frame is in, so what the caller does after `await record()` is in the movie.
                (entry) =>
                    !before.has(entry.id) &&
                    entry.folder?.includes("/video-") &&
                    entry.state === "recording" &&
                    entry.firstFrameAt !== undefined
            ),
        timeoutMs: START_TIMEOUT_MS,
        graceMs: START_GRACE_MS,
        pollMs: POLL_MS,
        stop: (pid) => {
            stopPassedChild({
                gate,
                pid,
                signal: (target) => {
                    log.warn({ pid: target, gate }, "the recorder passed its start but never recorded; stopping it");
                    // pid-verified: stopPassedChild calls this only after inspectPidFile confirmed the gate's writer is this live process
                    process.kill(target, "SIGTERM");
                },
            });
        },
    });

    if (outcome.status === "started") {
        return new MovieRecording(outcome.value, ctx);
    }

    const why = `run ${toolCommand("genesis-tools logs failures")} or ${toolCommand("recorder start")} in a terminal to see why`;

    if (outcome.status === "cancelled") {
        throw new Error(
            `the recording did not start within ${START_TIMEOUT_MS / 1000} s, and it will not start later (its start was cancelled); ${why}`
        );
    }

    throw new Error(
        `the recorder began its start but did not record within ${(START_TIMEOUT_MS + START_GRACE_MS) / 1000} s; ${outcome.pid === null ? "it is no longer running" : `it was stopped (pid ${outcome.pid})`}; ${why}`
    );
}

const markerAnswer = z.object({ atMs: z.number() });

/** The demo driver on a real movie recording: `tools recorder start` in its own process, the edit, the export. */
export function movieDemoDriver(options: RecordOptions, ctx?: ToolsetContext): DemoDriver {
    return {
        async start() {
            const recording = await record({ options, ctx });
            // record() resolved on an entry with its first frame. A demo neither pauses nor switches displays, so the
            // movie time is the wall time since that frame (movieTimeOfMark's own sum for the first segment).
            const firstFrameMs = Date.parse(recording.entry.firstFrameAt ?? "");

            if (Number.isNaN(firstFrameMs)) {
                throw new Error(`the recording ${recording.id} names no first frame`);
            }

            return {
                mark: async (label: string) => markerAnswer.parse(await recording.mark(label)),
                time: async () => ({ atMs: Math.max(0, Date.now() - firstFrameMs) }),
                stop: async () => {
                    await recording.stop();

                    if (!recording.folder) {
                        throw new Error(`the recording ${recording.id} names no folder`);
                    }

                    return recording.folder;
                },
            };
        },
        async durationMs(folder) {
            return (await openProject(folder)).project.source.durationUs / 1000;
        },
        async idleMs(folder, minMs) {
            const { project } = await openProject(folder);
            const ranges = await findIdle({
                video: project.source.video,
                durationUs: project.source.durationUs,
                minUs: minMs * 1000,
                keepUs: 0,
                audio: project.audio,
            });
            return ranges.map(([from, to]): [number, number] => [from / 1000, to / 1000]);
        },
        async edit(folder, ops) {
            await editProject(folder, ops);
        },
        async exportMovie(folder) {
            const answer = await new Movie(folder, ctx).export();
            return { path: answer.path, outputSeconds: answer.outputSeconds, exportSeconds: answer.exportSeconds };
        },
        sleep: (ms) => Bun.sleep(ms),
        now: () => Date.now(),
    };
}

/**
 * The Movie every door outside this module hands out for a recording that can change its edit: its edit methods run
 * in the recorder service when one runs, so the window's open edit keeps its undo history. A bare Movie saves the
 * file beside the service, which then drops that history (EditSession.syncWithDisk).
 */
export function recordingMovie(recording: string, ctx?: ToolsetContext, options: { dir?: string } = {}): Movie {
    return serviceRoutedMovie(new Movie(recording, ctx), movieMethods, options);
}

/** `movies.demo()`: the REPL door of runDemo, with the Movie of the result to keep editing. */
async function recordDemo(options: z.input<typeof demoParamsSchema> & { steps: DemoStep[] }, ctx?: ToolsetContext) {
    const parsed = demoParamsSchema.parse(options);

    if (parsed.export !== false) {
        // Before the recording, not after minutes of steps.
        requireRecorderPart("movies.demo() with its export");
    }

    const recordOptions = { ...parsed.record, ...(parsed.title ? { title: parsed.title } : {}) };
    const result = await runDemo({
        steps: options.steps,
        driver: movieDemoDriver(recordOptions, ctx),
        edit: parsed.edit,
        settleSeconds: parsed.settleSeconds,
        holdSeconds: parsed.holdSeconds,
        export: parsed.export,
    });
    return { movie: recordingMovie(result.folder, ctx), ...result };
}

export class MoviesToolset extends ReplToolset {
    readonly api = moviesApi;

    /** What record() reaches outside the process; a test passes a fake recorder. */
    constructor(private readonly deps: Partial<MovieRecorderDeps> = {}) {
        super();
    }

    async bootstrap(ctx: ToolsetContext): Promise<Record<string, unknown>> {
        return {
            movies: {
                list: (options: { limit?: number } = {}) => listLibrary({ limit: options.limit ?? 20 }).map(withLength),
                // A name that matches nothing answered a Movie, and the first call failed far from the typo (NR11).
                open: (recording: string) => {
                    resolveRecording(recording);
                    return recordingMovie(recording, ctx);
                },
                record: (options: RecordOptions = {}) => record({ options, ctx, deps: { ...REAL_DEPS, ...this.deps } }),
                demo: (options: z.input<typeof demoParamsSchema> & { steps: DemoStep[] }) => recordDemo(options, ctx),
                // The recording the import made, as open() gives it: the next call is an edit.
                import: async (path: string, options: ImportMovieOptions = {}) => {
                    const imported = await importMovie(path, options);

                    if (imported.hdr) {
                        ctx.write(
                            `The movie is HDR (${imported.hdr}), taken as it is: an H.264 export of it is SDR, an HEVC export keeps HDR.`
                        );
                    }

                    return recordingMovie(imported.folder, ctx);
                },
                search: (text: string) => searchLibrary(text),
                fonts: () => listOwnFonts(),
                addFont: (path: string, licence: string, title?: string) => addFont({ path, licence, title }),
                removeFont: (family: string) => ({ removed: removeFont(family) }),
            },
        };
    }
}
