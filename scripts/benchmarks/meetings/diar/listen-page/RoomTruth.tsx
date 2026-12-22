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
 * The export format id stays `room-truth-v1` (`ledger.ts` reads it). The answers in the browser are kept per seed,
 * so a second page with another seed starts empty.
 */
import { Badge, Button, Card, Hero, Page, Section, SegmentedControl } from "@artifact/kit";
import { useEffect, useRef, useState } from "react";
import raw from "./RoomTruth.items.json";

interface Item {
    line: number;
    from: number;
    to: number;
    /** The side the clip was cut from: `room`, `call`, or `unknown` for both. The export carries it to the ledger. */
    side: string;
    clipFrom: number;
    lead: number;
    audio: string;
    /** The name that is saved for this sound now. The page says when the answer is another one. */
    saved?: string;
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

const keyOf = (meeting: string, line: number) => `${meeting}#${line}`;
const time = (s: number) => new Date(1000 * s).toISOString().slice(11, 19);
const label = (name: string) => (name === data.me ? `${name} (me)` : name);
const differs = (item: Item, answer: string | undefined) =>
    !!answer && item.saved !== undefined && answer !== item.saved && answer !== "cannot-tell";
const hasSaved = data.meetings.some((m) => m.items.some((item) => item.saved !== undefined));
const total = data.meetings.reduce((sum, m) => sum + m.items.length, 0);
const minutes = data.meetings.reduce((sum, m) => sum + m.items.reduce((s, i) => s + i.to - i.from, 0), 0) / 60;

function load(): Answers {
    try {
        const saved = localStorage.getItem(KEY);
        return saved ? (JSON.parse(saved) as Answers) : {};
    } catch (error) {
        console.warn("room-truth: saved answers unreadable", error);
        return {};
    }
}

function Player({ item, number }: { item: Item; number: number }) {
    const ref = useRef<HTMLAudioElement>(null);
    const stopAt = useRef<number | null>(null);
    const timer = useRef<number | undefined>(undefined);
    const seconds = item.to - item.from;

    async function play(from: number, until: number | null) {
        const audio = ref.current;
        if (!audio) {
            return;
        }

        for (const other of document.querySelectorAll("audio")) {
            if (other !== audio) {
                other.pause();
            }
        }

        if (audio.readyState < 1) {
            audio.load();
            await new Promise((resolve) => audio.addEventListener("loadedmetadata", resolve, { once: true }));
        }

        stopAt.current = until;
        audio.currentTime = from;
        await audio.play();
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
    return (
        // A call with seven people is wider than the column: the names wrap, because a cut row hides the last ones.
        <div className="space-y-2 [&_[role=radiogroup]]:flex-wrap" data-line={item.line}>
            {groups.map((group) => (
                <SegmentedControl
                    key={group.title}
                    label={group.title}
                    options={group.options}
                    value={group.options.some((option) => option.value === value) ? value : ""}
                    onChange={onChange}
                />
            ))}
        </div>
    );
}

export default function RoomTruth() {
    const [answers, setAnswers] = useState<Answers>(load);
    const [view, setView] = useState("all");
    const [status, setStatus] = useState("");

    useEffect(() => {
        localStorage.setItem(KEY, JSON.stringify(answers));
    }, [answers]);

    const rows = data.meetings.flatMap((meeting) =>
        meeting.items.flatMap((item) => {
            const answer = answers[keyOf(meeting.meeting, item.line)];
            return answer
                ? [{ meeting: meeting.meeting, line: item.line, from: item.from, to: item.to, side: item.side, answer }]
                : [];
        })
    );
    const different = data.meetings.reduce(
        (sum, m) => sum + m.items.filter((item) => differs(item, answers[keyOf(m.meeting, item.line)])).length,
        0
    );
    const output = JSON.stringify({ check: "room-truth-v1", answers: rows }, null, 2);

    function answer(meeting: string, line: number, value: string) {
        setAnswers((old) => ({ ...old, [keyOf(meeting, line)]: value }));
        setStatus("");
    }

    function exportAnswers() {
        const link = document.createElement("a");
        link.href = URL.createObjectURL(new Blob([output], { type: "application/json" }));
        link.download = "room-truth-answers.json";
        link.click();
        URL.revokeObjectURL(link.href);
        setStatus(`Exported ${rows.length} answers`);
    }

    let number = 0;
    return (
        <Page look="document" width="max-w-5xl" title={TITLE}>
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
                                ...(hasSaved ? [{ value: "different", label: "Not the saved name" }] : []),
                            ]}
                            value={view}
                            onChange={setView}
                        />
                    </div>
                    {data.meetings.map((meeting) => {
                        const done = meeting.items.filter((item) => answers[keyOf(meeting.meeting, item.line)]).length;
                        return (
                            <Section
                                key={meeting.meeting}
                                title={meeting.date}
                                note={`${done} of ${meeting.items.length} answered`}
                            >
                                <div className="space-y-6">
                                    {meeting.items.map((item) => {
                                        number += 1;
                                        const value = answers[keyOf(meeting.meeting, item.line)] ?? "";
                                        const other = differs(item, value);
                                        if ((view === "open" && value) || (view === "different" && !other)) {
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
                                                {item.saved !== undefined && (
                                                    <p className="flex flex-wrap items-center gap-2">
                                                        <span>{`Saved as ${label(item.saved)}`}</span>
                                                        {other && <Badge tone="err">Not the saved name</Badge>}
                                                        {value === item.saved && <Badge tone="ok">Matches</Badge>}
                                                    </p>
                                                )}
                                                <Player item={item} number={number} />
                                                <Choice
                                                    meeting={meeting}
                                                    item={item}
                                                    value={value}
                                                    onChange={(next) => answer(meeting.meeting, item.line, next)}
                                                />
                                            </div>
                                        );
                                    })}
                                </div>
                            </Section>
                        );
                    })}
                </section>
                <aside className="sticky top-6">
                    <Card kicker="Private · Local only" title={`${rows.length} of ${total} answered`}>
                        <div className="space-y-4">
                            <p>Answer as many as you like, then export. The file holds every answered line.</p>
                            {hasSaved && <p>{`Answers that are not the saved name: ${different}`}</p>}
                            <Button variant="primary" disabled={!rows.length} onClick={exportAnswers}>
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
