import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { metersOfAnalysis } from "../meter";
import { type OpenDoor, openModelDoor } from "../model/door";
import { readoutCommand } from "../name";
import { type Analysis, analysisDir, type Judgement, loadNotes, loadReadings, saveNotes } from "../store";
import { askForBlanks, firstAsk, readFilled, takeFile, withBlanks } from "./fill";
import { withPictures } from "./pictures";
import { type Report, type ReportKind, writeReport } from "./report";
import { placeIn, type Sheet, type SheetInput, sheetOf } from "./sheet";

interface Options {
    signal?: AbortSignal;
}

async function freshSheet(analysis: Analysis, moments?: SheetInput["moments"]): Promise<Sheet> {
    const file = loadReadings(analysis.id);

    if (!file) {
        throw new Error(`Nothing is measured yet: ${readoutCommand("run")} ${analysis.id}`);
    }

    return sheetOf({
        analysis,
        file,
        notes: loadNotes(analysis.id),
        metered: await metersOfAnalysis(analysis),
        moments,
    });
}

export interface JudgeAsk extends Options {
    /** Where the file goes; the folder of the analysis without it. */
    to?: string;
    moments?: SheetInput["moments"];
    pictures?: typeof withPictures;
}

/** Writes the file with the blanks, and a picture of each moment beside it. */
export async function writeJudgeFile(
    analysis: Analysis,
    { to, moments, signal, pictures = withPictures }: JudgeAsk = {}
): Promise<{ path: string; sheet: Sheet }> {
    const path = to ? resolve(to) : join(analysisDir(analysis.id), "judge", "readout.json");
    const sheet = await pictures(await freshSheet(analysis, moments), analysis.movie.path, dirname(path), signal);
    atomicWriteFileSync(path, `${SafeJSON.stringify(sheet, null, 2)}\n`);
    return { path, sheet };
}

function keep(analysis: Analysis, judgement: Judgement): Judgement {
    const notes = loadNotes(analysis.id);
    saveNotes(analysis.id, { ...notes, judgements: [...notes.judgements, judgement] });
    return judgement;
}

/** A model of an account that the person allowed fills in the blanks. */
export async function conclude(
    analysis: Analysis,
    { signal, door = openModelDoor }: Options & { door?: OpenDoor } = {}
): Promise<Judgement> {
    const sheet = await freshSheet(analysis);
    const opened = await door({
        use: "conclude",
        purpose: `It reads the measured values and the words of "${sheet.movie.name}".`,
        sends: {
            sources: [{ count: sheet.moments.length, one: "measured moment", many: "measured moments" }],
            text: firstAsk(sheet),
        },
        signal,
    });

    try {
        const { filled, refused } = await askForBlanks(sheet, opened);
        return keep(analysis, {
            by: { kind: "model", model: opened.model() },
            at: new Date().toISOString(),
            filled,
            refused,
            changed: [],
        });
    } finally {
        await opened.close();
    }
}

/** The analysis that a filled-in file belongs to. */
export const analysisOfFile = (path: string): string => readFilled(readFileSync(path, "utf8")).analysis;

/** Takes the blanks of a file that any model or person filled in, and keeps them with the analysis. */
export async function takeJudgeFile(analysis: Analysis, path: string): Promise<Judgement> {
    const file = readFilled(readFileSync(path, "utf8"));
    const sheet = await freshSheet(
        analysis,
        file.moments.map(({ id }) => id)
    );
    const model = file.fill.by?.trim();
    return keep(analysis, {
        by: model ? { kind: "model", model } : { kind: "person" },
        at: new Date().toISOString(),
        ...takeFile(file, sheet),
    });
}

export interface ReportAsk extends Options {
    to?: string;
    kinds?: readonly ReportKind[];
    pictures?: typeof withPictures;
}

/** The report of an analysis with its last judgement, as data, Markdown and one page. */
export async function makeReport(
    analysis: Analysis,
    { to, kinds, signal, pictures = withPictures }: ReportAsk = {}
): Promise<{ folder: string; files: string[]; report: Report }> {
    const folder = to ? resolve(to) : join(analysisDir(analysis.id), "report");
    const last = loadNotes(analysis.id).judgements.at(-1);
    const judged = last?.filled.moments.map(({ id }) => id) ?? [];
    const plain = await freshSheet(analysis);
    // A moment that somebody wrote about stands in the report, also when it would not be one of the chosen ones.
    const missing = judged.some((id) => !plain.moments.some((one) => one.id === id));
    const sheet = missing
        ? await freshSheet(analysis, [...new Set([...plain.moments.map(({ id }) => id), ...judged])])
        : plain;
    const by = last?.by.kind === "model" ? last.by.model : "a person";
    const filled = last ? withBlanks(sheet, last.filled, by) : sheet;
    const report = {
        ...(await pictures(filled, analysis.movie.path, folder, signal)),
        refused: (last?.refused ?? []).map(({ place, because }) => ({ place: placeIn(sheet, place), because })),
        changed: (last?.changed ?? []).map((place) => placeIn(sheet, place)),
    };
    return { folder, files: await writeReport(report, folder, kinds), report };
}
