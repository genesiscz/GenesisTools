import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import type { Evaluator } from "@genesiscz/utils/ai/evaluation/service";
import { abortableSleep } from "@genesiscz/utils/async";
import { TemporaryArtifacts } from "@genesiscz/utils/fs/temporary-artifacts";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { OperationBudget } from "@genesiscz/utils/operation-budget";
import { z } from "zod";
import { assistTask } from "../decision/assist";
import { awaitCondition } from "../decision/await";
import { chooseCandidate } from "../decision/chooser";
import { judgeOutcome } from "../decision/decisions";
import { fillForm } from "../decision/fill";
import { type ControlDriver, NativeControlDriver } from "../decision/native";
import {
    candidatesFor,
    elementLabel,
    hasAncestorRole,
    type Observation,
    type ObservedWindow,
    observationSchema,
    primaryWebArea,
    sameScope,
} from "../decision/observation";
import { NativeObservationSource } from "../decision/observation-source";
import { authenticationBarrier } from "../decision/recovery";
import { runNativeSequence } from "../decision/sequence";
import { ControlSession } from "../decision/session";
import { resolveVisualTarget, type VisualObservation, visualObservationSchema } from "../decision/visual";
import { regionsCoveredByElements } from "../decision/visual-merge";
import { replayWorkflow } from "../decision/workflow";
import { evaluateControl } from "../model-policy";
import {
    actArguments,
    expectedValueArgs,
    pinArguments,
    type SeeRequest,
    seeArguments,
    webActivationKey,
    webDispatchArguments,
    withElement,
} from "../native-protocol";
import { type AxResult, runAxAsync } from "../runner";
import { diffSnapshots, type SnapshotDiff } from "../snapshot-diff";
import { LiveSession } from "./live";
import { LiveBridge, UNSTABLE_OBSERVATION } from "./live-bridge";
import type { ConfirmAdapter } from "./live-confirm";
import { liveOptions } from "./live-contract";
import type { LiveDecisionAdapter } from "./live-decision";
import type { PlanMemory } from "./live-memory";
import type { PlannerFactory } from "./live-planner";
import type { ChoiceProvider } from "./live-provider";
import type { StatusAdapter } from "./live-status";
import type { VisionFactory } from "./live-vision";
import { NativeMenuSession } from "./menu";
import { type ComputerArgs, type ComputerCall, type ComputerMethod, computerSchemas } from "./schemas";

function parseCall<M extends ComputerMethod>(
    method: M,
    input: ComputerCall<M>
): {
    options: ComputerArgs<M>;
    signal?: AbortSignal;
} {
    const { signal, ...args } = input;
    signal?.throwIfAborted();
    return { options: computerSchemas[method].parse(args) as ComputerArgs<M>, signal };
}
const windowBoundsSchema = z.object({
    x: z.number().finite(),
    y: z.number().finite(),
    width: z.number().finite().positive(),
    height: z.number().finite().positive(),
});
const snapshotSchema = observationSchema.and(
    z.object({
        window: z.object({ x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() }),
        screenshot: z.object({
            path: z.string().optional(),
            width: z.number().positive().optional(),
            height: z.number().positive().optional(),
        }),
        perception: z
            .object({ capture: z.object({ pngHash: z.string(), id: z.string() }).passthrough().optional() })
            .passthrough()
            .optional(),
        unreadableSubtrees: z.number().int().nonnegative().optional(),
        query: z
            .object({
                text: z.string(),
                role: z.string().optional(),
                walked: z.number().int(),
                matches: z.number().int(),
                depthLimitedSubtrees: z.number().int(),
                depth: z.number().int(),
            })
            .optional(),
    })
);
type Snapshot = z.infer<typeof snapshotSchema>;
export interface ComputerElement {
    ref: string;
    index: number;
    depth: number;
    role: string;
    label: string;
    identifier?: string;
    url?: string;
    value?: string | number | boolean;
    truncated?: Array<"label" | "value">;
    childrenUnreadable?: string;
    /** Only a part of the children was read, such as the visible rows of a long list. It says how many are missing. */
    childrenOmitted?: string;
    enabled: boolean;
    focused: boolean;
    focusKnown?: boolean;
    visible?: boolean;
    modal?: boolean;
    /** A password field. Its value never leaves the native side. */
    secure?: boolean;
    selected?: boolean;
    expanded?: boolean;
    actions: Array<{
        raw: string;
        name: string;
    }>;
    bounds?: {
        x: number;
        y: number;
        width: number;
        height: number;
    };
}
export interface ComputerState {
    authenticationRequired?: boolean;
    observationRecovery?: { retries: number };
    unreadableSubtrees?: number;
    app: string;
    revision: string;
    /** What macOS calls the application. `app` is what the caller typed. */
    appName?: string;
    bundleId?: string;
    pid: number;
    window: Snapshot["window"];
    /** Every window of the app, front to back. Only a live session knows them. */
    windows?: ObservedWindow[];
    scope: string;
    document: { url: string; title: string; ref: string } | null;
    text: string;
    elements: ComputerElement[];
    page: { offset: number; limit: number; total: number; nextOffset: number | null };
    changeCounts?: { added: number; removed: number; changed: number };
    changesTruncated?: boolean;
    changes?: SnapshotDiff;
    visual?: {
        method: "vision-ocr";
        expiresAt: number;
        /**
         * `element_ref` names the actionable AX element that already shows this text. Prefer it: an
         * AX press lands on the control even under an overlay, and needs no pixel evidence.
         */
        regions: Array<VisualObservation["perception"]["regions"][number] & { ref: string; element_ref?: string }>;
    };
    screenshot: {
        url: string;
        width: number;
        height: number;
        coordinateSpace: "image";
        scaleX: number;
        scaleY: number;
    } | null;
    observedAt: string;
}
/** A call that names a window must act on that window's observation, never on another window's refs or pixels. */
function assertObservedWindow({ record, app, windowId }: { record: AppRecord; app: string; windowId?: number }) {
    if (windowId === undefined || record.snapshot.window.id === windowId) {
        return;
    }

    throw new ComputerUseError(
        "WRONG_WINDOW",
        `The latest observation of ${app} is window ${record.snapshot.window.id}, not ${windowId}. Observe it first: get_app_state({app, window_id: ${windowId}}).`
    );
}

export class ComputerUseError extends Error {
    constructor(
        readonly code: string,
        message: string,
        readonly details?: unknown
    ) {
        super(message);
        this.name = "ComputerUseError";
    }
}
interface AppRecord {
    revision: string;
    snapshot: Snapshot;
    implicitActionAllowed: boolean;
    image: boolean;
    lastAccess: number;
    elementLimit: number;
    observedAt: string;
    /** The query of a query-scoped observation, reused until the caller picks another scope. */
    query?: { text: string; role?: string };
}
export interface NativeBridge {
    /** `note` is shown on the cursor overlay's label for this one call. */
    run(options: { args: string[]; timeoutMs?: number; signal?: AbortSignal; note?: string }): Promise<AxResult>;
}
function normalizeAction(name: string): string {
    return name
        .replace(/^AX/, "")
        .replace(/([a-z])([A-Z])/g, "$1 $2")
        .replace(/[_-]+/g, " ")
        .trim()
        .toLowerCase();
}
function trueValue(value: unknown): boolean {
    return value === true || value === 1 || value === "1" || value === "true";
}
function safeRow(row: Observation["elements"][number]): Observation["elements"][number] {
    return row.AXSubrole === "AXSecureTextField" ? { ...row, AXValue: "[secure]", AXSelectedText: "[secure]" } : row;
}
function safeRows(rows: Observation["elements"]): Observation["elements"] {
    return rows.map(safeRow);
}
function projectRow({
    row: source,
    revision,
    textLimit,
}: {
    row: Observation["elements"][number];
    revision: string;
    textLimit: number;
}): ComputerElement {
    const row = safeRow(source);
    const label = elementLabel(row);
    return {
        ref: `${revision}:${row.index}`,
        index: row.index,
        depth: row.depth,
        role: row.role,
        label: label.slice(0, textLimit),
        truncated: [
            ...(label.length > textLimit ? ["label" as const] : []),
            ...(typeof row.AXValue === "string" && row.AXValue.length > textLimit ? ["value" as const] : []),
        ],
        childrenUnreadable: typeof row.childrenUnreadable === "string" ? row.childrenUnreadable : undefined,
        childrenOmitted: typeof row.childrenOmitted === "string" ? row.childrenOmitted : undefined,
        identifier: row.AXIdentifier,
        url: row.AXURL,
        value: typeof row.AXValue === "string" ? row.AXValue.slice(0, textLimit) : row.AXValue,
        enabled: ![false, 0, "0", "false"].includes(row.AXEnabled ?? ""),
        focused: trueValue(row.AXFocused),
        focusKnown: row.AXFocused !== undefined,
        visible: row.visible === false || row.drawn === false ? false : undefined,
        modal: row.visible !== false && (row.role === "AXSheet" || trueValue(row.AXModal)),
        secure: row.AXSubrole === "AXSecureTextField" || undefined,
        selected: row.AXSelected === undefined ? undefined : trueValue(row.AXSelected),
        expanded: row.AXExpanded === undefined ? undefined : trueValue(row.AXExpanded),
        actions: (row.actions ?? []).map((raw) => ({ raw, name: normalizeAction(raw) })),
        bounds: [row.x, row.y, row.width, row.height].every((value) => typeof value === "number")
            ? { x: Number(row.x), y: Number(row.y), width: Number(row.width), height: Number(row.height) }
            : undefined,
    };
}
/** Lists that go on outside the view. A search of the snapshot says nothing about those rows. */
function longLists(rows: Observation["elements"]): string[] {
    return rows
        .filter((row) => typeof row.childrenOmitted === "string" && row.role !== "AXWebArea")
        .map((row) => `${row.role} ${elementLabel(safeRow(row))}`.trim().concat(`: ${row.childrenOmitted}`));
}
function describeElements({
    app,
    record,
    elements,
    offset,
    textLimit,
    summary,
    changedIds,
}: {
    app: string;
    record: AppRecord;
    elements: ComputerElement[];
    offset: number;
    textLimit: number;
    summary?: string;
    changedIds?: Set<number>;
}): string {
    const lines = elements
        .filter((row) => !changedIds || changedIds.has(row.index))
        .map(
            (row) =>
                `${"  ".repeat(Math.min(row.depth, 20))}[${row.index}] ${row.role} ${row.label}${row.value === undefined ? "" : ` value=${SafeJSON.stringify(row.value)}`}${row.focused ? " focused" : ""}${row.enabled ? "" : " disabled"}${row.actions.length ? ` actions=[${row.actions.map((action) => action.raw).join(",")}]` : ""} ref=${row.ref}`
        );
    return [
        `${app} · window ${record.snapshot.window.id} · revision ${record.revision}`,
        ...(record.snapshot.query ? [describeQueryWalk(record.snapshot.query)] : []),
        ...(record.snapshot.unreadableSubtrees
            ? [
                  `Partial observation: ${record.snapshot.unreadableSubtrees} unreadable subtree(s). Their children are unknown, not empty.`,
              ]
            : []),
        ...longLists(record.snapshot.elements).map((list) => `Long list, ${list}, or search all rows with query.`),
        summary ?? `${record.snapshot.elements.length} observed elements.`,
        `Rows ${offset}–${offset + elements.length}; text values limited to ${textLimit} characters. Use get_elements or find for more.`,
        ...lines,
    ].join("\n");
}

/**
 * A right-click on an observed row. 🛑 Never `--prepare` and never in front: a context menu needs
 * neither the app in front nor the pointer, and preparing activated the target, which took the
 * user's focus every time an agent opened a menu (Martin, 2026-10-13). Native code opens the menu
 * through the element's own AXShowMenu when it has one, with no mouse event at all, and otherwise
 * addresses a right click to the element's window.
 */
export function secondaryClickArgs({
    row,
    rows,
    options,
}: {
    row: Observation["elements"][number];
    rows: Observation["elements"];
    options: { click_count: number; modifiers: string[] };
}): string[] {
    return [
        "--action",
        "click",
        "--element",
        String(row.index),
        "--button",
        "right",
        ...(options.click_count === 2 ? ["--double"] : []),
        ...(options.modifiers.length > 0 ? ["--modifiers", options.modifiers.join(",")] : []),
        "--background",
        ...pinArguments({ action: "click", row, rows, prepare: false }),
    ];
}

/**
 * A paste owns the user's clipboard until it puts the original back. Only a reported restore, or a
 * paste refused before it touched the clipboard, stays quiet; a failed or unreported restore is an
 * error even when the paste itself landed.
 */
function clipboardProblem(action: string | undefined, result: AxResult): string | undefined {
    if (action !== "paste") {
        return undefined;
    }

    const status = result.clipboardRestore;
    if (status === "restored" || status === "unchanged" || status === "skipped-concurrent-change") {
        return undefined;
    }

    if (status === "restore-failed") {
        return "CLIPBOARD NOT RESTORED: the pasted text is still on the system clipboard and the previous clipboard is lost.";
    }

    if (result.dispatchState === "not_started") {
        return undefined;
    }

    return "CLIPBOARD STATE UNKNOWN: the paste ended without reporting a restore (terminated or timed out), so the pasted text may still be on the system clipboard.";
}

const windowCandidatesSchema = z.array(
    z.object({
        windowId: z.number().int().positive().optional(),
        title: z.string(),
        subrole: z.string().optional(),
        secondary: z.boolean().optional(),
        minimized: z.boolean().optional(),
    })
);

/**
 * A refusal to choose between windows names every candidate the way the API takes it. The native
 * text alone ("multiple windows") left the caller to call list_windows and guess which one it meant.
 */
function describeWindowCandidates(result: AxResult): string | undefined {
    const parsed = windowCandidatesSchema.safeParse(result.windows);
    if (!parsed.success || parsed.data.length === 0) {
        return undefined;
    }

    const listed = parsed.data.map((window) => {
        const traits = [
            window.subrole,
            window.secondary ? "popup" : undefined,
            window.minimized ? "minimized" : undefined,
        ]
            .filter(Boolean)
            .join(", ");
        const id = window.windowId === undefined ? "no window_id" : `window_id ${window.windowId}`;
        return `${id} "${window.title}"${traits ? ` (${traits})` : ""}`;
    });
    return `Pass one: ${listed.join("; ")}.`;
}

/** A listed window; `reason` says why a window has no bounds. */
type ListedWindow<Window> = Omit<Window, "unavailable"> & { window_index: number; reason?: string };

/** The `see` scope flags, including the query a query-scoped observation re-reads. */
function observedScope(scope: string, query: AppRecord["query"]): Pick<SeeRequest, "scope" | "query"> {
    if (scope !== "query") {
        return { scope };
    }

    if (!query) {
        throw new ComputerUseError(
            "INVALID_SCOPE",
            "This query-scoped state lost its query; observe it again with query."
        );
    }

    return { scope, query };
}

/** The scope a follow-up observation inherits; a query without its text cannot be inherited. */
function priorScope(prior: AppRecord | undefined): string {
    const scope = prior?.snapshot.scope ?? "window";
    return scope === "query" && !prior?.query ? "window" : scope;
}

/**
 * The line that says what a query-scoped observation did NOT read. A query walks the whole
 * window but returns only its matches, so an empty result has to say whether depth hid anything.
 */
function describeQueryWalk(query: NonNullable<Snapshot["query"]>): string {
    const role = query.role ? ` ${query.role}` : "";
    const hidden =
        query.depthLimitedSubtrees > 0
            ? ` ${query.depthLimitedSubtrees} subtrees below depth ${query.depth} were NOT walked; a match there is not listed.`
            : ` Every element to depth ${query.depth} was walked.`;
    return `Query "${query.text}"${role}: ${query.matches} matches among ${query.walked} walked elements; rows are the matches, their ancestors and any sheet or modal container only.${hidden}`;
}

/**
 * The computer-use API: stateful sessions over the native core, the class behind
 * `tools computer-use mcp|run` and `tools control mcp`. Its API reference is
 * `src/computer-use/README.md` (what `tools computer-use --readme` prints).
 */
export class ComputerUse {
    readonly target = "mac";
    private readonly native: NativeBridge;
    private readonly menus: NativeMenuSession;
    private readonly liveSessions = new Map<string, LiveSession>();
    /** Every app that a live session works in. One session can have several. */
    private readonly liveApps = new Set<string>();
    private readonly liveProvider?: ChoiceProvider;
    private readonly liveVision?: VisionFactory;
    private readonly livePlanner?: PlannerFactory;
    private readonly liveConfirm?: ConfirmAdapter;
    private readonly liveStatus?: StatusAdapter;
    private readonly liveMemory?: PlanMemory;
    private readonly liveApple?: () => LiveDecisionAdapter;
    private readonly liveFactory?: (app: string) => LiveBridge;
    private readonly artifactDirectory?: string;

    async run_live(input: ComputerCall<"run_live">) {
        const { options, signal } = parseCall("run_live", input);
        return this.exclusive(async () => {
            const live = this.live(options.session);
            try {
                if (options.undo) {
                    const { state, ...report } = await live.undo(options.undo, signal);
                    return { ...report, window: state.window, timings: live.timings };
                }
                const result = options.drive
                    ? await live.drive(options.drive, signal)
                    : options.predict
                      ? await live.predict(options.predict, signal)
                      : await live.run(options.steps ?? [], signal);
                if (!result.ok) {
                    return { ...result, timings: live.timings };
                }
                // Closing invalidates refs and screenshot artifacts. Never publish dead handles.
                const { state, ...report } = result;
                // A queue reports its own changes, and undo needs them.
                return { changes: state.changeCounts, ...report, window: state.window, timings: live.timings };
            } finally {
                live.close();
            }
        });
    }

    live(input: z.input<typeof liveOptions>) {
        const options = liveOptions.parse(input);
        const session = new LiveSession(
            options,
            {
                open: (app) => {
                    if (this.liveApps.has(app) || this.liveApps.size >= 8) {
                        throw new Error("Close the existing live session before opening another");
                    }
                    this.liveApps.add(app);
                    const bridge = this.liveFactory?.(app) ?? new LiveBridge(app);
                    const { evaluate, artifactDirectory } = this;
                    return { bridge, computer: new ComputerUse({ native: bridge, evaluate, artifactDirectory }) };
                },
                start: (app, { signal }) => this.startApp(app, signal),
                release: (app) => {
                    this.liveApps.delete(app);
                    this.liveSessions.delete(app);
                },
            },
            this.evaluate,
            this.liveProvider,
            this.liveApple,
            this.liveVision,
            this.livePlanner,
            this.liveConfirm,
            this.liveStatus,
            this.liveMemory
        );
        this.liveSessions.set(options.app, session);
        return session;
    }
    private readonly records = new Map<string, AppRecord>();
    private readonly artifacts: TemporaryArtifacts;
    /** One OCR reuse cache per app, kept apart from screenshots so their rotation cannot evict it. */
    private readonly ocrCaches: TemporaryArtifacts;
    private readonly ocrCacheByApp = new Map<string, string>();
    private readonly evaluate: Evaluator;
    private readonly session = randomUUID().slice(0, 8);
    private sequence = 0;
    private busy = false;
    constructor(
        options: {
            native?: NativeBridge;
            liveProvider?: ChoiceProvider;
            liveVision?: VisionFactory;
            livePlanner?: PlannerFactory;
            liveConfirm?: ConfirmAdapter;
            /** Shows each drive on the screen. The programs of the user pass it, and tests and measurements do not. */
            liveStatus?: StatusAdapter;
            /** Does a goal again without a model. The programs of the user pass it, and tests and measurements do not. */
            liveMemory?: PlanMemory;
            liveApple?: () => LiveDecisionAdapter;
            liveFactory?: (app: string) => LiveBridge;
            timeoutMs?: number;
            artifactDirectory?: string;
            evaluate?: Evaluator;
        } = {}
    ) {
        this.native = options.native ?? { run: runAxAsync };
        this.liveFactory = options.liveFactory;
        this.liveProvider = options.liveProvider;
        this.liveApple = options.liveApple;
        this.liveVision = options.liveVision;
        this.livePlanner = options.livePlanner;
        this.liveStatus = options.liveStatus;
        this.liveMemory = options.liveMemory;
        this.liveConfirm = options.liveConfirm;
        this.artifactDirectory = options.artifactDirectory;
        this.evaluate = options.evaluate ?? evaluateControl;
        this.menus = new NativeMenuSession(this.native);
        this.artifacts = new TemporaryArtifacts({
            prefix: "computer-use",
            maxFiles: 10,
            parentDirectory: options.artifactDirectory,
        });
        this.ocrCaches = new TemporaryArtifacts({
            prefix: "computer-use-ocr",
            maxFiles: 8,
            parentDirectory: options.artifactDirectory,
        });
        this.timeoutMs = options.timeoutMs ?? 10000;
    }
    readonly timeoutMs: number;
    private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
        if (this.busy) {
            throw new ComputerUseError(
                "BUSY",
                "Another native operation is running in this session. Await it before acting."
            );
        }
        this.busy = true;
        try {
            return await operation();
        } finally {
            this.busy = false;
        }
    }
    private record({ app, revision }: { app: string; revision?: string }): AppRecord {
        const record = this.records.get(app);
        if (!record) {
            throw new ComputerUseError("OBSERVE_FIRST", "Call get_app_state for this app before acting.");
        }
        if (revision !== undefined && revision !== record.revision) {
            throw new ComputerUseError(
                "STALE_REFERENCE",
                "The referenced state was replaced. Use the latest observed revision."
            );
        }
        record.lastAccess = Date.now();
        return record;
    }
    private forget(app: string): boolean {
        const image = this.records.get(app)?.snapshot.screenshot.path;
        if (image) {
            this.artifacts.release(image);
        }

        const ocrCache = this.ocrCacheByApp.get(app);
        if (ocrCache) {
            this.ocrCaches.release(ocrCache);
            this.ocrCacheByApp.delete(app);
        }

        return this.records.delete(app);
    }
    private store({
        app,
        snapshot,
        implicitActionAllowed,
        image,
        elementLimit,
        query,
    }: {
        app: string;
        snapshot: Snapshot;
        implicitActionAllowed: boolean;
        image?: boolean;
        elementLimit?: number;
        query?: AppRecord["query"];
    }): AppRecord {
        if (!this.records.has(app) && this.records.size >= 8) {
            throw new ComputerUseError(
                "SESSION_LIMIT",
                "Eight apps are already retained. Close an unused session first."
            );
        }
        const record = {
            revision: `${this.session}:${++this.sequence}`,
            snapshot,
            implicitActionAllowed,
            image: image ?? this.records.get(app)?.image ?? true,
            lastAccess: Date.now(),
            elementLimit: elementLimit ?? this.records.get(app)?.elementLimit ?? 100,
            observedAt: new Date().toISOString(),
            query: snapshot.scope === "query" ? (query ?? this.records.get(app)?.query) : undefined,
        };
        const previousImage = this.records.get(app)?.snapshot.screenshot.path;
        if (previousImage && previousImage !== snapshot.screenshot.path) {
            this.artifacts.release(previousImage);
        }
        this.records.set(app, record);
        return record;
    }
    private state({
        app,
        record,
        previous,
        offset = 0,
        limit = record.elementLimit,
        textLimit = 500,
    }: {
        app: string;
        record: AppRecord;
        previous?: AppRecord;
        offset?: number;
        limit?: number;
        textLimit?: number;
    }): ComputerState {
        const snapshot = record.snapshot;
        const allElements = snapshot.elements.map((row) => projectRow({ row, revision: record.revision, textLimit }));
        const documentRow = primaryWebArea(safeRows(snapshot.elements));
        const documentElement = documentRow
            ? allElements.find((element) => element.index === documentRow.index)
            : undefined;
        const document = documentElement?.url
            ? { url: documentElement.url, title: documentElement.label.slice(0, 500), ref: documentElement.ref }
            : null;
        const elements = allElements.slice(offset, offset + limit);
        const comparable =
            previous &&
            previous.snapshot.pid === snapshot.pid &&
            previous.snapshot.processLaunch === snapshot.processLaunch &&
            previous.snapshot.window.id === snapshot.window.id &&
            previous.snapshot.scope === snapshot.scope;
        const fullChanges = comparable
            ? diffSnapshots(safeRows(previous.snapshot.elements), safeRows(snapshot.elements))
            : undefined;
        const changes = fullChanges
            ? {
                  ...fullChanges,
                  added: fullChanges.added.slice(0, limit).map((row) => ({
                      ...row,
                      ...Object.fromEntries(
                          Object.entries(row).map(([key, value]) => [
                              key,
                              typeof value === "string" ? value.slice(0, textLimit) : value,
                          ])
                      ),
                  })),
                  removed: fullChanges.removed.slice(0, limit),
                  changed: fullChanges.changed.slice(0, limit).map((row) => ({
                      ...row,
                      fields: Object.fromEntries(
                          Object.entries(row.fields).map(([key, value]) => [
                              key,
                              {
                                  from: typeof value.from === "string" ? value.from.slice(0, textLimit) : value.from,
                                  to: typeof value.to === "string" ? value.to.slice(0, textLimit) : value.to,
                              },
                          ])
                      ),
                  })),
              }
            : undefined;
        const changedIds = changes
            ? new Set([...changes.added.map((row) => row.index), ...changes.changed.map((row) => row.index)])
            : undefined;
        const text = describeElements({
            app,
            record,
            elements,
            offset,
            textLimit,
            changedIds,
            summary: changes
                ? `Changes: +${fullChanges?.added.length} -${fullChanges?.removed.length} ~${fullChanges?.changed.length}; ${changes.unchanged} unchanged. Use current indexes or explicit refs; old refs are invalid.`
                : undefined,
        });
        const screenshot = snapshot.screenshot;
        const visual = snapshot.perception?.capture ? visualObservationSchema.safeParse(snapshot) : undefined;
        return {
            app,
            revision: record.revision,
            authenticationRequired:
                this.native instanceof LiveBridge && authenticationBarrier(snapshot) ? true : undefined,
            observationRecovery: snapshot.observationRecovery,
            unreadableSubtrees: snapshot.unreadableSubtrees,
            appName: snapshot.appName,
            bundleId: snapshot.bundleId,
            pid: snapshot.pid,
            window: snapshot.window,
            windows: snapshot.windows,
            scope: snapshot.scope,
            document,
            text,
            elements,
            page: {
                offset,
                limit,
                total: allElements.length,
                nextOffset: offset + limit < allElements.length ? offset + limit : null,
            },
            changeCounts: fullChanges
                ? {
                      added: fullChanges.added.length,
                      removed: fullChanges.removed.length,
                      changed: fullChanges.changed.length,
                  }
                : undefined,
            changesTruncated: fullChanges
                ? fullChanges.added.length > limit ||
                  fullChanges.removed.length > limit ||
                  fullChanges.changed.length > limit
                : undefined,
            changes,
            observedAt: record.observedAt,
            visual:
                visual?.success && visual.data.perception.method === "vision-ocr"
                    ? {
                          method: "vision-ocr",
                          expiresAt: visual.data.perception.capture.created * 1000 + 30000,
                          regions: (() => {
                              const covered = regionsCoveredByElements({
                                  observation: snapshot,
                                  regions: visual.data.perception.regions,
                              });
                              return visual.data.perception.regions.map((region) => {
                                  const cover = covered.get(region.id);
                                  return {
                                      ...region,
                                      ref: `${record.revision}:visual:${region.id}`,
                                      ...(cover ? { element_ref: `${record.revision}:${cover.element}` } : {}),
                                  };
                              });
                          })(),
                      }
                    : undefined,
            screenshot:
                screenshot.path && screenshot.width && screenshot.height
                    ? {
                          url: pathToFileURL(screenshot.path).href,
                          width: screenshot.width,
                          height: screenshot.height,
                          coordinateSpace: "image",
                          scaleX: screenshot.width / snapshot.window.width,
                          scaleY: screenshot.height / snapshot.window.height,
                      }
                    : null,
        };
    }
    async get_app_state(input: ComputerCall<"get_app_state">): Promise<ComputerState> {
        const { options, signal } = parseCall("get_app_state", input);
        return this.exclusive(async () => {
            const prior = this.records.get(options.app);
            if (!prior && this.records.size >= 8) {
                throw new ComputerUseError(
                    "SESSION_LIMIT",
                    "Eight apps are already retained. Close an unused session first."
                );
            }
            if (options.query !== undefined && options.scope !== undefined) {
                throw new ComputerUseError(
                    "INVALID_SCOPE",
                    "Choose scope or query; a query observes the whole window."
                );
            }

            if (options.role !== undefined && options.query === undefined) {
                throw new ComputerUseError("INVALID_SCOPE", "role narrows a query; pass query as well.");
            }

            // A query scope persists like any scope; an explicit scope leaves it.
            const query =
                options.query !== undefined
                    ? { text: options.query, role: options.role }
                    : options.scope === undefined
                      ? prior?.query
                      : undefined;
            // A repeat OCR observation of the same window re-reads only the regions that changed.
            let perceptionReuse: string | undefined;
            if (options.perception === "ocr" && !(this.native instanceof LiveBridge)) {
                perceptionReuse = this.ocrCacheByApp.get(options.app);
                if (!perceptionReuse) {
                    perceptionReuse = this.ocrCaches.allocate("ocr");
                    this.ocrCacheByApp.set(options.app, perceptionReuse);
                }
            }

            const capturePath = options.image ? this.artifacts.allocate("png") : undefined;
            const args = seeArguments({
                app: options.app,
                ...observedScope(query ? "query" : (options.scope ?? priorScope(prior)), query),
                depth: 50,
                image: options.image,
                perception: options.perception || undefined,
                perceptionReuse,
                windowId:
                    options.window_id ??
                    (options.window_index === undefined && !options.front_window
                        ? prior?.snapshot.window.id
                        : undefined),
                windowIndex: options.window_index,
                frontWindow: options.front_window,
                path: capturePath,
            });
            try {
                const budget = new OperationBudget({
                    timeoutMs: options.timeout_ms ?? this.timeoutMs,
                    signal,
                    maxActions: 0,
                    maxRequests: 0,
                });
                let result: AxResult = { ok: false, error: "Observation did not settle." };
                for (let attempt = 0; attempt < 4; attempt++) {
                    result = await this.native.run({ args, timeoutMs: budget.remaining(), signal: budget.signal });
                    if (result.ok || !result.error?.includes(UNSTABLE_OBSERVATION) || attempt === 3) {
                        break;
                    }
                    logger.debug({ app: options.app, attempt }, "Waiting for a stable read-only observation");
                    await abortableSleep(Math.min(100, budget.remaining()), budget.signal);
                }
                if (!result.ok) {
                    throw new ComputerUseError(
                        "OBSERVATION_FAILED",
                        [result.error ?? "Native observation failed.", describeWindowCandidates(result)]
                            .filter(Boolean)
                            .join(" "),
                        result
                    );
                }
                const snapshot = snapshotSchema.parse(result);
                if (
                    prior &&
                    options.window_id === undefined &&
                    options.window_index === undefined &&
                    (snapshot.pid !== prior.snapshot.pid || snapshot.processLaunch !== prior.snapshot.processLaunch)
                ) {
                    this.forget(options.app);
                    throw new ComputerUseError("APP_REPLACED", "The app process changed. Start a fresh session.");
                }
                const record = this.store({
                    app: options.app,
                    snapshot,
                    implicitActionAllowed: true,
                    image: options.image,
                    elementLimit: options.element_limit,
                    query,
                });
                return this.state({
                    app: options.app,
                    record,
                    previous: options.disableDiff ? undefined : prior,
                });
            } finally {
                if (capturePath && this.records.get(options.app)?.snapshot.screenshot.path !== capturePath) {
                    this.artifacts.release(capturePath);
                }
            }
        });
    }
    async get_menu(input: ComputerCall<"get_menu">) {
        const { options, signal } = parseCall("get_menu", input);
        return this.exclusive(() => this.menus.observe({ ...options, signal }));
    }
    async perform_menu_action(input: ComputerCall<"perform_menu_action">) {
        const { options, signal } = parseCall("perform_menu_action", input);
        return this.exclusive(async () => {
            this.forget(options.app);
            return this.menus.act({ ...options, signal });
        });
    }
    async list_windows(input: ComputerCall<"list_windows">) {
        const { options, signal } = parseCall("list_windows", input);
        const result = await this.native.run({
            args: ["window", "--app", options.app],
            timeoutMs: this.timeoutMs,
            signal,
        });
        if (!result.ok) {
            throw new ComputerUseError("WINDOW_LIST_FAILED", result.error ?? "Could not inspect windows.");
        }
        const windows = z
            .array(
                z.object({
                    title: z.string(),
                    window_id: z.number().int().positive().optional(),
                    // Absent while the screen is locked, or for a window that reports no geometry:
                    // one such window used to fail the whole listing.
                    x: z.number().optional(),
                    y: z.number().optional(),
                    width: z.number().optional(),
                    height: z.number().optional(),
                    unavailable: z.string().optional(),
                    minimized: z.boolean().optional(),
                    transient: z.boolean().optional(),
                    subrole: z.string().optional(),
                    /** Sheets attached to this window (an open panel, an alert). They block it. */
                    sheets: z
                        .array(
                            z.object({
                                title: z.string(),
                                subrole: z.string().optional(),
                                width: z.number(),
                                height: z.number(),
                            })
                        )
                        .optional(),
                })
            )
            .parse(result.windows);
        const screenLocked = result.screenLocked === true;
        return {
            app: options.app,
            screenLocked,
            windows: windows.map((window, index): ListedWindow<typeof window> => {
                const { unavailable, ...rest } = window;
                const bounded = [window.x, window.y, window.width, window.height].every((value) => value !== undefined);
                if (bounded) {
                    return { ...rest, window_index: index };
                }

                const locked = screenLocked
                    ? "; the screen is locked (CGSSessionScreenIsLocked), and macOS reports no window geometry until it unlocks"
                    : "";
                return {
                    ...rest,
                    window_index: index,
                    reason: `${unavailable ?? "the window reported no position or size"}${locked}`,
                };
            }),
        };
    }
    async list_apps(input: ComputerCall<"list_apps"> = {}) {
        const { options, signal } = parseCall("list_apps", input);
        const result = await this.native.run({
            args: [
                "apps",
                ...(options.include_background ? ["--all"] : []),
                ...(options.installed ? ["--installed"] : []),
            ],
            timeoutMs: this.timeoutMs,
            signal,
        });
        if (!result.ok) {
            throw new ComputerUseError("APP_LIST_FAILED", result.error ?? "Could not inspect running apps.");
        }
        if (options.installed) {
            return z
                .object({
                    apps: z.array(
                        z.object({
                            id: z.string(),
                            displayName: z.string(),
                            path: z.string(),
                            isRunning: z.boolean(),
                            pids: z.array(z.number().int()),
                        })
                    ),
                    truncated: z.boolean(),
                    roots: z.array(z.string()),
                })
                .parse(result);
        }
        return z
            .array(
                z.object({
                    pid: z.number().int(),
                    name: z.string().optional(),
                    bundleId: z.string().optional(),
                    frontmost: z.boolean().optional(),
                    hidden: z.boolean().optional(),
                })
            )
            .parse(result.apps)
            .map((app) => ({
                id: app.bundleId ?? String(app.pid),
                displayName: app.name,
                pid: app.pid,
                isRunning: true,
                frontmost: app.frontmost === true,
                hidden: app.hidden === true,
            }));
    }
    /** Starts an app by its name without bringing it to the front. Does nothing when it runs. */
    private async startApp(app: string, signal: AbortSignal) {
        if (/^\d+$/.test(app)) {
            // A process number names a running app.
            return;
        }
        const wanted = app.toLowerCase();
        // The list of all apps takes seconds, and most apps that a run goes to are open.
        const running = await this.list_apps({ signal });
        if (
            Array.isArray(running) &&
            running.some(({ id, displayName }) => displayName?.toLowerCase() === wanted || id.toLowerCase() === wanted)
        ) {
            return;
        }
        const listed = await this.list_apps({ installed: true, include_background: true, signal });
        const found = (Array.isArray(listed) ? [] : listed.apps).find(
            ({ id, displayName }) => displayName.toLowerCase() === wanted || id.toLowerCase() === wanted
        );
        if (!found) {
            throw new ComputerUseError("APP_NOT_FOUND", `There is no app named ${app} on this Mac.`);
        }
        if (!found.isRunning) {
            // `run_live` holds the lock of this instance while its run goes to another app.
            await this.launch(parseCall("launch_app", { path: found.path, activate: false, signal }));
        }
    }
    async press_sequence(input: ComputerCall<"press_sequence">) {
        const { options, signal } = parseCall("press_sequence", input);
        return this.exclusive(async () => {
            this.menus.close(options.app);
            this.forget(options.app);
            return runNativeSequence({ input: options, signal });
        });
    }
    async launch_app(input: ComputerCall<"launch_app">) {
        const call = parseCall("launch_app", input);
        return this.exclusive(() => this.launch(call));
    }
    private async launch({ options, signal }: ReturnType<typeof parseCall<"launch_app">>) {
        const result = await this.native.run({
            args: [
                "launch-app",
                ...(options.bundle_id ? ["--bundle-id", options.bundle_id] : ["--path", options.path!]),
                ...(!options.activate ? ["--background"] : []),
                ...(options.allow_foreground ? ["--allow-foreground"] : []),
            ],
            timeoutMs: options.timeout_ms ?? 12000,
            signal,
        });
        if (!result.ok) {
            throw new ComputerUseError(
                "LAUNCH_FAILED",
                result.error ?? "Launch result is unknown; inspect before retrying.",
                result
            );
        }
        return result;
    }
    async quit_app(input: ComputerCall<"quit_app">) {
        const { options, signal } = parseCall("quit_app", input);
        return this.exclusive(async () => {
            const record = this.record(options);
            this.menus.close(options.app);
            this.forget(options.app);
            return this.native.run({
                args: [
                    "quit-app",
                    "--pid",
                    String(record.snapshot.pid),
                    "--launch",
                    String(record.snapshot.processLaunch),
                ],
                timeoutMs: options.timeout_ms ?? this.timeoutMs,
                signal,
            });
        });
    }
    private select({
        record,
        input,
        fallback = "none",
    }: {
        record: AppRecord;
        input: {
            element_index?: number;
            element_ref?: string;
            revision?: string;
        };
        fallback?: "none" | "focused" | "window";
    }) {
        if (input.element_index !== undefined && input.element_ref !== undefined) {
            throw new ComputerUseError("INVALID_TARGET", "Choose element_index or element_ref, not both.");
        }
        let index = input.element_index;
        if (input.element_ref) {
            const prefix = `${record.revision}:`;
            if (!input.element_ref.startsWith(prefix) || !/^\d+$/.test(input.element_ref.slice(prefix.length))) {
                throw new ComputerUseError("STALE_REFERENCE", "Element reference belongs to a different observation.");
            }
            index = Number(input.element_ref.slice(prefix.length));
        } else if (!input.revision && !record.implicitActionAllowed) {
            throw new ComputerUseError(
                "OBSERVE_FIRST",
                "After an action, observe again or explicitly use a ref/revision from its returned state."
            );
        }
        if (index === undefined && fallback === "focused") {
            const focused = record.snapshot.elements.filter(
                (row) => trueValue(row.AXFocused) && ["AXTextField", "AXTextArea", "AXComboBox"].includes(row.role)
            );
            if (focused.length === 1) {
                index = focused[0].index;
            }
        }
        if (index === undefined && fallback === "window") {
            index = 0;
        }
        const row = record.snapshot.elements.find((element) => element.index === index);
        if (!row) {
            throw new ComputerUseError("INVALID_TARGET", "Choose one currently observed element.");
        }
        return row;
    }
    private point({
        record,
        x,
        y,
        coordinateSpace,
        allowOutside = false,
    }: {
        record: AppRecord;
        x: number;
        y: number;
        coordinateSpace: "image" | "screen";
        allowOutside?: boolean;
    }) {
        const { window, screenshot } = record.snapshot;
        if (coordinateSpace === "image") {
            if (!screenshot.width || !screenshot.height) {
                throw new ComputerUseError(
                    "IMAGE_REQUIRED",
                    "Get an image-backed state before using screenshot coordinates."
                );
            }
            if (!allowOutside && (x < 0 || y < 0 || x >= screenshot.width || y >= screenshot.height)) {
                throw new ComputerUseError("INVALID_POINT", "Point is outside the source screenshot.");
            }
            x = window.x + (x / screenshot.width) * window.width;
            y = window.y + (y / screenshot.height) * window.height;
        }
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
            throw new ComputerUseError("INVALID_POINT", "Converted point is not a finite coordinate.");
        }
        if (
            !allowOutside &&
            (x < window.x || y < window.y || x >= window.x + window.width || y >= window.y + window.height)
        ) {
            throw new ComputerUseError("INVALID_POINT", "Point is outside the observed window.");
        }
        return `${x},${y}`;
    }
    private async perform({
        input,
        build,
        signal,
    }: {
        input: {
            app: string;
            revision?: string;
            timeout_ms?: number;
            note?: string;
            window_id?: number;
            allow_foreground?: boolean;
        };
        build: (record: AppRecord) => string[];
        signal?: AbortSignal;
    }) {
        return this.exclusive(async () => {
            const record = this.record({
                app: input.app,
                revision: input.revision,
            });
            assertObservedWindow({ record, app: input.app, windowId: input.window_id });
            const argv = build(record);
            this.menus.close(input.app);
            // The refresh contains no OCR regions. A live visual predicate will take
            // its own current, OCR-bound observation before it can verify or act.
            const image = record.image && !(this.native instanceof LiveBridge);
            const capturePath = image ? this.artifacts.allocate("png") : undefined;
            const args = actArguments({
                app: input.app,
                snapshot: record.snapshot.snapshot,
                action: argv,
                allowForeground: input.allow_foreground,
                image,
                path: capturePath,
            });
            record.implicitActionAllowed = false;
            let result: AxResult;
            try {
                result = await this.native.run({
                    args,
                    timeoutMs: input.timeout_ms ?? this.timeoutMs,
                    signal,
                    note: input.note,
                });
            } catch (error) {
                logger.warn({ error, app: input.app }, "Native action transport failed; no retry");
                result = {
                    ok: false,
                    dispatchState: "uncertain",
                    error: "Native action delivery is unknown. Observe before doing anything else; no retry was attempted.",
                };
            }
            let state: ComputerState | undefined;
            const after = snapshotSchema.safeParse(result.after);
            if (
                after.success &&
                after.data.pid === record.snapshot.pid &&
                after.data.processLaunch === record.snapshot.processLaunch &&
                after.data.window.id === record.snapshot.window.id &&
                after.data.scope === record.snapshot.scope
            ) {
                const next = this.store({
                    app: input.app,
                    snapshot: after.data,
                    image,
                    implicitActionAllowed: false,
                });
                state = this.state({
                    app: input.app,
                    record: next,
                    previous: record,
                });
            } else {
                this.forget(input.app);
            }
            if (capturePath && this.records.get(input.app)?.snapshot.screenshot.path !== capturePath) {
                this.artifacts.release(capturePath);
            }
            const clipboardIssue = clipboardProblem(argv[1], result);
            logger.debug(
                {
                    app: input.app,
                    ok: result.ok,
                    action: argv[1],
                    refreshed: Boolean(state),
                    clipboardRestore: result.clipboardRestore,
                },
                "Computer Use action completed"
            );
            if (clipboardIssue) {
                logger.warn({ app: input.app, clipboardRestore: result.clipboardRestore }, clipboardIssue);
            }

            return {
                ok: result.ok && !clipboardIssue,
                action: {
                    native: argv[1],
                    ...(result.frameInvalidated === true && result.dispatchState === "not_started"
                        ? { frameInvalidated: true }
                        : {}),
                    effect:
                        result.ok || result.dispatchState === "dispatched"
                            ? ("dispatched" as const)
                            : result.dispatchState === "not_started"
                              ? ("not_started" as const)
                              : ("unknown" as const),
                },
                /** Why the backend sent nothing, in its own word: the user took over, or the target changed. */
                refusal: typeof result.refusal === "string" ? result.refusal : undefined,
                // Only a typed text the backend read back in the field counts as verified.
                verification: {
                    status:
                        result.ok && result.typedVerified === true ? ("verified" as const) : ("unverified" as const),
                },
                error: clipboardIssue ? [clipboardIssue, result.error].filter(Boolean).join(" ") : result.error,
                state,
                clipboardRestore: result.clipboardRestore,
                recovery: result.recovery,
                note: typeof result.note === "string" ? result.note : undefined,
                // A window-addressed click into a window that is not key: delivered, but a SwiftUI control may
                // have taken it as the activation click. The caller checks the postcondition.
                effectNote: typeof result.effectNote === "string" ? result.effectNote : undefined,
                windowBoundsAfter: windowBoundsSchema.safeParse(result.windowBoundsAfter).data,
            };
        });
    }
    async click(input: ComputerCall<"click">) {
        const { options, signal } = parseCall("click", input);
        return this.perform({
            input: options,
            build: (record) => {
                const button =
                    ({ l: "left", r: "right", m: "middle" } as Record<string, string>)[options.mouse_button] ??
                    options.mouse_button;
                if (
                    options.prepare &&
                    (options.region_ref !== undefined || options.x !== undefined || options.y !== undefined)
                ) {
                    throw new ComputerUseError(
                        "INVALID_TARGET",
                        "prepare requires an observed element; coordinates cannot survive focus or scroll."
                    );
                }
                if (options.region_ref !== undefined) {
                    if (
                        options.x !== undefined ||
                        options.y !== undefined ||
                        options.element_ref !== undefined ||
                        options.element_index !== undefined
                    ) {
                        throw new ComputerUseError(
                            "INVALID_TARGET",
                            "Choose one visual region, element or coordinate pair."
                        );
                    }
                    const visual = visualObservationSchema.parse(record.snapshot);
                    const prefix = `${record.revision}:visual:`;
                    const id = options.region_ref.startsWith(prefix) ? options.region_ref.slice(prefix.length) : "";
                    if (!visual.perception.regions.some((region) => region.id === id)) {
                        throw new ComputerUseError(
                            "STALE_REFERENCE",
                            "Choose an OCR region from the current observed revision."
                        );
                    }
                    return [
                        "--action",
                        "click",
                        "--region",
                        id,
                        "--button",
                        button,
                        ...(options.click_count === 2 ? ["--double"] : []),
                        ...(options.modifiers.length > 0 ? ["--modifiers", options.modifiers.join(",")] : []),
                        ...((options.background ?? true) || button === "right" ? ["--background"] : []),
                    ];
                }
                if (options.x !== undefined || options.y !== undefined) {
                    if (
                        options.x === undefined ||
                        options.y === undefined ||
                        options.element_index !== undefined ||
                        options.element_ref !== undefined
                    ) {
                        throw new ComputerUseError(
                            "INVALID_TARGET",
                            "Choose an element or a complete coordinate pair."
                        );
                    }
                    if (!options.revision && !record.implicitActionAllowed) {
                        throw new ComputerUseError("OBSERVE_FIRST", "Observe before another coordinate action.");
                    }
                    return [
                        "--action",
                        "click",
                        "--coords",
                        this.point({
                            record,
                            x: options.x,
                            y: options.y,
                            coordinateSpace: options.coordinate_space,
                        }),
                        "--button",
                        button,
                        ...(options.click_count === 2 ? ["--double"] : []),
                        ...(options.modifiers.length > 0 ? ["--modifiers", options.modifiers.join(",")] : []),
                        ...((options.background ?? true) || button === "right" ? ["--background"] : []),
                    ];
                }
                const row = this.select({
                    record,
                    input: options,
                });
                if (button === "right") {
                    return secondaryClickArgs({ row, rows: safeRows(record.snapshot.elements), options });
                }
                if (
                    !options.physical &&
                    button === "left" &&
                    options.click_count === 1 &&
                    options.modifiers.length === 0 &&
                    row.actions?.includes("AXPress")
                ) {
                    const activationKey = options.prepare
                        ? webActivationKey(safeRows(record.snapshot.elements), row)
                        : undefined;
                    return [
                        "--action",
                        activationKey ? "key" : "press",
                        "--element",
                        String(row.index),
                        ...(activationKey ? ["--keys", activationKey] : []),
                        // Unprepared, AXPress is pinned like a background click: a default left click on
                        // a row that exposes AXPress lands here and never reaches that branch.
                        ...pinArguments({
                            action: activationKey ? "key" : "press",
                            row,
                            rows: record.snapshot.elements,
                            prepare: options.prepare,
                        }),
                    ];
                }
                // A browser page ignores a window-addressed click, so a page element that exposes no
                // AXPress (Brave's extension-card "Reload": AXScrollToVisible and AXShowMenu only)
                // "succeeded" with no effect. Unless the caller chose, such a click is delivered in
                // front: prepare focuses the window, scrolls the element in and hit-tests its centre.
                const foreground =
                    options.background === undefined &&
                    (options.physical || !row.actions?.includes("AXPress")) &&
                    hasAncestorRole(safeRows(record.snapshot.elements), row, "AXWebArea");
                return [
                    "--action",
                    "click",
                    "--element",
                    String(row.index),
                    "--button",
                    button,
                    ...(options.click_count === 2 ? ["--double"] : []),
                    ...(options.modifiers.length > 0 ? ["--modifiers", options.modifiers.join(",")] : []),
                    ...(options.prepare || foreground
                        ? pinArguments({ action: "click", row, rows: record.snapshot.elements, prepare: true })
                        : (options.background ?? true)
                          ? // The post-feedback check resolves by stableKey anyway (SnapshotWorkflow
                            // validateAfterFeedback), so the pin adds no new way to fail.
                            [
                                "--background",
                                ...pinArguments({
                                    action: "click",
                                    row,
                                    rows: record.snapshot.elements,
                                    prepare: false,
                                }),
                            ]
                          : []),
                ];
            },
            signal,
        });
    }
    async drag(input: ComputerCall<"drag">) {
        const { options, signal } = parseCall("drag", input);
        return this.perform({
            input: options,
            build: (record) => {
                if (!options.revision && !record.implicitActionAllowed) {
                    throw new ComputerUseError("OBSERVE_FIRST", "Observe before another coordinate action.");
                }
                return [
                    "--action",
                    "drag",
                    "--coords",
                    this.point({
                        record,
                        x: options.from_x,
                        y: options.from_y,
                        coordinateSpace: options.coordinate_space,
                    }),
                    "--to",
                    this.point({
                        record,
                        x: options.to_x,
                        y: options.to_y,
                        coordinateSpace: options.coordinate_space,
                        allowOutside: options.allow_outside,
                    }),
                    "--duration",
                    String(options.duration),
                    ...(options.background ? ["--background"] : []),
                    ...(options.allow_outside ? ["--allow-outside"] : []),
                ];
            },
            signal,
        });
    }
    async scroll(input: ComputerCall<"scroll">) {
        const { options, signal } = parseCall("scroll", input);
        return this.perform({
            input: {
                ...options,
                timeout_ms: options.timeout_ms ?? Math.max(this.timeoutMs, ((options.seconds ?? 0) + 5) * 1000),
            },
            build: (record) => {
                if (options.pages !== undefined && options.pixels !== undefined) {
                    throw new ComputerUseError("INVALID_SCROLL", "Choose pages or pixels.");
                }
                let target: string[];
                if (options.x !== undefined || options.y !== undefined) {
                    if (
                        options.x === undefined ||
                        options.y === undefined ||
                        options.element_index !== undefined ||
                        options.element_ref !== undefined
                    ) {
                        throw new ComputerUseError(
                            "INVALID_TARGET",
                            "Choose an element or a complete coordinate pair."
                        );
                    }
                    if (!options.revision && !record.implicitActionAllowed) {
                        throw new ComputerUseError("OBSERVE_FIRST", "Observe before another coordinate action.");
                    }
                    // The window is pinned, not its pixels: a scroll at a point presses nothing, and a page that
                    // repaints (a pulsing badge, a live diff) refused every coordinate scroll as "window pixels
                    // changed since capture" (2026-10-26).
                    const rows = record.snapshot.elements;
                    const windowRow = rows.find((row) => row.index === 0);
                    target = [
                        "--coords",
                        this.point({
                            record,
                            x: options.x,
                            y: options.y,
                            coordinateSpace: options.coordinate_space,
                        }),
                        ...pinArguments({ action: "scroll", row: windowRow, rows, prepare: false }),
                    ];
                } else {
                    target = [
                        "--element",
                        String(
                            this.select({
                                record,
                                input: options,
                            }).index
                        ),
                    ];
                }
                const direction =
                    ({ u: "up", d: "down", l: "left", r: "right" } as Record<string, string>)[options.direction] ??
                    options.direction;
                return [
                    "--action",
                    "scroll",
                    ...target,
                    "--direction",
                    direction,
                    ...(options.pixels === undefined
                        ? ["--pages", String(options.pages ?? 1)]
                        : ["--pixels", String(options.pixels)]),
                    ...(options.seconds === undefined ? [] : ["--time", String(options.seconds)]),
                    ...(options.background ? ["--background"] : []),
                ];
            },
            signal,
        });
    }
    private elementAction({
        input,
        action,
        flags,
        signal,
        fallback = "none",
    }: {
        input: {
            app: string;
            element_index?: number;
            element_ref?: string;
            revision?: string;
            timeout_ms?: number;
            prepare?: boolean;
            window_id?: number;
            allow_foreground?: boolean;
        };
        action: string;
        flags: string[];
        signal?: AbortSignal;
        fallback?: "none" | "focused" | "window";
    }) {
        return this.perform({
            input,
            build: (record) => {
                const row = this.select({ record, input, fallback });
                // Unprepared, the row is pinned by identity too, as a background click is: the
                // whole-window digest refused every set/select on a streaming transcript with "UI changed".
                return [
                    "--action",
                    action,
                    "--element",
                    String(row.index),
                    ...flags,
                    ...(action === "key" ? expectedValueArgs(row) : []),
                    ...pinArguments({ action, row, rows: record.snapshot.elements, prepare: input.prepare === true }),
                ];
            },
            signal,
        });
    }
    async set_value(input: ComputerCall<"set_value">) {
        const { options, signal } = parseCall("set_value", input);
        if (options.prepare) {
            return this.perform({
                input: options,
                build: (record) => {
                    const row = this.select({ record, input: options });
                    const action = webDispatchArguments({
                        action: "set",
                        row,
                        rows: safeRows(record.snapshot.elements),
                        value: options.value,
                    }) ?? ["--action", "set", "--value", options.value];
                    return [
                        ...withElement(action, row.index),
                        ...pinArguments({ action: action[1], row, rows: record.snapshot.elements, prepare: true }),
                    ];
                },
                signal,
            });
        }
        return this.elementAction({
            input: options,
            action: "set",
            flags: ["--value", options.value],
            signal,
        });
    }
    async select_text(input: ComputerCall<"select_text">) {
        const { options, signal } = parseCall("select_text", input);
        return this.elementAction({
            input: options,
            action: "select",
            flags: [
                "--text",
                options.text,
                "--selection",
                options.selection_type,
                ...(options.prefix === undefined ? [] : ["--prefix", options.prefix]),
                ...(options.suffix === undefined ? [] : ["--suffix", options.suffix]),
            ],
            signal,
        });
    }
    async paste(input: ComputerCall<"paste">) {
        const { options, signal } = parseCall("paste", input);
        return this.elementAction({
            input: options,
            action: "paste",
            flags: ["--text", options.text, "--format", options.format, ...(options.replace ? ["--replace"] : [])],
            signal,
            fallback: "focused",
        });
    }
    async type_text(input: ComputerCall<"type_text">) {
        const { options, signal } = parseCall("type_text", input);
        return this.elementAction({
            input: options,
            action: "type",
            flags: ["--text", options.text],
            signal,
            fallback: "focused",
        });
    }
    async press_key(input: ComputerCall<"press_key">) {
        const { options, signal } = parseCall("press_key", input);
        const aliases: Record<string, string> = {
            super: "cmd",
            meta: "cmd",
            command: "cmd",
            control: "ctrl",
            option: "alt",
            enter: "return",
            esc: "escape",
            delete: "backspace",
        };
        const key = options.key
            .split(/[+,]/)
            .map((part) => {
                const value = part.trim().toLowerCase();
                return aliases[value] ?? value;
            })
            .join(",");
        return this.elementAction({
            input: options,
            action: "key",
            flags: ["--keys", key, ...(options.activate ? [] : ["--no-activate"])],
            signal,
            fallback: "window",
        });
    }
    async focus(input: ComputerCall<"focus">) {
        const { options, signal } = parseCall("focus", input);
        return this.elementAction({
            input: options,
            action: "focus",
            flags: [],
            signal,
            fallback: "window",
        });
    }
    async perform_secondary_action(input: ComputerCall<"perform_secondary_action">) {
        const { options, signal } = parseCall("perform_secondary_action", input);
        return this.perform({
            input: options,
            build: (record) => {
                const row = this.select({
                    record,
                    input: options,
                });
                const matches = (row.actions ?? []).filter(
                    (action) => action === options.action || normalizeAction(action) === normalizeAction(options.action)
                );
                if (matches.length !== 1) {
                    throw new ComputerUseError(
                        "UNEXPOSED_ACTION",
                        "Action must uniquely match one currently exposed AX action."
                    );
                }
                return ["--action", "perform", "--element", String(row.index), "--ax-action", matches[0]];
            },
            signal,
        });
    }
    get_elements(input: ComputerCall<"get_elements">) {
        const { options } = parseCall("get_elements", input);
        const record = this.record(options);
        const { offset, limit, text_limit: textLimit } = options;
        const total = record.snapshot.elements.length;
        const elements = record.snapshot.elements
            .slice(offset, offset + limit)
            .map((row) => projectRow({ row, revision: record.revision, textLimit }));
        return {
            app: options.app,
            revision: record.revision,
            observedAt: record.observedAt,
            elements,
            page: { offset, limit, total, nextOffset: offset + limit < total ? offset + limit : null },
            text: describeElements({ app: options.app, record, elements, offset, textLimit }),
        };
    }
    find(input: ComputerCall<"find">) {
        const { options } = parseCall("find", input);
        const record = this.record({
            app: options.app,
        });
        assertObservedWindow({ record, app: options.app, windowId: options.window_id });
        const query = options.query.toLocaleLowerCase();
        const elements: ComputerElement[] = [];
        let total = 0;
        for (const raw of record.snapshot.elements) {
            if (options.role && raw.role !== options.role) {
                continue;
            }

            const row = safeRow(raw);
            const matched = [elementLabel(row), row.AXIdentifier, String(row.AXValue ?? "")].some((value) =>
                value?.toLocaleLowerCase().includes(query)
            );
            if (matched) {
                total++;
                if (elements.length < options.limit) {
                    elements.push(projectRow({ row, revision: record.revision, textLimit: 500 }));
                }
            }
        }

        const notSearched = longLists(record.snapshot.elements);
        return {
            revision: record.revision,
            elements,
            total,
            truncated: total > options.limit,
            ...(notSearched.length > 0 ? { notSearched } : {}),
        };
    }
    async assist_task(input: ComputerCall<"assist_task">) {
        const { options, signal } = parseCall("assist_task", input);
        return this.exclusive(async () => {
            this.forget(options.app);
            this.menus.close(options.app);
            try {
                return await assistTask({
                    goal: options.goal,
                    hostDecision: options.host_decision,
                    expect: options.expect,
                    exact: options.exact,
                    chooser: options.chooser,
                    recovery: options.recovery,
                    driver: new NativeControlDriver({
                        app: options.app,
                        windowId: options.window_id,
                        scope: options.scope,
                        image: false,
                        prepare: "auto",
                        expectedURL: options.expected_url,
                        run: (call) => this.native.run(call),
                    }),
                    signal,
                    limits: {
                        timeoutMs: options.timeout_ms,
                        maxActions: options.max_steps,
                        maxRequests: options.max_requests,
                    },
                    evaluate: (call) => {
                        if (!options.jev) {
                            throw new Error("Semantic assist requires jev:true.");
                        }
                        return this.evaluate({ ...call, provider: options.provider });
                    },
                });
            } finally {
                this.forget(options.app);
                this.menus.close(options.app);
            }
        });
    }
    async run_workflow(input: ComputerCall<"run_workflow">) {
        const { options, signal } = parseCall("run_workflow", input);
        const app = options.plan.app;
        return this.exclusive(async () => {
            this.forget(app);
            this.menus.close(app);
            try {
                return await replayWorkflow({
                    plan: options.plan,
                    values: options.values,
                    rebind: options.rebind,
                    jev: options.jev,
                    driver: new NativeControlDriver({
                        app,
                        windowId: options.window_id,
                        scope: options.plan.scope,
                        image: false,
                        prepare: "auto",
                        expectedURL: options.expected_url,
                        run: (call) => this.native.run(call),
                    }),
                    signal,
                    limits: {
                        timeoutMs: options.timeout_ms,
                        maxActions: options.max_steps,
                        maxRequests: options.max_requests,
                    },
                    evaluate: (call) => this.evaluate({ ...call, provider: options.provider }),
                });
            } finally {
                this.forget(app);
                this.menus.close(app);
            }
        });
    }
    async fill_form(input: ComputerCall<"fill_form">) {
        const { options, signal } = parseCall("fill_form", input);
        return this.exclusive(async () => {
            this.forget(options.app);
            this.menus.close(options.app);
            try {
                return await fillForm({
                    data: options.data,
                    background: !options.activate,
                    driver: new NativeControlDriver({
                        app: options.app,
                        windowId: options.window_id,
                        scope: options.scope,
                        image: false,
                        prepare: options.activate ? "auto" : false,
                        expectedURL: options.expected_url,
                        run: (call) => this.native.run(call),
                    }),
                    signal,
                    limits: {
                        timeoutMs: options.timeout_ms,
                        maxRequests: options.max_requests,
                        maxActions: options.max_fields,
                    },
                    evaluate: (call) => this.evaluate({ ...call, provider: options.provider }),
                });
            } finally {
                this.forget(options.app);
                this.menus.close(options.app);
            }
        });
    }
    async resolve_visual_target(input: ComputerCall<"resolve_visual_target">) {
        const { options, signal } = parseCall("resolve_visual_target", input);
        return this.exclusive(async () => {
            const record = this.record(options);
            const parsed = visualObservationSchema.safeParse(record.snapshot);
            if (!parsed.success || parsed.data.perception.method !== "vision-ocr") {
                throw new ComputerUseError(
                    "OCR_REQUIRED",
                    "Observe this app with perception:ocr and image:true first."
                );
            }
            if (Date.now() > parsed.data.perception.capture.created * 1000 + 30000) {
                throw new ComputerUseError(
                    "OBSERVATION_EXPIRED",
                    "Visual evidence expired; capture again before choosing."
                );
            }
            const budget = new OperationBudget({
                timeoutMs: options.timeout_ms ?? 15000,
                maxActions: 0,
                maxRequests: 1,
                signal,
            });
            const result = await resolveVisualTarget({
                observation: parsed.data,
                intent: options.intent,
                chooser: options.chooser,
                signal: budget.signal,
                evaluate:
                    options.chooser === "exact"
                        ? undefined
                        : async (call) => {
                              budget.take("request");
                              return this.evaluate({
                                  ...call,
                                  provider: options.provider,
                                  signal: budget.signal,
                                  timeoutMs: budget.remaining(),
                              });
                          },
            });
            const cover = result.selected
                ? regionsCoveredByElements({ observation: record.snapshot, regions: [result.selected] }).get(
                      result.selected.id
                  )
                : undefined;
            return {
                ...result,
                region_ref: result.selected ? `${record.revision}:visual:${result.selected.id}` : null,
                // The same text as an actionable AX element: press it through AX instead of its pixels.
                element_ref: cover ? `${record.revision}:${cover.element}` : null,
                revision: record.revision,
                metrics: budget.snapshot(),
            };
        });
    }
    async resolve_target(input: ComputerCall<"resolve_target">) {
        const { options, signal } = parseCall("resolve_target", input);
        return this.exclusive(async () => {
            let record = this.record({ app: options.app, revision: options.revision });
            if (options.host_decision) {
                const rootKey = options.within_ref
                    ? this.select({ record, input: { element_ref: options.within_ref } }).targetKey
                    : undefined;
                if (options.within_ref && !rootKey) {
                    throw new ComputerUseError(
                        "INVALID_TARGET",
                        "Host handoff scope requires a native target fingerprint."
                    );
                }
                this.forget(options.app);
                const result = await this.native.run({
                    args: seeArguments({
                        app: options.app,
                        windowId: record.snapshot.window.id,
                        ...observedScope(record.snapshot.scope, record.query),
                        depth: 50,
                        image: false,
                    }),
                    timeoutMs: options.timeout_ms ?? this.timeoutMs,
                    signal,
                });
                if (!result.ok) {
                    throw new ComputerUseError(
                        "OBSERVATION_FAILED",
                        result.error ?? "Host handoff observation failed.",
                        result
                    );
                }
                const fresh = snapshotSchema.parse(result);
                if (!sameScope(record.snapshot, fresh)) {
                    throw new ComputerUseError("SCOPE_CHANGED", "Host handoff app/window changed.");
                }
                record = this.store({
                    app: options.app,
                    snapshot: fresh,
                    implicitActionAllowed: true,
                    image: false,
                    query: record.query,
                });
                if (rootKey) {
                    const roots = fresh.elements.filter((row) => row.targetKey === rootKey);
                    if (roots.length !== 1) {
                        throw new ComputerUseError("INVALID_TARGET", "Host handoff scope changed or became ambiguous.");
                    }
                    options.within_ref = `${record.revision}:${roots[0].index}`;
                }
            }
            let observation: Observation = record.snapshot;
            const admittedElements = new Set(
                candidatesFor({ observation, action: options.action }).map((candidate) => candidate.element)
            );
            observation = {
                ...observation,
                elements: observation.elements.map((row) =>
                    admittedElements.has(row.index) ? row : { ...row, actions: [], valueSettable: false }
                ),
            };
            if (options.within_ref) {
                const root = this.select({ record, input: { element_ref: options.within_ref } });
                const start = observation.elements.findIndex((row) => row.index === root.index);
                let end = start + 1;
                while (end < observation.elements.length && observation.elements[end].depth > root.depth) {
                    end++;
                }
                observation = { ...observation, elements: observation.elements.slice(start, end) };
            }
            if (options.query || options.role) {
                const query = options.query?.toLocaleLowerCase();
                observation = {
                    ...observation,
                    elements: observation.elements.filter(
                        (row) =>
                            (!options.role || row.role === options.role) &&
                            (!query ||
                                elementLabel(row).toLocaleLowerCase().includes(query) ||
                                row.AXIdentifier?.toLocaleLowerCase().includes(query))
                    ),
                };
            }
            const session = new ControlSession({
                driver: {
                    observe: async () => observation,
                    act: async () => {
                        throw new Error("Resolution is read-only.");
                    },
                },
                signal,
                limits: { maxActions: 0, maxRequests: 1, timeoutMs: options.timeout_ms ?? 15000 },
                evaluate: async (call) =>
                    this.evaluate({
                        ...call,
                        provider: options.provider,
                    }),
            });
            const result = await chooseCandidate({
                observation,
                intent: options.intent,
                mode: options.chooser,
                action: options.action,
                binding: options.binding,
                hostDecision: options.host_decision,
                session,
            });
            return {
                ...result,
                ref: result.selected ? `${record.revision}:${result.selected.element}` : null,
                revision: record.revision,
                metrics: session.report(),
            };
        });
    }
    async await_condition(input: ComputerCall<"await_condition">) {
        const { options, signal } = parseCall("await_condition", input);
        return this.exclusive(async () => {
            const previous = this.record(options).snapshot;
            if (previous.scope === "query") {
                throw new ComputerUseError(
                    "INVALID_SCOPE",
                    'await_condition re-reads a whole window or its browser chrome; observe with scope "window" or "chrome" first.'
                );
            }

            this.forget(options.app);
            this.menus.close(options.app);
            const nativeDriver = new NativeControlDriver({
                app: options.app,
                windowId: previous.window.id,
                scope: previous.scope,
                image: false,
                expectedURL: options.expected_url,
                run: (call) => this.native.run(call),
            });
            const driver: ControlDriver = {
                observe: async (call) => {
                    const observation = await nativeDriver.observe(call);
                    if (!sameScope(previous, observation)) {
                        throw new ComputerUseError("SCOPE_CHANGED", "The observed app instance or window changed.");
                    }
                    return observation;
                },
                act: async () => {
                    throw new Error("Semantic waits cannot dispatch actions.");
                },
            };
            const result = await awaitCondition({
                condition: options.condition,
                evidenceScope: options.evidence_scope,
                exact: options.exact,
                driver,
                signal,
                source: new NativeObservationSource({ driver, run: (call) => this.native.run(call) }),
                limits: { timeoutMs: options.timeout_ms ?? 30000, maxRequests: options.max_requests },
                evaluate: async (call) =>
                    this.evaluate({
                        ...call,
                        provider: options.provider,
                    }),
            });
            return { ...result, refreshRequired: true };
        });
    }
    async verify_state(input: ComputerCall<"verify_state">) {
        const { options, signal } = parseCall("verify_state", input);
        if (!options.exact && !options.jev) {
            throw new ComputerUseError(
                "JEV_NOT_ENABLED",
                "Provide exact readback or explicitly enable Jev with jev:true."
            );
        }
        this.record({ app: options.app, revision: options.revision });
        const budget = new OperationBudget({
            timeoutMs: options.timeout_ms ?? 15000,
            maxActions: 0,
            maxRequests: 1,
            signal,
        });
        const state = await this.get_app_state({
            app: options.app,
            image: false,
            timeout_ms: Math.max(1, Math.floor(budget.remaining())),
            signal: budget.signal,
        });
        return this.exclusive(async () => {
            const record = this.record({ app: options.app, revision: state.revision });
            const result = await judgeOutcome({
                observation: record.snapshot,
                expect: options.expect,
                exact: options.exact,
                signal: budget.signal,
                evaluate: async (call) => {
                    budget.take("request");
                    return this.evaluate({
                        ...call,
                        provider: options.provider,
                        timeoutMs: budget.remaining(),
                        signal: budget.signal,
                    });
                },
            });
            return { ...result, revision: record.revision, metrics: budget.snapshot() };
        });
    }
    async read_image(app: string): Promise<Uint8Array> {
        const record = this.record({
            app,
        });
        const screenshot = record.snapshot.screenshot;
        const expected = record.snapshot.perception?.capture?.pngHash;
        if (!screenshot.path || !expected) {
            throw new ComputerUseError("IMAGE_REQUIRED", "Get a fresh image-backed state first.");
        }
        const file = Bun.file(screenshot.path);
        if (file.size > 32 * 1024 * 1024) {
            throw new ComputerUseError("IMAGE_TOO_LARGE", "Screenshot exceeds the image budget.");
        }
        const data = await readFile(screenshot.path);
        if (createHash("sha256").update(data).digest("hex") !== expected) {
            throw new ComputerUseError("IMAGE_CHANGED", "Screenshot file changed after capture.");
        }
        return data;
    }
    close_session(input: ComputerCall<"close_session"> = {}) {
        const { options } = parseCall("close_session", input);
        if (this.busy) {
            throw new ComputerUseError("BUSY", "Wait for the current operation before closing its session.");
        }
        for (const [app, session] of this.liveSessions) {
            if (!options.app || app === options.app) {
                session.close();
            }
        }
        this.menus.close(options.app);
        if (options.app) {
            this.forget(options.app);
        } else {
            for (const app of this.records.keys()) {
                this.forget(app);
            }
        }
        if (this.records.size === 0) {
            this.artifacts.dispose();
        }
        return { ok: true };
    }
}
