import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { genesisAppLauncherPath } from "@genesiscz/utils/macos/genesis-app";
import { readExecutablePath } from "@genesiscz/utils/process/processes";
import { projectPathFor, wholeProject, writeProject } from "@genesiscz/utils/recording-editor/project";
import { readPaused } from "../auto";
import { saveClip } from "../clip";
import { clipIdFrom } from "../cut";
import { clipDir, clipsDir } from "../paths";
import type { RatedMoment } from "../prepare/choose";
import { LIVE_PREPARE, type PrepareDeps } from "../prepare/live";
import { fakePosting } from "../publishers/test-posting";
import type { MacNow } from "./queue-rules";
import { startClipsService } from "./service";

/**
 * The real service with invented work, in a process of its own, so that a test can kill it: `bun test-service.ts <step ms>`
 * with GENESIS_TOOLS_HOME set. Each thing that it does is a line of `calls.txt` in the clips folder.
 */

export const QUIET_MAC: MacNow = {
    ...{
        at: 0,
        isQuiet: true,
        paused: false,
        offline: false,
        power: null,
        battery: null,
        busy: null,
        freeMb: 1e6,
        keepFreeMb: 15_000,
        program: null,
    },
};
/** A clock that finds nothing and starts no task. */
export const quietClock = {
    sites: {
        list: async () => ({ recordings: [], picture: null }),
        picture: async () => undefined,
        isGone: async () => false,
        isOpen: async () => true,
        recordChat: () => undefined,
    },
    arm: async () => undefined,
    disarm: async () => undefined,
    views: async () => undefined,
};
/** Night on a Mac with room and power. Only "Stop all" is read from the settings. */
export const quietMac = {
    read: async () => ({ ...QUIET_MAC, at: Date.now(), paused: await readPaused() }),
    forget: () => undefined,
};
/**
 * With these the test's own process counts as the Clips window, as the app's program does. A program that it starts is
 * still read as it is.
 */
export const asWindow = {
    executable: (pid: number) => (pid === process.pid ? genesisAppLauncherPath() : readExecutablePath(pid)),
};
export const callsPath = () => clipsDir("calls.txt");
const note = (line: string) => {
    mkdirSync(dirname(callsPath()), { recursive: true });
    appendFileSync(callsPath(), `${line}\n`);
};

const SIZE = { durationUs: 30_000_000, width: 852, height: 480 };
const URL = "https://kick.com/streamer-a/videos/1";
const moment = (n: number): RatedMoment => ({
    ...{
        momentId: `v-${n}`,
        stream: "v",
        peakSec: n * 1000,
        clipped: null,
        title: null,
        score: 20 - n,
        kind: `kind-${n}`,
    },
    ...{ reasons: ["loud"], why: [], file: null },
});

export function fakePrepare(stepMs: number): PrepareDeps {
    const slow = async (what: string, movie: string) => {
        const line = `${what} ${movie.split("/").at(-2)}`;
        note(`begins ${line}`);
        await Bun.sleep(stepMs);
        note(line);
    };
    return {
        ...LIVE_PREPARE,
        requireApp: () => {},
        resolve: async (from, signal) =>
            from.startsWith("clip:")
                ? LIVE_PREPARE.resolve(from, signal)
                : { kind: "recording", id: "kick-1", from, title: "Night", streamer: null, site: "kick" },
        chat: async () => {},
        curves: async () => {},
        moments: async (input) => (input.source.kind === "clip" ? LIVE_PREPARE.moments(input) : [1, 2, 3].map(moment)),
        look: async () => 0,
        cut: async (picked, from, signal) => {
            if (from.kind === "clip") {
                return LIVE_PREPARE.cut(picked, from, signal);
            }

            const id = clipIdFrom(picked.momentId);
            const movie = join(clipDir(id), "movie.mp4");
            mkdirSync(clipDir(id), { recursive: true });
            await slow("cut", movie);
            writeFileSync(movie, "movie");
            writeProject(projectPathFor(movie), wholeProject({ video: movie, ...SIZE }));
            const source = { site: "kick" as const, url: URL, fromSec: 0, toSec: 30, chat: null };
            const clip = saveClip({
                ...{ version: 1, id, title: "Night", streamer: null, language: "en", movie, durationSec: 30, source },
                ...{ candidateId: picked.momentId, createdAt: new Date().toISOString() },
                origin: { kind: "moment", momentId: picked.momentId },
            });
            return { clip, quality: "low", notes: [] };
        },
        scan: (movie) => slow("scan", movie),
        propose: async (movie) => ({ version: 1, movie, proposals: [] }),
        guard: async (movie) => ({ version: 1, movie, proposals: [] }),
        hide: async () => {},
        titles: async () => {
            throw new Error("no model in a test");
        },
        preview: async ({ movie }) => {
            await slow("preview", movie);
            return { movie, poster: null };
        },
        cutout: async (movie) => {
            await slow("head", movie);
            throw new Error("no app in a test");
        },
        transcribe: async ({ movie }) => {
            await slow("transcribe", movie);
        },
    };
}

/** A renderer that writes half a movie and then hangs, as the app's did. When `finish` is there it is a good one. */
async function render(argv: string[]) {
    const out = argv.find((item) => item.endsWith(".mp4")) ?? "";
    note("export begins");

    if (!existsSync(clipsDir("finish"))) {
        writeFileSync(out, "half a movie");
        const { noteChild } = await import("@genesiscz/utils/process/child-scope");
        // Its command line starts with "/" and names a file of the home, as the one of the app does.
        const command = ["/bin/sh", "-c", "sleep 300; true", "renderer", "--out", out];
        const child = Bun.spawn(command, { env: process.env, detached: true });
        noteChild(child.pid);
        note(`renderer ${child.pid}`);

        if ((await child.exited) !== 0) {
            return { code: 1, stdout: '{"ok":false,"error":"the renderer was ended"}', stderr: "" };
        }
    }

    writeFileSync(out, "a whole movie");
    note("export ends");
    return { code: 0, stdout: '{"ok":true}', stderr: "" };
}

if (import.meta.main) {
    const start = await startClipsService({
        mac: quietMac,
        ownsProcess: true,
        // A test is no person, on a machine without an agent too.
        callerReads: { behind: (pid) => ({ harness: "claude-code", sessionId: null, pid, by: "environment" }) },
        deps: {
            prepare: fakePrepare(Number(process.argv[2] ?? 50)),
            posting: fakePosting().deps,
            requireExporter: () => {},
            canExport: () => true,
            clock: quietClock,
            loadFullQuality: async () => true,
            renderExport: render,
            transcribe: async () => {
                note("transcribed without a click");
                return { success: false, stderr: "" };
            },
        },
    });
    process.stdout.write(`${start.status}\n`);

    if (start.status === "started") {
        process.on("SIGTERM", () => start.service.stop("test"));
        await start.service.stopped;
        process.exit(0);
    }
}
