/**
 * Can code see who speaks in the screen pictures that the recorder saves? Wispr Flow's speaking marks of the same
 * meetings are the answer key. Reads only; run it on a copy of the store with GENESIS_TOOLS_HOME, because opening a
 * meeting can refresh its source copy.
 *
 *   GENESIS_TOOLS_HOME=<copy> nice -n 5 bun scripts/benchmarks/meetings/own/frames.ts [<meeting>...] [--skip <id>]
 *
 * The first table is the ceiling, without any picture work. A second of the recording is speech when a mark names a
 * person other than the user. It has a picture when the recorder saved one within one second of its middle, and a
 * named picture when the text of such a picture also holds the name of a marked person (so their tile or their row
 * was on the screen). Meetings that have both marks and pictures count, once per recording of the source.
 *
 * The answer on 2026-12-22 was "no": 21.9 % of 23,688 marked speech seconds had a picture (10.8 % a named one), over
 * 27 meetings. The line for trying to find the frame was 30 %, so no code here looks at the pixels of a picture.
 */
import { existsSync, readdirSync } from "node:fs";
import { parseArgs } from "node:util";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { heldSourceMeetings, MeetingStore } from "@genesiscz/utils/meetings/record";
import type { MeetingEvidence } from "@genesiscz/utils/meetings/sources";
import { removeDiacritics } from "@genesiscz/utils/string";
import { formatTable } from "@genesiscz/utils/table";
import type { SpeakingObservation } from "@genesiscz/utils/transcribe/evidence";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { OpenedMeeting } from "../../../../src/meetings/lib/opened-meeting";
import { recordedSpans } from "../../../../src/meetings/lib/screen";
import { type OcrRow, readScreenRows } from "../../../../src/meetings/lib/screen-boxes";
import { markedEnd, savedPictures } from "../honest-counts";
import { requireScratchHome } from "../scratch-home";

/** "At the same moment": a picture this far from the middle of a speech second still shows it. */
const SAME_MOMENT_SEC = 1;
const MARK_VALID_SEC = 10;
/** Wider meanings of "at the same moment", to show how far the answer is from depending on the one second. */
const WIDER_SEC = [2, 5, 10];

const { values: args, positionals } = parseArgs({
    allowPositionals: true,
    options: { skip: { type: "string", multiple: true, default: [] }, json: { type: "boolean", default: false } },
});

interface Picture {
    atSec: number;
    path: string;
    row: OcrRow;
}

interface Meeting {
    id: string;
    selfName: string;
    marks: SpeakingObservation[];
    evidence: MeetingEvidence;
    pictures: Picture[];
    /** Wall time of transcript second 0. */
    zeroMs: number;
    spans: Array<{ fromSec: number; toSec: number }>;
}

interface Ceiling {
    meeting: string;
    speechSec: number;
    recordedSec: number;
    pictureSec: number;
    namedSec: number;
    callSec: number;
    callPictureSec: number;
    pictures: number;
    /** Speech seconds with a picture within each of `WIDER_SEC`. */
    widerSec: number[];
}

requireScratchHome();
const store = new MeetingStore();

async function load(id: string): Promise<{ meeting: Meeting; source: string } | string> {
    const record = store.read(id);

    if (!record) {
        return "no record";
    }

    const source = heldSourceMeetings(record).find((held) => held.sourceId === "wisprflow")?.sourceMeetingId;

    if (!source) {
        return "no Wispr Flow source";
    }

    const folder = store.folder(id);
    const { rows } = readScreenRows(folder);

    if (rows.length === 0) {
        return "no pictures";
    }

    const opened = OpenedMeeting.of(store, record);
    const parts = await opened.evidenceParts();
    const evidence = parts.find((part) => part.linked.source.id === "wisprflow")?.evidence;

    if (!evidence) {
        return "no evidence from the source";
    }

    if (evidence.speaking.length === 0) {
        return "no speaking marks";
    }

    const timeline = await opened.timeline();
    const selfName = evidence.selfName ?? "";
    const saved = savedPictures(rows, { folder, clock: timeline.lines });

    if (typeof saved === "string") {
        return saved;
    }

    const pictures: Picture[] = saved.map(({ row, path }) => ({
        atSec: timeline.secAt(Date.parse(row.at)),
        path,
        row,
    }));
    pictures.sort((a, b) => a.atSec - b.atSec);

    return {
        source,
        meeting: {
            id,
            selfName,
            marks: [...evidence.speaking].sort((a, b) => a.tSec - b.tSec),
            evidence,
            pictures,
            zeroMs: timeline.zeroMs,
            spans: recordedSpans(record).map((span) => ({
                fromSec: timeline.secAt(span.fromMs),
                toSec: timeline.secAt(span.toMs),
            })),
        },
    };
}

/** The mark that holds at `atSec`; undefined where nothing was read. */
function markAt(marks: SpeakingObservation[], atSec: number): SpeakingObservation | undefined {
    const mark = marks.findLast((one) => one.tSec <= atSec);

    if (!mark || mark.speakingUnknown || atSec >= (mark.validUntilSec ?? mark.tSec + MARK_VALID_SEC)) {
        return undefined;
    }

    return mark;
}

function words(text: string): string[] {
    return removeDiacritics(text)
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((word) => word.length > 1);
}

/** Whether one block of the picture's text holds every word of the name. */
function showsName(picture: Picture, name: string): boolean {
    const wanted = words(name);

    if (wanted.length === 0) {
        return false;
    }

    return picture.row.blocks.some((block) => {
        const seen = new Set(words(block.text));
        return wanted.every((word) => seen.has(word));
    });
}

function picturesNear(pictures: Picture[], atSec: number, withinSec = SAME_MOMENT_SEC): Picture[] {
    return pictures.filter((picture) => Math.abs(picture.atSec - atSec) <= withinSec);
}

function ceiling(meeting: Meeting): Ceiling {
    const row: Ceiling = {
        meeting: meeting.id.slice(0, 16),
        speechSec: 0,
        recordedSec: 0,
        pictureSec: 0,
        namedSec: 0,
        callSec: 0,
        callPictureSec: 0,
        pictures: meeting.pictures.length,
        widerSec: WIDER_SEC.map(() => 0),
    };
    const end = markedEnd(meeting.marks, meeting.evidence.segments, MARK_VALID_SEC);

    for (let second = 0; second < end; second++) {
        const atSec = second + 0.5;
        const near = picturesNear(meeting.pictures, atSec);
        const call = meeting.evidence.segments.some(
            (segment) => segment.channel === "system" && segment.startSec <= atSec && atSec < segment.endSec
        );

        if (call) {
            row.callSec++;
            row.callPictureSec += near.length > 0 ? 1 : 0;
        }

        const remote = markAt(meeting.marks, atSec)?.speaking.filter((name) => !sameName(name, meeting.selfName)) ?? [];

        if (remote.length === 0) {
            continue;
        }

        row.speechSec++;
        row.recordedSec += meeting.spans.some((span) => span.fromSec <= atSec && atSec < span.toSec) ? 1 : 0;

        for (const [index, withinSec] of WIDER_SEC.entries()) {
            row.widerSec[index]! += picturesNear(meeting.pictures, atSec, withinSec).length > 0 ? 1 : 0;
        }

        if (near.length === 0) {
            continue;
        }

        row.pictureSec++;
        row.namedSec += near.some((picture) => remote.some((name) => showsName(picture, name))) ? 1 : 0;
    }

    return row;
}

const share = (part: number, whole: number) => (whole > 0 ? `${((100 * part) / whole).toFixed(1)} %` : "-");

const meetings: Meeting[] = [];
const seen = new Set<string>();
const skipped: Array<{ meeting: string; reason: string }> = [];
const skip = (id: string, reason: string) => skipped.push({ meeting: id.slice(0, 16), reason });
const ids = readdirSync(store.root)
    .filter((id) => existsSync(store.path(id)) && !args.skip.includes(id))
    .filter((id) => positionals.length === 0 || positionals.includes(id))
    .sort();

for (const id of ids) {
    const loaded = await load(id).catch((error: unknown) => `cannot be read: ${String(error).slice(0, 80)}`);

    if (typeof loaded === "string") {
        skip(id, loaded);
        continue;
    }

    // The store holds some recordings under several ids.
    if (seen.has(loaded.source)) {
        skip(id, "a copy of a counted recording");
        continue;
    }

    seen.add(loaded.source);
    meetings.push(loaded.meeting);
}

const rows = meetings.map(ceiling).filter((row) => row.speechSec > 0);
const total = rows.reduce<Ceiling>(
    (sum, row) => ({
        meeting: "all",
        speechSec: sum.speechSec + row.speechSec,
        recordedSec: sum.recordedSec + row.recordedSec,
        pictureSec: sum.pictureSec + row.pictureSec,
        namedSec: sum.namedSec + row.namedSec,
        callSec: sum.callSec + row.callSec,
        callPictureSec: sum.callPictureSec + row.callPictureSec,
        pictures: sum.pictures + row.pictures,
        widerSec: sum.widerSec.map((count, index) => count + row.widerSec[index]!),
    }),
    {
        meeting: "all",
        speechSec: 0,
        recordedSec: 0,
        pictureSec: 0,
        namedSec: 0,
        callSec: 0,
        callPictureSec: 0,
        pictures: 0,
        widerSec: WIDER_SEC.map(() => 0),
    }
);

if (args.json) {
    out.println(SafeJSON.stringify({ rows, total, skipped }));
} else {
    out.println(
        formatTable(
            [...rows, total].map((row) => [
                row.meeting,
                String(row.pictures),
                String(row.speechSec),
                share(row.recordedSec, row.speechSec),
                share(row.pictureSec, row.speechSec),
                share(row.namedSec, row.speechSec),
                String(row.callSec),
                share(row.callPictureSec, row.callSec),
            ]),
            ["meeting", "pictures", "marked s", "recorded", "picture", "name in it", "call sound s", "picture"],
            { alignRight: [1, 2, 3, 4, 5, 6, 7] }
        )
    );
    const reasons = Object.entries(Object.groupBy(skipped, (one) => one.reason)).map(
        ([reason, ones]) => `${ones?.length} ${reason}`
    );
    out.println(`${rows.length} meetings with marks and pictures. Skipped: ${reasons.join(", ")}.`);
    out.println(
        `Marked seconds with a picture within ${SAME_MOMENT_SEC} s: ${share(total.pictureSec, total.speechSec)}. ${WIDER_SEC.map((withinSec, index) => `Within ${withinSec} s: ${share(total.widerSec[index]!, total.speechSec)}`).join(". ")}.`
    );
}
