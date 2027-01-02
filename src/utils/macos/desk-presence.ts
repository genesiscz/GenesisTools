import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { boundedCommand } from "@genesiscz/utils/process/bounded-command";
import { readExecutablePath } from "@genesiscz/utils/process/processes";
import { atomicWriteFileSync, isMissingFileError } from "@genesiscz/utils/storage/atomic-file";
import { toolDataDir } from "@genesiscz/utils/storage/root";

const log = logger.child({ component: "macos:desk-presence" });
/** By its full path: the scheduler's PATH has no /usr/sbin, and an unread idle time counts as "somebody is there". */
const IOREG = "/usr/sbin/ioreg";
const PMSET = "/usr/bin/pmset";
/** A person who comes and goes between two readings this close is seen by one of them; a held job looks every 15 minutes. */
const FOLLOWED_MS = 20 * 60_000;
/** One reading may take this long, so an event this close to the last reading may be one that it missed. */
const READING_MS = 5_000;

/** Whether someone sits at this Mac: seconds since the last input of a person, and whether the screen is locked. */
export interface DeskPresence {
    /** Since a person's last input; an event that an agent's tool posted does not count. Null when `ioreg` did not say. */
    idleSeconds: number | null;
    /** Set when it may be longer than `idleSeconds`: the newer events are an agent's, and nobody looked before them. */
    isAtLeast?: boolean;
    /** Null when the console session could not be read. */
    locked: boolean | null;
}

/** `"HIDIdleTime" = 123456789` (nanoseconds) in `ioreg -c IOHIDSystem` output, as seconds. */
export function parseIdleSeconds(text: string): number | null {
    const match = /"HIDIdleTime"\s*=\s*(\d+)/.exec(text);
    return match ? Math.floor(Number(match[1]) / 1e9) : null;
}

/** `CGSSessionScreenIsLocked` in the console users of `ioreg -n Root -d1 -a` (a plist); absent means unlocked. */
export function parseScreenLocked(plist: string): boolean | null {
    if (!plist.includes("IOConsoleUsers")) {
        return null;
    }

    return /<key>CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(plist);
}

export interface InputPoster {
    pid: number;
    program: string;
}

/**
 * Who made the newest input event, from `pmset -g assertions`: macOS names the device of a real key or touch, and the
 * program of an event that a program posted. Null when it names neither.
 */
export function parseInputSource(assertions: string): InputPoster | "device" | null {
    const tickle = /UserIsActive named: "com\.apple\.iohideventsystem\.queue\.tickle([^"]*)"/.exec(assertions)?.[1];

    if (tickle === undefined) {
        return null;
    }

    const posted = /^\.nxevent service:\S+ pid:(\d+) process:(.+)$/.exec(tickle.trimEnd());
    return posted ? { pid: Number(posted[1]), program: posted[2] } : "device";
}

/**
 * Whether an agent made the event and no person. `tools control` posts through `ax-tool`, and a small command line tool is
 * gone a moment later. An app that runs posts for its person: a remote desktop, a mouse or a keyboard helper.
 */
export function isAgentInput(
    poster: InputPoster,
    executableOf: (pid: number) => string | null = readExecutablePath
): boolean {
    if (poster.program === "ax-tool") {
        return true;
    }

    const path = executableOf(poster.pid);
    return path === null || !/\.app\/|^\/(?:System|usr)\//.test(path);
}

const lastInputPath = (): string => toolDataDir("power", "last-input.json");

/** A person's last input (epoch ms), as the reading at `seenAt` knew it. */
interface LastInput {
    at: number;
    /** The person's last input is at `at` or earlier. */
    isAtLeast: boolean;
    seenAt: number;
}

function readLastInput(): LastInput | null {
    try {
        const value: unknown = SafeJSON.parse(readFileSync(lastInputPath(), "utf8"), { strict: true });

        if (
            typeof value !== "object" ||
            value === null ||
            !("at" in value && typeof value.at === "number") ||
            !("isAtLeast" in value && typeof value.isAtLeast === "boolean") ||
            !("seenAt" in value && typeof value.seenAt === "number")
        ) {
            return null;
        }

        return { at: value.at, isAtLeast: value.isAtLeast, seenAt: value.seenAt };
    } catch (error) {
        if (!isMissingFileError(error)) {
            log.debug({ error }, "the last input of a person could not be read");
        }

        return null;
    }
}

/** A cache: without it an agent's click hides when the person was here, until the next reading. */
function keepLastInput(last: LastInput): void {
    try {
        mkdirSync(dirname(lastInputPath()), { recursive: true });
        atomicWriteFileSync(lastInputPath(), SafeJSON.stringify(last));
    } catch (error) {
        log.debug({ error }, "the last input of a person could not be kept");
    }
}

async function readInputSource(): ReturnType<Required<PersonIdleDeps>["source"]> {
    const { status, stdout } = await boundedCommand({ command: [PMSET, "-g", "assertions"], timeoutMs: 3000 });
    return status === 0 ? parseInputSource(stdout) : null;
}

interface PersonIdleDeps {
    /** False for a command that only shows: it reads the last input and writes nothing. */
    keep?: boolean;
    /** For tests, as the two below: who made the newest event. */
    source?: () => Promise<InputPoster | "device" | null>;
    isAgent?: (poster: InputPoster) => boolean;
    now?: number;
}

async function findLastInput({
    newest,
    now,
    known,
    source: readSource,
    isAgent,
}: Required<Omit<PersonIdleDeps, "keep">> & { newest: number; known: LastInput | null }): Promise<
    Omit<LastInput, "seenAt">
> {
    if (known !== null && newest <= known.seenAt - READING_MS) {
        return known;
    }

    const source = await readSource();

    // An event that macOS does not name counts as a person's.
    if (source === null || source === "device" || !isAgent(source)) {
        return { at: newest, isAtLeast: false };
    }

    log.debug({ source, newest, known }, "the newest input is an agent's");
    return known !== null && now - known.seenAt <= FOLLOWED_MS ? known : { at: newest, isAtLeast: true };
}

/**
 * Seconds since a person's last input. Until 2027-01-02 each click of an agent counted, so a Mac with nobody at it read
 * as "in use": a night job waited 35 minutes for that, and a phone alert would have been skipped.
 */
export async function personIdle(
    idleSeconds: number,
    { keep = true, source = readInputSource, isAgent = isAgentInput, now = Date.now() }: PersonIdleDeps = {}
): Promise<Pick<DeskPresence, "idleSeconds" | "isAtLeast">> {
    const newest = now - idleSeconds * 1000;
    const { at, isAtLeast } = await findLastInput({ newest, now, known: readLastInput(), source, isAgent });

    if (keep) {
        keepLastInput({ at, isAtLeast, seenAt: now });
    }

    const idle = Math.max(idleSeconds, Math.floor((now - at) / 1000));
    return isAtLeast ? { idleSeconds: idle, isAtLeast } : { idleSeconds: idle };
}

/** Reads the desk presence with two `ioreg` calls (about 20 ms each) and, after a new event, one of `pmset` (90 ms). */
export async function readDeskPresence(deps: PersonIdleDeps = {}): Promise<DeskPresence> {
    const [idle, root] = await Promise.all([
        boundedCommand({
            command: [IOREG, "-c", "IOHIDSystem", "-r", "-d", "1", "-k", "HIDIdleTime"],
            timeoutMs: 3000,
        }),
        boundedCommand({ command: [IOREG, "-n", "Root", "-d1", "-a"], timeoutMs: 3000 }),
    ]);
    const idleSeconds = idle.status === 0 ? parseIdleSeconds(idle.stdout) : null;
    const presence: DeskPresence = {
        ...(idleSeconds === null ? { idleSeconds } : await personIdle(idleSeconds, deps)),
        locked: root.status === 0 ? parseScreenLocked(root.stdout) : null,
    };

    if (presence.idleSeconds === null || presence.locked === null) {
        log.debug(
            { idle: idle.status, root: root.status, stderr: `${idle.stderr}${root.stderr}`.slice(0, 300) },
            "desk presence partly unknown"
        );
    }

    return presence;
}

/**
 * Away from the desk: locked, or idle at least `idleMinutes`. What a Mac under load does not say in time counts as away
 * for a push, so that none is lost. Work that must not disturb him passes `unknown: "here"`: it began while he typed.
 */
export function awayFromDesk(
    { locked, idleSeconds, isAtLeast = false }: DeskPresence,
    idleMinutes: number,
    { unknown = "away" }: { unknown?: "away" | "here" } = {}
): boolean {
    const isIdle = idleSeconds !== null && idleSeconds >= idleMinutes * 60;

    if (unknown === "here") {
        return locked === true || isIdle;
    }

    return locked !== false || idleSeconds === null || isAtLeast || isIdle;
}
