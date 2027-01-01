import { DISK_FULL } from "./disk-full";
import { errorText } from "./error-text";
import { wordsForWindow } from "./for-window";

/** An error as a person reads it, and what a programmer needs beside it. */
export interface PlainError {
    /** One or two sentences without a path, a command or a code. */
    say: string;
    /** The words of the program, the site or the system; null when `say` holds all of it. */
    details: string | null;
}

/** What the system, a site or a program says in its own words. The first row that fits wins. */
const KNOWN: ReadonlyArray<readonly [RegExp, string]> = [
    [DISK_FULL, "The disk is full."],
    [/database or disk is full/iu, "The disk is full."],
    [
        /\bff(mpeg|probe) could not start\b/iu,
        "The program ffmpeg is missing on this Mac, and no video can be read without it. Install it with: brew install ffmpeg",
    ],
    [/EPERM|EACCES|operation not permitted|permission denied/iu, "macOS does not let the app open this file."],
    // yt-dlp, ffmpeg, curl and Bun each have their own words for a site that is not reached.
    [
        /ENOTFOUND|ECONNREFUSED|ECONNRESET|ENETUNREACH|EAI_AGAIN|fetch failed|unable to connect|network is (?:unreachable|down)|nodename nor servname|(?:could not|failed to) resolve|ConnectionRefused|FailedToOpenSocket|INTERNET_DISCONNECTED|appears to be offline|connection (?:reset|refused|timed out)|operation timed out|aborted due to timeout/iu,
        "The site did not answer. Look at your network and try again.",
    ],
    [
        /invalid_grant|invalid_token|access_token_invalid|(?:token|session) (?:is invalid|has (?:been )?expired|has been revoked)/iu,
        "The site signed you out. Sign in again.",
    ],
    [
        /members-only|private video|(?:only available to|for) subscribers/iu,
        "Only subscribers may see this recording, so the app cannot load it.",
    ],
    [
        /video unavailable|has been removed|no longer available|\bvideo \S+ does not exist|\b(?:HTTP|status|answered|error)\W{0,9}(?:404|410)\b|^(?:404|410)\b/iu,
        "The site does not have this any more.",
    ],
    [/\b(HTTP|status|answered)\W{0,3}(500|502|503|504)\b/iu, "The site has a problem of its own. Try again later."],
    [/\b(HTTP|status|answered)\W{0,3}429\b|too many requests/iu, "The site wants a break. Try again in some minutes."],
    [
        /\b(HTTP|status|answered|status code)\W{0,3}(401|403)\b|^(?:401|403)\b|^unauthorized$/iu,
        "The site does not let the app have this.",
    ],
    [
        /No enabled account for provider "?local/iu,
        "No model on this Mac can write down what is said yet. Set one up first.",
    ],
    [/the export stood still/iu, "macOS stopped in the middle of the drawing, two times. Try again."],
    [/exists already; the export never overwrites/iu, "An older try left a file behind. Try again."],
    [/install-app|installed app cannot|bun run app/iu, "The app on this Mac is too old for this. Update GenesisTools."],
    [/neither a file on disk nor a/u, "Give a video file, or the address of a clip from Twitch, Kick or YouTube."],
    [
        /has no length|may not be a video|cannot read .* as media|moov atom|invalid data found/isu,
        "This is no video that the app can read.",
    ],
    [
        /is not the URL|\bURL or \w+ id\b|is not a (?:Kick|Twitch|YouTube)\b|names no Kick\b/u,
        "The app does not know this address.",
    ],
    [
        /serves no playlist|names no (?:VOD|playlist)|expired or was removed|subscribers? only/iu,
        "The site does not have this recording any more, or not for everybody.",
    ],
    [/^There is no file\b|^["']?\/.* (?:is not a file|is missing)\b|ENOENT/u, "The file is not there any more."],
    [/^No clip\b/u, "This clip is not there any more."],
    [/^No proposal\b/u, "This idea does not fit the clip any more. The list shows what does."],
    [/^No (?:stretch|layout)\b/u, "This is not in the clip any more. Open the clip again."],
    [/^No (candidate|candidates|activity|moment)\b/u, "This moment is not there any more. Open the recording again."],
    [/^No recording\b(?! of)/u, "This recording is not there any more."],
    [/^No job\b/u, "This work has ended already."],
];

const PATH = /(?:^|[\s"'(`:=])~?\/[\w.@-]+(?:\/|\b)|\.(?:mp4|mov|mkv|m4a|json|jsonl|jpe?g|png|webp|ts|sock|sqlite)\b/iu;
const COMMAND = /`|\btools [a-z]|\brun:|(?:^|\s)--?[a-z][\w-]+|\b(?:ffmpeg|ffprobe|yt-dlp|bun|stdin|stdout|stderr)\b/iu;
const CODE =
    /[{}<>\\]|\b\w+(?:Error|Exception)\b|\bE[A-Z]{3,}\b|\bexit(?:ed)?\s+(?:code\s+|with\s+)?-?\d+|\b(?:undefined|null|NaN|0x[\da-f]+)\b|::|\w\(\)|\b\w+_\w+\b|\b(?:HTTP|SIG[A-Z]{3,})\b/u;
const LONGEST = 260;

/** A name in quotes is what the person typed: "alice_b" is no code. */
const withoutNames = (text: string) => text.replace(/"[^"/\n]{1,60}"/gu, '""');

const isPlain = (text: string) =>
    text.length <= LONGEST &&
    !text.includes("\n") &&
    !PATH.test(text) &&
    !COMMAND.test(text) &&
    !CODE.test(withoutNames(text));

const isSentence = (text: string) => text.split(/\s+/u).length >= 3;

function asSentence(text: string): string {
    const clean = text.trim().replace(/[\s:;,(]+$/u, "");
    const first = clean.charAt(0).toUpperCase() + clean.slice(1);
    return /[.!?…]$/u.test(first) ? first : `${first}.`;
}

/** A number of the app says nothing to a person: "Nobody measured this recording yet". */
const withoutIds = (text: string) =>
    text
        .replace(/\b([Cc]lip) (?:twitch|kick|youtube)-[\w-]{3,}/gu, "$1")
        .replace(/\b(?:twitch|kick|youtube|folder)-[\w-]{3,}/gu, "this recording");

/** "/x/a.mp4 was not scanned yet" is about something that the person sees before him. */
const FIRST_PATH = /^["']?(?:~?\/[^\s"'`]+|[^\s"'`/]+\.(?:mp4|mov|mkv|m4a|json|jpe?g|png))["']?(?=\s)/iu;
const withoutFirstPath = (text: string) =>
    text.replace(FIRST_PATH, (path) =>
        /\.(?:mp4|mov|mkv)\b/iu.test(path) ? "This movie" : /\.\w+["']?$/u.test(path) ? "This file" : "This folder"
    );

/** The words before the first path, command or code: "The movie was moved: /Users/…" says enough without its end. */
function plainStart(text: string): string | null {
    const [line] = text.split("\n", 1);
    const parts = line.split(/(?<=[.!?…])\s+|(?<=[:;])\s+|\s+(?=\()/u);
    const until = parts.findIndex((part) => !isPlain(part));
    const kept = parts.slice(0, until < 0 ? parts.length : until);

    // "When it is not there:" says nothing without its end. Alone, "The movie was moved:" does.
    if (kept.length > 1 && /[:;]$/u.test(kept.at(-1) ?? "")) {
        kept.pop();
    }

    const start = kept.join(" ");
    return start && isPlain(start) && isSentence(start) ? asSentence(start) : null;
}

/** How the editor of the recorder wraps its reason (recorder/lib/edit.ts); the log keeps the whole of it. */
const REFUSED = /^(?:op \d+ \([\w-]+\)|[\w-]+) refused, nothing was saved: /u;

/**
 * The one place that turns an error into words for the window. What a person can read stays as it is; the rest goes to
 * `details`, and `otherwise` says what did not work.
 */
export function plainError(error: unknown, otherwise = "This did not work."): PlainError {
    const whole = errorText(error);
    const message = (error instanceof Error ? error.message : String(error)).trim();
    const wrapper = REFUSED.exec(message);

    if (wrapper) {
        return plainError(message.slice(wrapper[0].length), otherwise);
    }

    const text = withoutFirstPath(withoutIds(message && wordsForWindow(message)));
    const known = KNOWN.find(([is]) => is.test(whole))?.[1];
    const say = known ?? (text && isPlain(text) ? asSentence(text) : (plainStart(text) ?? otherwise));
    return { say, details: say === asSentence(whole) ? null : whole };
}
