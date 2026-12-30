import { realpathSync } from "node:fs";
import { logger } from "@genesiscz/utils/logger";
import { genesisAppLauncherPath } from "@genesiscz/utils/macos/genesis-app";
import { readExecutablePath } from "@genesiscz/utils/process/processes";
import { RpcError } from "@genesiscz/utils/rpc/errors";
import { type VerifiedCallerReads, verifiedHello } from "@genesiscz/utils/rpc/verified-caller";
import { ASK_ABOUT_WORK } from "../compilation/ask";
import { ASK_ABOUT_HAND_EDIT } from "../studio/hand-edit";
import { CLIPS_ERRORS, type ClipsMethod } from "./protocol";

/**
 * Methods that count only from a person. The first ones carry `confirmed: true`, which an agent must not give.
 * "It is not out" and "Go on" are a person's word too: the first lets a clip be posted again, the second lets the posts
 * out that he stopped.
 */
const CONFIRMED_BY_PERSON: Partial<Record<ClipsMethod, (params: Record<string, unknown>) => boolean>> = {
    "post.start": (params) => params.confirmed === true,
    "post.move": (params) => params.confirmed === true,
    "post.cancel": (params) => params.confirmed === true,
    "clip.transcribe": (params) => params.confirmed === true,
    "prepare.words": (params) => params.confirmed === true,
    // It uses the plan of his Claude subscription.
    "recording.read": (params) => params.confirmed === true,
    // It works his Mac for a long time, and the setting decides what the app does by itself.
    "recording.transcribe": (params) => params.confirmed === true,
    "words.settings.set": () => true,
    "post.forget": () => true,
    // Which names are one person is his word: it decides whose rules count for a post and whose streams are watched.
    "streamer.join": () => true,
    "streamer.separate": () => true,
    "streamer.apart": () => true,
    // The movie of a clip can go out to the world, so an agent does not say which file it is.
    "clip.movie.find": () => true,
    "queue.alarm": () => true,
    "publisher.connect": () => true,
    "publisher.disconnect": () => true,
    "queue.pause": (params) => params.paused === false,
    // When the app works on his Mac, and how full it may make the disk.
    "night.set": () => true,
    // Money, and the word of a person that what a video claims is true.
    "studio.yes": () => true,
    // Some hundred megabytes on his disk and his network.
    "studio.loadVoice": (params) => params.confirmed === true,
    // Whose voice it is and that a program may learn it, and the end of such a voice.
    "studio.learnVoice": (params) => params.confirmed === true,
    "studio.forgetVoice": (params) => params.confirmed === true,
    // The next voice would load up to 5 GB again.
    "studio.removeLearningFiles": (params) => params.confirmed === true,
    "studio.verdict": () => true,
    "studio.accept": () => true,
    // Who does a kind of work when that costs something, and how much the app may spend.
    "who.set": (params) => params.confirmed === true,
    "who.limit": () => true,
    // A recording of a person may then be sent to that service.
    "who.voiceService": () => true,
    "studio.build": (params) => params.confirmed === true,
    "compilation.build": (params) => params.confirmed === true,
    "compilation.export": (params) => params.confirmed === true,
};

/**
 * What goes to the outside: a post, a sign-in, money. A program that hides that an agent runs it still passes for a
 * person above, so these also need the call of the Clips window itself.
 */
const ONLY_THE_WINDOW: ReadonlySet<string> = new Set<ClipsMethod>([
    "post.start",
    "post.move",
    "publisher.connect",
    "recording.read",
    "studio.yes",
    "studio.loadVoice",
    "studio.learnVoice",
    "studio.build",
    "who.set",
    "who.limit",
]);

/** What an agent can do instead, where the window has no page that shows it. */
const WAYS: Readonly<Record<string, string>> = {
    "studio.build": ASK_ABOUT_HAND_EDIT,
    "compilation.build": ASK_ABOUT_WORK,
    "compilation.export": ASK_ABOUT_WORK,
};

/** Who calls. It is read from the process behind the socket, never from the caller's own word. */
export interface Caller {
    kind: "person" | "agent" | "unknown";
    name: string;
    /** The process is the program of the installed app, which is what the window is. */
    isWindow?: boolean;
}

function realPath(path: string): string {
    try {
        return realpathSync(path);
    } catch (error) {
        logger.debug({ error, path }, "[clips] a program path does not resolve");
        return path;
    }
}

/** A `tools` command that the app starts runs in a child of its own, so it is not this program. */
const isTheApp = (executable: string | null): boolean =>
    executable !== null && realPath(executable) === realPath(genesisAppLauncherPath());

export function callerBehind(peerPid: number | null, reads: VerifiedCallerReads = {}): Caller {
    if (peerPid === null) {
        return { kind: "unknown", name: "a program that the system does not name" };
    }

    // "window" only means: for the main program of an app, the environment that `open` handed on does not count.
    const executable = reads.executable ?? readExecutablePath;
    const seen: { role: string; harness?: string } = verifiedHello({ role: "window" }, peerPid, {
        ...reads,
        executable,
    });
    return seen.harness
        ? { kind: "agent", name: seen.harness }
        : { kind: "person", name: "you", isWindow: isTheApp(executable(peerPid)) };
}

/**
 * Why the service refuses a call, or null. An agent can still prepare all of it: the window shows the preview, and the
 * person confirms there.
 */
export function refusal(method: string, params: unknown, caller: () => Caller): RpcError | null {
    const guard = CONFIRMED_BY_PERSON[method as keyof typeof CONFIRMED_BY_PERSON];

    if (!guard || typeof params !== "object" || params === null || !guard({ ...params })) {
        return null;
    }

    const who = caller();

    if (who.kind === "person") {
        return who.isWindow || !ONLY_THE_WINDOW.has(method)
            ? null
            : new RpcError(
                  CLIPS_ERRORS.refused,
                  `${method} needs a click in the Clips window itself, and this call came from another program.`
              );
    }

    const why = who.kind === "agent" ? `${who.name} is an agent` : "it is not known who calls";
    const way = WAYS[method] ?? "Show it in the window, and the person confirms there.";
    return new RpcError(CLIPS_ERRORS.refused, `${method} needs the click of a person, and ${why}. ${way}`);
}
