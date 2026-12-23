import { foldText } from "./live-risk";

/**
 * App names as people say them. A spoken name has no capitals, no "(Beta)" and often not its maker, and a recognizer
 * can write "chat GPT" in two words.
 */
const maker = /^(?:adobe|apple|google|microsoft) (?=\S)/;
const kind = /(?<=\S) (?:app|beta|browser|desktop)$/;

/** Names that are also plain words. "Show me the messages" is no wish to go to the app Messages. */
const plain: ReadonlySet<string> = new Set(
    (
        "books calendar clock code contacts family flow games home journal mail maps memory messages music news notes " +
        "numbers pages passwords phone photos podcasts preview reminders shortcuts stocks tips weather"
    ).split(" ")
);

/** Words that come right before the name of a place. */
const toward: ReadonlySet<string> = new Set(
    (
        "at from in inside into launch on open start to using via with " +
        "do na otevri prejdi prepni pres spust v ve z ze"
    ).split(" ")
);
const between: ReadonlySet<string> = new Set(["the", "app", "aplikace", "aplikaci"]);

const goesThere = /^(?:please |prosim )?(?:go to|launch|open|show|switch to|otevri|prejdi|prepni|spust|ukaz)(?!\p{L})/u;

const words = (text: string) =>
    foldText(text.replace(/\([^)]*\)/g, " "))
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean);

interface SpokenName {
    /** Without spaces, because a recognizer sets them where it wants. */
    joined: string;
    /** Only a word that leads to a place makes this text a name. */
    needsLead: boolean;
}

function spokenNames(app: string): SpokenName[] {
    const full = words(app).join(" ");
    const short = full.replace(kind, "");
    const bare = short.replace(maker, "");
    const names = [
        { text: full, needsLead: plain.has(full) },
        { text: short, needsLead: plain.has(short) },
        // "Teams" and "Word" are words of their own.
        { text: bare, needsLead: bare !== short || plain.has(bare) },
    ];
    return names
        .filter(({ text }, index) => text && names.findIndex((other) => other.text === text) === index)
        .map(({ text, needsLead }) => ({ joined: text.replaceAll(" ", ""), needsLead }));
}

/** True when nobody says this name and means something else. */
export function isDistinct(app: string) {
    return spokenNames(app).every(({ needsLead }) => !needsLead);
}

/** The app with this name, or the only one that people call so. */
export function appNamed(spoken: string, apps: readonly string[]): string | undefined {
    const wanted = spoken.trim().toLowerCase();
    const exact = apps.find((app) => app.toLowerCase() === wanted);
    if (exact) {
        return exact;
    }
    const joined = words(spoken).join("");
    const alike = joined ? apps.filter((app) => spokenNames(app).some((name) => name.joined === joined)) : [];
    return alike.length === 1 ? alike[0] : undefined;
}

export interface KnownApps {
    /** Apps with a window on the screen. Their names count anywhere in a sentence. */
    open: readonly string[];
    /** The other apps of this Mac. Their names count only after a word such as "open" or "in". */
    others: readonly string[];
}

const LONGEST_NAME = 5;

/** The apps that a sentence names, those on the screen first. */
export function appsNamedIn(sentence: string, { open, others }: KnownApps): string[] {
    const said = words(sentence);
    const heard = new Map<string, Array<{ start: number; end: number; isLed: boolean }>>();
    for (let start = 0; start < said.length; start++) {
        const before = said.slice(0, start).findLast((word) => !between.has(word));
        const isLed = before !== undefined && toward.has(before);
        for (let end = start + 1; end <= Math.min(said.length, start + LONGEST_NAME); end++) {
            const joined = said.slice(start, end).join("");
            const places = heard.get(joined) ?? [];
            places.push({ start, end, isLed });
            heard.set(joined, places);
        }
    }
    const places = (apps: readonly string[], isOpen: boolean) =>
        apps.map((app) => ({
            app,
            spans: spokenNames(app).flatMap(({ joined, needsLead }) =>
                (heard.get(joined) ?? []).filter(({ isLed }) => isLed || (isOpen && !needsLead))
            ),
        }));
    const found = [...places(open, true), ...places(others, false)];
    const all = found.flatMap(({ spans }) => spans);
    // "Genesis" in "Genesis Markdown" is a part of that name, and nobody asked for the app Genesis.
    const isPart = ({ start, end }: { start: number; end: number }) =>
        all.some((other) => other.start <= start && other.end >= end && other.end - other.start > end - start);
    return [...new Set(found.filter(({ spans }) => spans.some((span) => !isPart(span))).map(({ app }) => app))];
}

/** The sentence asks to see an app, and not only to use it. */
export function asksToGo(sentence: string) {
    return goesThere.test(foldText(sentence.trim()));
}
