import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatLocalDateTimeStamp } from "@genesiscz/utils/date";
import { FileIdentityCache, fileIdentity } from "@genesiscz/utils/fs/identity-cache";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { appleCalendarEntries } from "@genesiscz/utils/meetings/calendar";
import type { CalendarEntry, CalendarLookup } from "@genesiscz/utils/meetings/calendar-entry";
import {
    type MeetingsConfig,
    MeetingsConfigStore,
    mergeLabels,
    projectNameSchema,
    UnknownProjectError,
} from "@genesiscz/utils/meetings/config";
import { type PersonRef, samePerson } from "@genesiscz/utils/meetings/people";
import { peopleOfMeeting } from "@genesiscz/utils/meetings/people-directory";
import {
    calendarCandidates,
    type MeetingFacts,
    mergeCalendarEntries,
    type Proposals,
    proposeProjects,
    reasonText,
} from "@genesiscz/utils/meetings/proposals";
import {
    MEETING_UNCHANGED,
    type MeetingRecord,
    type MeetingStore,
    participantsForUser,
} from "@genesiscz/utils/meetings/record";
import type { MeetingSourceId, TranscriptSource } from "@genesiscz/utils/meetings/sources";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { z } from "zod";
import { type AskAnswer, type AssignInbox, type CreateAskFormInput, decisionInbox } from "./assign-inbox";
import { openList } from "./engine/identity/LibraryNames";
import { voiceReports } from "./engine/words/report";
import { requestAfterProject } from "./engine-jobs/request";
import { readSourceCopy } from "./source-copy";
import { isMeetingSourceId, meetingSource, sourceRefOf } from "./sources";
import { readAuto } from "./watch-auto";

const { log } = logger.scoped("meetings-assign");

const OPEN_FILE = "assign-open.json";

/**
 * The sweep's own state. `since`: when the first sweep ran; the watcher asks only about meetings that ended after it,
 * so switching the feature on does not post a question for every older meeting at once (`assign ask` still does).
 * `open`: the meetings with an open step, so the watcher reads only those records: a question to read back (`ask`),
 * a meeting waiting to show up in a source folder (`folder-wait`), or a folder question (`folder-ask`).
 */
const openSchema = z.object({
    since: z.string().optional(),
    open: z.record(z.string(), z.enum(["ask", "folder-wait", "folder-ask"])).default({}),
});
type SweepState = z.infer<typeof openSchema>;
type OpenSteps = SweepState["open"];

/** What the assign flow reaches outside the meeting store: the inbox, the calendars, the source, the clock. */
export interface AssignDeps {
    inbox: AssignInbox;
    config: MeetingsConfigStore;
    /** Every calendar that can hold the meeting's entry, each answering for itself. */
    calendars: (range: { from: Date; to: Date }, source?: TranscriptSource) => Promise<CalendarLookup[]>;
    source: (record: MeetingRecord) => Promise<{ source: TranscriptSource; sourceMeetingId: string } | undefined>;
    now: () => number;
    /** Starts the engine again for a meeting it worked on without the project. */
    projectSet?: (store: MeetingStore, meetingId: string) => Promise<unknown>;
}

export function defaultAssignDeps(): AssignDeps {
    return {
        inbox: decisionInbox,
        config: new MeetingsConfigStore(),
        // The source's own calendar first: it names the attendees, so a merged entry keeps its people.
        calendars: async (range, source) =>
            Promise.all([...(source ? [source.calendarEntries(range)] : []), appleCalendarEntries(range)]),
        source: async (record) => {
            const ref = sourceRefOf(record);

            if (!ref || !isMeetingSourceId(ref.sourceId)) {
                return undefined;
            }

            return { source: await meetingSource(ref.sourceId), sourceMeetingId: ref.sourceMeetingId };
        },
        now: () => Date.now(),
        projectSet: requestAfterProject,
    };
}

/** The proposals for one meeting, with the calendars that could not be read and why. */
export interface AssignView {
    record: MeetingRecord;
    proposals: Proposals;
    /** One line per calendar that did not answer: an unread calendar is never "no entries". */
    calendarNotes: string[];
    sourceId?: MeetingSourceId;
    folderWrite?: TranscriptSource["folderWrite"];
}

/** Reads the facts of one meeting and ranks its projects. Reads only. */
export async function viewProposals(store: MeetingStore, record: MeetingRecord, deps: AssignDeps): Promise<AssignView> {
    const config = await deps.config.read();
    const linked = await deps.source(record).catch((err: unknown) => {
        log.warn({ err, meeting: record.id }, "source not reachable; proposals without it");
        return undefined;
    });
    const folders = linked
        ? ((await linked.source.meetingFolders(linked.sourceMeetingId)) ?? blockFolders(record, linked.source.id))
        : [];
    const start = Date.parse(record.start);
    const end = record.end ? Date.parse(record.end) : start + 30 * 60_000;
    const slack = config.global.assign.calendarSlackMin * 60_000;
    const lookbehind = config.global.assign.calendarLookbehindHours * 3_600_000;
    const lookups = await deps.calendars(
        { from: new Date(start - Math.max(slack, lookbehind)), to: new Date(end + slack) },
        linked?.source
    );
    const entries = mergeCalendarEntries(lookups.flatMap((lookup) => (lookup.ok ? [lookup.entries] : [])));
    const participants = participantsForUser(record);
    const facts: MeetingFacts = {
        title: record.title,
        ...(linked ? { source: { id: linked.source.id, folders } } : {}),
        calendars: calendarCandidates({
            entries,
            start: record.start,
            end: record.end,
            slackMin: config.global.assign.calendarSlackMin,
            people: [...participants, ...(record.attendance?.people ?? [])],
        }),
        participants,
        recognised: recognisedPeople(record),
        text: spokenText(store, record),
        // Assignment ranking uses a bounded recent sample; never hydrate the whole archive for one detail view.
        history: store
            .listBounded({ limit: 200 })
            .records.filter((other) => other.id !== record.id)
            .map((other) => ({
                id: other.id,
                title: other.title,
                project: other.project,
                labels: other.labels,
                ...(other.project ? { people: peopleOfMeeting(other, { calendar: false }) } : {}),
            })),
    };
    const calendarNotes = lookups.flatMap((lookup) =>
        lookup.ok ? [] : [`${lookup.from} not read: ${lookup.reason}${lookup.fix ? ` (fix: ${lookup.fix})` : ""}`]
    );
    log.debug(
        { meeting: record.id, entries: entries.length, candidates: facts.calendars.length, notes: calendarNotes },
        "assign facts"
    );

    return {
        record,
        proposals: proposeProjects(config, facts),
        calendarNotes,
        ...(linked ? { sourceId: linked.source.id, folderWrite: linked.source.folderWrite } : {}),
    };
}

/** Who speaks, as far as a person or the engine's guesses say: a guess counts from the percentage that names a voice. */
function recognisedPeople(record: MeetingRecord): PersonRef[] {
    const named = peopleOfMeeting(record, { calendar: false }).filter(
        (person) => !record.participants.some((other) => samePerson(other, person))
    );
    const heard = voiceReports(record).flatMap(({ person, confidence }) =>
        person !== undefined && (confidence ?? 0) >= openList.nameFrom ? [{ name: person }] : []
    );
    return [...named, ...heard].filter((person, at, all) => all.findIndex((other) => samePerson(other, person)) === at);
}

/** What was said, from the record's copy of its source. A meeting without one is ranked without its words. */
function spokenText(store: MeetingStore, record: MeetingRecord): string {
    const ref = sourceRefOf(record);
    const copy = ref ? readSourceCopy(store.folder(record.id), "meeting", ref) : undefined;
    return copy?.value.transcript.map((line) => line.text).join("\n") ?? "";
}

function blockFolders(record: MeetingRecord, sourceId: string): string[] {
    const folders = record.sources[sourceId]?.folders;
    return Array.isArray(folders) ? folders.filter((folder): folder is string => typeof folder === "string") : [];
}

function clock(iso: string): string {
    return formatLocalDateTimeStamp(iso, { seconds: false });
}

function entryLine(entry: CalendarEntry): string {
    const where = entry.calendar ? ` · ${entry.calendar}` : ` · ${entry.from}`;
    const people = entry.people.length > 0 ? ` · ${entry.people.length} people` : "";
    return `${entry.title} · ${clock(entry.start)}–${clock(entry.end).slice(11)}${where}${people}`;
}

/** The question for one meeting: the project item, the calendar entry item, the labels item and the folder item. */
export function buildQuestion(
    view: AssignView,
    config: MeetingsConfig,
    snapshot?: NonNullable<MeetingRecord["assign"]>["ask"]
): CreateAskFormInput {
    const { record } = view;
    const proposals = snapshot
        ? {
              ...view.proposals,
              calendars: snapshot.calendars.map(
                  (entry) =>
                      calendarCandidates({
                          entries: [entry],
                          start: record.start,
                          end: record.end,
                          slackMin: config.global.assign.calendarSlackMin,
                      })[0] ?? { entry, overlapSec: 0, share: 0 }
              ),
              folder:
                  snapshot.folder && isMeetingSourceId(snapshot.folder.source)
                      ? { kind: "pair" as const, source: snapshot.folder.source, folder: snapshot.folder.folder }
                      : undefined,
          }
        : view.proposals;
    const known = Object.keys(config.projects);
    const proposed = proposals.projects.map((proposal) => proposal.project);
    const { likely } = proposals;
    const lines = [
        `**Which project is the meeting "${record.title}"?** ${clock(record.start)}${record.end ? `–${clock(record.end).slice(11)}` : ""}`,
        `Show it: \`${toolCommand("meetings", "show", record.id)}\``,
        "",
        ...(likely ? [`**This looks like ${likely}.** It is a guess: only your answer sets the project.`] : []),
        proposals.projects.length > 0
            ? "Proposals, best first:"
            : "No project rule, person, title word or dictionary word points anywhere.",
        ...proposals.projects.map(
            (proposal, i) =>
                `${i + 1}. **${proposal.project}** (${proposal.score}): ${proposal.reasons.map(reasonText).join("; ")}`
        ),
        ...view.calendarNotes.map((note) => `> ${note}`),
        ...folderLines({ ...view, proposals }),
        "",
        "Pick one, or write another known project or a new project's name in the text field.",
    ];
    const items: CreateAskFormInput["items"] = [
        {
            id: "project",
            promptMarkdown: lines.join("\n"),
            choices: [
                ...proposals.projects.map((proposal) => ({
                    id: `project:${proposal.project}`,
                    label: `${proposal.project}: ${reasonText(proposal.reasons[0]!)}`,
                })),
                ...known
                    .filter((name) => !proposed.includes(name))
                    .map((name) => ({ id: `project:${name}`, label: name })),
                { id: "project:none", label: "No project for this meeting" },
            ],
            allowFreeText: true,
        },
    ];

    if (proposals.calendars.length > 0) {
        items.push({
            id: "calendar",
            promptMarkdown:
                "**Which calendar entry is this meeting?** Its attendees are paired with the project you pick, so a " +
                "later meeting with them proposes it. A wrong pick is undone with " +
                `\`${toolCommand("meetings", "projects", "unpair", "--entry", "<entry id>")}\`.`,
            choices: [
                ...proposals.calendars.map((candidate, i) => ({
                    id: `calendar:${i}`,
                    label: `${entryLine(candidate.entry)} (${Math.round(candidate.share * 100)}% of the meeting)`,
                })),
                { id: "calendar:none", label: "None of these" },
            ],
        });
    }

    const labelChoices = mergeLabels(
        proposals.labels.map((proposal) => proposal.label),
        proposed.flatMap((project) => config.projects[project]?.labels ?? [])
    );
    items.push({
        id: "labels",
        promptMarkdown: [
            "**Labels** (any). Write new ones in the text field, separated by commas; they join the project's labels.",
            ...proposals.labels.map((proposal) => `- ${proposal.label} (${proposal.project}): ${proposal.reason}`),
        ].join("\n"),
        choices: labelChoices.map((label) => ({ id: `label:${label}`, label })),
        allowMultiple: true,
        allowFreeText: true,
    });

    if (proposals.folder?.kind === "pair") {
        items.push({
            id: "folder",
            promptMarkdown:
                `**Pair the ${proposals.folder.source} folder "${proposals.folder.folder}" with the project you pick?** ` +
                "Later meetings in that folder then go to the project without a question.",
            choices: [
                { id: "folder:yes", label: "Yes, pair the folder" },
                { id: "folder:no", label: "No" },
            ],
        });
    }

    return {
        source: "meetings",
        projectPath: record.id,
        items,
    };
}

function folderLines(view: AssignView): string[] {
    const advice = view.proposals.folder;

    if (advice?.kind !== "move" || !view.folderWrite) {
        return [];
    }

    const targets = advice.folders.map(({ project, folders }) =>
        folders.length > 0 ? `${project} → "${folders.join('", "')}"` : `${project} → no folder yet (create one)`
    );
    return [
        "",
        `**${advice.source} folder:** the meeting is in no folder. ${view.folderWrite.reason}, so move it yourself: ` +
            `${view.folderWrite.manualStep}.`,
        ...(targets.length > 0 ? [`Folders of the proposed projects: ${targets.join("; ")}.`] : []),
        "The next sync sees the meeting in a folder and asks to pair that folder with the project.",
    ];
}

/**
 * Asks again after the engine worked on a meeting whose question is still open, when the recognised voices now point to
 * another project than the question does. The new question is claimed before the old one is withdrawn, so exactly one
 * stays open. Never throws, because the engine's own result does not depend on it.
 */
export async function askWithVoices(
    store: MeetingStore,
    meetingId: string,
    deps: AssignDeps = defaultAssignDeps()
): Promise<{ formId?: string }> {
    try {
        const record = store.read(meetingId);
        const open = record?.assign?.ask;
        if (!record || record.project || open?.outcome !== "pending") {
            return {};
        }

        const { likely } = (await viewProposals(store, record, deps)).proposals;
        if (!likely || likely === open.proposals[0]?.project) {
            return {};
        }

        const { formId } = await askMeeting(store, record, deps, { replaces: open.formId });
        if (formId) {
            await deps.inbox.cancel(open.formId);
        }

        return { ...(formId ? { formId } : {}) };
    } catch (err) {
        log.warn({ err, meeting: meetingId }, "the project question could not take what the engine found");
        return {};
    }
}

/** The owner's answer, read from the form. `project` null is "no project"; undefined is "not answered". */
export interface AssignAnswer {
    project?: string | null;
    calendarIndex?: number;
    labels: string[];
    pairFolder?: boolean;
}

export function readAnswer(answers: Record<string, AskAnswer>): AssignAnswer {
    const pick = (itemId: string) => answers[itemId]?.selectedChoices ?? [];
    const typed = answers.project?.freeText?.trim();
    const chosen = pick("project")[0];
    const project = typed ? typed : chosen === "project:none" ? null : chosen?.replace(/^project:/, "");
    const calendar = pick("calendar")[0];
    const folder = pick("folder")[0];
    const labels = [
        ...pick("labels").map((id) => id.replace(/^label:/, "")),
        ...(answers.labels?.freeText ?? "")
            .split(",")
            .map((label) => label.trim())
            .filter((label) => label.length > 0),
    ];

    return {
        ...(project !== undefined ? { project } : {}),
        ...(calendar?.startsWith("calendar:") && calendar !== "calendar:none"
            ? { calendarIndex: Number(calendar.slice("calendar:".length)) }
            : {}),
        labels: mergeLabels([], labels),
        ...(folder ? { pairFolder: folder === "folder:yes" } : {}),
    };
}

function readState(store: MeetingStore): SweepState {
    const path = join(store.root, OPEN_FILE);

    if (!existsSync(path)) {
        return { open: {} };
    }

    const parsed = openSchema.safeParse(SafeJSON.parse(readFileSync(path, "utf8")));

    if (!parsed.success) {
        log.warn({ path, issues: parsed.error.issues.length }, "assign-open.json unreadable; starting empty");
        return { open: {} };
    }

    return parsed.data;
}

function writeState(store: MeetingStore, state: SweepState): void {
    atomicWriteFileSync(join(store.root, OPEN_FILE), SafeJSON.stringify(state, null, 2));
}

function setOpen(store: MeetingStore, meetingId: string, step: OpenSteps[string] | undefined): void {
    const state = readState(store);

    if (step) {
        state.open[meetingId] = step;
    } else {
        delete state.open[meetingId];
    }

    writeState(store, state);
}

/** Sets when "ask each time" started; the watcher asks only about meetings that end after it. Returns the mark. */
export function markAssignStart(store: MeetingStore, at: Date): string {
    const state = readState(store);
    state.since = at.toISOString();
    writeState(store, state);
    return state.since;
}

/** When the meeting ended: its end, the recording's stop, or its start. */
function endedAt(record: MeetingRecord): number {
    return Date.parse(record.end ?? record.recording?.stoppedAt ?? record.start);
}

function isDuplicate(record: MeetingRecord | undefined): boolean {
    const creation = record?.history[0];
    return creation?.command === "duplicate" && creation.change.startsWith("duplicated from ");
}

/**
 * Why a meeting is not asked about now; undefined when it should be. `retryFailedMin` is `global.assign.retryFailedMin`:
 * a question whose post failed is posted again after that long.
 */
export function skipReason(options: {
    record: MeetingRecord;
    store: MeetingStore;
    now: number;
    retryFailedMin: number;
}): string | undefined {
    const { record, store, now } = options;

    // The creation entry also identifies older copies, without mistaking later merged history for provenance.
    if (isDuplicate(record)) {
        return "duplicate meeting";
    }

    if (record.project) {
        return `has project ${record.project}`;
    }

    const ask = record.assign?.ask;

    if (ask && !(ask.outcome === "failed" && now - Date.parse(ask.askedAt) > options.retryFailedMin * 60_000)) {
        return `asked at ${ask.askedAt} (${ask.outcome})`;
    }

    if (!record.end && record.recording?.status !== "stopped") {
        return "not ended";
    }

    if (Object.keys(record.sources).length === 0 && !record.recording) {
        return "no source and no recording";
    }

    if (readAuto(store)?.meetingId === record.id) {
        return "the watcher still refreshes it from its source";
    }

    return undefined;
}

/**
 * Posts the one question of a meeting. The record claims the question first, under its lock, so two watchers never
 * ask twice; a failed post is marked and tried again after `assign.retryFailedMin` minutes. Returns the form id, or
 * why it did not ask.
 */
export async function askMeeting(
    store: MeetingStore,
    record: MeetingRecord,
    deps: AssignDeps,
    /** `replaces`: take the place of this open question, unless somebody answered it meanwhile. */
    options: { force?: boolean; replaces?: string } = {}
): Promise<{ formId?: string; skipped?: string }> {
    const { force, replaces } = options;
    const now = deps.now();
    const config = await deps.config.read();
    const skipped =
        force || replaces !== undefined
            ? undefined
            : skipReason({ record, store, now, retryFailedMin: config.global.assign.retryFailedMin });

    if (skipped) {
        return { skipped };
    }

    const view = await viewProposals(store, record, deps);
    const formId = `meetings-assign-${record.id}-${now.toString(36)}`;
    let claimed = false;
    let replaced: NonNullable<MeetingRecord["assign"]>["ask"];

    // An open question that is replaced has this step already, and an answer that came meanwhile has closed it.
    if (replaces === undefined) {
        setOpen(store, record.id, "ask");
    }

    await store.update(record.id, { command: "assign ask", change: `asked for its project (${formId})` }, (current) => {
        const ask = current.assign?.ask;

        // Under the record lock, because an answer can be applied during the awaits above.
        if (replaces !== undefined) {
            if (current.project || ask?.formId !== replaces || ask.outcome !== "pending") {
                return MEETING_UNCHANGED;
            }

            replaced = ask;
        } else if (!force && ask && ask.outcome !== "failed") {
            return;
        }

        claimed = true;
        current.assign = {
            ...current.assign,
            ask: {
                formId,
                askedAt: new Date(now).toISOString(),
                outcome: "pending",
                proposals: view.proposals.projects.map((proposal) => ({
                    project: proposal.project,
                    score: proposal.score,
                    reasons: proposal.reasons.map(reasonText),
                })),
                calendars: view.proposals.calendars.map((candidate) => candidate.entry),
                ...(view.proposals.folder?.kind === "pair"
                    ? { folder: { source: view.proposals.folder.source, folder: view.proposals.folder.folder } }
                    : {}),
            },
        };
    });

    if (!claimed) {
        return { skipped: replaces === undefined ? "another process asked first" : "the question was answered first" };
    }

    try {
        await deps.inbox.post({ ...buildQuestion(view, config), id: formId, projectPath: store.folder(record.id) });
        setOpen(store, record.id, "ask");
        log.debug({ meeting: record.id, formId, proposals: view.proposals.projects.length }, "asked for the project");
        return { formId };
    } catch (err) {
        log.warn({ err, meeting: record.id }, "posting the project question failed");
        await store.update(
            record.id,
            { command: "assign ask", change: "the project question could not be posted (decision inbox)" },
            (current) => {
                if (current.assign?.ask?.formId !== formId) {
                    return;
                }

                // The replaced question still stands in the inbox, so its answer must still find it.
                if (replaced) {
                    current.assign.ask = replaced;
                } else {
                    current.assign.ask.outcome = "failed";
                    current.assign.ask.error = err instanceof Error ? err.message : String(err);
                }
            }
        );
        return { skipped: `post failed: ${err instanceof Error ? err.message : err}` };
    }
}

/** What applying an answer changed, for messages and tests. */
export interface AppliedAnswer {
    project?: string;
    labels: string[];
    paired: string[];
    entry?: CalendarEntry;
    folderPaired?: string;
    waitsForFolder: boolean;
    /** The answer was for a question a newer one replaced, or the project was set meanwhile: nothing was applied. */
    stale?: boolean;
}

/**
 * Applies the owner's answer at once: the project (a new name joins the known ones), the labels (new ones join the
 * project's), the picked calendar entry (its attendees are paired with the project) and the folder pairing.
 */
/**
 * The folder an answer pairs with its project: the one its question offered, else (a direct `assign apply
 * --pair-folder`, which asked nothing) the one source folder the meeting is in now. Refuses when there is none.
 */
async function folderToPair(
    record: MeetingRecord,
    deps: AssignDeps
): Promise<{ source: MeetingSourceId; folder: string } | undefined> {
    const offered = record.assign?.ask?.folder;

    if (offered) {
        return isMeetingSourceId(offered.source) ? { source: offered.source, folder: offered.folder } : undefined;
    }

    const linked = await deps.source(record).catch(() => undefined);

    if (!linked) {
        throw new Error(`${record.id} has no linked source, so it has no folder to pair`);
    }

    const folders = (await linked.source.meetingFolders(linked.sourceMeetingId).catch(() => null)) ?? [];

    if (folders.length !== 1) {
        throw new Error(
            `${record.id} is in ${folders.length === 0 ? "no" : folders.length} ${linked.source.label} folder${folders.length === 1 ? "" : "s"}; a folder pairs only when the meeting is in exactly one`
        );
    }

    return { source: linked.source.id, folder: folders[0] };
}

export async function applyAnswer(options: {
    store: MeetingStore;
    record: MeetingRecord;
    answer: AssignAnswer;
    deps: AssignDeps;
    command?: string;
    /** The entries `answer.calendarIndex` points into; the question's own list by default. */
    entries?: CalendarEntry[];
    /** The inbox question this answer came from: a replaced question or a project set meanwhile makes it stale. */
    formId?: string;
}): Promise<AppliedAnswer> {
    const { store, record, answer, deps } = options;
    const isStale = (current: MeetingRecord | undefined) =>
        options.formId !== undefined &&
        (!current || Boolean(current.project) || current.assign?.ask?.formId !== options.formId);

    if (isStale(store.read(record.id))) {
        log.info({ meeting: record.id, formId: options.formId }, "answer is stale: question replaced or project set");
        return { labels: [], paired: [], waitsForFolder: false, stale: true };
    }

    const command = options.command ?? "assign apply";
    const at = new Date(deps.now()).toISOString();
    const ask = record.assign?.ask;
    const project = answer.project ?? undefined;
    const entries = options.entries ?? ask?.calendars ?? [];
    const entry = answer.calendarIndex !== undefined ? entries[answer.calendarIndex] : undefined;
    const applied: AppliedAnswer = { labels: answer.labels, paired: [], waitsForFolder: false };
    const pairing = project && answer.pairFolder ? await folderToPair(record, deps) : undefined;

    if (project) {
        projectNameSchema.parse(project);
        await deps.config.addProject(project);
        applied.project = project;

        if (answer.labels.length > 0) {
            await deps.config.setProjectLabels(project, { add: answer.labels });
        }

        if (entry && entry.people.length > 0) {
            await deps.config.pairPeople({
                project,
                people: entry.people,
                by: {
                    kind: "calendar",
                    from: entry.from,
                    entryId: entry.entryId,
                    ...(entry.calendar ? { calendar: entry.calendar } : {}),
                    title: entry.title,
                    start: entry.start,
                    meetingId: record.id,
                    at,
                },
            });
            applied.paired = entry.people.filter((person) => !person.self).map((person) => person.name);
        }

        if (pairing) {
            await deps.config.addSourceFolder(pairing.source, project, pairing.folder);
            applied.folderPaired = pairing.folder;
        }
    }

    const linked = project && !applied.folderPaired ? await deps.source(record).catch(() => undefined) : undefined;
    const inFolders = linked ? await linked.source.meetingFolders(linked.sourceMeetingId).catch(() => null) : null;
    applied.waitsForFolder = Boolean(linked && inFolders !== null && inFolders.length === 0);
    applied.entry = entry;
    const change = [
        project ? `project ${project}` : answer.project === null ? "no project" : "project unanswered",
        answer.labels.length > 0 ? `labels ${answer.labels.join(", ")}` : "",
        entry ? `calendar entry "${entry.title}", ${applied.paired.length} people paired` : "",
        applied.folderPaired ? `folder "${applied.folderPaired}" paired` : "",
    ]
        .filter(Boolean)
        .join("; ");

    let stale = false;
    await store.update(record.id, { command, change }, (current) => {
        // Checked again under the record lock: another process may have set the project during the awaits above.
        if (isStale(current)) {
            stale = true;
            return;
        }

        if (project) {
            current.project = project;
        } else if (answer.project === null) {
            // An explicit "no project" (`assign apply --none`, the window's No project) removes the saved one.
            delete current.project;
        }

        current.labels = mergeLabels(current.labels, answer.labels);

        if (entry) {
            current.calendar = {
                from: entry.from,
                eventId: entry.entryId,
                ...(entry.calendar ? { calendar: entry.calendar } : {}),
                title: entry.title,
                start: entry.start,
                end: entry.end,
                attendees: entry.people.map((person) => person.name),
                people: entry.people,
                ...(entry.conferenceUrl ? { conferenceUrl: entry.conferenceUrl } : {}),
            };
        }

        if (current.assign?.ask) {
            current.assign.ask.outcome = "applied";
            current.assign.ask.answeredAt = at;
        }

        if (applied.waitsForFolder && linked && project) {
            current.assign = {
                ...current.assign,
                folder: { source: linked.source.id, project, state: "waiting", since: at },
            };
        }
    });

    if (stale) {
        log.info({ meeting: record.id, formId: options.formId }, "answer is stale under the lock: nothing saved");
        return { ...applied, stale: true };
    }

    if (project && project !== record.project) {
        await deps.projectSet?.(store, record.id);
    }

    setOpen(store, record.id, applied.waitsForFolder ? "folder-wait" : undefined);

    // An answer from the CLI or the window settles the inbox question too: only the sweep withdrew it before, and the
    // sweep looks back 48 hours only, so an older question stayed "needs your answer" (MC17).
    if (options.formId === undefined && ask?.outcome === "pending") {
        await deps.inbox.cancel(ask.formId).catch((err: unknown) => {
            log.warn({ err, meeting: record.id, formId: ask.formId }, "the inbox question could not be withdrawn");
        });
    }

    log.debug({ meeting: record.id, project, labels: answer.labels, paired: applied.paired.length }, "answer applied");
    return applied;
}

/** One open step of one meeting: read the answer back, or look for the meeting in a source folder. */
async function advance(
    store: MeetingStore,
    meetingId: string,
    step: OpenSteps[string],
    deps: AssignDeps
): Promise<string> {
    const record = store.read(meetingId);

    if (!record) {
        setOpen(store, meetingId, undefined);
        return "gone";
    }

    if (step === "ask") {
        return advanceAsk(store, record, deps);
    }

    return advanceFolder(store, record, step, deps);
}

async function advanceAsk(store: MeetingStore, record: MeetingRecord, deps: AssignDeps): Promise<string> {
    const ask = record.assign?.ask;

    if (ask?.outcome !== "pending") {
        setOpen(store, record.id, undefined);
        return "closed";
    }

    if (record.project) {
        // A person set the project another way; the question is moot.
        await deps.inbox.cancel(ask.formId).catch((err: unknown) => log.warn({ err }, "cancel failed"));
        await store.update(
            record.id,
            { command: "assign sweep", change: "project question withdrawn (decision inbox): project set" },
            (current) => {
                if (current.assign?.ask) {
                    current.assign.ask.outcome = "cancelled";
                }
            }
        );
        setOpen(store, record.id, undefined);
        return "withdrawn";
    }

    const form = await deps.inbox.read(ask.formId);

    if (!form) {
        const config = await deps.config.read();
        const view = await viewProposals(store, record, deps);
        await deps.inbox.post({
            ...buildQuestion(view, config, ask),
            id: ask.formId,
            projectPath: store.folder(record.id),
        });
        return "pending";
    }

    if (form.status === "pending") {
        return "pending";
    }

    if (form.status === "answered") {
        const applied = await applyAnswer({
            store,
            record,
            answer: readAnswer(form.answers),
            deps,
            command: "assign answer",
            formId: ask.formId,
        });
        return applied.stale ? "stale" : "applied";
    }

    await store.update(
        record.id,
        { command: "assign sweep", change: `project question ${form.status} (decision inbox)` },
        (current) => {
            if (current.assign?.ask) {
                current.assign.ask.outcome = form.status === "timeout" ? "timeout" : "cancelled";
            }
        }
    );
    setOpen(store, record.id, undefined);
    return form.status;
}

/** Closes a folder step whose project is gone as declined, when the step still names that project. */
async function closeFolderOfGoneProject(store: MeetingStore, meetingId: string, project: string): Promise<string> {
    const renamed = "folder project renamed";

    if (store.read(meetingId)?.assign?.folder?.project !== project) {
        return renamed;
    }

    let closed = false;
    // Checked again under the record lock: a rename can land between the read and the write.
    await store.updateIf(
        meetingId,
        { command: "assign sweep", change: `folder not paired: no project ${project}` },
        (current) => {
            if (current.assign?.folder?.project === project) {
                current.assign.folder.state = "declined";
                closed = true;
            }
            return closed;
        }
    );

    if (!closed) {
        return renamed;
    }

    setOpen(store, meetingId, undefined);
    log.info({ meeting: meetingId, project }, "folder step closed: its project is gone");
    return "folder declined";
}

async function advanceFolder(
    store: MeetingStore,
    record: MeetingRecord,
    step: "folder-wait" | "folder-ask",
    deps: AssignDeps
): Promise<string> {
    const folder = record.assign?.folder;

    if (!folder || !isMeetingSourceId(folder.source)) {
        setOpen(store, record.id, undefined);
        return "closed";
    }

    if (step === "folder-ask" || folder.state === "asked") {
        setOpen(store, record.id, "folder-ask");
        const form = folder.formId ? await deps.inbox.read(folder.formId) : null;

        if (!form && folder.formId && folder.folder) {
            await postFolderQuestion(store, record, deps);
            return "pending";
        }

        if (form?.status === "pending") {
            return "pending";
        }

        const yes = form?.status === "answered" && form.answers.folder?.selectedChoices?.[0] === "folder:yes";

        if (yes && folder.folder) {
            try {
                await deps.config.addSourceFolder(folder.source, folder.project, folder.folder);
            } catch (error) {
                if (!(error instanceof UnknownProjectError)) {
                    throw error;
                }

                // The project left the config while the question was open: a yes cannot pair it. The step closes as
                // declined, unless a rename moved it to the new name meanwhile (the next sweep pairs that one).
                return closeFolderOfGoneProject(store, record.id, folder.project);
            }
        }

        await store.update(
            record.id,
            { command: "assign sweep", change: `folder ${yes ? "paired" : "not paired"}` },
            (current) => {
                if (current.assign?.folder) {
                    current.assign.folder.state = yes ? "paired" : "declined";
                }
            }
        );
        setOpen(store, record.id, undefined);
        return yes ? "folder paired" : "folder declined";
    }

    const config = await deps.config.read();

    if (deps.now() - Date.parse(folder.since) > config.global.assign.folderWaitDays * 24 * 3_600_000) {
        setOpen(store, record.id, undefined);
        return "folder wait expired";
    }

    const linked = await deps.source(record).catch(() => undefined);
    const folders = linked ? await linked.source.meetingFolders(linked.sourceMeetingId) : null;

    if (!folders || folders.length === 0) {
        return "waiting";
    }

    const paired = config.sources[folder.source].match[folder.project]?.folders ?? [];
    const known = folders.find((name) => paired.some((one) => one.toLowerCase() === name.toLowerCase()));

    if (known) {
        await store.update(record.id, { command: "assign sweep", change: `in paired folder "${known}"` }, (current) => {
            if (current.assign?.folder) {
                current.assign.folder.state = "paired";
                current.assign.folder.folder = known;
            }
        });
        setOpen(store, record.id, undefined);
        return "in paired folder";
    }

    const found = folders[0]!;
    const formId = `meetings-folder-${record.id}-${deps.now().toString(36)}`;
    await store.update(record.id, { command: "assign sweep", change: `asked to pair folder "${found}"` }, (current) => {
        if (current.assign?.folder) {
            current.assign.folder.state = "asked";
            current.assign.folder.folder = found;
            current.assign.folder.formId = formId;
        }
    });
    setOpen(store, record.id, "folder-ask");
    await postFolderQuestion(store, store.read(record.id)!, deps);
    return "folder asked";
}

async function postFolderQuestion(store: MeetingStore, record: MeetingRecord, deps: AssignDeps): Promise<void> {
    const folder = record.assign!.folder!;
    const found = folder.folder!;
    const formId = folder.formId!;
    await deps.inbox.post({
        id: formId,
        source: "meetings",
        projectPath: store.folder(record.id),
        items: [
            {
                id: "folder",
                promptMarkdown:
                    `**The meeting "${record.title}" (${folder.project}) is now in the ${folder.source} folder ` +
                    `"${found}".** Pair that folder with ${folder.project}, so later meetings in it go there without a question?`,
                choices: [
                    { id: "folder:yes", label: `Yes, pair "${found}" with ${folder.project}` },
                    { id: "folder:no", label: "No" },
                ],
            },
        ],
    });
}

/** Whether a question or a folder step still waits on some meeting: the watcher must run to read it back. */
export function hasOpenAssignSteps(store: MeetingStore): boolean {
    return Object.keys(readState(store).open).length > 0;
}

/**
 * "Ask each time" at the moment a meeting ends, from the two places every end goes through: the recorder process
 * after its stop (`record run`, whoever started the recording) and a source link that gives the meeting its end
 * (`new --source`, `link`). So a meeting is asked about whether or not the watcher runs. It asks exactly as the sweep
 * would: once per meeting (the record claims the question under its lock), and only for a meeting that ended after
 * the sweep's start mark; when no sweep ran yet, the mark is this meeting's end. Never throws: a failure, or an end
 * the record does not show, is a warning that names the meeting.
 */
export async function askAtMeetingEnd(
    store: MeetingStore,
    meetingId: string,
    deps: AssignDeps = defaultAssignDeps()
): Promise<{ outcome: string; formId?: string }> {
    try {
        const config = await deps.config.read();

        if (!config.global.assign.ask) {
            return { outcome: "ask each time is off" };
        }

        const record = store.read(meetingId);

        if (!record) {
            log.warn({ meeting: meetingId }, "a meeting ended but its record is gone, so no project question is asked");
            return { outcome: "gone" };
        }

        if (!record.end && record.recording?.status !== "stopped") {
            log.warn(
                { meeting: meetingId, status: record.recording?.status },
                "a meeting ended but its record does not show the end, so no project question is asked until a sweep sees it"
            );
            return { outcome: "not ended" };
        }

        const now = deps.now();
        const since = Date.parse(
            readState(store).since ?? markAssignStart(store, new Date(Math.min(now, endedAt(record))))
        );

        if (endedAt(record) < since) {
            log.debug({ meeting: meetingId, since: new Date(since).toISOString() }, "ended before ask each time began");
            return { outcome: "ended before ask each time began" };
        }

        const asked = await askMeeting(store, record, deps);
        log.debug({ meeting: meetingId, ...asked }, "ask at meeting end");
        return asked.formId ? { outcome: "asked", formId: asked.formId } : { outcome: asked.skipped ?? "not asked" };
    } catch (err) {
        log.warn(
            { err, meeting: meetingId },
            "asking for the project at the meeting's end failed; a later sweep (the watcher, or assign sweep) tries again"
        );
        return { outcome: "failed" };
    }
}

/** Meeting ids carry their local start (`2026-11-04_15-08-…`): the folders that started after `since`. */
export function recentMeetingIds(store: MeetingStore, since: number): string[] {
    if (!existsSync(store.root)) {
        return [];
    }

    return readdirSync(store.root).filter((name) => {
        const match = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})/.exec(name);

        if (!match) {
            return false;
        }

        const [, y, mo, d, h, mi] = match.map(Number);
        return new Date(y!, mo! - 1, d, h, mi).getTime() >= since;
    });
}

export interface SweepResult {
    asked: string[];
    advanced: Array<{ meeting: string; outcome: string }>;
}

/**
 * The form of each record whose project question still waits, while the record's file is the one it was read from. A
 * sweep then asks only the inbox. Eleven questions open for weeks cost 0.3 s of CPU on every look, because each record
 * was parsed twice (2026-12-30).
 */
const waitingForms = new FileIdentityCache<string>({ limit: 10_000 });

/**
 * One pass of "ask each time": read back every open question and folder step, then ask about each recent meeting
 * that ended with no project after the first sweep ran (`markAssignStart`). Runs on each watcher look and as `tools meetings assign sweep`. Never throws for one
 * meeting: a failure is logged and the next look tries again.
 */
export async function assignSweep(store: MeetingStore, deps: AssignDeps = defaultAssignDeps()): Promise<SweepResult> {
    const result: SweepResult = { asked: [], advanced: [] };

    for (const [meetingId, step] of Object.entries(readState(store).open)) {
        const path = store.path(meetingId);
        // Before the read, so a write during it leaves a newer identity and the next sweep reads the record again.
        const identity = fileIdentity(path);
        const asked = step === "ask" ? waitingForms.get(path, identity) : undefined;

        try {
            if (asked !== undefined && (await deps.inbox.read(asked))?.status === "pending") {
                continue;
            }

            const record = store.read(meetingId);

            if (isDuplicate(record)) {
                setOpen(store, meetingId, undefined);
                continue;
            }

            const outcome = await advance(store, meetingId, step, deps);
            const formId = record?.assign?.ask?.formId;

            if (step === "ask" && outcome === "pending" && identity && formId) {
                waitingForms.set(path, identity, formId);
            }

            if (outcome !== "pending" && outcome !== "waiting") {
                result.advanced.push({ meeting: meetingId, outcome });
            }
        } catch (err) {
            log.warn({ err, meeting: meetingId, step }, "assign step failed");
        }
    }

    const config = await deps.config.read();

    if (!config.global.assign.ask) {
        return result;
    }

    const now = deps.now();
    const since = Date.parse(readState(store).since ?? markAssignStart(store, new Date(now)));

    const retryFailedMin = config.global.assign.retryFailedMin;

    for (const id of recentMeetingIds(store, now - config.global.assign.lookbackHours * 3_600_000)) {
        const record = store.read(id);
        if (isDuplicate(record)) {
            continue;
        }

        if (record?.assign?.ask?.outcome === "pending" && !readState(store).open[id]) {
            setOpen(store, id, "ask");
            try {
                await advance(store, id, "ask", deps);
            } catch (err) {
                log.warn({ err, meeting: id }, "recovering a pending project question failed");
            }
        }

        if (!record || endedAt(record) < since || skipReason({ record, store, now, retryFailedMin })) {
            continue;
        }

        try {
            const asked = await askMeeting(store, record, deps);

            if (asked.formId) {
                result.asked.push(id);
            }
        } catch (err) {
            log.warn({ err, meeting: id }, "asking for the project failed");
        }
    }

    return result;
}
