import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { AgentInstructionsError, agentInstructionsResult } from "@genesiscz/utils/ai/agent-instructions";
import { isInteractive, suggestCommand } from "@genesiscz/utils/cli";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { ui } from "@genesiscz/utils/cli/ui";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import {
    LISTEN_PLAYERS,
    type ListenPads,
    listenPads,
    MeetingsConfigStore,
    resolveDictionary,
} from "@genesiscz/utils/meetings/config";
import { meetingNamer, onePerPerson } from "@genesiscz/utils/meetings/meeting-names";
import { roomDeviceAccountKeys, rosterAccountKey } from "@genesiscz/utils/meetings/people";
import { meetingPeopleNames } from "@genesiscz/utils/meetings/people-directory";
import {
    type DecisionActor,
    type MeetingRecord,
    MeetingStore,
    QUESTION_GROUPS,
    type QuestionGroup,
} from "@genesiscz/utils/meetings/record";
import { type ChoiceRow, choiceChip, choiceSelect, heardMark } from "@genesiscz/utils/prompts/clack/choice-select";
import { searchSelect } from "@genesiscz/utils/prompts/clack/search-select";
import * as p from "@genesiscz/utils/prompts/p";
import { escapeTerminalControls } from "@genesiscz/utils/string";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { formatClock } from "@genesiscz/utils/transcribe/render";
import type { Command } from "commander";
import pc from "picocolors";
import { prepareFindings } from "../lib/add-findings";
import { ANSWER_LOG_FILE, readAnswerEvents, runningRound, subscribeAnswers } from "../lib/answer-log";
import { clipPlayer, cutClip, playClip } from "../lib/audio";
import { MeetingComments } from "../lib/comments";
import type { AnswerAction, AnswerCheck, JournalEntry } from "../lib/decision-actions";
import { callerActor } from "../lib/decision-journal";
import { contradictionOf } from "../lib/engine/review/contradiction";
import { endAnswerWait } from "../lib/engine-jobs/request";
import type { Finding } from "../lib/findings";
import { personKey, presentInQuestion, typedChoice } from "../lib/listen-answers";
import {
    type ClipSettings,
    clipSettings,
    type ListenSettings,
    questionClip,
    refineSplitClip,
    wordTimedClips,
    writeQuestionClips,
} from "../lib/listen-clips";
import { listenQuestionFindings, roundQuestionIds, selectedQuestionIds } from "../lib/listen-input";
import { clipProgress } from "../lib/listen-quality";
import { meetingRound, runRound } from "../lib/listen-round";
import type { AskedQuestion, ListenAdapter, ListenOutcome, SessionNote } from "../lib/listen-session";
import { GivenAnswerAdapter } from "../lib/listen-session-answer";
import { type AudioSpan, OpenedMeeting, onFileClock, onRecordClock } from "../lib/opened-meeting";
import { answerVocabulary, DICTIONARY_CHOICES } from "../lib/question-answers";
import {
    type HeardContext,
    heardTimes,
    NONE_OF_THESE,
    namedSinceAskedReason,
    openQuestions,
    type QuestionItem,
    questionIdOf,
    questionLabel,
    questionView,
    withinListenThreshold,
} from "../lib/questions";
import { type DeciderId, type DeciderMeeting, deciderRefusal, type QuestionDecider } from "../lib/queue/decider";
import { answerQueue } from "../lib/queue/run";
import { queueLimit } from "../lib/queue/schema";
import { speakerAnswerScores } from "../lib/review-rows";
import { openMeetingsClient } from "../lib/service/client";
import { fail, TOOL, unknownMeetingText } from "../lib/shared";
import {
    confirmRelayedCommand,
    printRelayed,
    printRelayFailure,
    runConfirmRelayed,
    tryConfirmRelayed,
} from "./relayed";

/** What a count of open questions calls each group. */
const GROUP_NOUNS: Record<QuestionGroup, string> = {
    rules: "from the rules",
    "spot-check": "random checks",
    "long-stretch": "long passages",
    words: "about repeated words",
};

const PAD_CHOICES = [5, 10] as const;
const AGAIN = "\u0000again";
const OTHER = "\u0000other";
const COMMENT = "\u0000comment";
const PAUSE = "\u0000pause";
const SKIP = "\u0000skip";
const STOP = "\u0000stop";
const SPLIT = "\u0000split";
const DEFAULT_SUBSCRIBE_MINUTES = 120;
const SAID_MAX_CHARS = 240;

/**
 * The first `listen` asks how much audio to hear around a range and keeps the answer on both sides; each side is its
 * own setting afterwards (`playback.listen.padBeforeSec`, `padAfterSec`).
 */

/**
 * A question's clip plan and the file to cut it from: the plan on the record's clock (`shown`, for what the screen says)
 * and the same plan on the seconds of the recording that holds the question (`OpenedMeeting.audioAt`), which the cut takes.
 */
async function questionCut(options: {
    record: MeetingRecord;
    question: QuestionItem;
    transcript: TranscriptLines;
    clips: ClipSettings;
    audioAt: (fromSec: number, toSec: number) => Promise<AudioSpan>;
}): Promise<{ plan: ReturnType<typeof questionClip>; audioPath: string; shown: ReturnType<typeof questionClip> }> {
    const { record, question, transcript, clips } = options;
    const shown = questionClip({ record, question, transcript, ...clips });
    const file = await options.audioAt(shown.fromSec, shown.toSec);
    const plan = await refineSplitClip({
        plan: onFileClock(shown, file),
        question: onFileClock(question, file),
        audioPath: file.path,
    });
    return { plan, audioPath: file.path, shown: onRecordClock(plan, file) };
}

async function askedPads(config: MeetingsConfigStore): Promise<ListenPads | undefined> {
    const saved = listenPads((await config.read()).global.playback.listen);

    if (saved) {
        return saved;
    }

    const picked = await p.select({
        cancel: "back",
        message: "How much audio around each question? (saved as playback.listen.padBeforeSec and padAfterSec)",
        options: PAD_CHOICES.map((sec) => ({ value: sec, label: `${sec} seconds` })),
    });

    if (p.isCancel(picked)) {
        return undefined;
    }

    const pads = { beforeSec: Number(picked), afterSec: Number(picked) };
    await config.setListenPads(pads);
    return pads;
}

/**
 * "Something else": pick a known name or word, or type a new one: the typed text is always the first row, so Enter
 * takes it when nothing matches. Esc returns undefined (back to the choices).
 */
async function somethingElse(vocabulary: string[], context: string[]): Promise<string | undefined> {
    const picked = await searchSelect<string>({
        message: ["Search or own comment:", ...context].join("\n"),
        items: vocabulary.map((value) => ({ value, label: value })),
        typed: {
            label: (query) => {
                const matched = vocabulary.find((name) => personKey(name) === personKey(query));
                return matched
                    ? "Use " + matched
                    : query
                      ? "Use '" + query + "' as typed"
                      : "Type to filter, or type a new answer";
            },
            resolve: (query) =>
                vocabulary.find((name) => personKey(name) === personKey(query)) ?? (query.trim() || undefined),
        },
    });
    return typeof picked === "symbol" ? undefined : picked;
}

/** The words around a word question's heard words: the line before (dim), the line with them marked, the line after. */
function contextLines(context: HeardContext): string[] {
    return [
        context.before ? pc.dim(context.before) : undefined,
        `${context.lead}${heardMark(context.heard)}${context.rest}`,
        context.after ? pc.dim(context.after) : undefined,
    ].filter((line) => line !== undefined);
}

/**
 * The asked question's rows: its answers first, then the actions, each with its glyph and colour. An answer the engine
 * scored shows its confidence ("72 %", R49), as the window's row does.
 */
function choiceRows(options: {
    question: QuestionItem;
    choices: string[];
    earlier?: { answer: string; atSec: number };
    scores?: Map<string, number>;
    /** A person's name as the meeting shows it (`meetingNamer`): the row's label, never its value. */
    name?: (name: string) => string;
}): ChoiceRow<string>[] {
    const { question, earlier } = options;
    const hintOf = (choice: string) => {
        const score = options.scores?.get(choice);
        const asked = question.proposed;
        const hints = [
            ...(asked && choice.toLowerCase() === asked.answer.toLowerCase()
                ? [asked.from ? `suggested, from "${asked.from}"` : "suggested"]
                : []),
            ...(score === undefined ? [] : [`${Math.round(score * 100)} %`]),
            ...(earlier && choice === earlier.answer ? [`as at ${formatClock(earlier.atSec)}`] : []),
        ];
        return hints.length > 0 ? { hint: hints.join(" · ") } : {};
    };
    return [
        ...options.choices.map((choice) => ({
            value: choice,
            label: options.name?.(choice) ?? choice,
            kind: "answer" as const,
            ...hintOf(choice),
        })),
        {
            value: AGAIN,
            label: "Play the audio again",
            hint: "from the start",
            kind: "action",
            glyph: "↻",
            paint: pc.yellow,
        },
        {
            value: OTHER,
            label: question.about === "speaker" ? "Somebody else…" : "Something else…",
            hint: "pick a known name or word, or type a new one",
            kind: "action",
            glyph: "✎",
            paint: pc.magenta,
        },
        {
            value: COMMENT,
            label: "Something else…",
            hint: "leave a comment; keep this question open",
            kind: "action",
            glyph: "✎",
        },
        {
            value: PAUSE,
            label: "Pause / resume (space)",
            kind: "action",
            glyph: "⏯",
        },
        ...(contradictionOf(question)
            ? []
            : [
                  {
                      value: NONE_OF_THESE,
                      label: "None of these",
                      hint: "rejects the items it decides",
                      kind: "action" as const,
                      glyph: "⊘",
                      paint: pc.red,
                  },
              ]),
        ...(question.about === "speaker" && !contradictionOf(question)
            ? [
                  {
                      value: SPLIT,
                      label: "Several voices",
                      hint: "cut at each line and each change between the microphone and the call, then ask each part",
                      kind: "action" as const,
                      glyph: "⇆",
                      paint: pc.cyan,
                  },
              ]
            : []),
        { value: SKIP, label: "Skip", hint: "leave it open", kind: "action", glyph: "»", paint: pc.dim },
        {
            value: STOP,
            label: "Enough for now",
            hint: "the rest stay open for the next listen",
            kind: "action",
            glyph: "◼",
            paint: pc.dim,
        },
    ];
}

/**
 * Shows one question, plays its clip after `delayMs` (again and again with `repeatGapMs`, until it is answered), and
 * asks until it is answered, skipped, split or left. Esc on the choices goes back to the previous question; Esc in a
 * later step goes back to the choices.
 */
async function ask(options: {
    question: QuestionItem;
    clip: string;
    player: (typeof LISTEN_PLAYERS)[number];
    vocabulary: string[];
    delayMs: number;
    repeatGapMs?: number;
    /** What is said in the asked span, shown under the question. */
    said?: string;
    /** For a word question: the sentence its heard words are in. */
    context?: HeardContext;
    /** The answer this round gave the same heard words at another time: offered first. */
    earlier?: { answer: string; atSec: number };
    /** The confidence of each answer the engine scored (a speaker question's candidates, G31). */
    scores?: Map<string, number>;
    /** The styled header line: question number, progress and time range. */
    header?: string;
    /** A person's name as the meeting shows it, for a speaker question's choices. */
    name?: (name: string) => string;
    plan: ReturnType<typeof questionClip>;
}): Promise<ListenOutcome> {
    const { question, earlier } = options;
    const repeat = options.repeatGapMs === undefined ? {} : { repeatGapMs: options.repeatGapMs };
    let playing = playClip(options.player, options.clip, { delayMs: options.delayMs, ...repeat });
    let paused = false;
    const togglePause = () => {
        if (paused) {
            playing.resume();
        } else {
            playing.pause();
        }
        paused = !paused;
    };
    const shown = options.context
        ? contextLines(options.context)
        : options.said
          ? [pc.italic(`„${options.said}“`)]
          : [];
    if (options.plan.gapNote) {
        shown.push(pc.dim(options.plan.gapNote));
    }

    const earlierNote = earlier
        ? `${pc.dim("↺")} ${pc.dim(`you answered these words at ${formatClock(earlier.atSec)}: `)}${pc.cyan(earlier.answer)}`
        : undefined;
    // The asker's own proposal (`items add`) is offered first, also when it is a split no stored choice holds.
    const proposed = question.proposed?.answer;
    const offered = proposed
        ? [proposed, ...question.choices.filter((choice) => choice.toLowerCase() !== proposed.toLowerCase())]
        : question.choices;
    const choices = earlier ? [earlier.answer, ...offered.filter((choice) => choice !== earlier.answer)] : offered;

    try {
        while (true) {
            const picked = await choiceSelect<string>({
                message: question.question,
                ...(options.header ? { header: options.header } : {}),
                context: shown,
                ...(earlierNote ? { note: earlierNote } : {}),
                rows: choiceRows({
                    question,
                    choices,
                    ...(earlier ? { earlier } : {}),
                    ...(options.scores ? { scores: options.scores } : {}),
                    ...(options.name ? { name: options.name } : {}),
                }),
                formatSubmitted: (row) => row.label,
                onSpace: togglePause,
                liveContext: () => [
                    clipProgress({
                        duration:
                            options.plan.toSec -
                            options.plan.fromSec +
                            options.plan.padSec +
                            (options.plan.padAfterSec ?? options.plan.padSec),
                        position: playing.positionSec,
                        askedFrom: options.plan.padSec,
                        askedTo: options.plan.padSec + options.plan.toSec - options.plan.fromSec,
                        tone:
                            options.plan.toneAtSec === undefined
                                ? undefined
                                : options.plan.toneAtSec - options.plan.fromSec + options.plan.padSec,
                    }),
                ],
                footer: "↑↓ move  enter pick  esc back  space pause/resume",
            });

            if (p.isCancel(picked)) {
                return "back";
            }

            if (picked === STOP || picked === SKIP) {
                return picked === STOP ? "stop" : "skip";
            }
            if (picked === SPLIT) {
                playing.stop();
                const voices = await p.multiselect({
                    cancel: "back",
                    message: "Pick the voices in speaking order (space selects, enter continues):",
                    options: [...new Set([...choices, ...options.vocabulary])].map((name) => ({
                        value: name,
                        label: name,
                    })),
                    required: true,
                });
                if (p.isCancel(voices)) {
                    playing = playClip(options.player, options.clip, repeat);
                    paused = false;
                    continue;
                }
                return { answer: voices.join(", then ") };
            }

            if (picked === AGAIN) {
                playing.stop();
                playing = playClip(options.player, options.clip, repeat);
                paused = false;
                continue;
            }

            if (picked === PAUSE) {
                togglePause();
                continue;
            }
            if (picked === COMMENT) {
                playing.stop();
                const comment = await p.text({
                    cancel: "back",
                    message: "Your comment:",
                });
                if (!p.isCancel(comment) && comment?.trim()) {
                    return { answer: "", comment: comment.trim() };
                }
                playing = playClip(options.player, options.clip, repeat);
                paused = false;
                continue;
            }
            if (picked === OTHER) {
                playing.stop();
            }
            const answer =
                picked === OTHER
                    ? await somethingElse([...new Set([...choices, ...options.vocabulary])], shown)
                    : String(picked);

            if (!answer) {
                playing = playClip(options.player, options.clip, repeat);
                paused = false;
                continue;
            }

            playing.stop();
            const comment = await p.text({
                cancel: "back",
                message: `Comment (optional) ${pc.dim("(Esc: back to the choices)")}`,
                placeholder: "Enter to skip",
            });

            if (p.isCancel(comment)) {
                playing = playClip(options.player, options.clip, repeat);
                paused = false;
                continue;
            }

            return { answer, ...(comment?.trim() ? { comment: comment.trim() } : {}) };
        }
    } finally {
        playing.stop();
    }
}

async function subscribe(meeting: MeetingRecord, store: MeetingStore, opts: ListenOptions): Promise<void> {
    const path = join(store.folder(meeting.id), ANSWER_LOG_FILE);
    const roundRunning = runningRound(readAnswerEvents(path)).length > 0;

    // A listener for comments waits for them even with no question open.
    if (!opts.follow && !roundRunning && !opts.fromStart && !opts.withComments && openQuestions(meeting).length === 0) {
        process.stderr.write(`No open questions in ${meeting.id} and no listen round running.\n`);
        return;
    }

    const minutes = opts.timeout === undefined ? DEFAULT_SUBSCRIBE_MINUTES : Number(opts.timeout);

    if (!Number.isFinite(minutes) || minutes <= 0) {
        fail(`--timeout takes minutes, more than 0 (got "${opts.timeout}").`);
        return;
    }

    const write = (line: string): void => out.print(`${line}\n`);
    // `--with-comments`: this process counts as a listener while it runs (a sender names it), and prints each comment.
    const comments = opts.withComments ? MeetingComments.of(store, meeting.id) : undefined;
    comments?.join({ pid: process.pid, actor: callerActor() });
    const following = comments?.follow({ fromStart: opts.fromStart === true, write });

    try {
        process.exitCode = await subscribeAnswers({
            path,
            fromStart: opts.fromStart === true,
            timeoutMs: minutes * 60_000,
            write,
            follow: opts.follow === true,
            ...(comments ? { typed: true } : {}),
        });
    } finally {
        following?.stop();
        comments?.leave(process.pid);
    }
}

/** Asks back about a saved answer (`Decided.check`). Esc keeps what was saved, as the last choice does. */
async function askCheck(check: AnswerCheck): Promise<AnswerAction | undefined> {
    const picked = await p.select({
        cancel: "back",
        message: check.message,
        options: check.choices.map((choice, index) => ({ value: index, label: choice.label })),
    });
    return p.isCancel(picked) ? undefined : check.choices[picked]?.action;
}

/** The same question for a caller without a terminal: the command that makes each choice. */
function checkCommands(
    meeting: string,
    item: string,
    check: AnswerCheck,
    /** A term's new wording needs `--spelling`: without it the text is matched against the choices, and can end as a comment. */
    term: boolean
): Array<{ label: string; command?: string }> {
    return check.choices.map(({ label, action }) => ({
        label,
        ...(action
            ? {
                  command: suggestCommand(TOOL, {
                      replaceCommand: [
                          "listen",
                          meeting,
                          "--item",
                          item,
                          "--answer",
                          action.answer,
                          ...(term ? ["--spelling"] : []),
                          ...(action.comment ? ["--comment", action.comment] : []),
                          ...(action.newPerson ? ["--new-person"] : []),
                          ...(action.replaces ? ["--replaces", action.replaces] : []),
                      ],
                  }),
              }
            : // What an agent relayed is not the user's own yet: to keep it is to ask them for it, as after every answer.
              check.kind === "as-suggested" && callerActor().kind === "agent"
              ? { command: confirmRelayedCommand(meeting, [item]) }
              : {}),
    }));
}

interface ListenOptions {
    queue?: boolean;
    project?: string;
    limit?: string;
    questions?: string;
    item?: string;
    answer?: string;
    spelling?: boolean;
    splitAtWord?: string[];
    newPerson?: boolean;
    confirmRelayed?: string[];
    askAgain?: boolean;
    except?: string[];
    replaces?: string;
    comment?: string;
    reason?: string;
    subscribeAnswers?: boolean;
    withComments?: boolean;
    follow?: boolean;
    fromStart?: boolean;
    timeout?: string;
    clipOut?: string;
    json?: boolean;
    enrolVoices?: boolean;
    prepareOnly?: boolean;
    spotCheck?: string;
    askKnown?: boolean;
    longStretchWords?: string;
    group?: string;
    applyAbove?: string;
    learn?: string | boolean;
}

/** `--clip-out <dir>`: the questions' clips as files. No sound, no terminal and no round, so nothing is changed (MC22). */
async function clipsOut(options: {
    store: MeetingStore;
    meeting: MeetingRecord;
    questions: QuestionItem[];
    dir: string;
    json?: boolean;
}): Promise<void> {
    const { store, meeting } = options;
    const listen = (await new MeetingsConfigStore().read()).global.playback.listen;
    const opened = OpenedMeeting.of(store, meeting);
    // A file needs no prompt: the saved pads, else the smaller choice the first listen offers.
    const pads = listenPads(listen) ?? { beforeSec: PAD_CHOICES[0], afterSec: PAD_CHOICES[0] };
    const written = await writeQuestionClips({
        record: meeting,
        questions: options.questions,
        transcript: new TranscriptLines(await opened.spokenLines()),
        ...(await clipSettings(listen, pads)),
        ...(await wordTimedClips({ store, record: meeting, opened })),
        audioAt: (fromSec, toSec) => opened.audioAt(fromSec, toSec),
        dir: resolve(options.dir),
    });

    if (options.json) {
        out.result(SafeJSON.stringify(written, null, 2));
        return;
    }

    for (const clip of written) {
        const tone = clip.toneAtSec === undefined ? "" : `, tone at ${formatClock(clip.toneAtSec)}`;
        const gap = clip.gapNote ? ` · ${clip.gapNote}` : "";
        out.println(
            `${clip.question} ${clip.clip} (${formatClock(clip.fromSec)}–${formatClock(clip.toSec)}${tone})${gap}`
        );
    }
}

/** The terminal: each question's clip is cut and played, and the person picks an answer in the choice select. */
class TerminalAdapter implements ListenAdapter {
    constructor(
        private readonly deps: {
            store: MeetingStore;
            meeting: MeetingRecord;
            listen: ListenSettings;
            playback: () => Promise<
                | {
                      /** The file each question is cut from: the recording that holds it (`OpenedMeeting.audioAt`). */
                      audioAt: (fromSec: number, toSec: number) => Promise<AudioSpan>;
                      player: (typeof LISTEN_PLAYERS)[number];
                      vocabulary: string[];
                      transcript: TranscriptLines;
                      clips: ClipSettings;
                  }
                | undefined
            >;
        }
    ) {}

    private playback?: ReturnType<typeof this.deps.playback>;

    /** Asks yes or no at once (Enter is no) for each dictionary question the answer left; a yes adds the word. */
    private async offerDictionary(label: string): Promise<void> {
        const { store, meeting } = this.deps;
        const record = store.read(meeting.id);
        const answeredId = record && questionIdOf(record, label);
        const answered = record?.items.find((item) => item.id === answeredId);

        if (!record || answered?.kind !== "question") {
            return;
        }

        const terms = new Set(answered.decides);
        const asks = record.items.filter(
            (item) =>
                item.kind === "question" &&
                item.about === "dictionary" &&
                item.status === "suggested" &&
                terms.has(String(item.evidence?.item))
        );

        for (const ask of asks) {
            if (ask.kind !== "question") {
                continue;
            }

            const yes = await p.confirm({ message: ask.question, initialValue: false, cancel: "back" });

            if (p.isCancel(yes)) {
                ui.dim(`  ${questionLabel(record, ask.id)} stays open: ${TOOL} listen ${meeting.id} --group words`);
                return;
            }

            const client = await openMeetingsClient({ role: "listen" });

            try {
                const result = await client.call("decision.apply", {
                    meeting: meeting.id,
                    action: { kind: "answer", question: ask.id, answer: yes ? "add" : "do not add" },
                });
                const said = result.warnings?.length ? ` (${result.warnings.join("; ")})` : "";
                ui.dim(
                    yes
                        ? `  added to the ${record.project} dictionary${said} · undo: ${TOOL} reopen ${meeting.id} --token ${result.entry?.token ?? "?"}`
                        : `  not added to the ${record.project} dictionary`
                );
            } finally {
                client.close();
            }
        }
    }

    async ask(asked: AskedQuestion): Promise<ListenOutcome> {
        const { store, meeting, listen } = this.deps;
        if (!isInteractive()) {
            fail(`${asked.label} needs an answer. Without a terminal, answer it directly:`);
            ui.raw(
                suggestCommand(TOOL, {
                    replaceCommand: ["listen", meeting.id, "--item", asked.label, "--answer", "<answer>"],
                })
            );
            return "stop";
        }

        // The dictionary question was answered at once, after its word.
        if (
            asked.question.about === "dictionary" &&
            store.read(meeting.id)?.items.find((item) => item.id === asked.question.id)?.status !== "suggested"
        ) {
            return "skip";
        }

        this.playback ??= this.deps.playback();
        const playback = await this.playback;
        if (!playback) {
            return "stop";
        }
        const { transcript, clips, audioAt, player, vocabulary } = playback;
        const deviceAccounts =
            asked.question.about === "speaker"
                ? roomDeviceAccountKeys(OpenedMeeting.of(store, asked.record).roomDevices)
                : undefined;
        const human = (name: string) => !deviceAccounts?.has(rosterAccountKey(name));
        // A speaker choice shows the name the meeting shows (a participant's alias, a people-book merge), and two
        // stored names of one person are one choice; the value stays the stored name the question matches.
        const nameOf =
            asked.question.about === "speaker"
                ? meetingNamer(asked.record, OpenedMeeting.of(store, asked.record).peopleMerges)
                : undefined;
        const present = presentInQuestion(asked.record, asked.question);
        const question =
            asked.question.about === "speaker"
                ? {
                      ...asked.question,
                      choices: onePerPerson(
                          asked.question.choices.filter((name) => human(name) && present(name)),
                          nameOf ?? ((name) => name)
                      ),
                  }
                : asked.question;
        const view = questionView(asked.record, question, transcript, SAID_MAX_CHARS);
        const clip = join(store.folder(meeting.id), "listen", `${question.id}.wav`);
        const cut = await questionCut({ record: asked.record, question, transcript, clips, audioAt });
        await cutClip({
            audioPath: cut.audioPath,
            outPath: clip,
            ...cut.plan,
        });
        const plan = cut.shown;
        const part = asked.part ? ` · part ${asked.part.n}/${asked.part.of}` : "";
        const words = question.group === "words" && question.about === "term";
        const priority =
            (view.priority === undefined || question.group === "words" ? "" : ` · priority ${view.priority}`) +
            (words
                ? ` · heard ${heardTimes(question)} times`
                : typeof question.evidence?.reach === "number"
                  ? ` · affects ${question.evidence.reach} ranges`
                  : "");

        if (words) {
            ui.dim(
                `An answer fixes all ${heardTimes(question)}. Then you choose whether the ${asked.record.project ?? "project"} dictionary gets the word.`
            );
        }

        return await ask({
            question: { ...question, question: view.question },
            clip,
            plan,
            player,
            vocabulary: [...new Set([...question.choices, ...vocabulary])].filter(
                (name) => human(name) && present(name)
            ),
            delayMs: listen.delaySec * 1000,
            ...(listen.repeat.enabled ? { repeatGapMs: listen.repeat.gapSec * 1000 } : {}),
            ...(view.said ? { said: view.said } : {}),
            ...(view.context ? { context: view.context } : {}),
            ...(asked.earlier && human(asked.earlier.answer) ? { earlier: asked.earlier } : {}),
            scores: speakerAnswerScores(asked.record, question),
            ...(nameOf ? { name: nameOf } : {}),
            header: `${choiceChip(view.label)} ${pc.dim(`${asked.position}/${asked.total}${part} · ${view.range}${priority}`)}`,
        });
    }

    settle(check: AnswerCheck): Promise<AnswerAction | undefined> {
        return askCheck(check);
    }

    async confirmLeave(): Promise<boolean> {
        const leave = await p.select({
            cancel: "back",
            message: "Leave this round? The answers are saved; the next listen goes on from here.",
            options: [
                { value: "stay", label: "Stay on this question" },
                { value: "leave", label: "Leave" },
            ],
        });
        return p.isCancel(leave) || leave === "leave";
    }

    note(note: SessionNote): void | Promise<void> {
        const { meeting } = this.deps;

        if (note.kind === "decided") {
            const record = this.deps.store.read(meeting.id);
            const decidedId = record && questionIdOf(record, note.label);
            const decided = record?.items.find((item) => item.id === decidedId);
            const fixed =
                note.outcome !== "skip" &&
                note.outcome.answer &&
                decided?.kind === "question" &&
                decided.group === "words" &&
                decided.about === "term"
                    ? ` · ${heardTimes(decided)} places ${note.outcome.answer.toLowerCase() === decided.heard?.toLowerCase() ? "kept as heard" : "fixed"}`
                    : "";
            ui.ok(
                note.outcome === "skip"
                    ? `${note.label} skipped`
                    : `${note.label} → ${note.outcome.answer || "comment saved; still open"}${note.knownDate ? ` (your answer from ${note.knownDate})` : fixed}\n`
            );

            if (note.settled.length > 0) {
                ui.dim(`  the same answer settled ${note.settled.length} more: ${note.settled.join(" ")}`);
            }

            if (
                decided?.kind === "question" &&
                decided.about === "term" &&
                note.outcome !== "skip" &&
                note.outcome.answer
            ) {
                return this.offerDictionary(note.label);
            }
            return;
        }

        if (note.kind === "split") {
            ui.info(`${note.label}: split into ${note.parts} parts, one per line and voice; they come next.`);
            return;
        }

        if (note.kind === "not-split") {
            ui.warn(
                `${note.label}: no second line and no change between the microphone and the call to cut at, so it stays open. Answer it with "Something else…", for example "Novák, then Dvořák".`
            );
            return;
        }

        if (note.kind === "refused") {
            ui.warn(`${note.label}: the answer was not saved, and the question stays open: ${note.reason}.`);
            return;
        }

        if (note.kind === "undone") {
            ui.dim(`  back to ${note.label}: its answer is undone`);
            return;
        }

        if (note.kind === "not-undone") {
            ui.warn(`${note.label} keeps its answer: ${note.reason}`);
            return;
        }

        const remaining = note.open === 1 ? "1 question remains open" : `${note.open} questions remain open`;
        const skipped = note.skipped ? `, ${note.skipped} skipped` : "";
        ui.ok(`${note.decided} decided${skipped}. ${remaining}. See ${TOOL} transcript ${meeting.id}.`);

        if (note.reason === "budget" && note.open > 0) {
            ui.info(
                `This round asks at most ${note.budget} questions. The next round asks the rest: ${TOOL} listen ${meeting.id}`
            );
        }
    }
}

interface AdapterContext extends DeciderMeeting {
    opts: ListenOptions;
}

/**
 * The adapter the session asks through, the budget it gets, whether it joins a round already running, and who decides:
 * the person in the terminal, or whoever runs `--answer` (an agent relaying a person, or a person at a command).
 */
interface AdapterChoice {
    adapter: ListenAdapter;
    budget: number;
    joinRunningRound?: boolean;
    actor: DecisionActor;
}

const ADAPTERS: Record<"terminal" | "answer", (context: AdapterContext) => Promise<AdapterChoice | undefined>> = {
    answer: async ({ opts }) => {
        if (!opts.item || opts.answer === undefined) {
            fail(`--answer needs --item <Q12>: it answers one question.`);
            return undefined;
        }

        const answer = { answer: opts.answer, ...(opts.comment ? { comment: opts.comment } : {}) };
        const adapter = new GivenAnswerAdapter(answer, (line, tone) =>
            tone === "ok" ? process.stderr.write(`${line}\n`) : ui.dim(line)
        );
        return { adapter, budget: 1, joinRunningRound: true, actor: callerActor() };
    },
    terminal: async (context) => {
        const refusal = isInteractive()
            ? deciderRefusal({ authority: "person" }, callerActor(), context.meeting.id)
            : undefined;

        if (refusal) {
            fail(new AgentInstructionsError(refusal));
            return undefined;
        }

        return {
            adapter: terminalAdapter(context),
            budget: context.settings.global.playback.listen.roundCap,
            actor: { kind: "listen" },
        };
    },
};

/** The person in this terminal, for the questions of one meeting. */
function terminalAdapter({ store, meeting, opened, settings }: DeciderMeeting): TerminalAdapter {
    const listen = settings.global.playback.listen;
    return new TerminalAdapter({
        store,
        meeting,
        listen,
        playback: async () => {
            const pads = await askedPads(new MeetingsConfigStore());
            if (!pads) {
                return undefined;
            }
            const player = clipPlayer(listen.player, LISTEN_PLAYERS);
            if (!player) {
                throw new Error(`No player found (${LISTEN_PLAYERS.join(", ")}).`);
            }
            const dictionary = resolveDictionary(settings, {
                project: meeting.project,
                meeting: meeting.dictionary,
            });
            return {
                audioAt: (fromSec: number, toSec: number) => opened.audioAt(fromSec, toSec),
                player,
                vocabulary: answerVocabulary(
                    meeting,
                    dictionary.entries.map((entry) => entry.value),
                    await meetingPeopleNames({ store, config: settings, meeting: meeting.id })
                ),
                transcript: new TranscriptLines(await opened.spokenLines()),
                clips: {
                    ...(await clipSettings(listen, pads)),
                    ...(await wordTimedClips({ store, record: meeting, opened })),
                },
            };
        },
    });
}

/** Who can answer the queue (`listen --queue`). A model's row goes here, with `authority: "agent"`. */
const DECIDERS: Record<DeciderId, QuestionDecider> = {
    human: {
        id: "human",
        authority: "person",
        answers: async (context) => terminalAdapter(context),
        present: ({ title, project, settles, meetings }, { position, total }) => {
            const where = `${title}${project ? ` (${project})` : ""}`;
            const reach = meetings.length > 1 ? ` in ${meetings.length} meetings` : "";
            const lines = `${settles} open ${settles === 1 ? "line" : "lines"}${reach}`;
            ui.info(escapeTerminalControls(`${position}/${total} · ${where} · your answer reaches ${lines}`));
        },
    },
};

/** The flags of `listen` that say how the queue is asked; every other one is about one meeting. */
const QUEUE_FLAGS: ReadonlySet<string> = new Set<keyof ListenOptions>([
    "queue",
    "project",
    "limit",
    "applyAbove",
    "reason",
    "askKnown",
]);

/** `listen --queue`: the most valuable open questions of every meeting, one after another. */
async function listenQueue(ref: string | undefined, opts: ListenOptions, applyAbove?: number): Promise<void> {
    if (ref) {
        fail(`--queue asks across meetings; leave out ${ref}, or leave out --queue to answer that meeting only.`);
        return;
    }

    if (opts.answer !== undefined || opts.item) {
        const command = ["listen", "<meeting>", "--item", "<Q12>", "--answer", "<answer>"];
        fail(
            `--queue has no --item and no --answer: its order changes with each answer, so an answer names its meeting. ${suggestCommand(TOOL, { replaceCommand: ["queue"] })} prints both; then: ${suggestCommand(TOOL, { replaceCommand: command })}`
        );
        return;
    }

    const other = Object.entries(opts).flatMap(([flag, value]) =>
        value === undefined || QUEUE_FLAGS.has(flag) ? [] : [flag]
    );

    if (other.length) {
        const flags = other.map((flag) => `--${flag.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`);
        fail(`${flags.join(", ")}: these need one meeting, so they do not go with --queue.`);
        return;
    }

    try {
        const limit = queueLimit(opts.limit);
        const settings = await new MeetingsConfigStore().read();
        const result = await answerQueue({
            store: new MeetingStore(),
            settings,
            decider: DECIDERS.human,
            ...(limit === undefined ? {} : { limit }),
            ...(opts.project ? { project: opts.project } : {}),
            applyAbove: applyAbove ?? settings.global.suggest.applyAbove,
            ...(opts.reason ? { reason: opts.reason } : {}),
            askKnown: opts.askKnown,
        });
        const skipped = result.skipped ? `, ${result.skipped} skipped` : "";
        const where = result.meetings.length ? ` in ${result.meetings.length} meetings` : "";
        ui.ok(
            `${result.decided} decided${skipped}${where}. ${result.open} questions wait in the queue: ${suggestCommand(TOOL, { replaceCommand: ["queue"] })}`
        );
    } catch (error) {
        fail(error);
    }
}

async function listen(ref: string | undefined, opts: ListenOptions): Promise<void> {
    const applyAbove = opts.applyAbove === undefined ? undefined : Number(opts.applyAbove) / 100;
    if (applyAbove !== undefined && (!Number.isFinite(applyAbove) || applyAbove < 0 || applyAbove > 1)) {
        fail("--apply-above must be a percentage between 0 and 100");
        return;
    }
    if (opts.queue) {
        await listenQueue(ref, opts, applyAbove);
        return;
    }
    if (!ref) {
        fail(`Name a meeting (its id, a unique prefix or last), or ask across meetings: ${TOOL} listen --queue`);
        return;
    }
    if (opts.project !== undefined || opts.limit !== undefined) {
        fail("--project and --limit go with --queue.");
        return;
    }
    if (opts.spelling && (!opts.answer?.trim() || !opts.item || opts.clipOut)) {
        fail("--spelling needs a term --item and an explicit --answer.");
        return;
    }
    if (!opts.subscribeAnswers && (opts.withComments || opts.fromStart || opts.follow)) {
        fail("--with-comments, --from-start and --follow require --subscribe-answers.");
        return;
    }
    if (opts.askAgain && !opts.confirmRelayed) {
        fail("--ask-again goes with --confirm-relayed <items...>.");
        return;
    }

    const store = new MeetingStore();
    let meeting: MeetingRecord | undefined;

    try {
        meeting = store.resolve(ref);
    } catch (err) {
        fail(err);
        return;
    }

    if (!meeting) {
        fail(unknownMeetingText(store, ref));
        return;
    }

    if (opts.enrolVoices) {
        // Through the Meetings service when one runs, so an open window hears the change.
        const client = await openMeetingsClient({ role: "cli" });
        try {
            out.result(SafeJSON.stringify(await client.call("meeting.voice.enrol", { meeting: meeting.id })));
        } catch (error) {
            fail(error);
        } finally {
            client.close();
        }
        return;
    }
    const group = opts.group ?? (opts.spotCheck ? "spot-check" : opts.longStretchWords ? "long-stretch" : "all");
    if (![...QUESTION_GROUPS, "all"].includes(group)) {
        fail(`--group must be ${QUESTION_GROUPS.join(", ")} or all`);
        return;
    }
    let sampled: string[] | undefined;
    if (opts.spotCheck || opts.longStretchWords) {
        const spotCheck = opts.spotCheck === undefined ? undefined : Number(opts.spotCheck);
        const longStretchWords = opts.longStretchWords === undefined ? undefined : Number(opts.longStretchWords);
        if (
            [spotCheck, longStretchWords].some(
                (value) => value !== undefined && (!Number.isInteger(value) || value <= 0)
            )
        ) {
            fail("Spot-check count and long-stretch word count must be positive integers");
            return;
        }
        // Through the Meetings service when one runs (it validates the sizes and tells an open window), one group a call.
        const client = await openMeetingsClient({ role: "cli" });
        try {
            if (spotCheck !== undefined) {
                const prepared = await client.call("meeting.listen.prepare", {
                    meeting: meeting.id,
                    group: "spot-check",
                    count: spotCheck,
                });
                sampled = prepared.questions;
            }

            if (longStretchWords !== undefined) {
                await client.call("meeting.listen.prepare", {
                    meeting: meeting.id,
                    group: "long-stretch",
                    words: longStretchWords,
                    ...(applyAbove === undefined ? {} : { below: applyAbove }),
                });
            }
        } catch (error) {
            fail(error);
            return;
        } finally {
            client.close();
        }

        meeting = store.read(meeting.id) ?? meeting;
    }
    const settings = await new MeetingsConfigStore().read();
    const threshold = applyAbove ?? settings.global.suggest.applyAbove;
    const eligible = openQuestions(meeting).filter((question) => withinListenThreshold(question, threshold));
    // A fresh spot-check sample is drawn without the threshold, so it keeps only the questions the threshold allows.
    const eligibleIds = new Set(eligible.map((question) => question.id));
    let selected: string[] | undefined =
        group === "spot-check" && sampled !== undefined
            ? sampled.filter((id) => eligibleIds.has(id))
            : group === "all"
              ? undefined
              : eligible.filter((question) => (question.group ?? "rules") === group).map((question) => question.id);
    if (opts.prepareOnly) {
        out.result(
            SafeJSON.stringify({
                meeting: meeting.id,
                questions: selected ?? eligible.map((question) => question.id),
            })
        );
        return;
    }
    const waiting = QUESTION_GROUPS.flatMap((name) => {
        const count = eligible.filter((question) => (question.group ?? "rules") === name).length;
        return count ? [`${count} ${GROUP_NOUNS[name]}`] : [];
    });
    ui.dim(`Open questions: ${waiting.join(", ") || "none"}`);
    if (opts.subscribeAnswers) {
        await subscribe(meeting, store, opts);
        return;
    }

    if (opts.confirmRelayed) {
        try {
            printRelayed(
                await runConfirmRelayed({
                    store,
                    meeting: meeting.id,
                    items: opts.confirmRelayed,
                    askAgain: opts.askAgain === true,
                }),
                { json: opts.json }
            );
        } catch (error) {
            fail(error);
        }

        return;
    }

    if (opts.answer !== undefined && !opts.clipOut) {
        if (!opts.item) {
            fail("--answer needs --item <Q12>: it answers one question.");
            return;
        }

        const learn =
            opts.learn === undefined
                ? undefined
                : await pickEnumFlag({
                      tool: TOOL,
                      given: opts.learn,
                      values: LEARN_MODES,
                      flag: "--learn",
                      subcommand: ["listen"],
                  });

        if (opts.learn !== undefined && !learn) {
            return;
        }

        const id = questionIdOf(meeting, opts.item);
        const target = meeting.items.find((item) => item.id === id);
        const termQuestion = target?.kind === "question" && target.about === "term";
        if (opts.spelling && !termQuestion) {
            fail("--spelling is only valid for a term question.");
            return;
        }
        if (opts.newPerson && (target?.kind !== "question" || target.about !== "speaker")) {
            fail("--new-person is only valid for a speaker question.");
            return;
        }
        const matched =
            target?.kind === "question" &&
            !opts.spelling &&
            !opts.newPerson &&
            opts.answer.trim().toLowerCase() !== NONE_OF_THESE
                ? typedChoice(meeting, target, opts.answer)
                : { answer: opts.answer };
        // A name that fits several people goes as it was typed: the reply asks which of them it is.
        const typed =
            matched.candidates && target?.kind === "question" && target.about === "speaker"
                ? { answer: opts.answer, candidates: matched.candidates }
                : matched;
        if (typed.comment && (opts.replaces || opts.learn || opts.splitAtWord?.length)) {
            fail("This answer does not select one choice. Give the exact choice or use --spelling for new wording.");
            return;
        }
        const note = [typed.comment, opts.comment].filter(Boolean).join("\n");

        if (typed.candidates?.length && !opts.json) {
            if (target?.kind === "question" && target.about !== "speaker") {
                ui.info(`Several choices match. Give one in full: ${typed.candidates.join(", ")}`);
            }
        } else if (typed.comment && !opts.json) {
            ui.info("No choice matches. The text is kept as a comment. Give new wording with --spelling <text>.");
        }

        // "--split-at-word 6": the sixth word starts the next voice, which is word index 5.
        const splitAtWords = (opts.splitAtWord ?? []).map((value) => Number(value) - 1);

        if (splitAtWords.some((index) => !Number.isInteger(index) || index < 1)) {
            fail("--split-at-word takes the number of the word that starts the next voice: 2 or more.");
            return;
        }

        const client = await openMeetingsClient({ role: "cli" });
        try {
            const saved = await client.call("decision.apply", {
                meeting: meeting.id,
                action: {
                    kind: "answer",
                    question: opts.item,
                    answer: typed.answer,
                    ...(opts.newPerson ? { newPerson: true as const } : {}),
                    ...(splitAtWords.length > 0 ? { splitAtWords } : {}),
                    ...(note ? { comment: note } : {}),
                    ...(opts.except ? { except: opts.except } : {}),
                    ...(opts.replaces ? { replaces: opts.replaces } : {}),
                    ...(learn ? { learn } : {}),
                },
                ...(opts.reason ? { reason: opts.reason } : {}),
            });
            const asks = saved.check && !opts.json && isInteractive() && callerActor().kind !== "agent";
            const meant = asks ? await askCheck(saved.check!) : undefined;
            const replaced = meant && (await client.call("decision.apply", { meeting: meeting.id, action: meant }));
            const result = replaced?.entry ? replaced : saved;
            const check = asks ? undefined : result.check;
            // An agent relays what the user said: a window asks the user whether the answer is theirs (D443).
            const savedQuestion = result.entry?.changes.find((change) => change.id === result.entry?.question)?.after;
            const commentOnly = savedQuestion?.kind === "question" && savedQuestion.status === "suggested";
            const detail = {
                ...(check
                    ? {
                          check: {
                              ...check,
                              choices: checkCommands(meeting.id, opts.item, check, termQuestion),
                          },
                      }
                    : {}),
                ...(commentOnly ? { outcome: "comment" } : {}),
                ...(typed.candidates ? { candidates: typed.candidates } : {}),
            };
            const relay =
                result.entry && !commentOnly && !check && callerActor().kind === "agent"
                    ? await tryConfirmRelayed({ store, meeting: meeting.id, items: [opts.item] })
                    : undefined;
            const confirmation = relay?.relayed;
            // A saved answer and its optional later adoption are separate operations.
            // A failure or refusal still stops. An explicit confirmation command keeps its own gate.
            const relayed =
                confirmation?.instructions?.severity === "info"
                    ? { ...confirmation, instructions: { ...confirmation.instructions, stop: false } }
                    : confirmation;
            const lead = result.entry
                ? `The answer is saved as the agent's answer (undo: ${TOOL} reopen ${meeting.id} --token ${result.entry.token}).`
                : undefined;

            if (!result.entry) {
                fail(result.skipped[0]?.reason ?? "Nothing was answered.");
            } else if (opts.json) {
                if (relayed) {
                    const { instructions, ...rest } = relayed;
                    out.result(
                        SafeJSON.stringify(
                            {
                                ...result.entry,
                                ...detail,
                                relayed: rest,
                                ...(instructions
                                    ? agentInstructionsResult({
                                          ...instructions,
                                          text: `${lead}\n${instructions.text}`,
                                      })
                                    : {}),
                            },
                            null,
                            2
                        )
                    );
                    process.exitCode = instructions?.stop ? 1 : 0;
                } else {
                    out.result(
                        SafeJSON.stringify(
                            {
                                ...result.entry,
                                ...detail,
                                ...(relay?.failure ? { relayedFailure: relay.failure } : {}),
                            },
                            null,
                            2
                        )
                    );
                    process.exitCode = relay?.failure ? 1 : 0;
                }
            } else {
                const entry = result.entry;
                const answered = (
                    entry.changes.find((change) => change.id === entry.question) ??
                    entry.changes.find((change) => change.after?.kind === "question")
                )?.after;
                const now = store.read(meeting.id) ?? meeting;
                // A comment that leaves the question open fixed no place, so it reports none.
                const confirmed =
                    answered?.kind === "question" && answered.status === "confirmed" ? answered : undefined;
                ui.ok(
                    `${opts.item} → ${confirmed ? `${confirmed.answer}${wordOutcome(now, confirmed, entry)}` : "comment saved; still open"}\n`
                );
                ui.dim(`  undo: ${TOOL} reopen ${meeting.id} --token ${result.entry.token}`);

                if (check) {
                    ui.info(check.message);
                    for (const { label, command } of checkCommands(meeting.id, opts.item, check, termQuestion)) {
                        ui.raw(command ? `  ${label}: ${command}` : `  ${label}: nothing to do`);
                    }
                }

                if (relayed) {
                    printRelayed(relayed, { lead });
                }

                if (relay?.failure) {
                    printRelayFailure(relay.failure);
                }
            }
            for (const warning of result.warnings ?? []) {
                ui.warn(warning);
            }
        } catch (error) {
            fail(error);
        } finally {
            client.close();
        }
        return;
    }

    if (opts.except || opts.replaces) {
        fail("--except and --replaces need --answer and --item.");
        return;
    }

    let pendingFindings: Finding[] | undefined;
    try {
        if (opts.questions) {
            if (opts.item || opts.answer !== undefined) {
                throw new Error("--questions cannot be combined with --item or --answer");
            }
            if (/^(?:Q\d+|i\d+)(?:,(?:Q\d+|i\d+))*$/i.test(opts.questions)) {
                selected = selectedQuestionIds(meeting, opts.questions.split(","));
            } else {
                if (opts.clipOut || !isInteractive()) {
                    throw new Error(
                        "Ad-hoc questions are stored when an interactive round starts; --clip-out and noninteractive use require stored question IDs"
                    );
                }
                let text: string;
                if (opts.questions === "-") {
                    const input = createInterface({ input: process.stdin, output: process.stderr });
                    try {
                        text = await input.question("Questions JSON array: ");
                    } finally {
                        input.close();
                    }
                } else {
                    text = await Bun.file(opts.questions).text();
                }
                pendingFindings = listenQuestionFindings(SafeJSON.parse(text));
                const prepared = prepareFindings({ findings: pendingFindings, items: meeting.items });
                meeting = { ...meeting, items: [...meeting.items, ...prepared.added] };
                selected = roundQuestionIds(meeting, pendingFindings);
            }
        }
    } catch (error) {
        fail(error);
        return;
    }

    const itemId = opts.item ? questionIdOf(meeting, opts.item) : undefined;
    const chosen = selected ? new Set(selected) : undefined;
    const inRound = openQuestions(meeting).filter(
        (item) =>
            (!itemId || item.id === itemId) &&
            (chosen ? chosen.has(item.id) : itemId !== undefined || withinListenThreshold(item, threshold))
    );
    const first = inRound[0];

    if (!first) {
        // A named question that is not open was not answered, so that exits 1; an empty round is no failure.
        opts.item
            ? fail(
                  (itemId && namedSinceAskedReason(meeting, itemId)) ??
                      `${opts.item} is not an open question in ${meeting.id} (${TOOL} items ${meeting.id} --kind question)`
              )
            : ui.info(`No open questions in ${meeting.id}. Suggest some: ${TOOL} suggest ${meeting.id}`);
        return;
    }

    if (opts.clipOut) {
        if (opts.answer !== undefined) {
            fail("--clip-out only writes the clips; leave out --answer, or answer in another call.");
            return;
        }

        try {
            await clipsOut({ store, meeting, questions: inRound, dir: opts.clipOut, json: opts.json });
        } catch (err) {
            fail(err);
        }

        return;
    }

    try {
        const opened = OpenedMeeting.of(store, meeting);
        const chosen = await ADAPTERS[opts.answer === undefined ? "terminal" : "answer"]({
            store,
            meeting,
            opened,
            opts,
            settings,
        });

        if (!chosen) {
            return;
        }

        if (pendingFindings) {
            const adding = await openMeetingsClient({ role: "listen" });
            try {
                await adding.call("decision.apply", {
                    meeting: meeting.id,
                    action: { kind: "add", findings: pendingFindings },
                });
                meeting = store.read(meeting.id) ?? meeting;
                selected = roundQuestionIds(meeting, pendingFindings);
            } finally {
                adding.close();
            }
        }

        // The round decides through the Meetings service when one runs (the window hears each answer as it lands),
        // else in this process: the person in this terminal as `listen`, an `--answer` as whoever runs it.
        const client = await openMeetingsClient({ role: opts.answer === undefined ? "listen" : "cli" });
        const session = meetingRound({
            store,
            meeting,
            opened,
            settings,
            adapter: chosen.adapter,
            ...(itemId ? { only: itemId } : {}),
            budget: opts.spotCheck ? Number(opts.spotCheck) : chosen.budget,
            ...(selected ? { selected } : {}),
            applyAbove: threshold,
            ...(chosen.joinRunningRound ? { joinRunningRound: true } : {}),
            actor: chosen.actor,
            askKnown: opts.askKnown,
            ...(opts.reason ? { reason: opts.reason } : {}),
            decisions: {
                apply: (request) => client.call("decision.apply", request),
                revert: (request) => client.call("decision.revert", request),
            },
        });

        try {
            await runRound(session);

            // One `--answer` of several is no round: the wait after it joins them into one run.
            if (opts.answer === undefined) {
                await endAnswerWait(meeting.id);
            }

            if (opts.spotCheck) {
                const result = session.spotCheckResult();
                await store.update(meeting.id, { command: "listen", change: "spot-check result" }, (record) => {
                    record.review ??= {};
                    record.review.listen ??= {};
                    record.review.listen.spotChecks ??= [];
                    record.review.listen.spotChecks.push({
                        at: new Date().toISOString(),
                        ...result,
                    });
                });
                const share = ({ changed, answered }: typeof result.known) =>
                    `${changed}/${answered} changed (${answered ? `${Math.round((100 * changed) / answered)} %` : "no answers"})`;
                ui.info(`Spot check: known ${share(result.known)} · asked ${share(result.asked)}`);
            }
        } finally {
            client.close();
        }

        // `--answer --json`: the decision journal entry of the answer, for the agent that relayed it.
        if (opts.json && opts.answer !== undefined) {
            const entry = session.applied().at(-1);

            if (!entry) {
                const why = session.skippedLast()[0]?.reason ?? `${opts.item} is not open any more`;
                fail(
                    `${why}; nothing was answered (who decided it: ${TOOL} journal ${meeting.id} --item ${opts.item})`
                );
                return;
            }

            out.result(SafeJSON.stringify(entry, null, 2));
        }
    } catch (err) {
        fail(err);
    }
}

const LEARN_MODES = ["add", "none"] as const;

/**
 * What an answer to a word did, after its answer: the places it fixed and what the dictionary got, or the dictionary
 * question it left for a person.
 */
function wordOutcome(meeting: MeetingRecord, answered: QuestionItem, entry: JournalEntry): string {
    if (answered.group !== "words" || answered.about === "dictionary") {
        return answered.about === "dictionary" && entry.dictionary?.some((change) => change.after)
            ? ` · added to the ${meeting.project} dictionary`
            : "";
    }

    const added = entry.dictionary?.find((change) => change.after)?.after;
    const asked = entry.changes.find(
        (change) =>
            change.before === undefined && change.after?.kind === "question" && change.after.about === "dictionary"
    )?.after;
    const kept = answered.answer?.toLowerCase() === answered.heard?.toLowerCase();
    return (
        ` · ${heardTimes(answered)} places ${kept ? "kept as heard" : "fixed"}` +
        (added
            ? ` · added to the ${meeting.project} dictionary`
            : asked
              ? ` · the ${meeting.project} dictionary question waits: ${questionLabel(meeting, asked.id)} (${DICTIONARY_CHOICES.join(" | ")})`
              : "")
    );
}

export function registerListenCommand(program: Command): void {
    program
        .command("listen")
        .argument("[meeting]", "meeting id, a unique prefix, last, or wisprflow:<id>; left out with --queue")
        .description(
            "Answer the open questions by ear, one at a time: each range is cut, played, and its answer decides its items"
        )
        .option(
            "--queue",
            "the open speaker questions of every meeting, the one whose answer reaches the most lines first (`queue` prints them)"
        )
        .option("--project <name>", "with --queue: only questions whose answer reaches a meeting of this project")
        .option("--limit <n>", "with --queue: ask at most this many (default: playback.listen.roundCap)")
        .option("--item <Q12|id>", "only this question: its number as listen shows it (Q12), or its item id")
        .option(
            "--questions <file|Q12,Q13|->",
            "store ad-hoc question findings from JSON at round start, or select stored questions"
        )
        .option("--apply-above <percent>", "confidence threshold for quality questions")
        .option("--spot-check <n>", "ask a random sample of 50 to 69 percent lines and report the share changed")
        .option("--ask-known", "ask again even when your earlier speaker decisions cover every line")
        .option(
            "--enrol-voices",
            "enrol remote seats from isolated call audio with an already installed model; score and store line evidence"
        )
        .option(
            "--prepare-only",
            "prepare selected quality questions without playing audio or starting a listening round"
        )
        .option("--long-stretch-words <n>", "ask every guess stretch of this many words or more")
        .option(
            "--group <group>",
            `${QUESTION_GROUPS.join(", ")} or all (words: repeated unknown words, most heard first)`
        )
        .option("--answer <text>", `answer --item without listening ("${NONE_OF_THESE}" rejects what it decides)`)
        .option(
            "--learn [mode]",
            `with --answer on a word: add puts the answer into the project dictionary now (a person's choice), none keeps it out; absent, a dictionary question waits (${LEARN_MODES.join(" | ")})`
        )
        .option(
            "--split-at-word <n>",
            'with --answer "<A>, then <B>": the word of the line (the first is 1) where the next voice starts; repeat it for a third voice',
            (value: string, all: string[] = []) => [...all, value]
        )
        .option("--spelling", "with --answer on a term, use a new literal spelling instead of matching the choices")
        .option(
            "--new-person",
            "with --answer on a speaker question: a one-word name (Petr) is a new person. Without it the answer stays a comment, and listen asks who it is"
        )
        .option("--comment <text>", "with --answer: a note kept on the question")
        .option("--except <items...>", "with --answer: leave these item ids or question numbers out")
        .option("--replaces <token>", "with --answer: replace this earlier answer in one decision")
        .option(
            "--confirm-relayed <items...>",
            "ask the user in one window whether answers an agent relayed are theirs (an item of another meeting as <meeting>:<item>); the window saves each ticked answer on confirmation. Run again to check the receipt or recover an interrupted save"
        )
        .option(
            "--ask-again",
            "with --confirm-relayed: the user asked to see the window again after answering Not now, so a new one is posted"
        )
        .option("--reason <text>", "why: kept in the decision journal with each answer")
        .option(
            "--subscribe-answers",
            "for an agent: print each answer as one JSON line while the person answers; exit when the round ends"
        )
        .option(
            "--with-comments",
            'with --subscribe-answers: also print each comment the person sends from the window, one JSON line with type "comment" (every line then has a type)'
        )
        .option("--from-start", "with --subscribe-answers: print every earlier round first")
        .option(
            "--follow",
            "with --subscribe-answers: stay up across rounds (the window answers one question per round) until a round ends with no open question, or --timeout"
        )
        .option(
            "--timeout <minutes>",
            `with --subscribe-answers: give up after this long (default ${DEFAULT_SUBSCRIBE_MINUTES})`
        )
        .option(
            "--clip-out <dir>",
            "cut each open question's clip (only --item's with it) into <dir>/<Q12>.wav as listen plays it; plays nothing and changes nothing"
        )
        .option(
            "--json",
            "with --clip-out: print [{ question, id, clip, fromSec, toSec, padSec, padAfterSec?, toneAtSec?, gapNote? }]; with --answer: print the decision journal entry"
        )
        .action(listen);
}
