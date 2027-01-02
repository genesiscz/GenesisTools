import { canvasShape, type EditOp } from "@genesiscz/utils/recording-editor/project";
import { type Box, factsOf } from "../../facts";
import { coveredSec, type PlayedRange, playingsOf, playsAt } from "../clock";
import { shownIn, viewsAt } from "../views";
import type { Evidence } from "./evidence";
import type { Finding, Repair } from "./finding";
import { steadyRepair } from "./layout-repair";
import { short } from "./text-rules";

/** A line of the source that is seen for less than this is no loss when its end is missing. */
const CUT_LEAST_SEC = 2.5;
const CUT_SHARE = { least: 0.1, most: 0.93 };
const LEAST_LINE_HEIGHT = 0.009;
const LEAST_LETTERS = 4;
const HOLD_SEC = 1;
/** Lines at one height whose words change are one thing: subtitles, of the game or burnt into the clip. */
const SAME_HEIGHT = 0.07;
const SAME_START = 0.04;
const SUBTITLE_FROM = 0.72;
/** So many words low in the picture are spoken; a name or a price has fewer. */
const SPOKEN_WORDS = 4;
/** A line that stays longer than anybody needs for a sentence is a bar with a donation or a score. */
const SPOKEN_MOST_SEC = 8;
/** How much higher than the cut line the whole one is laid over it, so that no edge of the letters looks out. */
const COVERS = 1.25;

interface CutLine {
    text: string;
    source: Box;
    /** When the source shows it, in seconds of the clip. */
    fromSec: number;
    toSec: number;
    playsSec: number;
    /** How long a viewer sees it cut. */
    seconds: number;
    /** The stretches of the result in which he does. */
    plays: PlayedRange[];
    box: Box;
    view: string;
    across: number;
}

const visiblePart = (box: Box): Box => {
    const x = Math.max(0, box.x);
    return { ...box, x, width: Math.min(1, box.x + box.width) - x };
};

/** Every line of the source's own text of which only a part is in the finished picture. */
function cutLines({ facts, project }: Evidence): CutLine[] {
    return (facts ? factsOf(facts, "screen-text") : []).flatMap((line): CutLine[] => {
        const toSec = (line.toSec ?? line.atSec) + HOLD_SEC;
        const halves = Math.max(1, Math.round((toSec - line.atSec) * 2));
        const stretches: PlayedRange[] = [];
        const seen = Array.from({ length: halves }, (_, step) => line.atSec + step / 2).flatMap((sec) => {
            const plays = playsAt(project, sec);
            const isGone = plays === null || isHidden(project, sec, line.box);
            const shown = isGone ? [] : shownIn(viewsAt(project, sec), line.box);
            const cut = shown.find(({ across }) => across >= CUT_SHARE.least && across <= CUT_SHARE.most);
            // The same line can stand whole in another part of the picture, as a banner does.
            const whole = shown.some(({ across, down }) => across > CUT_SHARE.most && down > 0.8);
            if (!cut || whole || cut.down <= 0.4 || plays === null) {
                return [];
            }

            // Half a second of the source is half as long in the result at double speed.
            stretches.push(...playingsOf(project, sec, sec + 0.5));
            return [{ ...cut, plays }];
        });
        const middle = seen[seen.length >> 1];
        const letters = line.text.replace(/[^\p{L}\p{N}]/gu, "").length;

        if (letters < LEAST_LETTERS || !middle || middle.box.height < LEAST_LINE_HEIGHT) {
            return [];
        }

        return [
            {
                text: line.text,
                source: line.box,
                fromSec: line.atSec,
                toSec,
                playsSec: middle.plays,
                seconds: coveredSec(stretches),
                plays: stretches,
                box: visiblePart(middle.box),
                view: middle.view.name,
                across: middle.across,
            },
        ];
    });
}

/** A blur or a black box that somebody laid over the line, so that nobody sees its cut end. */
const isHidden = ({ redactions = [] }: Evidence["project"], sec: number, box: Box) =>
    redactions.some(
        (part) =>
            part.style !== "spotlight" &&
            part.startUs / 1e6 <= sec &&
            part.endUs / 1e6 > sec &&
            part.x <= box.x + 0.01 &&
            part.y <= box.y + 0.01 &&
            part.x + part.width >= box.x + box.width - 0.01 &&
            part.y + part.height >= box.y + box.height - 0.01
    );

const isSpoken = ({ source, fromSec, toSec }: CutLine) => source.y > SUBTITLE_FROM && toSec - fromSec < SPOKEN_MOST_SEC;

/** Lines of one place: the same donation read again and again, or one subtitle after the other. */
function groupsOf(lines: readonly CutLine[]): CutLine[][] {
    const groups: CutLine[][] = [];

    for (const line of lines) {
        const group = groups.find(
            ([first]) =>
                first.view === line.view &&
                Math.abs(first.source.y - line.source.y) < SAME_HEIGHT &&
                (isSpoken(first)
                    ? isSpoken(line)
                    : !isSpoken(line) && Math.abs(first.source.x - line.source.x) < SAME_START)
        );

        if (group) {
            group.push(line);
        } else {
            groups.push([line]);
        }
    }

    return groups;
}

/** The part of the source that holds all lines of a group, with a little room around them. */
function around(group: readonly CutLine[], pad: { x: number; y: number }): Box {
    const x = Math.max(0, Math.min(...group.map(({ source }) => source.x)) - pad.x);
    const y = Math.max(0, Math.min(...group.map(({ source }) => source.y)) - pad.y);
    const right = Math.min(1, Math.max(...group.map(({ source }) => source.x + source.width)) + pad.x);
    const bottom = Math.min(1, Math.max(...group.map(({ source }) => source.y + source.height)) + pad.y);
    return { x, y, width: right - x, height: bottom - y };
}

interface LineSpan {
    fromSec: number;
    toSec: number;
    /** The top and the bottom of its lines in the finished picture. */
    top: number;
    bottom: number;
}

/** The band of the source with the whole subtitles, laid exactly over the cut ones, only while a line is there. */
function subtitleLayers({ project }: Evidence, group: readonly CutLine[]): EditOp[] {
    const spans: LineSpan[] = [];

    for (const { fromSec, toSec, box } of [...group].sort((a, b) => a.fromSec - b.fromSec)) {
        const last = spans.at(-1);
        const [top, bottom] = [box.y, box.y + box.height];

        if (last && fromSec - last.toSec < 1) {
            last.toSec = Math.max(last.toSec, toSec);
            last.top = Math.min(last.top, top);
            last.bottom = Math.max(last.bottom, bottom);
        } else {
            spans.push({ fromSec, toSec, top, bottom });
        }
    }

    const { source } = project;
    const canvas = canvasShape(project);
    const band = around(group, { x: 0.015, y: 0.01 });
    // A band over the whole width is this high in the result for each share of the source that it holds.
    const scale = ((source.height / source.width) * (canvas.width / canvas.height)) / band.width;
    return spans.map(({ fromSec, toSec, top, bottom }) => {
        const height = Math.min(0.3, Math.max(band.height, ((bottom - top) * COVERS) / scale));
        const y = Math.max(0, Math.min(1 - height, band.y + band.height / 2 - height / 2));
        const half = (height * scale) / 2;
        return {
            op: "layerAdd",
            kind: "video",
            source: "movie",
            name: "Subtitles",
            crop: { ...band, y, height },
            x: 0.5,
            y: Math.min(1 - half, (top + bottom) / 2),
            width: 1,
            startUs: Math.round(fromSec * 1e6),
            // A line is read once a second, so it ends somewhere in the second after the last reading.
            endUs: Math.round(Math.min(source.durationUs / 1e6, toSec - HOLD_SEC / 2) * 1e6),
        };
    });
}

/** The lines of a group in the runs in which they are seen, apart where a second or more lies between them. */
function sightings(group: readonly CutLine[]): CutLine[][] {
    const runs: Array<{ toSec: number; lines: CutLine[] }> = [];

    for (const line of [...group].sort((a, b) => a.fromSec - b.fromSec)) {
        const last = runs.at(-1);

        if (last && line.fromSec - last.toSec < 1) {
            last.toSec = Math.max(last.toSec, line.toSec);
            last.lines.push(line);
        } else {
            runs.push({ toSec: line.toSec, lines: [line] });
        }
    }

    return runs.map(({ lines }) => lines);
}

function repairOf(evidence: Evidence, group: readonly CutLine[], subtitles: boolean): Repair {
    const steady = steadyRepair(evidence);
    const lengthSec = evidence.project.source.durationUs / 1e6;

    if (steady) {
        return steady;
    }

    if (subtitles) {
        return { say: "lays the whole subtitle lines over the cut ones", ops: subtitleLayers(evidence, group) };
    }

    return {
        say: "blurs what is left of the line",
        // One blur for each time that the line is there, so what stands between two sightings stays sharp.
        ops: sightings(group).map((lines) => ({
            op: "redact",
            from: Math.max(0, Math.min(...lines.map((line) => line.fromSec)) - 0.5),
            to: Math.min(lengthSec, Math.max(...lines.map((line) => line.toSec)) + 0.5),
            rect: around(lines, { x: 0.006, y: 0.006 }),
            style: "blur",
            label: "cut line",
        })),
    };
}

/** A line of the stream or the game whose start or end the crop cuts off: a donation, a subtitle, a name. */
export function cutText(evidence: Evidence): Finding[] {
    return groupsOf(cutLines(evidence)).flatMap((group): Finding[] => {
        // Two readings of one line at one time are one time that a viewer sees it.
        const seconds = coveredSec(group.flatMap((line) => line.plays));
        const [longest] = [...group].sort((a, b) => b.seconds * b.box.height - a.seconds * a.box.height);
        const words = Math.max(...group.map((line) => line.text.split(/\s+/u).length));
        const texts = new Set(group.map((line) => line.text)).size;
        const subtitles = group.every(isSpoken) && (words >= SPOKEN_WORDS || texts > 1);

        if (seconds < CUT_LEAST_SEC) {
            return [];
        }

        const what = subtitles ? "The subtitles in the picture are cut off" : "A line of the stream is cut off";
        const share = Math.round(longest.across * 100);
        return [
            {
                rule: "text-cut",
                playsSec: longest.playsSec,
                sees: `${what} at the side: "${short(longest.text)}", ${share}% of it shows, for ${Math.round(seconds)} s`,
                weight: seconds >= 4 || subtitles ? "fix" : "taste",
                marks: [longest.box],
                repair: repairOf(evidence, group, subtitles),
            },
        ];
    });
}
