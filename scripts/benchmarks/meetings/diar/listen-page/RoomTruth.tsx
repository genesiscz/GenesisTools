/**
 * The room-truth listening page: one transcript line per clip, the owner names the speaker by ear.
 *
 * This file is the template. The data file beside it in the repository is a sample with invented names and two tone
 * clips, so the template type-checks and `check.ts` can run on it. For a real page:
 *
 *   1. `listen.ts prepare` and `listen.ts page --out <folder>/RoomTruth.items.json --me "<owner's name>"` (see
 *      `../listen.ts`); the folder is outside the repository, because the data holds names and voices.
 *   2. Copy this file into that folder, beside `RoomTruth.items.json`.
 *   3. `tools artifact build <folder>/RoomTruth.tsx -o <folder>/RoomTruth.html` (one offline file, clips embedded).
 *   4. `bun scripts/benchmarks/meetings/diar/listen-page/check.ts --page <folder>/RoomTruth.html --out
 *      <folder>/RoomTruthTest.json`: every player, the reload, the export and three widths.
 *   5. The owner exports `room-truth-answers.json`. Save it into BENCH/truth/pages/ under a dated name and run
 *      `ledger.ts build`.
 *
 * The export format id stays `room-truth-v1` (`ledger.ts` reads it). The answers in the browser are kept per seed and
 * per clip (its line, times, side and sound), so another page or a rebuilt clip starts empty.
 */
import { Badge, Button, Card, Hero, Page, Section, SegmentedControl } from "@artifact/kit";
import { useEffect, useRef, useState } from "react";
import raw from "./RoomTruth.items.json";

/** A name as the store shows it. `name` is empty when the store names nobody, and `note` says how sure it is. */
interface SavedName {
    name: string;
    note?: string;
}

/** Who says each of the two parts of a cut line, and the words of the parts. */
interface Cut {
    /** Two of each. Typed as lists, because the sample data file is JSON and cannot say "a pair". */
    people: string[];
    parts: string[];
}

interface Item {
    line: number;
    from: number;
    to: number;
    /** The side the clip was cut from: `room`, `call`, or `unknown` for both. The export carries it to the ledger. */
    side: string;
    clipFrom: number;
    lead: number;
    /** How long "Play line" plays: to the last word, not to the start of the next line. Older data has none. */
    seconds?: number;
    audio: string;
    /** The name that is saved for this sound now. The page says when the answer is another one. */
    saved?: SavedName;
    /** The name before the last change of the store, for a page that asks whether that change was right. */
    savedBefore?: SavedName;
    /** The engine gave this line to two people: the card asks whether that is right. */
    cut?: Cut;
}

interface Meeting {
    meeting: string;
    date: string;
    room: string[];
    call: string[];
    items: Item[];
}

interface PageData {
    check: string;
    seed: number;
    /** The owner's name as the choices spell it; that choice shows "(me)". */
    me?: string;
    /** What this page asks and how its lines were picked, when it is not the random pick of room lines. */
    title?: string;
    about?: string;
    /** What the answers are for, when it is more than the score of a voice grouping. */
    purpose?: string;
    /** What stands before the two saved names of a card. */
    savedLabel?: string;
    savedBeforeLabel?: string;
    meetings: Meeting[];
}

type Answers = Record<string, string>;

const data: PageData = raw;
const KEY = `room-truth-v1:${data.seed}`;
const TITLE = data.title ?? "Who speaks on the room microphone?";
const ABOUT =
    data.about ??
    "Each clip is one transcript line from the room microphone only. The lines were picked at random over the whole meeting, never from a voice grouping, so your answers can score any grouping. Play the line, use the context when the start is unclear, and pick one person. Pick 'Several people' when two voices share the line. Your answers stay in this browser across reloads. Nothing is enrolled or sent.";
const OTHER = [
    { value: "someone-else", label: "Someone else" },
    { value: "several", label: "Several people" },
    { value: "cannot-tell", label: "Cannot tell" },
];

/** "Someone else" with the name that was typed for this person: the name follows the mark in the stored answer. */
const TYPED = "someone-else:";
const typedName = (answer: string) => (answer.startsWith(TYPED) ? answer.slice(TYPED.length) : "");
/** What an answer says: a typed name counts like a name of the list, and an empty one is only "Someone else". */
const said = (answer: string | undefined) =>
    answer?.startsWith(TYPED) ? typedName(answer).trim().replace(/\s+/g, " ") || "someone-else" : answer;

const cutChoices = ([first = "", second = ""]: string[]) => [
    { value: "right", label: "Right" },
    { value: "moved", label: "Right people, but the change is at another word" },
    { value: "swapped", label: "The other way round" },
    { value: "only-first", label: `Only ${label(first)}` },
    { value: "only-second", label: `Only ${label(second)}` },
    { value: "other", label: "Something else" },
    { value: "cannot-tell", label: "Cannot tell" },
];

const keyOf = (meeting: string, line: number) => `${meeting}#${line}`;

/** FNV-1a: tells one clip's bytes from another's. */
function hashOf(text: string): number {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
    }

    return hash >>> 0;
}

/**
 * An answer belongs to the sound that was judged, never to whatever stands on its line number now. A cut question is
 * another question about that sound, and another cut is another question again, so it also carries the proposed cut.
 */
const answerKeys = new Map(
    data.meetings.flatMap((m) =>
        m.items.map((item): [Item, string] => [
            item,
            `${keyOf(m.meeting, item.line)}@${item.side}:${item.clipFrom}:${item.from}:${item.to}:${hashOf(item.audio)}${
                item.cut ? `:cut:${hashOf(JSON.stringify([item.cut.people, item.cut.parts]))}` : ""
            }`,
        ])
    )
);
const answerKey = (item: Item) => answerKeys.get(item)!;
const time = (s: number) => new Date(1000 * s).toISOString().slice(11, 19);
const label = (name: string) =>
    name === data.me ? `${name} (me)` : (OTHER.find((other) => other.value === name)?.label ?? name);
const comparable = (saved: SavedName | undefined, answer: string | undefined) =>
    !!answer && answer !== "cannot-tell" && !!saved?.name;
const matches = (saved: SavedName | undefined, answer: string | undefined) =>
    comparable(saved, answer) && said(answer) === saved?.name;
const differs = (saved: SavedName | undefined, answer: string | undefined) =>
    comparable(saved, answer) && said(answer) !== saved?.name;
const changed = (item: Item) => item.savedBefore !== undefined && item.savedBefore.name !== (item.saved?.name ?? "");
const every = data.meetings.flatMap((m) => m.items.map((item) => ({ item, key: answerKey(item) })));
const hasSaved = every.some(({ item }) => item.saved !== undefined);
const hasBefore = every.some(({ item }) => item.savedBefore !== undefined);
const SAVED = data.savedLabel ?? (hasBefore ? "Saved after" : "Saved as");
const SAVED_BEFORE = data.savedBeforeLabel ?? "Saved before";
/** Every name of the page, for a voice that belongs to a person of another meeting. */
const everybody = [...new Set(data.meetings.flatMap((m) => [...m.room, ...m.call]))].sort((a, b) => a.localeCompare(b));
const total = data.meetings.reduce((sum, m) => sum + m.items.length, 0);
const minutes =
    data.meetings.reduce((sum, m) => sum + m.items.reduce((s, i) => s + (i.seconds ?? i.to - i.from), 0), 0) / 60;

function isAnswers(value: unknown): value is Answers {
    return (
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value) &&
        Object.values(value).every((answer) => typeof answer === "string")
    );
}

function load(): Answers {
    try {
        const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
        return isAnswers(saved) ? saved : {};
    } catch (error) {
        console.warn("room-truth: saved answers unreadable", error);
        return {};
    }
}

/** False when the browser blocks its storage or has no room left: the answers then live in this tab only. */
function save(answers: Answers): boolean {
    try {
        localStorage.setItem(KEY, JSON.stringify(answers));
        return true;
    } catch (error) {
        console.warn("room-truth: answers not saved", error);
        return false;
    }
}

const CLIP_LOAD_MS = 10_000;
/** The number of the last click on a play button. A clip that loads slowly must not start after a newer one. */
let lastPlay = 0;

/** Loads a clip up to its length, and fails when it cannot be read or takes too long. */
function loadClip(audio: HTMLAudioElement): Promise<void> {
    return new Promise((resolve, reject) => {
        const settle = (error?: Error) => {
            window.clearTimeout(deadline);
            audio.removeEventListener("loadedmetadata", loaded);
            audio.removeEventListener("error", failed);
            if (error) {
                reject(error);
            } else {
                resolve();
            }
        };
        const loaded = () => settle();
        const failed = () => settle(new Error(audio.error?.message || "the clip cannot be read"));
        const deadline = window.setTimeout(
            () => settle(new Error(`the clip did not load in ${CLIP_LOAD_MS / 1000} s`)),
            CLIP_LOAD_MS
        );
        audio.addEventListener("loadedmetadata", loaded);
        audio.addEventListener("error", failed);
        audio.load();
    });
}

function Player({ item, number }: { item: Item; number: number }) {
    const ref = useRef<HTMLAudioElement>(null);
    const stopAt = useRef<number | null>(null);
    const timer = useRef<number | undefined>(undefined);
    const [problem, setProblem] = useState("");
    const seconds = item.seconds ?? item.to - item.from;

    async function play(from: number, until: number | null) {
        const audio = ref.current;
        if (!audio) {
            return;
        }

        lastPlay += 1;
        const request = lastPlay;
        setProblem("");
        for (const other of document.querySelectorAll("audio")) {
            if (other !== audio) {
                other.pause();
            }
        }

        try {
            if (audio.readyState < 1) {
                await loadClip(audio);
            }

            if (request !== lastPlay) {
                return;
            }

            // The timer of an earlier play would stop this one.
            window.clearTimeout(timer.current);
            stopAt.current = until;
            audio.currentTime = from;
            await audio.play();
        } catch (error) {
            // A newer click pauses this clip before it starts, which also ends here and is no problem of the clip.
            if (request === lastPlay) {
                console.warn(`room-truth: clip ${number} does not play`, error);
                setProblem(error instanceof Error ? error.message : String(error));
            }
        }
    }

    return (
        <div className="space-y-2">
            <div className="flex flex-wrap gap-2">
                <Button variant="primary" size="sm" onClick={() => void play(item.lead, item.lead + seconds)}>
                    {`Play line (${seconds.toFixed(1)} s)`}
                </Button>
                <Button variant="secondary" size="sm" onClick={() => void play(0, null)}>
                    {"Play with context"}
                </Button>
            </div>
            <audio
                ref={ref}
                className="w-full"
                controls
                preload="none"
                src={item.audio}
                aria-label={`Clip ${number}`}
                data-lead={item.lead}
                data-seconds={seconds}
                onTimeUpdate={(event) => {
                    const audio = event.currentTarget;
                    if (stopAt.current === null) {
                        return;
                    }

                    // timeupdate fires about four times a second, so the last stretch runs on a timer.
                    const left = stopAt.current - audio.currentTime;
                    window.clearTimeout(timer.current);
                    if (left <= 0) {
                        audio.pause();
                    } else if (left < 0.4) {
                        timer.current = window.setTimeout(() => audio.pause(), (left * 1000) / audio.playbackRate);
                    }
                }}
                onPause={() => {
                    window.clearTimeout(timer.current);
                    stopAt.current = null;
                }}
            />
            {problem && <p role="alert">{`This clip does not play: ${problem}`}</p>}
        </div>
    );
}

function Choice({
    meeting,
    item,
    value,
    onChange,
}: {
    meeting: Meeting;
    item: Item;
    value: string;
    onChange: (answer: string) => void;
}) {
    const groups = [
        { title: "In the room", options: meeting.room.map((name) => ({ value: name, label: label(name) })) },
        { title: "On the call", options: meeting.call.map((name) => ({ value: name, label: label(name) })) },
        { title: "Other", options: OTHER },
    ].filter((group) => group.options.length > 0);
    const typed = typedName(value);
    const choice = value.startsWith(TYPED) ? "someone-else" : value;
    return (
        // A call with seven people is wider than the column: the names wrap, because a cut row hides the last ones.
        <div className="space-y-2 [&_[role=radiogroup]]:flex-wrap" data-line={item.line}>
            {groups.map((group) => (
                <SegmentedControl
                    key={group.title}
                    label={group.title}
                    options={group.options}
                    value={group.options.some((option) => option.value === choice) ? choice : ""}
                    onChange={(next) => {
                        if (next !== choice) {
                            onChange(next);
                        }
                    }}
                />
            ))}
            {choice === "someone-else" && (
                <label className="flex flex-wrap items-center gap-2">
                    <span>Who is it?</span>
                    <input
                        className="border rounded px-2 py-1 w-80 max-w-full"
                        list="everybody"
                        placeholder="Write the name if you know it"
                        value={typed}
                        onChange={(event) =>
                            onChange(event.target.value ? `${TYPED}${event.target.value}` : "someone-else")
                        }
                    />
                </label>
            )}
        </div>
    );
}

/** A line that the engine gave to two people: the words of each, and whether that is so. */
function CutQuestion({
    item,
    cut,
    value,
    onChange,
}: {
    item: Item;
    cut: Cut;
    value: string;
    onChange: (answer: string) => void;
}) {
    return (
        <div className="space-y-2 [&_[role=radiogroup]]:flex-wrap" data-line={item.line}>
            {cut.people.map((name, part) => (
                <p key={part === 0 ? "first" : "second"}>
                    <span className="font-semibold">{`${label(name)}: `}</span>
                    {cut.parts[part]}
                </p>
            ))}
            <SegmentedControl
                label="Is this cut right?"
                options={cutChoices(cut.people)}
                value={value}
                onChange={onChange}
            />
        </div>
    );
}

function Saved({ title, saved, answer }: { title: string; saved: SavedName; answer: string }) {
    return (
        <p className="flex flex-wrap items-center gap-2" data-saved={saved.name}>
            <span>{`${title}: ${saved.name ? label(saved.name) : "nobody"}${saved.note ? ` (${saved.note})` : ""}`}</span>
            {differs(saved, answer) && <Badge tone="err">Not this name</Badge>}
            {matches(saved, answer) && <Badge tone="ok">Matches</Badge>}
        </p>
    );
}

export default function RoomTruth() {
    const [answers, setAnswers] = useState<Answers>(load);
    const [view, setView] = useState("all");
    const [status, setStatus] = useState("");
    const [saved, setSaved] = useState(true);

    useEffect(() => {
        setSaved(save(answers));
    }, [answers]);

    const rows = data.meetings.flatMap((meeting) =>
        meeting.items.flatMap((item) => {
            const answer = said(answers[answerKey(item)]);
            return answer && !item.cut
                ? [{ meeting: meeting.meeting, line: item.line, from: item.from, to: item.to, side: item.side, answer }]
                : [];
        })
    );
    // An answer about a cut names no speaker of the line, so it stands apart from the answers that do.
    const cuts = data.meetings.flatMap((meeting) =>
        meeting.items.flatMap((item) => {
            const answer = answers[answerKey(item)];
            return answer && item.cut
                ? [{ meeting: meeting.meeting, line: item.line, from: item.from, people: item.cut.people, answer }]
                : [];
        })
    );
    const answered = rows.length + cuts.length;
    // A judgement of a cut names no speaker, so it says nothing about a saved name.
    const speakers = every.filter(({ item }) => !item.cut);
    const tally = (of: (item: Item) => SavedName | undefined) => ({
        right: speakers.filter(({ item, key }) => matches(of(item), answers[key])).length,
        wrong: speakers.filter(({ item, key }) => differs(of(item), answers[key])).length,
    });
    const now = tally((item) => item.saved);
    const before = tally((item) => item.savedBefore);
    const output = JSON.stringify({ check: "room-truth-v1", answers: rows, ...(cuts.length ? { cuts } : {}) }, null, 2);

    function answer(item: Item, value: string) {
        setAnswers((old) => ({ ...old, [answerKey(item)]: value }));
        setStatus("");
    }

    function exportAnswers() {
        const link = document.createElement("a");
        link.href = URL.createObjectURL(new Blob([output], { type: "application/json" }));
        link.download = "room-truth-answers.json";
        link.click();
        URL.revokeObjectURL(link.href);
        setStatus(`Exported ${answered} answers`);
    }

    let number = 0;
    return (
        <Page look="document" width="max-w-5xl" title={TITLE}>
            <datalist id="everybody">
                {everybody.map((name) => (
                    <option key={name} value={name} />
                ))}
            </datalist>
            <Hero
                kicker={`${total} lines from ${data.meetings.length} meetings · about ${Math.round(minutes)} minutes of line audio · ${data.purpose ?? "scoring only"}`}
                title={TITLE}
                subtitle={ABOUT}
            />
            <div className="grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-[minmax(0,1.7fr)_minmax(260px,1fr)] items-start">
                <section>
                    <div className="mb-4">
                        <SegmentedControl
                            label="Show"
                            options={[
                                { value: "all", label: "All lines" },
                                { value: "open", label: "Unanswered" },
                                ...(hasBefore ? [{ value: "changed", label: "The name changed" }] : []),
                                ...(hasSaved ? [{ value: "different", label: "Not the saved name" }] : []),
                            ]}
                            value={view}
                            onChange={setView}
                        />
                    </div>
                    {data.meetings.map((meeting) => {
                        const done = meeting.items.filter((item) => answers[answerKey(item)]).length;
                        return (
                            <Section
                                key={meeting.meeting}
                                title={meeting.date}
                                note={`${done} of ${meeting.items.length} answered`}
                            >
                                <div className="space-y-6">
                                    {meeting.items.map((item) => {
                                        number += 1;
                                        const value = answers[answerKey(item)] ?? "";
                                        const speaker = item.cut ? "" : value;
                                        if (
                                            (view === "open" && value) ||
                                            (view === "changed" && !changed(item)) ||
                                            (view === "different" && (item.cut || !differs(item.saved, value)))
                                        ) {
                                            return null;
                                        }

                                        return (
                                            <div
                                                key={item.line}
                                                className="border-t pt-4 space-y-3"
                                                data-item={keyOf(meeting.meeting, item.line)}
                                            >
                                                <p className="font-semibold">
                                                    {`${number}. ${meeting.date}, ${time(item.from)}`}
                                                </p>
                                                {item.savedBefore && (
                                                    <Saved
                                                        title={SAVED_BEFORE}
                                                        saved={item.savedBefore}
                                                        answer={speaker}
                                                    />
                                                )}
                                                {item.saved && (
                                                    <Saved title={SAVED} saved={item.saved} answer={speaker} />
                                                )}
                                                <Player item={item} number={number} />
                                                {item.cut ? (
                                                    <CutQuestion
                                                        item={item}
                                                        cut={item.cut}
                                                        value={value}
                                                        onChange={(next) => answer(item, next)}
                                                    />
                                                ) : (
                                                    <Choice
                                                        meeting={meeting}
                                                        item={item}
                                                        value={value}
                                                        onChange={(next) => answer(item, next)}
                                                    />
                                                )}
                                            </div>
                                        );
                                    })}
                                </div>
                            </Section>
                        );
                    })}
                </section>
                <aside className="sticky top-6">
                    <Card kicker="Private · Local only" title={`${answered} of ${total} answered`}>
                        <div className="space-y-4">
                            <p>Answer as many as you like, then export. The file holds every answered line.</p>
                            {hasBefore && (
                                <p>{`${SAVED_BEFORE}: ${before.right} right, ${before.wrong} wrong by your answers`}</p>
                            )}
                            {hasSaved && <p>{`${SAVED}: ${now.right} right, ${now.wrong} wrong by your answers`}</p>}
                            {!saved && (
                                <p role="alert">
                                    This browser does not save your answers. Export them before you close or reload the
                                    page.
                                </p>
                            )}
                            <Button variant="primary" disabled={!answered} onClick={exportAnswers}>
                                Export answers
                            </Button>
                            <p role="status">{status}</p>
                            <textarea
                                aria-label="Answers"
                                className="font-mono text-xs w-full p-3 border rounded"
                                rows={8}
                                value={output}
                                readOnly
                                onFocus={(event) => event.currentTarget.select()}
                            />
                        </div>
                    </Card>
                </aside>
            </div>
        </Page>
    );
}
