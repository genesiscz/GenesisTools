import { formatAgentInstructions } from "@genesiscz/utils/ai/agent-instructions";
import { toolCommand } from "@genesiscz/utils/cli";
import { formatBytes, formatClock } from "@genesiscz/utils/format";
import {
    type RmCaller,
    type RmRequest,
    type RmRequestLive,
    type RmRequestStatus,
    type RmRequestTarget,
    type RmTargetLiveState,
    requestBatchIds,
    requestLive,
    requestsAlsoNaming,
    ruledLine,
} from "@genesiscz/utils/rm";
import { stripAnsi } from "@genesiscz/utils/string";
import { type DotStatusKind, formatDotStatus, truncateDisplay } from "@genesiscz/utils/table";
import pc from "picocolors";
import {
    displayContext,
    formatAgeCell,
    freesNote,
    LOST_COPY_CAUSE,
    middleCut,
    type SizedPath,
    shortRmPath,
    tailCut,
} from "./display";

/** One request as the listing shows it: its live state on disk, its sizes, and the other requests naming its paths. */
export interface RequestView {
    request: RmRequest;
    live: RmRequestLive;
    /** Bytes per entry of `request.targets`; undefined when not measured. */
    sizes: (number | undefined)[];
    /** What deleting each entry frees, when the measurement pass could tell. */
    freeable: (number | undefined)[];
    /** Other pending requests that name one of this request's in-place paths (none for a closed request). */
    alsoIn: string[];
    /** Paths of an open request that a rule covers now: the next sweep deletes them without a person. */
    covered: Array<{ path: string; rule: string; reason: string }>;
}

export interface RequestViewDeps {
    present?: (path: string) => boolean;
    sizeOf: (request: RmRequest, target: RmRequestTarget) => number | undefined;
    freeableOf?: (request: RmRequest, target: RmRequestTarget) => number | undefined;
    /** Which paths of an open request a rule covers now (read only); none when absent. */
    coverage?: (request: RmRequest) => Array<{ path: string; rule: string; reason: string }>;
}

export function buildRequestViews(requests: readonly RmRequest[], deps: RequestViewDeps): RequestView[] {
    const pending = requests.filter((request) => request.status === "pending");
    return requests.map((request) => {
        const inPlace = request.targets.filter((target) => !target.stored).map((target) => target.path);
        const also = request.status === "pending" ? requestsAlsoNaming(inPlace, request.id, pending) : new Map();
        return {
            request,
            live: requestLive(request, deps.present),
            sizes: request.targets.map((target) => deps.sizeOf(request, target)),
            freeable: request.targets.map((target) => deps.freeableOf?.(request, target)),
            alsoIn: [...new Set([...also.values()].flat())].sort(),
            covered: request.status === "pending" ? (deps.coverage?.(request) ?? []) : [],
        };
    });
}

export interface RequestListOptions {
    now: Date;
    /** Who reads the list: an agent gets the agent's footer. */
    caller: RmCaller;
    /** A flat list in this order instead of groups per session. */
    sort?: "age" | "size";
    /** One row per path instead of one per request. */
    paths?: boolean;
}

const PATH_MAX = 40;

const WHY_MAX = 36;

const NO_RULE_LEGEND = "no rule = not a preset, not the asker's scratch or own files, not in a trusted root";

const LOST_LEGEND = `copy lost = the set-aside copy is gone: ${LOST_COPY_CAUSE}`;

function sum(values: readonly (number | undefined)[]): number | undefined {
    const known = values.filter((value): value is number => value !== undefined);
    return known.length === 0 ? undefined : known.reduce((total, value) => total + value, 0);
}

function sizeCell(bytes: number | undefined): string {
    return (bytes === undefined ? "-" : formatBytes(bytes)).padStart(9);
}

function sizedPaths(view: RequestView): SizedPath[] {
    return view.sizes.map((bytes, index) => ({ bytes, freeable: view.freeable[index] }));
}

/** What a delete of the whole request frees, else its size: what `--sort size` orders by. */
function freedSize(view: RequestView): number {
    return sum(view.sizes.map((bytes, index) => view.freeable[index] ?? bytes)) ?? -1;
}

/** The "frees ..." column after a size, padded to the widest of the list; nothing when no row has one. */
function noteCell(note: string | null, width: number): string {
    return width === 0 ? "" : `  ${pc.yellow((note ?? "").padEnd(width))}`;
}

function pathNote(view: RequestView, index: number): string | null {
    return freesNote([{ bytes: view.sizes[index], freeable: view.freeable[index] }]);
}

function widest(notes: readonly (string | null)[]): number {
    return Math.max(0, ...notes.map((note) => note?.length ?? 0));
}

function ageCell(createdAt: string, now: Date): string {
    const age = formatAgeCell(createdAt, now);
    const text = age.text.padStart(4);
    return age.level === "old" ? pc.red(text) : age.level === "day" ? pc.yellow(text) : text;
}

const TARGET_STATE: Record<RmTargetLiveState, { kind: DotStatusKind; label: string }> = {
    aside: { kind: "dim", label: "aside" },
    "in-place": { kind: "dim", label: "in place" },
    "came-back": { kind: "warn", label: "came back" },
    "copy-lost": { kind: "err", label: "copy lost" },
    gone: { kind: "warn", label: "gone" },
};

/** A closed request shows its status, never what is on disk now: an approved request's copy is gone by design. */
const CLOSED_STATE: Record<Exclude<RmRequestStatus, "pending">, { kind: DotStatusKind; label: string }> = {
    approved: { kind: "ok", label: "approved" },
    denied: { kind: "dim", label: "denied" },
    expired: { kind: "dim", label: "expired" },
    gone: { kind: "dim", label: "gone" },
    ruled: { kind: "ok", label: "ruled" },
};

function isOpen(view: RequestView): boolean {
    return view.request.status === "pending";
}

function stateOf(view: RequestView): { kind: DotStatusKind; label: string } {
    const { request, live } = view;
    return request.status !== "pending"
        ? CLOSED_STATE[request.status]
        : live.state === "waiting"
          ? { kind: "dim" as const, label: live.inPlace === 0 ? "aside" : live.aside === 0 ? "in place" : "mixed" }
          : TARGET_STATE[live.state];
}

function stateCell(view: RequestView): string {
    const { kind, label } = stateOf(view);
    return formatDotStatus(kind, label.padEnd(9));
}

/** What each state word of an open request means, for the legend above the `tools rm approve` picker. */
const STATE_MEANING: Record<string, string> = {
    aside: "moved out of the way, waiting (approve trashes it, deny puts it back)",
    "in place": "still where it was (unsaved work, another volume); approve trashes it",
    mixed: "some paths aside, some in place",
    "came back": "the path exists again beside its aside copy",
    "copy lost": "the aside copy is gone",
    gone: "the path is gone already",
};

/** One path's cell: its live state while the request is open; once closed, what the person decided for it. */
function targetStateCell(view: RequestView, index: number): string {
    const { request } = view;
    const path = request.targets[index]?.path ?? "";
    const { kind, label } =
        request.status === "pending"
            ? TARGET_STATE[view.live.targets[index] ?? "gone"]
            : request.decided?.approved.includes(path)
              ? CLOSED_STATE.approved
              : request.decided?.denied.includes(path)
                ? CLOSED_STATE.denied
                : CLOSED_STATE[request.status];
    return formatDotStatus(kind, label.padEnd(9));
}

function decidedText(request: RmRequest): string | null {
    if (!request.decidedAt) {
        return null;
    }

    const approved = request.decided?.approved.length ?? 0;
    return `${approved} approved ${formatClock(request.decidedAt, { date: "short" })} via ${request.decidedVia ?? "?"}`;
}

/**
 * The row's short form of a decision so far: "approved 4, Oct 31", "denied 2, Nov 1". A pending request shows what
 * was decided in part (approved some, or denied with a copy still waiting to go home). A close that decided no path
 * (prune, an expiry, nothing left) reads "closed Nov 1". A record older than `decided` counts its paths.
 */
function decidedShort(request: RmRequest): string {
    if (!request.decidedAt) {
        return "";
    }

    const date = formatClock(request.decidedAt, { date: "short" }).split(",")[0] ?? "";
    const approved = request.decided?.approved.length ?? 0;
    const denied = request.decided?.denied.length ?? 0;

    if (request.status === "pending") {
        return approved > 0 ? `approved ${approved}, ${date}` : denied > 0 ? `denied ${denied}, ${date}` : "";
    }

    if (request.status === "approved") {
        return `approved ${approved || request.targets.length}, ${date}`;
    }

    if (request.status === "denied") {
        return `denied ${denied || request.targets.length}, ${date}`;
    }

    return `closed ${date}`;
}

function whyText(view: RequestView): string {
    const rules = [...new Set(view.request.targets.map((target) => target.rule))].filter((rule) => rule !== "default");
    const covering = [...new Set(view.covered.map((entry) => entry.rule))];
    const parts = [
        decidedShort(view.request),
        covering.length > 0 ? `${covering.join(",")}: closes at the sweep` : "",
        rules.join(","),
        isOpen(view) && view.live.state === "waiting" && view.live.gone > 0 ? `${view.live.gone} gone` : "",
        view.alsoIn.length > 0 ? `same path as ${view.alsoIn.join(" ")}` : "",
    ].filter((part) => part !== "");
    return parts.join(" · ");
}

function whyCell(view: RequestView): string {
    const text = whyText(view);
    return text === "" ? "" : truncateDisplay(text, WHY_MAX);
}

function sessionKey(request: RmRequest): string {
    return request.caller?.sessionId ?? "person";
}

function requestRow(view: RequestView, now: Date, withSession: boolean, noteWidth: number): string {
    const { request } = view;
    const first = request.targets[0];
    const path = first ? shortRmPath(first.path, displayContext(request.caller), { max: PATH_MAX }) : "-";
    const more = request.targets.length > 1 ? ` +${request.targets.length - 1}` : "";
    const why = whyCell(view);
    const session = withSession ? `${sessionKey(request).slice(0, 8).padEnd(8)}  ` : "";
    return (
        `    ${pc.bold(request.id)}  ${session}${ageCell(request.createdAt, now)}  ${sizeCell(sum(view.sizes))}` +
        `${noteCell(freesNote(sizedPaths(view)), noteWidth)}  ${stateCell(view)}  ${path}${more}${why ? `  ${pc.dim(why)}` : ""}`
    );
}

/** The `tools rm approve` picker's own columns before a row: clack's bar, the checkbox and their spaces. */
export const PICKER_GUTTER = 6;

/** The narrowest a picker row's path gets when the terminal leaves less: the file name stays readable. */
const PICKER_PATH_MIN = 12;

export interface PickerRowOptions {
    view: RequestView;
    now: Date;
    /** The terminal's width: the row fits in it with the picker's own gutter. */
    columns: number;
}

/**
 * One request as a line of the `tools rm approve` picker, fitted to `columns`: id, how long ago it was asked, size,
 * state, the path, then a note. The path takes the room the other columns leave, so a wide terminal shows it whole
 * (2026-11-09: a 25 MB request read `~/Tresors/Projects/LEFTEQ/vitr…/vitrinka` with half the row empty); the note
 * gets what is left after it.
 */
export function renderPickerRow({ view, now, columns }: PickerRowOptions): string {
    const { request } = view;
    const first = request.targets[0];
    const age = formatAgeCell(request.createdAt, now);
    const ageText = `${age.text} ago`.padStart(8);
    const ageShown = age.level === "old" ? pc.red(ageText) : age.level === "day" ? pc.yellow(ageText) : ageText;
    const frees = freesNote(sizedPaths(view));
    const head = `${pc.bold(request.id)}  ${ageShown}  ${sizeCell(sum(view.sizes))}${noteCell(frees, frees?.length ?? 0)}  ${stateCell(view)}  `;
    const more = request.targets.length > 1 ? `  +${request.targets.length - 1} more` : "";
    const room = columns - PICKER_GUTTER - stripAnsi(head).length - more.length;
    const path = first
        ? shortRmPath(first.path, displayContext(request.caller), {
              max: Math.max(PICKER_PATH_MIN, room),
              cut: tailCut,
          })
        : "-";
    const note = whyText(view);
    const left = room - path.length - 2;
    const noteShown = note !== "" && left >= 12 ? `  ${pc.dim(truncateDisplay(note, left))}` : "";
    return `${head}${path}${more}${noteShown}`;
}

/** The lines above the picker: what its columns are, and what each state word on its rows means. */
export function renderPickerLegend(views: readonly RequestView[]): string[] {
    const states = [...new Set(views.map((view) => stateOf(view).label))].filter((label) => STATE_MEANING[label]);
    return [
        "Each row: id · asked how long ago · size · state · path (+ more paths) · note (earlier decisions, the rule that asked)",
        ...states.map((label) => `${label}: ${STATE_MEANING[label]}`),
    ];
}

function pathRows(view: RequestView, now: Date, noteWidth: number): string[] {
    const { request } = view;
    return request.targets.map((target, index) => {
        const rule = target.rule === "default" ? "" : `  ${pc.dim(target.rule)}`;
        return (
            `    ${pc.bold(request.id)}  ${ageCell(request.createdAt, now)}  ${sizeCell(view.sizes[index])}` +
            `${noteCell(pathNote(view, index), noteWidth)}  ${targetStateCell(view, index)}  ${shortRmPath(target.path, displayContext(request.caller), { max: PATH_MAX })}${rule}`
        );
    });
}

/**
 * The head line and what needs a look, both from the open requests only and from what is on disk now: a path that
 * is gone counts as neither in place nor aside, and a lost copy's bytes are not aside. Closed ones (`--all`) are
 * only counted.
 */
function summaryLines(allViews: readonly RequestView[], now: Date): string[] {
    const views = allViews.filter(isOpen);
    const closed = allViews.length - views.length;
    const targets = views.flatMap((view) =>
        view.request.targets.map((_, index) => ({
            state: view.live.targets[index] ?? "gone",
            bytes: view.sizes[index],
        }))
    );
    const asideBytes =
        sum(targets.filter(({ state }) => state === "aside" || state === "came-back").map(({ bytes }) => bytes)) ?? 0;
    const inPlace = targets.filter(({ state }) => state === "in-place").length;
    const oldest = views.reduce(
        (min, view) => (view.request.createdAt < min ? view.request.createdAt : min),
        now.toISOString()
    );
    const paths = `${targets.length} path${targets.length === 1 ? "" : "s"}`;
    const counts = [`${views.length} open`, closed > 0 ? `${closed} closed` : ""].filter((part) => part !== "");
    const disk =
        views.length > 0
            ? [
                  paths,
                  `${formatBytes(asideBytes)} aside`,
                  `${inPlace} in place`,
                  `oldest ${formatAgeCell(oldest, now).text}`,
              ]
            : [];
    const head = `${pc.bold("rm requests")}  ${[...counts, ...disk].join(" · ")}`;
    const ids = (state: RmRequestLive["state"]) =>
        views.filter((view) => view.live.state === state).map((view) => view.request.id);
    const twice = [
        ...new Set(
            views
                .filter((view) => view.alsoIn.length > 0)
                .map((view) => [view.request.id, ...view.alsoIn].sort().join(" = "))
        ),
    ];
    const look = [
        ids("gone").length > 0 ? `${ids("gone").length} gone (${ids("gone").join(" ")})` : "",
        ids("copy-lost").length > 0 ? `${ids("copy-lost").length} copy lost (${ids("copy-lost").join(" ")})` : "",
        ids("came-back").length > 0 ? `${ids("came-back").length} came back (${ids("came-back").join(" ")})` : "",
        twice.length > 0 ? `${twice.length} asked twice (${twice.join(", ")})` : "",
    ].filter((part) => part !== "");
    const ruled = views.filter((view) => view.covered.length > 0);
    const sweep =
        ruled.length > 0
            ? `${pc.green("A rule covers:")} ${ruled
                  .map(
                      (view) =>
                          `${view.request.id} (${[...new Set(view.covered.map((entry) => entry.rule))].join(", ")})`
                  )
                  .join(
                      " "
                  )}; the next sweep deletes ${ruled.length === 1 ? "its paths" : "their paths"} without you (${toolCommand("rm")} drain sweeps now)`
            : "";
    return [
        head,
        ...(look.length > 0 ? [`${pc.yellow("Needs a look:")} ${look.join(" · ")}`] : []),
        ...(sweep ? [sweep] : []),
    ];
}

function footerLines(views: readonly RequestView[], caller: RmCaller): string[] {
    const rm = toolCommand("rm");
    // An agent reads its next steps as the FOR AGENTS block every instruction for an agent uses (ADR 0049).
    const footer = caller.isInAgent
        ? formatAgentInstructions({
              severity: "info",
              stop: false,
              text: `The user approves: ! ${rm} approve <id>   Open their window: ${rm} ask <id> (background)   Cancel your own: ${rm} deny <id>   Detail: ${rm} requests <id>`,
          })
        : `Approve: ${rm} approve <id>   Detail: ${rm} requests <id>   Close gone and expired: ${rm} prune`;
    const anyDefault = views.some((view) => view.request.targets.some((target) => target.rule === "default"));
    const anyLost = views.some((view) => isOpen(view) && view.live.targets.includes("copy-lost"));
    return [
        ...footer.split("\n"),
        ...(anyDefault ? [pc.dim(NO_RULE_LEGEND)] : []),
        ...(anyLost ? [pc.red(LOST_LEGEND)] : []),
    ];
}

/** The listing: a summary, then one group per asking session (newest first), then the next commands. */
export function renderRequestList(views: readonly RequestView[], options: RequestListOptions): string[] {
    const { now } = options;
    const lines = [...summaryLines(views, now), ""];
    const noteWidth = widest(
        options.paths
            ? views.flatMap((view) => view.sizes.map((_, index) => pathNote(view, index)))
            : views.map((view) => freesNote(sizedPaths(view)))
    );
    const rows = (view: RequestView, withSession: boolean) =>
        options.paths ? pathRows(view, now, noteWidth) : [requestRow(view, now, withSession, noteWidth)];

    if (options.sort) {
        const sorted = [...views].sort((a, b) =>
            options.sort === "size"
                ? freedSize(b) - freedSize(a)
                : a.request.createdAt.localeCompare(b.request.createdAt)
        );
        lines.push(...sorted.flatMap((view) => rows(view, true)));
        lines.push("");
    } else {
        const groups = new Map<string, RequestView[]>();

        for (const view of [...views].sort((a, b) => b.request.createdAt.localeCompare(a.request.createdAt))) {
            const key = sessionKey(view.request);
            groups.set(key, [...(groups.get(key) ?? []), view]);
        }

        for (const [key, group] of groups) {
            const caller = group[0]?.request.caller ?? null;
            const who = [caller?.agent ?? "person", caller?.project].filter(Boolean).join(" · ");
            const title = middleCut(caller?.sessionTitle ?? "(no title)", 40);
            const size = sum(group.flatMap((view) => view.sizes));
            const count = `${group.length} request${group.length === 1 ? "" : "s"}`;
            const frees = freesNote(group.flatMap(sizedPaths));
            lines.push(
                `  ${pc.bold(key.slice(0, 8))} ${title} · ${who}   ${pc.dim(`${count} · ${size === undefined ? "-" : formatBytes(size)}${frees ? `, ${frees}` : ""}`)}`
            );
            lines.push(...group.flatMap((view) => rows(view, false)));
            lines.push("");
        }
    }

    return [...lines, ...footerLines(views, options.caller)];
}

/** The long form of one request: every path with its stored copy, rule and reason, and the decision so far. */
export function renderRequestDetail(view: RequestView, now: Date): string[] {
    const { request } = view;
    const caller = request.caller;
    const asked = `${formatClock(request.createdAt, { date: "short" })} (${formatAgeCell(request.createdAt, now).text} ago)`;
    const by = caller
        ? [
              caller.agent,
              caller.sessionId,
              caller.sessionTitle ? `"${caller.sessionTitle}"` : null,
              caller.project,
              caller.branch,
          ]
              .filter(Boolean)
              .join(" · ")
        : "a person";
    const lines = [
        `${pc.bold(request.id)}  ${request.kind}  ${request.status}  asked ${asked}`,
        `  by       ${by}`,
        `  why      ${request.reason ?? pc.dim("(no reason given)")}`,
    ];
    const decided = decidedText(request);

    if (decided) {
        const denied = request.decided?.denied.length ?? 0;
        const batches = requestBatchIds(request);
        lines.push(
            `  decided  ${decided}, ${denied} denied${batches.length > 0 ? `; batches ${batches.join(", ")}` : ""}`
        );
    }

    if (request.deniedNote) {
        lines.push(`  note     ${request.deniedNote}`);
    }

    for (const entry of request.ruled ?? []) {
        lines.push(`  ruled    ${entry.path}: ${ruledLine(entry.rule, entry.reason)}`);
    }

    const total = freesNote(sizedPaths(view));

    if (total && request.targets.length > 1) {
        lines.push(`  size     ${formatBytes(sum(view.sizes) ?? 0)}, ${total}`);
    }

    lines.push("  paths");
    const noteWidth = widest(request.targets.map((_, index) => pathNote(view, index)));

    request.targets.forEach((target, index) => {
        lines.push(
            `    ${targetStateCell(view, index)} ${sizeCell(view.sizes[index])}${noteCell(pathNote(view, index), noteWidth)}  ${target.path}`
        );
        lines.push(pc.dim(`        ${target.rule}: ${target.reason}`));

        if (target.stored && request.status === "pending" && view.live.targets[index] === "copy-lost") {
            lines.push(pc.red(`        gone: ${LOST_COPY_CAUSE} (it waited at ${target.stored})`));
        } else if (target.stored) {
            lines.push(pc.dim(`        stored at ${target.stored}`));
        }

        const covered = view.covered.find((entry) => entry.path === target.path);

        if (covered) {
            lines.push(
                pc.green(`        rule ${covered.rule} covers it now: ${covered.reason}; the next sweep deletes it`)
            );
        }
    });

    return lines;
}
