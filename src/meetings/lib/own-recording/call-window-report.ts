import { writeFileSync } from "node:fs";
import { abortableSleep } from "@genesiscz/utils/async";
import { SafeJSON } from "@genesiscz/utils/json";
import type { CallFacts, CallNode, CallTree } from "@genesiscz/utils/meetings/call-reading";
import type { MeetingPlatformId } from "@genesiscz/utils/meetings/platform";
import { z } from "zod";
import {
    type CallApp,
    type CallWindowPort,
    type CallWindowState,
    callFactsOf,
    NativeCallWindow,
    platformsOfApp,
    runningCall,
    type WindowTree,
} from "./call-window";
import { ClassChanges } from "./observe";

export const MAX_WATCH_SEC = 600;
/** A dump keeps a tree each time the reading changes, up to this many. */
const MAX_DUMPED_TREES = 40;
const READ_TIMEOUT_MS = 5_000;

export const callWindowOptionsSchema = z
    .object({
        /** Read this app instead of the one that uses the microphone. */
        pid: z.number().int().positive().optional(),
        /** Read once a second for this long, and report each change. One reading without it. */
        seconds: z.number().int().min(1).max(MAX_WATCH_SEC).optional(),
        /** Write the shape of the trees here, with every private word replaced. */
        dump: z.string().min(1).optional(),
    })
    .strict();
export type CallWindowOptions = z.infer<typeof callWindowOptionsSchema>;

export interface CallWindowReport {
    /** Null: no app of a known platform uses the microphone (or the app of `pid` belongs to none). */
    platform: MeetingPlatformId | null;
    app?: string;
    pid?: number;
    /** The apps that use a microphone now, whatever they are. */
    microphone: string[];
    /** Each reading that differs from the one before; `facts` null: the app's windows show no call. */
    readings: Array<{ atSec: number; facts: CallFacts | null }>;
    windows: CallWindowState[];
    nodes?: number;
    ms?: number;
    /** Which limit cut the last tree. */
    cut?: string;
    /** The class names that came and went, most often first: a speaker mark is among them. */
    changedClasses: Array<{ className: string; changes: number }>;
    dump?: string;
}

/** Words of the call apps themselves. A dump keeps them, because a parser needs them; every other word is replaced. */
const APP_WORDS = new Set(
    `a an and are at available call camera chat context contributors end for from group guest hand has host in is
    leave list main me meeting menu mic microphone more mute muted of off on open options organizer organiser co-organizer
    participant participants attendee attendees people pin pinned presenter presenting raise raised remotely remove
    row screen self share sharing show speaking spotlighted stop talking the this tile to turn unfamiliar external
    unmute unmuted unpin video view window with you your can't cannot
    hovor hovoru je k kamera kontextová místní mikrofon mikrofonu nabídka dispozici opustit organizátor organizátorka
    prezentující připnout účastník účastníci účastnice vypnout vypnuto vypnutý vypnutá zapnout zapnuto zapnutý zapnutá
    zvednutá ruka host externí ztlumit ztlumeno ztlumený ztlumená ztlumení zrušit lidé`
        .split(/\s+/)
        .filter(Boolean)
);
const WORD = /[\p{L}\p{M}\p{N}@_’'-]+/gu;
/** An icon font's word ("mic_off"), which is no text of a person. */
const ICON_WORD = /^[a-z]+(?:_[a-z0-9]+)+$/;

function letters(index: number): string {
    let rest = index;
    let name = "";

    do {
        name = String.fromCharCode(97 + (rest % 26)) + name;
        rest = Math.floor(rest / 26) - 1;
    } while (rest >= 0);

    return name;
}

/**
 * Trees whose private words are gone and whose shape is not: the same word gets the same stand-in in every tree, so a
 * name in a tile still matches that name in the people list. Roles, classes, frames and the words of the app stay.
 */
export class TreeMask {
    private readonly standIns = new Map<string, string>();

    private word(word: string): string {
        const plain = word.normalize("NFC").toLowerCase();

        if (APP_WORDS.has(plain) || ICON_WORD.test(word)) {
            return word;
        }

        if (/^\p{N}+$/u.test(word)) {
            return "0".repeat(word.length);
        }

        const known = this.standIns.get(plain) ?? `x${letters(this.standIns.size)}`;
        this.standIns.set(plain, known);
        return /^\p{Lu}/u.test(word) ? known[0]!.toUpperCase() + known.slice(1) : known;
    }

    private text(text: string | undefined): string | undefined {
        return text?.replace(WORD, (word) => this.word(word));
    }

    /** An id or a class name: code of the app, unless a private word or an account's number is in it. */
    private code(name: string): string {
        const plain = name.normalize("NFC").toLowerCase();
        const isPrivate =
            /[^\w-]/.test(name) ||
            [...this.standIns.keys()].some((word) => word.length > 2 && plain.split(/[-_\d]+/).includes(word));
        return isPrivate ? "masked" : name.replace(/\d{4,}|(?=[a-f]*\d)[a-f\d]{8,}/gi, "0");
    }

    private node(node: CallNode, step: "texts" | "codes"): CallNode {
        const { label, value, id, classes, children, ...rest } = node;
        const text = (one: string | undefined) => (step === "texts" ? this.text(one) : one);
        const code = (one: string) => (step === "codes" ? this.code(one) : one);
        return {
            ...rest,
            ...(label ? { label: text(label) } : {}),
            ...(value ? { value: text(value) } : {}),
            ...(id ? { id: code(id) } : {}),
            ...(classes ? { classes: classes.map((name) => (/^[\w-]+$/.test(name) ? name : "masked")) } : {}),
            ...(children ? { children: children.map((child) => this.node(child, step)) } : {}),
        };
    }

    /** All trees together: an id is checked against the words of every one. */
    trees(trees: readonly CallTree[]): CallTree[] {
        return trees
            .map((tree) => ({ ...tree, windows: tree.windows.map((window) => this.node(window, "texts")) }))
            .map((tree) => ({
                ...tree,
                pid: 0,
                ...(tree.url ? { url: tree.url.replace(/^(https?:\/\/[^/]+\/).*$/, "$1aaa-bbbb-ccc") } : {}),
                windows: tree.windows.map((window) => this.node(window, "codes")),
            }));
    }
}

async function appToRead(port: CallWindowPort, pid: number | undefined): Promise<CallApp | undefined> {
    if (pid === undefined) {
        return runningCall(port);
    }

    const { bundleId } = await port.tree({ pid, windowIds: [], timeoutMs: READ_TIMEOUT_MS });
    const platform = platformsOfApp(bundleId)[0];
    return platform && { platform: platform.id, observer: platform.observer, pid, bundleId };
}

/**
 * What the reader sees in the running call now. It reads and saves nothing, except the file that `dump` names. A
 * reading comes from the same parser as a recording's own.
 */
export async function readCallWindow(
    input: CallWindowOptions & { signal?: AbortSignal; onReading?: (atSec: number, facts: CallFacts | null) => void },
    port: CallWindowPort = new NativeCallWindow()
): Promise<CallWindowReport> {
    const { signal, onReading, ...options } = input;
    const { pid, seconds, dump } = callWindowOptionsSchema.parse(options);

    try {
        const microphone = [
            ...new Set((await port.inputs()).map((one) => one.app ?? one.bundleId ?? `pid ${one.pid}`)),
        ];
        const app = await appToRead(port, pid);

        if (!app) {
            return {
                platform: null,
                ...(pid ? { pid } : {}),
                microphone,
                readings: [],
                windows: [],
                changedClasses: [],
            };
        }

        const readings: CallWindowReport["readings"] = [];
        const trees: WindowTree[] = [];
        const classes = new ClassChanges();
        const started = Date.now();
        let read: WindowTree;
        let last: string | undefined;

        for (;;) {
            read = await port.tree({ pid: app.pid, url: app.observer.url, timeoutMs: READ_TIMEOUT_MS });
            const facts = callFactsOf(app.observer, read);
            const atSec = Math.round((Date.now() - started) / 100) / 10;
            const key = SafeJSON.stringify(facts);
            classes.note(read.windows);

            if (key !== last) {
                last = key;
                readings.push({ atSec, facts });
                onReading?.(atSec, facts);

                if (trees.length < MAX_DUMPED_TREES) {
                    trees.push(read);
                }
            }

            if (seconds === undefined || signal?.aborted || Date.now() - started >= seconds * 1000) {
                break;
            }

            // A stop ends the wait, and the report covers what was read until then.
            await abortableSleep(1000, signal).catch((error: unknown) => {
                if (!signal?.aborted) {
                    throw error;
                }
            });
        }

        if (dump) {
            writeFileSync(dump, `${SafeJSON.stringify(dumped(app.platform, trees), null, 2)}\n`, { mode: 0o600 });
        }

        return {
            platform: app.platform,
            app: app.app ?? app.bundleId,
            pid: app.pid,
            microphone,
            readings,
            windows: read.windowStates,
            nodes: read.nodes,
            ms: read.ms,
            ...(read.cut ? { cut: read.cut } : {}),
            changedClasses: classes.top(),
            ...(dump ? { dump } : {}),
        };
    } finally {
        port.close();
    }
}

/** A fixture: the trees with their window states, so a test runs the parser on them as the reader does. */
function dumped(platform: MeetingPlatformId, trees: readonly WindowTree[]) {
    const masked = new TreeMask().trees(trees);
    return {
        version: 1,
        platform,
        trees: masked.map((tree, index) => ({
            ...tree,
            windowIds: trees[index]!.windowIds.map((_, at) => at + 1),
            windowStates: trees[index]!.windowStates,
        })),
    };
}
