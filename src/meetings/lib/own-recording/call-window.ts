import { readFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { axCommandLine, ensureBinaryAsync, ensurePinnedBinaryAsync } from "@app/control/lib/runner";
import { MEETING_PLATFORMS } from "@app/meetings/lib/platforms";
import type { CallFacts, CallNode, CallObserver, CallTree } from "@genesiscz/utils/meetings/call-reading";
import type { MeetingPlatformId } from "@genesiscz/utils/meetings/platform";
import { JsonLineProcess, type JsonLineTransport } from "@genesiscz/utils/process/json-line-process";
import { z } from "zod";

/** Why ax-tool could not answer: `no-permission` (Accessibility), `no-process`, `read-failed`, `unsupported`. */
export class CallWindowError extends Error {
    constructor(
        message: string,
        readonly code: string
    ) {
        super(message);
        this.name = "CallWindowError";
    }
}

const audioInputSchema = z.object({
    pid: z.number(),
    bundleId: z.string().optional(),
    /** The app the process works for: a browser and Teams record in a helper process. */
    appPid: z.number(),
    appBundleId: z.string().optional(),
    app: z.string().optional(),
    /** The input devices it has open; absent from an older ax-tool. */
    devices: z.array(z.object({ id: z.string(), name: z.string(), transport: z.string() })).optional(),
});
export type AudioInput = z.infer<typeof audioInputSchema>;

/** `covered`: other windows hide all of it. `hidden`: minimized, or on another Space. */
export const CALL_WINDOW_STATES = ["visible", "covered", "hidden"] as const;
export type CallWindowState = (typeof CALL_WINDOW_STATES)[number];

function isCallNode(value: unknown): value is CallNode {
    return typeof value === "object" && value !== null && "role" in value && typeof value.role === "string";
}

const windowTreeSchema = z.object({
    bundleId: z.string(),
    pid: z.number(),
    url: z.string().optional(),
    complete: z.boolean(),
    /** Which limit cut the tree. */
    cut: z.string().optional(),
    // ax-tool built the nodes; a check of all of them once a second would cost more than the read is worth.
    windows: z.array(z.custom<CallNode>(isCallNode)),
    windowIds: z.array(z.number()),
    windowStates: z.array(z.enum(CALL_WINDOW_STATES)),
    nodes: z.number(),
    ms: z.number(),
});
/** An app's windows as ax-tool read them: the tree a parser takes, and what the window server says of each window. */
export type WindowTree = z.infer<typeof windowTreeSchema>;

export interface WindowTreeRequest {
    pid: number;
    url?: RegExp;
    windowIds?: number[];
    timeoutMs?: number;
}

/** Which build of ax-tool reads, and whether it can give the class names of a page. Without them no mark is seen. */
export interface AxToolFacts {
    id: string;
    classes: boolean;
}

/** The two questions this Mac is asked. A test answers them itself. */
export interface CallWindowPort {
    inputs(): Promise<AudioInput[]>;
    tree(request: WindowTreeRequest): Promise<WindowTree>;
    /** The ax-tool that answers, once it runs. */
    reader?(): AxToolFacts | undefined;
    close(): void;
}

const refusalSchema = z.object({ ok: z.literal(false), error: z.string(), code: z.string().default("read-failed") });
/** Past ax-tool's own limit for one read: an answer this late means that the process hangs. */
const ANSWER_GRACE_MS = 5_000;
const MAX_ANSWER_CHARS = 16_000_000;

/** One resident ax-tool (`call-tree --serve`), started at the first question and again after it was lost. */
export class NativeCallWindow implements CallWindowPort {
    private child?: Promise<JsonLineTransport>;
    private closed = false;
    private facts?: AxToolFacts;

    /** `pinned`: a copy that no build of ax-tool replaces, for a reader that runs as long as a recording. */
    constructor(private readonly options: { pinned?: boolean } = {}) {}

    async inputs(): Promise<AudioInput[]> {
        return z
            .object({ processes: z.array(audioInputSchema) })
            .parse(await this.ask({ cmd: "inputs" }, ANSWER_GRACE_MS)).processes;
    }

    async tree(request: WindowTreeRequest): Promise<WindowTree> {
        const { pid, url, windowIds, timeoutMs = 800 } = request;
        const input = {
            cmd: "tree",
            pid,
            timeoutMs,
            ...(windowIds ? { windowIds } : {}),
            ...(url ? { webUrl: url.source } : {}),
        };
        return windowTreeSchema.parse(await this.ask(input, timeoutMs + ANSWER_GRACE_MS));
    }

    reader(): AxToolFacts | undefined {
        return this.facts;
    }

    close(): void {
        this.closed = true;
        void this.drop();
    }

    private async ask(input: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
        if (this.closed) {
            throw new CallWindowError("the call window reader is closed", "read-failed");
        }

        this.child ??= this.start();
        let answer: unknown;

        try {
            answer = await (await this.child).request({ input, timeoutMs });
        } catch (error) {
            await this.drop();
            throw error;
        }

        const refusal = refusalSchema.safeParse(answer);

        if (refusal.success) {
            throw new CallWindowError(refusal.data.error, refusal.data.code);
        }

        return answer;
    }

    private async start(): Promise<JsonLineTransport> {
        const options = { trigger: "call-window" };
        const binary = await (this.options.pinned ? ensurePinnedBinaryAsync(options) : ensureBinaryAsync(options));
        // An older ax-tool answers without the classes and without an error, so its own code is asked.
        this.facts ??= {
            id: basename(dirname(binary)),
            classes: (await readFile(binary)).includes("AXDOMClassList"),
        };
        return new JsonLineProcess({
            command: axCommandLine(binary, ["call-tree", "--serve"]),
            maxAnswer: MAX_ANSWER_CHARS,
        });
    }

    private async drop(): Promise<void> {
        const child = this.child;
        this.child = undefined;
        await child?.then(
            (transport) => transport.close(),
            () => undefined
        );
    }
}

export interface CallApp {
    platform: MeetingPlatformId;
    observer: CallObserver;
    pid: number;
    bundleId: string;
    app?: string;
}

const OBSERVERS = Object.values(MEETING_PLATFORMS).flatMap(({ id, observer }) => (observer ? [{ id, observer }] : []));

/** The platforms whose call can run in this app. */
export function platformsOfApp(bundleId: string | undefined): Array<{ id: MeetingPlatformId; observer: CallObserver }> {
    return bundleId ? OBSERVERS.filter(({ observer }) => observer.bundleIds.includes(bundleId)) : [];
}

/**
 * Apps that listen and hold no call: dictation, note takers and recorders. A name that is missing here gives an
 * `unread` that names the app, so the error is seen; the other way round a call would be lost in silence.
 */
const NO_CALL_APPS: ReadonlySet<string> = new Set([
    "com.electron.wispr-flow",
    "com.genesiscz.genesistools",
    "com.apple.CoreSpeech",
    "com.apple.VoiceMemos",
    "com.apple.QuickTimePlayerX",
    "com.apple.systempreferences",
    "com.apple.Siri",
    "com.superduper.superwhisper",
    "com.obsproject.obs-studio",
    "pl.maketheweb.cleanshotx",
]);

/** Whether a call can run in what uses a microphone. A process without a bundle is a command line tool, as our recorder. */
export function canHoldCall({ appBundleId, bundleId }: Pick<AudioInput, "appBundleId" | "bundleId">): boolean {
    return !!appBundleId && !!bundleId && !NO_CALL_APPS.has(appBundleId) && !NO_CALL_APPS.has(bundleId);
}

/** The apps of a known platform that use a microphone now. In a browser it is a call only at the platform's address. */
export function callApps(inputs: readonly AudioInput[]): CallApp[] {
    const apps = new Map<string, CallApp>();

    for (const input of inputs) {
        for (const { id, observer } of platformsOfApp(input.appBundleId)) {
            apps.set(`${id} ${input.appPid}`, {
                platform: id,
                observer,
                pid: input.appPid,
                bundleId: input.appBundleId!,
                ...(input.app ? { app: input.app } : {}),
            });
        }
    }

    return [...apps.values()];
}

function treeOf(read: WindowTree, keep: (index: number) => boolean): CallTree {
    const { bundleId, pid, url, complete, windows } = read;
    return { bundleId, pid, ...(url ? { url } : {}), complete, windows: windows.filter((_, index) => keep(index)) };
}

/**
 * What the app's windows say about the call. Only a window on the screen is believed: a Chromium page that is covered
 * or hidden stops drawing, so its tree can show who spoke minutes ago. Null: no window shows a call.
 */
export function callFactsOf(observer: CallObserver, read: WindowTree): CallFacts | null {
    for (const state of CALL_WINDOW_STATES) {
        const facts = observer.read(treeOf(read, (index) => read.windowStates[index] === state));

        if (facts) {
            return state === "visible" ? facts : { speaking: null, muted: null, people: null, reason: state };
        }
    }

    return null;
}

/** The windows that show the call, so the next read leaves the app's other windows out. */
export function callWindowIds(observer: CallObserver, read: WindowTree): number[] {
    return read.windowIds.filter((id, index) => id > 0 && observer.read(treeOf(read, (at) => at === index)) !== null);
}

/** The call that runs on this Mac now, by its app and (in a browser) its address; undefined when none does. */
export async function runningCall(port: CallWindowPort): Promise<CallApp | undefined> {
    return firstCall(port, callApps(await port.inputs()));
}

/** The first of the apps that is in a call. A browser whose page cannot be read does not hide a call in another app. */
export async function firstCall(port: CallWindowPort, apps: readonly CallApp[]): Promise<CallApp | undefined> {
    let unread: { error: unknown } | undefined;

    for (const app of apps) {
        try {
            if (!app.observer.url || (await port.tree({ pid: app.pid, url: app.observer.url })).url) {
                return app;
            }
        } catch (error) {
            unread ??= { error };
        }
    }

    if (unread) {
        throw unread.error;
    }

    return undefined;
}
