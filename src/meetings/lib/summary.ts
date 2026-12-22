import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { errorMessage } from "@genesiscz/utils/error-message";
import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { type MeetingsConfig, MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { MeetingsStateError } from "@genesiscz/utils/meetings/conflict";
import { foldText } from "@genesiscz/utils/meetings/people-directory";
import type { MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { guessMarker, isAnonymousSpeaker } from "@genesiscz/utils/transcribe/apply";
import { formatClock } from "@genesiscz/utils/transcribe/clock";
import { firstName } from "@genesiscz/utils/transcribe/speakers";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { limits } from "./compute/contract";
import { readModelCall } from "./models/call-log";
import { askModel, type ModelDoorDeps, previewModel } from "./models/door";
import { type SummaryDraft, type SummaryDraftPoint, summarizeTask } from "./models/tasks";
import { OpenedMeeting } from "./opened-meeting";
import type { LinkedSource } from "./sources";
import {
    type CitedLine,
    type MeetingSummary,
    meetingSummarySchema,
    OLDER_SUMMARY_TEXT,
    type SummaryMade,
    type SummaryPreview,
    type SummaryRead,
} from "./summary-schema";
import { correctTranscript } from "./transcript-corrections";

const { log } = logger.scoped("meetings-summary");

/** The file in a meeting's folder that holds its one saved summary. */
export const SUMMARY_FILE = "summary.json";

const SYSTEM = [
    "Make a short summary of one meeting from its transcript.",
    "Each transcript line is: its number, the time in brackets, who speaks, a colon, and what was said.",
    "decision: something the people settled. ask: something one person has to do. question: something that stayed open.",
    "Leave out small talk and anything that is only an idea. A short meeting can have no point at all.",
    "Write in the language the people speak, in plain words, and keep names, products and code words as they stand in the lines.",
].join("\n");

export interface SummaryInput {
    store: MeetingStore;
    record: MeetingRecord;
    /** The record's source, when the caller holds it already (a test's fake one); else its linked source. */
    linked?: LinkedSource;
    /** The meetings config, for a caller that read it; the config file by default. */
    config?: MeetingsConfig;
}

interface SummaryLine extends CitedLine {
    /** Who speaks, as a fact: a plain name or the source's own label (`Speaker 5`), never a guess or a mark. */
    voice?: string;
    /** What the model reads instead of a guess: `Speaker#2`. */
    alias?: string;
}

interface ReadTranscript {
    revision: string;
    lines: SummaryLine[];
    /** Each alias as a reader sees it: the guessed name in its mark, without the confidence of one line. */
    aliases: Map<string, string>;
    /** The people some line is guessed to be. */
    guessed: Set<string>;
}

/** The name behind a marked speaker, or the source's label the mark is about. */
function markedName(entry: TranscriptEntry): string | undefined {
    if (entry.speaker.startsWith("[")) {
        return entry.guess ? entry.suggestedSpeaker : entry.unclear?.label;
    }

    return entry.guess ? entry.speaker : undefined;
}

/**
 * The corrected transcript as `show` and the window read it, with every guess behind an alias. The model must not see
 * a guessed name: it would write the name into a sentence, where no mark can follow it.
 */
async function readTranscript(input: SummaryInput): Promise<ReadTranscript> {
    const { store, record } = input;
    const opened = OpenedMeeting.of(store, record, input.linked);
    const { transcript } = await opened.meeting();
    const { entries } = correctTranscript({
        sourceAddresses: true,
        record,
        transcript,
        config: input.config ?? (await new MeetingsConfigStore().read()),
        format: "json",
        withSuggested: true,
        merges: opened.peopleMerges,
    });
    const aliases = new Map<string, string>();
    const aliasOf = new Map<string, string>();
    const guessed = new Set<string>();
    const lines = entries.flatMap((entry, index): SummaryLine[] => {
        const text = entry.text.replace(/\s+/g, " ").trim();

        if (!text) {
            return [];
        }

        const marked = entry.speaker.startsWith("[") || entry.guess === true;
        const name = markedName(entry);
        let alias: string | undefined;

        if (marked) {
            const key = name ?? entry.speaker;
            alias = aliasOf.get(key) ?? `Speaker#${aliasOf.size + 1}`;
            aliasOf.set(key, alias);
            aliases.set(alias, name ? guessMarker(name, undefined) : entry.speaker);

            if (name && !isAnonymousSpeaker(name)) {
                guessed.add(name);
            }
        }

        const { startSec } = entry;
        return [
            {
                line: entry.sourceIndex ?? index,
                ...(startSec === undefined ? {} : { startSec, at: formatClock(startSec) }),
                speaker:
                    marked && !entry.speaker.startsWith("[") ? guessMarker(entry.speaker, undefined) : entry.speaker,
                text,
                ...(alias ? { alias } : { voice: entry.speaker }),
            },
        ];
    });
    const revision = sha256Json(
        lines.map(({ line, startSec, speaker, text }) => [line, startSec ?? null, speaker, text])
    );
    return { revision, lines, aliases, guessed };
}

function taskOf(record: MeetingRecord, { lines, aliases }: ReadTranscript) {
    const spoke = lines.flatMap(({ voice }) => (voice ? [voice] : []));
    const present = record.participants.map((participant) => participant.name);
    // The people who spoke come first: a call can have more invited people than an answer's list may hold.
    const owners = [...new Set([...spoke, ...aliases.keys(), ...present].map((name) => name.trim()).filter(Boolean))];
    return summarizeTask({
        system: SYSTEM,
        prompt: lines
            .map(({ at, alias, speaker, text }, index) => `${index + 1} [${at ?? "?"}] ${alias ?? speaker}: ${text}`)
            .join("\n"),
        lines: lines.length,
        owners: owners.slice(0, limits.people),
    });
}

function words(text: string): Set<string> {
    return new Set(foldText(text).split(/[^\p{L}\p{N}]+/u));
}

/** Whether the cited lines themselves show the name: the person says one of them, or one of them says the name. */
function shows(cited: readonly SummaryLine[], name: string): boolean {
    const parts = [foldText(name), foldText(firstName(name))];
    return cited.some(({ voice, text }) => {
        const said = words(text);
        return voice === name || parts.some((part) => said.has(part)) || foldText(text).includes(parts[0]!);
    });
}

/**
 * The checked answer in the reader's words. An alias becomes the guess it stands for, in its mark. The model can also
 * work out by itself who a guessed voice is, so a name that no cited line shows gets the mark too.
 */
function pointsOf(draft: SummaryDraft, { lines, aliases, guessed }: ReadTranscript) {
    const read = (point: SummaryDraftPoint) => {
        const cited = point.lines.map((number) => lines[number - 1]!);
        let text = point.text.replace(/Speaker#\d+/g, (alias) => aliases.get(alias) ?? alias);

        for (const name of guessed) {
            if (!shows(cited, name)) {
                const plain = new RegExp(`(?<![\\p{L}\\p{N}[])${RegExp.escape(name)}(?![\\p{L}\\p{N}\\]:])`, "gu");
                text = text.replace(plain, guessMarker(name, undefined));
            }
        }

        const kept = cited.map(({ line, startSec, at, speaker, text: said }) => ({
            line,
            ...(startSec === undefined ? {} : { startSec }),
            ...(at === undefined ? {} : { at }),
            speaker,
            text: said,
        }));
        return { cited, point: { text, lines: kept } };
    };
    const ownerOf = (name: string | undefined, cited: readonly SummaryLine[]) => {
        if (name === undefined) {
            return {};
        }

        const marked = aliases.get(name);

        if (marked) {
            return { owner: { name: marked.replace(/^\[([^:\]]+)\]$/, "$1"), guess: true } };
        }

        return { owner: { name, guess: !shows(cited, name) } };
    };
    const of = (section: SummaryDraftPoint["section"]) => draft.points.filter((point) => point.section === section);
    return {
        decisions: of("decision").map((point) => read(point).point),
        asks: of("ask").map((each) => {
            const { cited, point } = read(each);
            return { ...point, ...ownerOf(each.owner, cited) };
        }),
        questions: of("question").map((point) => read(point).point),
        dropped: draft.dropped,
    };
}

function savedSummary(store: MeetingStore, meeting: string): MeetingSummary | undefined {
    const path = join(store.folder(meeting), SUMMARY_FILE);

    if (!existsSync(path)) {
        return undefined;
    }

    const parsed = meetingSummarySchema.safeParse(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }));

    if (!parsed.success) {
        throw new Error(
            `${path} does not read as a summary of this version (${parsed.error.issues[0]?.message}). Move the file away to make a new one.`
        );
    }

    return parsed.data;
}

/** The saved summary, and whether the transcript still reads as it did when the summary was made. Writes nothing. */
export async function readSummary(input: SummaryInput): Promise<SummaryRead> {
    const { store, record } = input;
    const summary = savedSummary(store, record.id);
    const base = { meeting: record.id, title: record.title };

    if (!summary) {
        const make = toolCommand("meetings", "summary", record.id, "--make");
        return { ...base, state: "none", note: `No summary yet. To ask the model for one: ${make}` };
    }

    try {
        const { revision } = await readTranscript(input);
        return revision === summary.transcript.revision
            ? { ...base, state: "current", summary }
            : { ...base, state: "older", note: OLDER_SUMMARY_TEXT, summary };
    } catch (error) {
        log.warn({ error, meeting: record.id }, "the transcript cannot be read to compare it with the summary");
        const note = `The transcript cannot be read now, so it is not known whether it changed: ${errorMessage(error)}`;
        return { ...base, state: "unknown", note, summary };
    }
}

async function readable(input: SummaryInput): Promise<ReadTranscript> {
    const read = await readTranscript(input);

    if (read.lines.length === 0) {
        throw new MeetingsStateError("no-transcript-source", `${input.record.id} has no transcript line to summarize.`);
    }

    return read;
}

const scopeOf = ({ record }: SummaryInput) => (record.project ? { project: record.project } : {});

/** What a new summary would send, to which account, at what price, and what it replaces. Asks no model. */
export async function previewSummary(input: SummaryInput & { models?: ModelDoorDeps }): Promise<SummaryPreview> {
    const { record, store } = input;
    const read = await readable(input);
    const saved = savedSummary(store, record.id);
    return {
        meeting: record.id,
        title: record.title,
        lines: read.lines.length,
        ...(await previewModel(taskOf(record, read), scopeOf(input), { ...input.models, store })),
        ...(saved
            ? {
                  replaces: {
                      madeAt: saved.madeAt,
                      state: saved.transcript.revision === read.revision ? "current" : "older",
                  },
              }
            : {}),
    };
}

/**
 * Asks the model once and saves its checked answer in place of the last one. A saved summary stays unless `replace`
 * says otherwise, and it also stays when the model gives no answer.
 */
export async function makeSummary(
    input: SummaryInput & { models?: ModelDoorDeps; replace?: boolean; signal?: AbortSignal }
): Promise<SummaryMade> {
    const { store, record } = input;

    if (!input.replace && existsSync(join(store.folder(record.id), SUMMARY_FILE))) {
        return { made: false, code: "exists", text: `${record.id} has a summary. Nothing was sent.` };
    }

    const read = await readable(input);
    const outcome = await askModel(
        taskOf(record, read),
        { meeting: record.id, ...scopeOf(input), signal: input.signal ?? new AbortController().signal },
        { ...input.models, store }
    );

    if (!outcome.ok) {
        const { code, text, call } = outcome;
        return { made: false, code, text, ...(call ? { call } : {}) };
    }

    const { model } = readModelCall(store, record.id, outcome.call);
    const summary = meetingSummarySchema.parse({
        version: 1,
        meeting: record.id,
        madeAt: new Date().toISOString(),
        transcript: { revision: read.revision, lines: read.lines.length },
        call: outcome.call,
        ...(model ? { model } : {}),
        ...pointsOf(outcome.value, read),
    } satisfies MeetingSummary);
    atomicWriteFileSync(
        join(store.folder(record.id), SUMMARY_FILE),
        `${SafeJSON.stringify(summary, { strict: true }, 2)}\n`,
        { mode: 0o600, followSymlinks: false }
    );
    log.debug(
        { meeting: record.id, points: outcome.value.points.length, dropped: summary.dropped },
        "meeting summary saved"
    );
    return { made: true, summary };
}

/**
 * `engine.afterFinish`: the summary after a finish in automatic mode. A summary of this same transcript stays, so a
 * repeated finish pays for no second call. The finish is done by now, so whatever goes wrong here is only reported.
 */
export async function summaryAfterFinish(
    input: Parameters<typeof makeSummary>[0]
): Promise<{ state: "made" | "kept" | "refused"; text: string }> {
    const show = toolCommand("meetings", "summary", input.record.id);

    try {
        if ((await readSummary(input)).state === "current") {
            return { state: "kept", text: `The summary is still current: ${show}` };
        }

        const result = await makeSummary({ ...input, replace: true });
        return result.made
            ? { state: "made", text: `Summary: ${show}` }
            : { state: "refused", text: `No summary. ${result.text}` };
    } catch (error) {
        log.warn({ error, meeting: input.record.id }, "no summary after the finish");
        return { state: "refused", text: `No summary. ${errorMessage(error)}` };
    }
}
