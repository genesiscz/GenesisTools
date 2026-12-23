import type { CallReading } from "@genesiscz/utils/meetings/call-reading";
import type { MeetingPlatformId } from "@genesiscz/utils/meetings/platform";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { CallRun } from "./call-shape";
import { platformsOfApp } from "./call-window";
import type { ComparedMarks, FailedRead, MarksCheck, MarksNumbers, MarksProblem } from "./marks-check-schema";
import { SELF_TILE } from "./people";
import { LONE_ROW_MS, LONGEST_GAP_MS, personNames } from "./readings";

/** One second of the call: who was heard. Undefined: that side was not measured then. */
export interface HeardSecond {
    call?: boolean;
    mic?: boolean;
}

/** One second of a source: who it shows as speaking and as muted. Null: it did not read that. */
export interface MarkedSecond {
    speaking: readonly string[] | null;
    muted: readonly string[] | null;
    reason?: string;
}

/** By the second of the Unix time, so two sources need no common start. */
export type Seconds<T> = ReadonlyMap<number, T>;

export interface MarksCheckInput {
    readings: readonly CallReading[];
    runs: readonly CallRun[];
    sound?: { kind: "speech" | "loudness"; seconds: Seconds<HeardSecond> };
    /** The owner's name in the meeting. */
    selfName?: string;
    /** The call app that another source or a person named, and its name for a sentence. */
    platform?: { id: MeetingPlatformId; label: string };
    others: ReadonlyArray<{ source: string; label: string; seconds: Seconds<MarkedSecond> }>;
}

export type CheckedMarks = Pick<
    MarksCheck,
    "verdict" | "text" | "problems" | "app" | "numbers" | "compared" | "reader" | "failures"
>;
type Problem = MarksCheck["problems"][number];

/** A mark comes after the voice and goes after it, and a person breathes: this far apart still agrees. */
const NEAR_SEC = 2;
const PAUSE_SEC = 3;
/** Under this much of a thing its share says nothing. */
const MIN_SEC = 10;
/** The sound is moved by this much for the control, and wrong marks must then look worse by this share. */
const CONTROL_SHIFT_SEC = 300;
const CONTROL_MARGIN = 0.05;
/** Less than this share of the call read: nothing was read that is worth a comparison. */
const HARDLY_READ = 0.05;
/**
 * On six real calls that Wispr Flow had read, at most 3 % of the speech had no mark and at most 3 % of the marks had no
 * sound (2026-12-22, `docs/adr/0126-meetings-our-call-marks-are-checked.md`). The limits leave room for our own delay.
 */
const LIMITS = {
    readShare: 0.9,
    gapSec: 60,
    unmarkedShare: 0.15,
    silentShare: 0.15,
    ownHeardShare: 0.5,
    sameSpeakerShare: 0.7,
    sameMuteShare: 0.9,
} as const;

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
/** An app that uses the microphone for less than this is a test sound or a voice message. */
const MIN_CALL_MS = 60_000;

export function markedSeconds(readings: readonly CallReading[]): Map<number, MarkedSecond> {
    const seconds = new Map<number, MarkedSecond>();

    for (const [index, row] of readings.entries()) {
        const next = readings[index + 1]?.at;
        const until = next !== undefined && next - row.at <= LONGEST_GAP_MS ? next : row.at + LONE_ROW_MS;

        // The reader itself stopped here: a pause, or the end.
        if (!row.speaking && !row.muted && !row.people && !row.reason) {
            continue;
        }

        // The window was read and nobody was marked in it. That is what this check looks for, so it is no failed read.
        const speaking = row.reason === "no-marker" ? [] : row.speaking && personNames(row.speaking);
        const mark: MarkedSecond = {
            speaking,
            muted: row.muted && personNames(row.muted),
            ...(speaking ? {} : { reason: row.reason ?? "not read" }),
        };
        const from = Math.floor(row.at / 1000);

        for (let second = from; second < Math.max(from + 1, Math.floor(until / 1000)); second += 1) {
            const known = seconds.get(second);
            seconds.set(
                second,
                known?.speaking && speaking
                    ? {
                          ...mark,
                          speaking: [...new Set([...known.speaking, ...speaking])],
                          muted: mark.muted ?? known.muted,
                      }
                    : mark.speaking || !known
                      ? mark
                      : known
            );
        }
    }

    return seconds;
}

/**
 * The marks with each recorded second between the first and the last of them that has no row: the reader writes none
 * while it looks for a call, and that time was not read. A pause has no sound, so it adds nothing.
 */
function withUnreadSeconds(
    marks: Map<number, MarkedSecond>,
    sound: MarksCheckInput["sound"]
): Map<number, MarkedSecond> {
    const all = new Map(marks);
    const first = Math.min(...marks.keys());
    const last = Math.max(...marks.keys());

    for (const second of sound?.seconds.keys() ?? []) {
        if (second > first && second < last && !all.has(second)) {
            all.set(second, { speaking: null, muted: null });
        }
    }

    return all;
}

/** The loudness that the recorder kept. Two loud tenths of a second are a voice; one can be a click. */
export function loudSeconds(runs: readonly CallRun[]): Map<number, HeardSecond> {
    const seconds = new Map<number, HeardSecond>();
    const heard = (digit: string | undefined) =>
        digit === undefined || digit === "-" ? undefined : Number(digit) >= 2;

    for (const { sound } of runs) {
        for (let index = 0; sound && index < sound.call.length; index += 1) {
            const [call, mic] = [heard(sound.call[index]), heard(sound.mic[index])];

            if (call !== undefined || mic !== undefined) {
                seconds.set(sound.fromSec + index, { call, mic });
            }
        }
    }

    return seconds;
}

/** Whether something holds in one of the seconds from `second - before` to `second + after`. */
function near<T>(
    seconds: Seconds<T>,
    span: { second: number; before: number; after: number },
    holds: (value: T) => boolean
): boolean {
    for (let at = span.second - span.before; at <= span.second + span.after; at += 1) {
        const value = seconds.get(at);

        if (value !== undefined && holds(value)) {
            return true;
        }
    }

    return false;
}

const around = (second: number, by = NEAR_SEC) => ({ second, before: by, after: by });
const share = (part: number, all: number) => (all === 0 ? 0 : part / all);
const percent = (part: number, all: number) => `${Math.round(share(part, all) * 100)} %`;
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const length = (sec: number) =>
    sec < 120 ? plural(Math.round(sec), "second") : plural(Math.round(sec / 60), "minute");

const READ_REASONS: Readonly<Record<string, string>> = {
    "no-window": "the call window was not found",
    covered: "other windows covered the call window",
    hidden: "the call window was minimized or on another Space",
    "read-failed": "the read of the window failed",
    "partial-tree": "the window showed a call and not who speaks in it",
    "not read": "it is not known whether a call ran",
};
const reasonText = (reason: string) => READ_REASONS[reason] ?? "nothing was read";
/** Time with no reading: a break between two calls and a call that was not read look the same in the saved rows. */
const NOT_KNOWN = "not read";

function longestGap(marks: Seconds<MarkedSecond>, order: readonly number[]): MarksNumbers["longestGap"] {
    let longest: { sec: number; reason: string; from: number } | undefined;
    let open: { sec: number; reason: string; from: number } | undefined;
    let before: number | undefined;

    for (const second of order) {
        const { speaking, reason = "not read" } = marks.get(second)!;

        if (speaking) {
            open = undefined;
        } else if (open && before === second - 1) {
            open.sec += 1;
        } else {
            open = { sec: 1, reason, from: second };
        }

        if (open && open.sec > (longest?.sec ?? 0)) {
            longest = { ...open };
        }

        before = second;
    }

    return longest && { sec: longest.sec, reason: longest.reason, at: new Date(longest.from * 1000).toISOString() };
}

/** The marks of the people on the call against the sound of the call. */
function againstCall(input: {
    order: readonly number[];
    marks: Seconds<MarkedSecond>;
    heardAt: Seconds<HeardSecond>;
    isOther: (mark: MarkedSecond) => boolean;
    isVoice: (one: HeardSecond) => boolean;
}): NonNullable<MarksNumbers["control"]> {
    const { order, marks, heardAt, isOther, isVoice } = input;
    const counts = { heardSec: 0, unmarkedSec: 0, markedSec: 0, markedInSilenceSec: 0 };

    for (const second of order) {
        const mark = marks.get(second)!;
        const now = heardAt.get(second);

        if (!mark.speaking || now?.call === undefined) {
            continue;
        }

        if (now.call) {
            counts.heardSec += 1;
            counts.unmarkedSec += near(marks, around(second), isOther) ? 0 : 1;
        }

        if (isOther(mark)) {
            counts.markedSec += 1;
            counts.markedInSilenceSec += near(heardAt, { second, before: PAUSE_SEC, after: NEAR_SEC }, isVoice) ? 0 : 1;
        }
    }

    return counts;
}

/** Whether marks at a wrong time would look worse. Without that, a good number says only that marks came. */
function provesTime({ control, ...right }: MarksNumbers): boolean {
    const wrong = (one: NonNullable<typeof control>) =>
        share(one.unmarkedSec + one.markedInSilenceSec, one.heardSec + one.markedSec);
    return control !== undefined && control.heardSec >= MIN_SEC && wrong(control) - wrong(right) >= CONTROL_MARGIN;
}

function measured(
    { readings, sound, selfName }: MarksCheckInput,
    marks: Seconds<MarkedSecond>
): { numbers: MarksNumbers; everMarked: boolean } {
    const order = [...marks.keys()].sort((a, b) => a - b);
    const isSelf = (name: string) => SELF_TILE.test(name) || (selfName !== undefined && sameName(name, selfName));
    const people = new Set(
        readings.flatMap((row) => personNames([...(row.people ?? []), ...(row.speaking ?? []), ...(row.muted ?? [])]))
    );
    const selfShown = [...people].some(isSelf);
    const isOther = (mark: MarkedSecond) => mark.speaking?.some((name) => !isSelf(name)) ?? false;
    const isOwn = (mark: MarkedSecond) => mark.speaking?.some(isSelf) ?? false;
    const heardAt = sound?.seconds ?? new Map<number, HeardSecond>();
    const late = new Map([...heardAt].map(([second, value]) => [second + CONTROL_SHIFT_SEC, value]));
    // Without the owner's name their own mark counts as one of the call, and then their voice is at the microphone.
    const isVoice = (one: HeardSecond) => one.call === true || (!selfShown && one.mic === true);
    const failed = new Map<string, FailedRead>();
    const numbers: MarksNumbers = {
        callSec: order.length,
        readSec: 0,
        failedReads: [],
        ...(sound ? { sound: sound.kind } : {}),
        ...againstCall({ order, marks, heardAt, isOther, isVoice }),
        ...(sound ? { control: againstCall({ order, marks, heardAt: late, isOther, isVoice }) } : {}),
        ...(selfShown ? { own: { markedSec: 0, heardSec: 0, aloneSec: 0, aloneMarkedSec: 0 } } : {}),
        people: people.size,
        muteRead: readings.some((row) => row.muted !== null),
    };
    let everMarked = false;

    for (const second of order) {
        const mark = marks.get(second)!;

        if (!mark.speaking) {
            const reason = mark.reason ?? "not read";
            const row = failed.get(reason) ?? { reason, times: 0, sec: 0 };
            // A stretch with no row has no reading to count it by.
            const before = marks.get(second - 1);
            const starts = !mark.reason && (!before || before.speaking !== null || before.reason !== undefined);
            failed.set(reason, { ...row, times: row.times + (starts ? 1 : 0), sec: row.sec + 1 });
            continue;
        }

        numbers.readSec += 1;
        everMarked ||= mark.speaking.length > 0;
        const now = heardAt.get(second);

        if (numbers.own && now?.mic !== undefined && isOwn(mark)) {
            numbers.own.markedSec += 1;
            const voice = (one: HeardSecond) => one.mic === true;
            numbers.own.heardSec += near(heardAt, { second, before: PAUSE_SEC, after: NEAR_SEC }, voice) ? 1 : 0;
        }

        if (numbers.own && now?.mic && now.call === false && !mark.muted?.some(isSelf)) {
            numbers.own.aloneSec += 1;
            numbers.own.aloneMarkedSec += near(marks, around(second), isOwn) ? 1 : 0;
        }
    }

    for (const [index, row] of readings.entries()) {
        const entry = row.reason && failed.get(row.reason);

        // One failure that lasts writes a row a minute.
        if (entry && readings[index - 1]?.reason !== row.reason) {
            entry.times += 1;
        }
    }

    const gap = longestGap(marks, order);
    numbers.failedReads = [...failed.values()].sort((a, b) => b.sec - a.sec);
    return { numbers: { ...numbers, ...(gap ? { longestGap: gap } : {}) }, everMarked };
}

function compared(
    ours: Seconds<MarkedSecond>,
    /** Everybody our readings showed, also people who were never marked or muted. */
    ourPeople: readonly string[],
    { source, label, seconds: theirs }: MarksCheckInput["others"][number]
): ComparedMarks {
    const counts = { speakerSec: 0, sameSpeakerSec: 0, muteSec: 0, sameMuteSec: 0 };
    const namesOf = (seconds: Seconds<MarkedSecond>) => [
        ...new Set([...seconds.values()].flatMap((one) => [...(one.speaking ?? []), ...(one.muted ?? [])])),
    ];
    // The other source's marks can cover more time than our recording; a person seen only there was not missed.
    const theirsHere = new Map([...theirs].filter(([second]) => ours.has(second)));
    const [ourNames, theirNames] = [namesOf(ours), namesOf(theirsHere)];
    const both = ourNames.filter((name) => theirNames.some((other) => sameName(name, other)));
    const shows = (names: readonly string[] | null, wanted: readonly string[]) =>
        names?.some((name) => wanted.some((other) => sameName(name, other))) ?? false;

    for (const [second, our] of ours) {
        const their = theirs.get(second);

        if (our.speaking && their?.speaking && our.speaking.length + their.speaking.length > 0) {
            const [a, b] = [our.speaking, their.speaking];
            counts.speakerSec += 1;
            // Each source has its own delay, so a mark that the other one has a moment later is the same mark.
            const isSame =
                near(theirs, around(second), (one) => shows(one.speaking, a)) ||
                near(ours, around(second), (one) => shows(one.speaking, b));
            counts.sameSpeakerSec += isSame ? 1 : 0;
        }

        if (our.muted && their?.muted) {
            for (const name of both) {
                counts.muteSec += 1;
                counts.sameMuteSec += shows(our.muted, [name]) === shows(their.muted, [name]) ? 1 : 0;
            }
        }
    }

    const without = (names: readonly string[], others: readonly string[]) =>
        names.filter((name) => !others.some((other) => sameName(name, other))).sort();
    return {
        source,
        label,
        ...counts,
        onlyOurs: without(ourNames, theirNames),
        onlyTheirs: without(theirNames, [...ourNames, ...ourPeople]),
    };
}

/** The app that held the microphone the longest while no known call was found, when it can be a call. */
function unknownApp(runs: readonly CallRun[]): { name: string; isWatched: boolean } | undefined {
    const used = new Map<string, { ms: number; name: string; isWatched: boolean }>();

    for (const { microphone, lookEveryMs } of runs) {
        for (const { app, bundleId, ownBundleId, looks } of microphone) {
            // A process without a bundle is a command line tool: our own recorder is one.
            if (!ownBundleId || !bundleId || NO_CALL_APPS.has(bundleId) || NO_CALL_APPS.has(ownBundleId)) {
                continue;
            }

            const observers = platformsOfApp(bundleId);
            const isBrowser = observers.some(({ observer }) => observer.url !== undefined);
            const known = used.get(bundleId) ?? {
                ms: 0,
                name: isBrowser ? `another page in ${app}` : app,
                isWatched: observers.length > 0 && !isBrowser,
            };
            used.set(bundleId, { ...known, ms: known.ms + looks * lookEveryMs });
        }
    }

    return [...used.values()].filter(({ ms }) => ms >= MIN_CALL_MS).sort((a, b) => b.ms - a.ms)[0];
}

function failuresOf(runs: readonly CallRun[]): MarksCheck["failures"] {
    const failures = new Map<string, MarksCheck["failures"][number]>();

    for (const [code, { times, text }] of runs.flatMap((run) => Object.entries(run.failures))) {
        failures.set(code, { code, times: (failures.get(code)?.times ?? 0) + times, text });
    }

    return [...failures.values()].sort((a, b) => b.times - a.times);
}

/** What the numbers say against the marks. Empty: nothing. */
function problemsOf(numbers: MarksNumbers, comparisons: readonly ComparedMarks[]): Problem[] {
    const { callSec, readSec, failedReads, longestGap: gap, heardSec, unmarkedSec, markedSec, own } = numbers;
    const problems: Problem[] = [];
    const add = (code: MarksProblem, text: string) => problems.push({ code, text });

    if (share(readSec, callSec) < LIMITS.readShare) {
        const [most] = failedReads;
        const span = most?.reason === NOT_KNOWN ? "the time between the first and the last reading" : "the call";
        const why =
            most?.reason === NOT_KNOWN
                ? `. For most of the rest ${reasonText(most.reason)} then`
                : most
                  ? `, mostly because ${reasonText(most.reason)}`
                  : "";
        add("read-gaps", `The window was read for ${percent(readSec, callSec)} of ${span}${why}.`);
    }

    if (gap && gap.sec > LIMITS.gapSec) {
        add("long-gap", `For ${length(gap.sec)} in a row ${reasonText(gap.reason)}.`);
    }

    if (!numbers.sound) {
        add("no-sound", "The sound of this recording was not measured, so nothing proves the marks.");
    } else if (heardSec < MIN_SEC) {
        add("nothing-heard", `The call was heard for ${length(heardSec)}, which is too short to prove the marks.`);
    } else if (share(unmarkedSec, heardSec) > LIMITS.unmarkedShare) {
        add("unmarked-speech", `Nobody on the call is marked in ${percent(unmarkedSec, heardSec)} of its speech.`);
    }

    if (markedSec >= MIN_SEC && share(numbers.markedInSilenceSec, markedSec) > LIMITS.silentShare) {
        add(
            "marked-in-silence",
            `The call is silent in ${percent(numbers.markedInSilenceSec, markedSec)} of the time that somebody is marked.`
        );
    }

    if (own && own.markedSec >= MIN_SEC && share(own.heardSec, own.markedSec) < LIMITS.ownHeardShare) {
        add("own-mark", `Your microphone is heard in only ${percent(own.heardSec, own.markedSec)} of your own mark.`);
    }

    for (const one of comparisons) {
        if (one.speakerSec >= MIN_SEC && share(one.sameSpeakerSec, one.speakerSec) < LIMITS.sameSpeakerShare) {
            add(
                "other-speaker",
                `${one.label} shows the same speaker in only ${percent(one.sameSpeakerSec, one.speakerSec)} of the time.`
            );
        }

        if (one.muteSec >= MIN_SEC && share(one.sameMuteSec, one.muteSec) < LIMITS.sameMuteShare) {
            add(
                "other-mute",
                `${one.label} shows the same mute state in only ${percent(one.sameMuteSec, one.muteSec)} of the time.`
            );
        }

        if (one.onlyTheirs.length > 0) {
            add(
                "other-people",
                `${one.label} saw ${plural(one.onlyTheirs.length, "person", "people")} that we did not.`
            );
        }
    }

    return problems;
}

/**
 * Whether the marks that our recorder read from the call window can be believed, from what the recording itself knows:
 * its sound, its failed reads, and the marks of every other source. Pure: it reads no file and no window.
 */
export function checkMarks(input: MarksCheckInput): CheckedMarks {
    const { runs, platform, sound } = input;
    const marks = markedSeconds(input.readings);
    const reader = runs.findLast((run) => run.reader)?.reader;
    const failures = failuresOf(runs);
    const base = { compared: [], failures, ...(reader ? { reader } : {}) };
    const only = (verdict: MarksCheck["verdict"], code: MarksProblem, text: string) => ({
        verdict,
        text,
        problems: [{ code, text }],
    });

    if (marks.size === 0) {
        const app = unknownApp(runs);
        const [failure] = failures;

        if (reader && !reader.classes && platform) {
            return { ...base, ...only("unread", "old-reader", OLD_READER) };
        }

        if (failure && runs.every((run) => run.looks === 0)) {
            const text = `The recorder could not look for a call: ${failure.text}`;
            return { ...base, ...only("unread", "reader-failed", text) };
        }

        if (app) {
            const why = app.isWatched
                ? "Our recorder did not find a call in the window of that app."
                : "Our recorder cannot read the window of that app.";
            const text = `This looks like a call in ${app.name}. ${why}`;
            return { ...base, app: app.name, ...only("unread", "unknown-app", text) };
        }

        if (platform) {
            const text = `This was a call in ${platform.label}, and our recorder did not read its window.`;
            return { ...base, ...only("unread", "not-watched", text) };
        }

        return {
            ...base,
            verdict: "no-call",
            text: "No call app used the microphone in this recording.",
            problems: [],
        };
    }

    const { numbers, everMarked } = measured(input, withUnreadSeconds(marks, sound));
    const ourPeople = input.readings.flatMap((row) => personNames(row.people ?? []));
    const comparisons = input.others.map((other) => compared(marks, ourPeople, other));
    const found = { ...base, numbers, compared: comparisons };

    if (reader && !reader.classes) {
        return { ...found, ...only("unread", "old-reader", OLD_READER) };
    }

    if (share(numbers.readSec, numbers.callSec) < HARDLY_READ) {
        const reason = numbers.failedReads[0]?.reason ?? "not read";
        const detail = reason === "read-failed" && failures[0] ? `: ${failures[0].text}` : ".";
        const text =
            reason === NOT_KNOWN
                ? `Nobody was read in ${length(numbers.callSec)} between the first and the last reading, and ${reasonText(reason)} then.`
                : `Nobody was read in ${length(numbers.callSec)} of the call, because ${reasonText(reason)}${detail}`;
        return { ...found, ...only("unread", "not-read", text) };
    }

    const seenByOther = comparisons.find((one) => one.speakerSec >= MIN_SEC);

    if (!everMarked && (numbers.heardSec >= MIN_SEC || seenByOther)) {
        const proof =
            numbers.heardSec >= MIN_SEC
                ? `the call was heard for ${length(numbers.heardSec)}`
                : `${seenByOther!.label} marked somebody for ${length(seenByOther!.speakerSec)}`;
        const text = `The window was read for ${length(numbers.readSec)} and ${proof}, but nobody was ever marked as speaking.`;
        return { ...found, ...only("silent", "no-marks", text) };
    }

    const problems = problemsOf(numbers, comparisons);

    if (problems.length > 0) {
        return { ...found, verdict: "gaps", problems, text: problems.map((one) => one.text).join(" ") };
    }

    const marked = percent(numbers.heardSec - numbers.unmarkedSec, numbers.heardSec);
    const kind = sound?.kind === "speech" ? "speech" : "sound";
    return {
        ...found,
        verdict: "works",
        problems,
        text: `Somebody on the call is marked in ${marked} of its ${kind}, and the window was read for ${percent(numbers.readSec, numbers.callSec)} of the call.${provesTime(numbers) ? "" : " The call has too few pauses for its sound to prove that each mark is right."}${numbers.muteRead ? "" : " Who is muted was never read."}`,
    };
}

const OLD_READER = "The ax-tool of this recording is too old: it gives no class names, so no mark can be seen.";
