import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { EditProject } from "@genesiscz/utils/recording-editor/project";
import type { Clip } from "../../clip";
import { clipSecondAt } from "../clock";
import { inProof, readFrames } from "../frames";
import { type Mark, savePicture } from "../pictures";
import { agentDir } from "../proof";
import { cutText } from "./cut-rules";
import { type Evidence, gatherEvidence } from "./evidence";
import { type Finding, WEIGHTS } from "./finding";
import { peak } from "./peak-rules";
import { cutJumps, darkness, faceAtEdge, jumps, standstill } from "./picture-rules";
import { readAllowed, type SavedFinding, saveCheck } from "./saved";
import { strayEnds, textAgain } from "./stray-rules";
import { strips } from "./strip-rules";
import { textOverText } from "./text-over-text";
import { textContrast, textOutside, textOverFace, textReadable } from "./text-rules";
import {
    firstSecond,
    gamePaused,
    goneFiles,
    length,
    lostMovie,
    loudness,
    silence,
    tooMuch,
    unreadWords,
    warnings,
} from "./time-rules";

export type { SavedFinding } from "./saved";

/** One entry per rule. A new rule is a function and a line here. */
export const RULES: ReadonlyArray<(evidence: Evidence) => Finding[]> = [
    textOverFace,
    textOutside,
    textReadable,
    textContrast,
    textOverText,
    cutText,
    strips,
    faceAtEdge,
    darkness,
    standstill,
    jumps,
    cutJumps,
    loudness,
    lostMovie,
    goneFiles,
    silence,
    gamePaused,
    firstSecond,
    peak,
    strayEnds,
    textAgain,
    tooMuch,
    unreadWords,
    warnings,
    length,
];

export function findingsOf(evidence: Evidence): Finding[] {
    return RULES.flatMap((rule) => rule(evidence)).sort(
        (a, b) => WEIGHTS.indexOf(a.weight) - WEIGHTS.indexOf(b.weight) || a.playsSec - b.playsSec
    );
}

const PICTURE_WIDTH = 360;
/** More pictures than this are more than anybody looks at. */
const MOST_PICTURES = 10;

type NamedFinding = Finding & { id: string; sec: number };

/** The same finding keeps its name while the clip is worked on: its rule and its second. */
function named(findings: readonly Finding[], project: EditProject): NamedFinding[] {
    const used = new Map<string, number>();
    return findings.map((finding) => {
        const sec = clipSecondAt(project, finding.playsSec);
        const name = `${finding.rule}-${Math.round(sec)}`;
        const count = (used.get(name) ?? 0) + 1;
        used.set(name, count);
        return { ...finding, sec, id: count === 1 ? name : `${name}-${count}` };
    });
}

async function picturesOf(
    clipId: string,
    { proof }: Evidence,
    findings: readonly NamedFinding[],
    signal?: AbortSignal
): Promise<Map<string, string>> {
    const seen = findings.filter((item) => item.marks || item.toPlaysSec !== undefined).slice(0, MOST_PICTURES);
    const pictures = await readFrames({
        movie: proof.movie,
        seconds: seen.map((item) => inProof(proof.part, item.playsSec)),
        width: PICTURE_WIDTH,
        lengthSec: proof.part.toSec - proof.part.fromSec,
        signal,
    });
    const dir = join(agentDir(clipId), "check");
    mkdirSync(dir, { recursive: true });
    const paths = new Map<string, string>();

    for (const [index, item] of seen.entries()) {
        const marks: Mark[] = (item.marks ?? []).map((box, order) => ({
            box,
            color: order === 0 ? "#ff3b30" : "#ffd166",
        }));
        const { path } = await savePicture(pictures[index], join(dir, `${item.id}.jpg`), marks);
        paths.set(item.id, path);
    }

    return paths;
}

const savedOf = (
    { id, sec, playsSec, sees, weight, advice, repair }: NamedFinding,
    picture?: string
): SavedFinding => ({
    id,
    sec,
    plays: Math.round(playsSec * 100) / 100,
    sees,
    weight,
    ...(advice ? { advice } : {}),
    ...(repair ? { fix: repair.say, ops: repair.ops, look: repair.look, tune: repair.tune, parts: repair.parts } : {}),
    ...(picture ? { picture } : {}),
});

export interface CheckReport {
    findings: SavedFinding[];
    /** Findings that somebody allowed, with the reason. */
    allowed: Array<{ id: string; why: string }>;
    /** What could not be looked at. */
    notSeen: string[];
    renderSec: number;
}

/** Looks at the finished clip like an editor who has not made it. */
export async function checkClipPicture({
    clip,
    project,
    signal,
}: {
    clip: Clip;
    project: EditProject;
    signal?: AbortSignal;
}): Promise<CheckReport> {
    const evidence = await gatherEvidence({ clip, project, signal });
    const reasons = readAllowed(clip.id);
    const all = named(findingsOf(evidence), evidence.project);
    const open = all.filter((item) => !(item.id in reasons));
    const pictures = await picturesOf(clip.id, evidence, open, signal);
    const findings = open.map((item) => savedOf(item, pictures.get(item.id)));
    saveCheck(clip.id, findings);
    return {
        findings,
        allowed: all.filter((item) => item.id in reasons).map(({ id }) => ({ id, why: reasons[id] })),
        notSeen: [
            ...(evidence.faces ? [] : ["faces in the finished picture: the app could not read it"]),
            ...(evidence.facts ? [] : ["lines of the stream that are cut off: the clip was not scanned, run scan()"]),
        ],
        renderSec: evidence.proof.renderSec,
    };
}
