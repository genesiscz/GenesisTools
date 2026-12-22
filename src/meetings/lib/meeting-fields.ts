import type { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import type { DecisionActor, MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
/** What `set` changes on a meeting; a field left out stays as it is. */
import { type MeetingSeats, meetingSeatsSchema } from "@genesiscz/utils/meetings/seats";
import type { UnsetSpeakerFields } from "./decision-actions";
import { callerActor, type Decided, DecisionJournal } from "./decision-journal";
import { requestAfterProject } from "./engine-jobs/request";
import { resolveProject } from "./project";

export interface MeetingFieldsChange {
    title?: string;
    seats?: MeetingSeats;
    seatsIfAbsent?: true;
    unset?: UnsetSpeakerFields;
    project?: string;
    /** Added to the meeting and to its project's labels. */
    labels?: string[];
    /** Removed from the meeting; each must be a label the meeting carries. */
    unlabel?: string[];
}

/** Every field of `MeetingFieldsChange`: the mapped type refuses to compile until a new field is listed here too. */
const MEETING_FIELDS: { [K in keyof Required<MeetingFieldsChange>]: K } = {
    project: "project",
    title: "title",
    seats: "seats",
    seatsIfAbsent: "seatsIfAbsent",
    unset: "unset",
    labels: "labels",
    unlabel: "unlabel",
};

/**
 * The fields a `set` action or another caller's object changes, every one `setMeetingFields` takes and none it does
 * not. The service's set adapter copied project, title and labels by hand and dropped `seats`, so every native seating
 * save failed with "Nothing to set" while the service answered.
 */
export function meetingFieldsChange(source: MeetingFieldsChange): MeetingFieldsChange {
    const change: MeetingFieldsChange = {};

    for (const key of Object.values(MEETING_FIELDS)) {
        copyField(change, source, key);
    }

    return change;
}

function copyField<K extends keyof MeetingFieldsChange>(
    change: MeetingFieldsChange,
    source: MeetingFieldsChange,
    key: K
): void {
    const value = source[key];

    if (value) {
        change[key] = value;
    }
}

/**
 * `set` for every door (the CLI and the node-repl toolset): the meeting's title, project and labels. A change that would
 * change nothing is refused before anything is written (no field, or a label to remove that the meeting does not carry,
 * MC13), so no history line and no project label says it did. The two doors had their own copies, and the refusal
 * reached only the CLI's (R2-MC7).
 */
export async function setMeetingFields(options: {
    store: MeetingStore;
    config: MeetingsConfigStore;
    record: MeetingRecord;
    change: MeetingFieldsChange;
    /** Never prompt for a near-miss project name (an agent, `--yes`). */
    quiet?: boolean;
    /** Who sets them; this process's caller (an agent, else a person at the command line) when absent. */
    actor?: DecisionActor;
    reason?: string;
    onApplied?: (snapshot: { before: MeetingRecord; after: MeetingRecord }) => void;
}): Promise<{ record: MeetingRecord; changes: string[]; decided: Decided }> {
    const { store, config, record, change } = options;
    const seats = change.seats && meetingSeatsSchema.parse(change.seats);
    const labels = change.labels ?? [];
    const unlabel = change.unlabel ?? [];

    if (change.unset?.includes("seats") && (change.seats || change.seatsIfAbsent)) {
        throw new Error("Cannot both set and unset seats.");
    }
    if (
        !change.unset?.length &&
        !change.seats &&
        !change.project &&
        !change.title &&
        labels.length === 0 &&
        unlabel.length === 0
    ) {
        throw new Error("Nothing to set: give a project, a title, labels to add or labels to remove.");
    }

    const absent = unlabel.filter((label) => !record.labels.some((has) => has.toLowerCase() === label.toLowerCase()));

    if (absent.length > 0) {
        throw new Error(
            `${record.id} has no label ${absent.map((one) => `"${one}"`).join(", ")}. Its labels: ${record.labels.join(", ") || "none"}`
        );
    }

    const project = change.project
        ? (await resolveProject({ config, flag: change.project, ...(options.quiet ? { quiet: true } : {}) })).project
        : undefined;
    const target = project ?? record.project;

    if (target && labels.length > 0) {
        await config.setProjectLabels(target, { add: labels });
    }

    const changes = [
        project ? `project ${project}` : "",
        change.title ? `title "${change.title}"` : "",
        change.seats ? "seats and microphone groups" : "",
        ...(change.unset ?? []).map((field) => `unset ${field}`),
        labels.length > 0 ? `labels + ${labels.join(", ")}` : "",
        unlabel.length > 0 ? `labels - ${unlabel.join(", ")}` : "",
    ].filter(Boolean);
    // Through the decision journal, so the history says who set them and an Undo puts the old values back (G42, G64).
    const decided = await new DecisionJournal({
        store,
        ...(options.onApplied ? { onApplied: options.onApplied } : {}),
    }).apply({
        meeting: record.id,
        action: {
            kind: "set",
            ...(seats ? { seats } : {}),
            ...(change.unset?.length ? { unset: change.unset } : {}),
            ...(change.seatsIfAbsent ? { seatsIfAbsent: true } : {}),
            ...(project ? { project } : {}),
            ...(change.title ? { title: change.title } : {}),
            ...(labels.length > 0 ? { labels } : {}),
            ...(unlabel.length > 0 ? { unlabel } : {}),
        },
        actor: options.actor ?? callerActor(),
        ...(options.reason ? { reason: options.reason } : {}),
    });

    // As a yes to the project question does (ADR 0096): the project brings its people, terms and voices.
    if (project && project !== record.project) {
        await requestAfterProject(store, record.id);
    }

    return { record: store.read(record.id) ?? record, changes, decided };
}

/**
 * A project's labels for every door: read them, or add and remove some. Reading or removing needs a known project, so a
 * typo never reads as "no labels"; adding may add the project, as `projects add` would.
 */
export async function projectLabels(options: {
    config: MeetingsConfigStore;
    project: string;
    add?: string[];
    remove?: string[];
}): Promise<string[]> {
    const { config, project } = options;
    const projects = (await config.read()).projects;
    const adds = (options.add?.length ?? 0) > 0;

    if (!projects[project] && !adds) {
        throw new Error(`No project ${project}. The known ones: ${Object.keys(projects).join(", ") || "none"}`);
    }

    if (!adds && (options.remove?.length ?? 0) === 0) {
        return projects[project]?.labels ?? [];
    }

    return config.setProjectLabels(project, { add: options.add ?? [], remove: options.remove ?? [] });
}
