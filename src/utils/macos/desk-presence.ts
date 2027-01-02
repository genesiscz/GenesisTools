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
/** An older input is "nobody there" for every rule, whoever made it. */
const ASK_WHO_UNDER_S = 60 * 60;

/** Whether someone sits at this Mac: seconds since the last input of a person, and whether the screen is locked. */
export interface DeskPresence {
    /**
     * An event that an agent's tool posted does not count. Null when nobody can say: `ioreg` gave no idle time, or the
     * newest input is a tool's and no earlier one of a person is known. `awayFromDesk` decides what that means.
     */
    idleSeconds: number | null;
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

/** When a person used the Mac last (epoch ms), as the newest reading before an agent's events saw it. */
function readLastInput(): number | null {
    try {
        const value: unknown = SafeJSON.parse(readFileSync(lastInputPath(), "utf8"), { strict: true });
        return typeof value === "object" && value !== null && "at" in value && typeof value.at === "number"
            ? value.at
            : null;
    } catch (error) {
        if (!isMissingFileError(error)) {
            log.debug({ error }, "the last input of a person could not be read");
        }

        return null;
    }
}

/** A cache: without it the time is unknown while the newest input is an agent's, until the next real one. */
function keepLastInput(at: number): void {
    const known = readLastInput();

    if (known !== null && Math.abs(at - known) < 5_000) {
        return;
    }

    try {
        mkdirSync(dirname(lastInputPath()), { recursive: true });
        atomicWriteFileSync(lastInputPath(), SafeJSON.stringify({ at }));
    } catch (error) {
        log.debug({ error }, "the last input of a person could not be kept");
    }
}

async function readInputSource(): ReturnType<Required<PersonIdleDeps>["source"]> {
    const { status, stdout } = await boundedCommand({ command: [PMSET, "-g", "assertions"], timeoutMs: 3000 });
    return status === 0 ? parseInputSource(stdout) : null;
}

/** For tests: who made the newest event, who counts as an agent, and the time. */
interface PersonIdleDeps {
    source?: () => Promise<InputPoster | "device" | null>;
    isAgent?: (poster: InputPoster) => boolean;
    now?: number;
}

/**
 * Seconds since a person's last input. Until 2027-01-02 each click of an agent counted: with nobody at the Mac the night
 * read as "in use" for 40 minutes of an hour, heavy work waited, and the phone skipped its alerts.
 */
export async function personIdle(
    idleSeconds: number,
    { source: readSource = readInputSource, isAgent = isAgentInput, now = Date.now() }: PersonIdleDeps = {}
): Promise<number | null> {
    if (idleSeconds >= ASK_WHO_UNDER_S) {
        return idleSeconds;
    }

    const source = await readSource();

    // Not named: it counts as a person, as before, but nobody may remember it as one.
    if (source === null) {
        return idleSeconds;
    }

    if (source === "device" || !isAgent(source)) {
        keepLastInput(now - idleSeconds * 1000);
        return idleSeconds;
    }

    const last = readLastInput();
    log.debug({ source, idleSeconds, last }, "the newest input is an agent's");
    return last === null ? null : Math.max(idleSeconds, Math.floor((now - last) / 1000));
}

/** Reads the desk presence with two `ioreg` calls (about 20 ms each) and, after a fresh input, one of `pmset` (90 ms). */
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
        idleSeconds: idleSeconds === null ? null : await personIdle(idleSeconds, deps),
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
    { locked, idleSeconds }: DeskPresence,
    idleMinutes: number,
    { unknown = "away" }: { unknown?: "away" | "here" } = {}
): boolean {
    const isIdle = idleSeconds !== null && idleSeconds >= idleMinutes * 60;

    if (unknown === "here") {
        return locked === true || isIdle;
    }

    return locked !== false || idleSeconds === null || isIdle;
}
