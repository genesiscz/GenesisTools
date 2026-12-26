import { readFileSync } from "node:fs";
import { appliedLine, itemWhat } from "@app/meetings/lib/item-text";
import { agentInstructionsResult } from "@genesiscz/utils/ai/agent-instructions";
import { isInteractive } from "@genesiscz/utils/cli";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { plainIssues } from "@genesiscz/utils/cli/flag-issues";
import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { createQuietSpinner } from "@genesiscz/utils/cli/quiet-spinner";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { ui } from "@genesiscz/utils/cli/ui";
import { parseSince } from "@genesiscz/utils/date";
import { parseDuration, tsvLine } from "@genesiscz/utils/format";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger, out } from "@genesiscz/utils/logger";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { isMeetingPlatformId } from "@genesiscz/utils/meetings/platform";
import {
    ITEM_STATUSES,
    type MeetingItem,
    type MeetingRecord,
    MeetingStore,
    QUESTION_TOPICS,
} from "@genesiscz/utils/meetings/record";
import type { SourceMeeting } from "@genesiscz/utils/meetings/sources";
import * as p from "@genesiscz/utils/prompts/p";
import { createBoxTable, truncateDisplay } from "@genesiscz/utils/table";
import type { CorrectionOutcome } from "@genesiscz/utils/transcribe/apply";
import {
    entriesToSrt,
    entriesToVtt,
    groupTurns,
    localTime,
    TRANSCRIPT_FORMATS,
    transcriptTextLines,
    turnsWithGaps,
} from "@genesiscz/utils/transcribe/render";
import { DEFAULT_SPAN_GAP_SEC } from "@genesiscz/utils/transcribe/speakers";
import type { Command } from "commander";
import pc from "picocolors";
import { z } from "zod";
import { planFindings } from "../lib/add-findings";
import { decideResult, decisionOf, filteredNothing, reopenResult } from "../lib/decide";
import { type DecisionAction, decisionActionSchema } from "../lib/decision-actions";
import { callerActor, planAgentReverts } from "../lib/decision-journal";
import { describeMode } from "../lib/engine/modes/resolve";
import { withJob } from "../lib/engine-jobs/gate";
import { FINDING_KINDS, findingProblems, findingSchema, findingsFileSchema } from "../lib/findings";
import { joinGaps } from "../lib/join-clock";
import { setMeetingFields } from "../lib/meeting-fields";
import { attendanceDetail, attendanceIdRefusal, attendanceWarning, OpenedMeeting } from "../lib/opened-meeting";
import type { ItemsOutput } from "../lib/output-types";
import { MEETING_PLATFORMS } from "../lib/platforms";
import { missingProjectWarning, projectRequired, resolveProject } from "../lib/project";
import { questionLabel, questionWarnings } from "../lib/questions";
import { type ReviewRow, type RowPart, reviewRow } from "../lib/review-rows";
import { withMeetingsClient } from "../lib/service/client";
import {
    errorText,
    fail,
    formatFlag,
    hintIfSeatsUnset,
    listingFormat,
    TOOL,
    unknownMeetingText,
    warnOriginal,
} from "../lib/shared";
import { linkedSource, localMeetingTranscript, meetingTranscript } from "../lib/sources";
import { printSpeakerStats } from "../lib/speakers-view";
import { isSuggestRule, SUGGEST_RULES } from "../lib/suggest";
import { runSuggest } from "../lib/suggest-run";
import { correctTranscript, outcomeText } from "../lib/transcript-corrections";
import { markUnconfirmed, UNCONFIRMED_LEGEND } from "../lib/transcript-document";
import { voiceReadiness } from "../lib/voice-readiness";
import { correctedTranscriptRead, speakerStatsRead, windowJson } from "../lib/window-reads";
import { DEFAULT_WORD_CHECK, WORD_CHECKS } from "../lib/word-check";
import { registerFromDecisions } from "./items-from-decisions";
import { registerRecheck } from "./items-recheck";

const { log } = logger.scoped("meetings-items");

const MEETING_REF = "meeting id, a unique prefix, last, or wisprflow:<id>";

function requireMeeting(store: MeetingStore, ref: string): MeetingRecord | undefined {
    try {
        const record = store.resolve(ref);

        if (!record) {
            fail(unknownMeetingText(store, ref));
        }

        return record;
    } catch (err) {
        fail(err);
        return undefined;
    }
}

async function loadTranscript(store: MeetingStore, record: MeetingRecord): Promise<SourceMeeting> {
    return OpenedMeeting.of(store, record).meeting();
}

const STATUS_COLOR: Record<MeetingItem["status"], (text: string) => string> = {
    suggested: pc.yellow,
    confirmed: pc.green,
    rejected: pc.dim,
};

function percent(confidence: number | undefined): string {
    return confidence === undefined ? "—" : `${Math.round(confidence * 100)} %`;
}

function printItems(record: MeetingRecord, items: MeetingItem[]): void {
    const table = createBoxTable(["ID", "Q", "KIND", "STATUS", "CONF", "WHAT", "RULES"]);

    for (const item of items) {
        // The row's label and text, so `items` names a question and reads it as the window and `rows` do.
        const row = reviewRow(record, item);
        table.push([
            pc.white(item.id),
            item.kind === "question" ? pc.cyan(row.label) : "",
            item.kind,
            STATUS_COLOR[item.status](item.status),
            percent(item.confidence),
            truncateDisplay(item.kind === "term" ? itemWhat(item, { width: 90 }) : row.what, 90),
            item.rules.join(", "),
        ]);
    }

    out.println(table.toString());
}

const ITEM_FORMATS = ["table", "json", "tsv"] as const;

/** The items as tab-separated rows for an agent: one row per item, the full text, no padding and no colour. */
function itemsTsv(record: MeetingRecord, items: MeetingItem[]): string {
    const rows = items.map((item) => {
        const row = reviewRow(record, item);
        return tsvLine([
            item.id,
            item.kind === "question" ? row.label : "",
            item.kind,
            item.status,
            item.confidence === undefined ? "" : Math.round(item.confidence * 100),
            item.kind === "term" ? itemWhat(item) : row.what,
            item.rules.join(","),
        ]);
    });
    return [tsvLine(["id", "q", "kind", "status", "conf", "what", "rules"]), ...rows].join("\n");
}

/** A row part in one line for the terminal; `when` and `asks` are the row's head line instead. */
function partText(part: RowPart): string | undefined {
    switch (part.kind) {
        case "who":
            return `who      ${part.text}`;
        case "said":
            return `said     ${part.text}`;
        case "settles":
            return `settles  ${part.items.join(" ")}`;
        case "reason":
            return `why      ${part.pieces.map((piece) => piece.text).join("")}`;
        case "when":
        case "asks":
            return undefined;
    }
}

function printRow(row: ReviewRow): void {
    const when = row.parts.find((part) => part.kind === "when");
    const asks = row.parts.find((part) => part.kind === "asks");
    const time = when?.kind === "when" ? `${when.from.text}${when.to ? `–${when.to.text}` : ""}` : "";
    const head = asks?.kind === "asks" ? asks.pieces.map((piece) => piece.text).join("") : row.what;
    const state = row.guess
        ? `guess ${percent(row.confidence)}`
        : row.decision
          ? `${row.status} by ${row.decision.by}`
          : row.status;
    out.println(`${pc.cyan(row.label.padEnd(5))} ${STATUS_COLOR[row.status](state)}  ${pc.dim(time)}  ${head}`);

    for (const part of row.parts) {
        const text = partText(part);

        if (text) {
            out.println(pc.dim(`      ${truncateDisplay(text, 110)}`));
        }
    }

    const choices = row.choices.map((choice) =>
        choice.confidence === undefined ? choice.label : `${choice.label} ${percent(choice.confidence)}`
    );
    out.println(`      ${pc.dim("choices")}  ${choices.join(pc.dim(" · "))}`);
}

async function rows(ref: string, opts: { all?: boolean; json?: boolean; applyAbove?: string }): Promise<void> {
    const record = requireMeeting(new MeetingStore(), ref);

    if (!record) {
        return;
    }

    let answer: Awaited<ReturnType<typeof readRows>>;

    try {
        answer = await readRows({
            meeting: record.id,
            all: opts.all === true,
            applyAbove: opts.applyAbove === undefined ? undefined : Number(opts.applyAbove) / 100,
        });
    } catch (err) {
        fail(err);
        return;
    }

    if (opts.json) {
        out.result(windowJson(withJob(answer)));
        return;
    }

    if (answer.rows.length === 0) {
        ui.info(`No items. Suggest some: ${TOOL} suggest ${record.id}`);
    }

    for (const row of answer.rows) {
        printRow(row);
    }

    if (answer.hidden.lowPriority > 0) {
        const n = answer.hidden.lowPriority;
        out.println(
            pc.dim(
                `${n} more question${n === 1 ? "" : "s"} below the priority line (playback.listen.minPriority ${answer.hidden.minPriority}); --all shows them.`
            )
        );
    }
}

function readRows(options: { meeting: string; all: boolean; applyAbove?: number }) {
    return withMeetingsClient((client) =>
        client.call("meeting.rows", {
            meeting: options.meeting,
            ...(options.all ? { lowPriority: "show" as const } : {}),
            ...(options.applyAbove === undefined ? {} : { applyAbove: options.applyAbove }),
        })
    );
}

/**
 * The project comes before suggestions (the owner's answer to M4): in a terminal the picker sets it, through the same
 * code as `tools meetings set`; without one, or with "No project for now", the refusal names the command that sets it.
 */
async function withProject(store: MeetingStore, record: MeetingRecord): Promise<MeetingRecord | undefined> {
    const config = new MeetingsConfigStore();
    const refusal = projectRequired(record, await config.read());

    if (!refusal) {
        return record;
    }

    const picked = isInteractive() ? await resolveProject({ config }) : { how: "none" as const };

    if (!picked.project) {
        fail(refusal);
        return undefined;
    }

    const { record: updated } = await setMeetingFields({ store, config, record, change: { project: picked.project } });
    ui.ok(`Project ${picked.project} set on ${record.id}.`);
    return updated;
}

async function suggest(
    ref: string,
    opts: { rules?: string; attendance?: string; attendanceId?: string; wordCheck?: string; json?: boolean }
): Promise<void> {
    const store = new MeetingStore();
    const found = requireMeeting(store, ref);

    if (!found) {
        return;
    }

    const asked = (opts.rules ?? SUGGEST_RULES.join(",")).split(",").map((rule) => rule.trim());
    const rules = asked.filter(isSuggestRule);
    const unknown = asked.filter((rule) => !isSuggestRule(rule));

    if (unknown.length > 0) {
        fail(`Unknown rule set ${unknown.join(", ")}. Known: ${SUGGEST_RULES.join(", ")}`);
        return;
    }

    // Without --word-check each language uses its own provider (`languages.<code>.wordCheck`).
    const wordCheckChoice =
        opts.wordCheck === undefined
            ? undefined
            : await pickEnumFlag({
                  tool: TOOL,
                  given: opts.wordCheck,
                  values: WORD_CHECKS,
                  flag: "--word-check",
                  subcommand: ["suggest"],
              });

    if (opts.wordCheck !== undefined && !wordCheckChoice) {
        return;
    }

    const attendanceRefusal = attendanceIdRefusal(opts.attendance, opts.attendanceId);

    if (attendanceRefusal) {
        fail(attendanceRefusal);
        return;
    }

    const actor = callerActor();
    warnOriginal(found, actor);
    // Every option is valid before the project picker may write the record.
    const record = await withProject(store, found);

    if (!record) {
        return;
    }

    const quiet = isQuietOutput(opts.json ? "json" : undefined) || !process.stderr.isTTY;
    const spinner = quiet ? createQuietSpinner() : p.spinner();
    let voiceLabel: string | undefined;
    hintIfSeatsUnset(record);
    try {
        const { fresh, retired, warnings, deviceOffers, mode } = await runSuggest({
            store,
            record,
            rules,
            attendance: opts.attendance,
            attendanceId: opts.attendanceId,
            wordCheck: wordCheckChoice ?? undefined,
            actor,
            onProgress: quiet
                ? undefined
                : (done, total) => {
                      const label = `Voices: ${done} of ${total} lines`;
                      if (voiceLabel === undefined) {
                          spinner.start(label);
                      } else {
                          spinner.message(label);
                      }
                      voiceLabel = label;
                      if (done === total) {
                          spinner.stop(label);
                          voiceLabel = undefined;
                      }
                  },
        });

        const saved = store.read(record.id) ?? record;
        ui.info(`Mode: ${describeMode(mode)}.`);
        const attendance = attendanceWarning(saved);
        for (const warning of warnings) {
            ui.warn(warning);

            if (warning === attendance) {
                // The terminal also prints the full failure: the error and the commands that fix it.
                ui.dim(`  ${attendanceDetail(saved)}`);
            }
        }
        voiceReadiness(saved, { seatsHint: false }).hints.forEach(ui.info);
        for (const offer of deviceOffers ?? []) {
            ui.info(`${offer.question} (${offer.meetings.join(", ")})`);
        }

        if (opts.json) {
            out.result(SafeJSON.stringify(fresh, null, 2));
            return;
        }

        if (retired.length > 0) {
            ui.info(
                `Retired ${retired.length} suggestions the dictionary or the slang rule settles now: ${retired.join(" ")}`
            );
        }

        if (fresh.length === 0) {
            if (!deviceOffers?.length) {
                ui.info("Nothing new to suggest.");
            }
            return;
        }

        printItems(store.read(record.id) ?? record, fresh);
        ui.dim(`Confirm or reject: ${TOOL} confirm ${record.id} <ids> · ${TOOL} reject ${record.id} <ids>`);
    } catch (err) {
        if (voiceLabel !== undefined) {
            spinner.stop(voiceLabel);
        }
        fail(err);
    }
}

async function items(
    ref: string,
    opts: { status?: string | boolean; kind?: string | boolean; json?: boolean; format?: string | boolean }
): Promise<void> {
    const format = await listingFormat({ opts, values: ITEM_FORMATS, piped: "tsv", subcommand: ["items"] });

    if (!format) {
        return;
    }

    const record = requireMeeting(new MeetingStore(), ref);

    if (!record) {
        return;
    }

    const status =
        opts.status === undefined
            ? undefined
            : await pickEnumFlag({
                  tool: TOOL,
                  given: opts.status,
                  values: ITEM_STATUSES,
                  flag: "--status",
                  subcommand: ["items"],
              });

    if (opts.status !== undefined && !status) {
        return;
    }

    const kind =
        opts.kind === undefined
            ? undefined
            : await pickEnumFlag({
                  tool: TOOL,
                  given: opts.kind,
                  values: FINDING_KINDS,
                  flag: "--kind",
                  subcommand: ["items"],
              });

    if (opts.kind !== undefined && !kind) {
        return;
    }

    const listed = record.items.filter((item) => (!status || item.status === status) && (!kind || item.kind === kind));

    if (format === "json") {
        const json: ItemsOutput = listed;
        out.result(SafeJSON.stringify(json, null, 2));
        return;
    }

    if (format === "tsv") {
        out.result(itemsTsv(record, listed));
        return;
    }

    if (listed.length === 0) {
        ui.info(`No items. Suggest some: ${TOOL} suggest ${record.id}`);
        return;
    }

    printItems(record, listed);
}

interface AddOptions {
    kind?: string;
    plan?: boolean;
    allowDuplicates?: boolean;
    force?: boolean;
    listen?: boolean;
    fromFile?: string;
    from?: string;
    to?: string;
    at?: string;
    label?: string;
    speaker?: string;
    heard?: string;
    heardStem?: string;
    proposedStem?: string;
    proposed?: string;
    scope?: string;
    joined?: string;
    about?: string;
    question?: string;
    choices?: string;
    decides?: string;
    confidence?: string;
    priority?: string;
    reason?: string;
}

function commaList(value: string | undefined): string[] | undefined {
    return value === undefined
        ? undefined
        : value
              .split(",")
              .map((part) => part.trim())
              .filter(Boolean);
}

/** The finding the flags describe, in the shape a `--from-file` entry has, before validation. */
function findingFromFlags(opts: AddOptions): Record<string, unknown> {
    const kind = opts.listen ? "question" : (opts.kind ?? "question");
    const fields: Record<string, unknown> = {
        kind,
        from: opts.from,
        to: opts.to,
        at: opts.at,
        label: opts.label,
        speaker: opts.speaker,
        heard: opts.heard,
        heardStem: opts.heardStem,
        proposedStem: opts.proposedStem,
        proposed: opts.proposed,
        scope: opts.scope,
        joined: opts.joined,
        about: opts.about,
        question: opts.question,
        choices: commaList(opts.choices),
        decides: commaList(opts.decides),
        confidence: opts.confidence === undefined ? undefined : Number(opts.confidence),
        priority: opts.priority === undefined ? undefined : Number(opts.priority),
        reason: opts.reason,
        ...(kind === "label" ? { meaningless: true } : {}),
    };
    return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

/**
 * `items add`: an agent's finding (a speaker range or a term, with a confidence and a reason) or a question to answer
 * by ear. `--from-file` adds a whole batch in one write; a batch with one bad entry adds nothing.
 */
async function addItems(ref: string, own: AddOptions, command: Command): Promise<void> {
    // The parent `items` has a `--kind` filter of its own, and Commander gives a shared flag to the parent.
    const parentKind = command.parent?.opts<{ kind?: string | boolean }>().kind;
    const given = own.kind ?? parentKind;
    const kind =
        given === undefined
            ? undefined
            : await pickEnumFlag({
                  tool: TOOL,
                  given: given,
                  values: FINDING_KINDS,
                  flag: "--kind",
                  subcommand: ["items", "add"],
              });

    if (given !== undefined && !kind) {
        return;
    }

    const opts: AddOptions = { ...own, kind: kind ?? undefined };
    const store = new MeetingStore();
    const record = requireMeeting(store, ref);

    if (!record) {
        return;
    }

    const projectWarning = missingProjectWarning(record, await new MeetingsConfigStore().read());
    if (projectWarning) {
        ui.warn(projectWarning);
    }
    let raw: unknown;

    try {
        raw = opts.fromFile
            ? SafeJSON.parse(readFileSync(opts.fromFile, "utf8"), { strict: true })
            : [findingFromFlags(opts)];
    } catch (err) {
        fail(new Error(`--from-file ${opts.fromFile}: ${errorText(err)}`, { cause: err }));
        return;
    }

    const parsed = findingsFileSchema.safeParse(raw);

    if (!parsed.success) {
        // The union's own message says only "Invalid input"; the entries' schema names the field.
        const entries = Array.isArray(raw) ? raw : [raw];
        const issue = z.array(findingSchema).safeParse(entries).error?.issues[0] ?? parsed.error.issues[0];
        const where = issue?.path.length ? ` at ${issue.path.join(".")}` : "";
        fail(`Not a finding${where}: ${issue?.message ?? "invalid"}. Kinds: ${FINDING_KINDS.join(", ")}.`);
        return;
    }

    const problems = findingProblems(parsed.data, record.items);

    if (problems.length > 0) {
        fail(`Nothing added: ${problems.join("; ")}`);
        return;
    }

    if (opts.plan) {
        try {
            const transcript = await localMeetingTranscript(record, store);
            out.result(
                planFindings({
                    findings: parsed.data,
                    record,
                    transcript,
                    config: await new MeetingsConfigStore().read(),
                })
            );
        } catch (err) {
            fail(err);
        }
        return;
    }

    warnOriginal(record, callerActor());
    // The transcript anchors each join and line-bound term to one line; with no source at hand, items are added as given.
    const meeting = await loadTranscript(store, record).catch((err: unknown) => {
        log.debug({ err, meeting: record.id }, "no transcript to check the anchors against");
        return undefined;
    });

    try {
        // Through the decision journal, so the history says who suggested them (an agent, a person) and an Undo removes them.
        const decided = await withMeetingsClient((client) =>
            client.call("decision.apply", {
                meeting: record.id,
                action: {
                    kind: "add",
                    findings: parsed.data,
                    ...(opts.allowDuplicates ? { allowDuplicates: true } : {}),
                    ...(opts.force ? { force: true } : {}),
                },
            })
        );
        const added = (decided.entry?.changes ?? []).flatMap((change) => (change.after ? [change.after] : []));
        const updated = store.read(record.id) ?? record;

        for (const warning of decided.warnings ?? []) {
            ui.warn(warning);
        }

        if (meeting) {
            const ids = added.map((item) => item.id);
            const config = await new MeetingsConfigStore().read();
            const result = correctTranscript({
                record: updated,
                transcript: meeting.transcript,
                config,
                format: "txt",
                dictionary: false,
                include: ids,
            });
            reportOutcomes(result.outcomes.filter((outcome) => ids.includes(outcome.item)));
        }

        for (const warning of questionWarnings(updated, added)) {
            ui.warn(warning);
        }

        if (added.length === 0) {
            ui.info(`No new items in ${record.id}.`);
            return;
        }

        if (added.length === 1 && added[0]!.kind === "question") {
            const label = questionLabel(updated, added[0]!.id);
            ui.ok(
                `${label} (${added[0]!.id}) added to ${record.id}. Answer it: ${TOOL} listen ${record.id} --item ${label}`
            );
            return;
        }

        ui.ok(
            added.length === 1
                ? `${added[0]!.id} added to ${record.id}.`
                : `${added.length} items added to ${record.id} (${added[0]?.id} to ${added.at(-1)?.id}).`
        );
    } catch (err) {
        fail(err);
    }
}

import { attributeByChannel } from "../lib/channel-operation";
import { type RejectFilter, rejectFilterIds } from "../lib/reject-filter";

async function decide(
    status: "confirmed" | "rejected",
    ref: string,
    ids: string[],
    opts: {
        speaker?: string;
        proposed?: string;
        minConfidence?: string;
        reason?: string;
        json?: boolean;
        kind?: string | boolean;
        where?: string;
        relayed?: boolean;
    }
): Promise<void> {
    const kind =
        opts.kind === undefined
            ? undefined
            : await pickEnumFlag({
                  tool: TOOL,
                  given: opts.kind,
                  values: FINDING_KINDS,
                  flag: "--kind",
                  subcommand: ["reject"],
              });

    if (opts.kind !== undefined && !kind) {
        return;
    }

    const store = new MeetingStore();
    const record = requireMeeting(store, ref);

    if (!record) {
        return;
    }

    // The filter goes with the reject, so the journal checks it again under its lock: an item confirmed or changed
    // between this pick and the save keeps its newer state.
    const filter: RejectFilter | undefined =
        status === "rejected" && (kind || opts.where) ? { kind: kind ?? undefined, where: opts.where } : undefined;

    if (filter) {
        if (ids.length > 0 || opts.minConfidence !== undefined) {
            fail("Use filter flags alone, without ids or --min-confidence");
            return;
        }
        ids = rejectFilterIds(record.items, filter);
    }
    const minConfidence = opts.minConfidence === undefined ? undefined : Number(opts.minConfidence);

    if (minConfidence !== undefined && Number.isNaN(minConfidence)) {
        fail(`--min-confidence ${opts.minConfidence} is not a number between 0 and 1 (0.8 = 80 %)`);
        return;
    }

    if (status === "rejected" && !filteredNothing(filter, ids)) {
        warnOriginal(record, callerActor());
    }

    const flagOf = {
        speaker: " Confirm it with --speaker <name>.",
        proposed: " Confirm it with --proposed <text>.",
        listen: "",
        nothing: "",
    };
    // An item decided that way already is no failure; one that needs a value or an answer is.
    const failed = (skipped: Array<{ needs: string }>) => skipped.some((skip) => skip.needs !== "nothing");

    try {
        const decided =
            filteredNothing(filter, ids) ??
            (await withMeetingsClient((client) =>
                client.call("decision.apply", {
                    meeting: record.id,
                    action: decisionOf({
                        status,
                        ids,
                        minConfidence,
                        speaker: opts.speaker,
                        proposed: opts.proposed,
                        ...(filter ? { filter } : {}),
                    }),
                    ...(opts.reason ? { reason: opts.reason } : {}),
                })
            ));
        const result = decideResult(decided);
        // An agent relays what the user said (--relayed): a window asks the user whether the decision is theirs.
        const relay =
            opts.relayed && decided.entry && result.decided.length > 0 && callerActor().kind === "agent"
                ? await tryConfirmRelayed({ store, meeting: record.id, items: result.decided })
                : undefined;
        const relayed = relay?.relayed;
        const lead = `The decision is saved as the agent's (undo: ${TOOL} reopen ${record.id} --token ${result.token}).`;

        if (opts.json) {
            // `entry`: the decision journal entry, with who decided and the items before and after.
            const { instructions, ...relayRest } = relayed ?? {};
            out.result(
                SafeJSON.stringify(
                    {
                        ...result,
                        ...(decided.entry ? { entry: decided.entry } : {}),
                        ...(relayed ? { relayed: relayRest } : {}),
                        ...(relay?.failure ? { relayedFailure: relay.failure } : {}),
                        ...(instructions
                            ? agentInstructionsResult({ ...instructions, text: `${lead}\n${instructions.text}` })
                            : {}),
                    },
                    null,
                    2
                )
            );
            process.exitCode =
                (result.decided.length === 0 && failed(result.skipped)) || instructions?.stop || relay?.failure ? 1 : 0;
            return;
        }

        for (const skip of result.skipped) {
            skip.needs === "nothing"
                ? ui.info(`${skip.id}: ${skip.reason}`)
                : ui.warn(`${skip.id}: ${skip.reason}${flagOf[skip.needs]}`);
        }

        if (result.decided.length === 0) {
            process.exitCode = failed(result.skipped) ? 1 : 0;
            return;
        }

        ui.ok(
            `${status} ${result.decided.join(" ")} in ${record.id} (undo: ${TOOL} reopen ${record.id} ${result.decided.join(" ")} --token ${result.token})`
        );

        if (relayed) {
            printRelayed(relayed, { lead });
        }

        if (relay?.failure) {
            printRelayFailure(relay.failure);
        }
    } catch (err) {
        fail(new Error(errorText(err).replace(/^minConfidence/, "--min-confidence"), { cause: err }));
    }
}

async function reopen(
    ref: string,
    ids: string[],
    opts: { token?: string; reason?: string; json?: boolean; actor?: string; since?: string; plan?: boolean }
): Promise<void> {
    if (opts.actor !== undefined || opts.since !== undefined || opts.plan) {
        const since = opts.since?.trim() && parseSince(opts.since);
        if (opts.actor !== "agent" || !since || opts.token || ids.length) {
            fail("Use --actor agent with --since <date or time> and no item IDs or token.");
            return;
        }
        const original = requireMeeting(new MeetingStore(), ref);
        if (!original) {
            return;
        }
        const meeting = original.id;
        const undone: string[] = [];
        try {
            const targets = await withMeetingsClient(async (client) => {
                const journal = await client.call("journal.read", { meeting });
                const targets = planAgentReverts(original, journal.entries, since);
                if (!opts.plan) {
                    for (const { token } of targets) {
                        const decision = await client.call("decision.revert", { meeting, token, reason: opts.reason });
                        if (decision.entry) {
                            undone.push(token);
                        }
                    }
                }
                return targets;
            });
            if (opts.json) {
                out.result(
                    SafeJSON.stringify(
                        { meeting, since: since.toISOString(), targets, undone, plan: !!opts.plan },
                        null,
                        2
                    )
                );
            } else if (opts.plan) {
                ui.info(`${targets.length} eligible agent decisions on ${meeting}.`);
                for (const target of targets) {
                    ui.info(`${target.at} ${target.kind} ${target.token}`);
                }
            } else {
                ui.ok(`Undid ${undone.length} of ${targets.length} eligible agent decisions on ${meeting}.`);
            }
        } catch (error) {
            if (undone.length) {
                ui.warn(`Stopped after Undo of ${undone.join(", ")}. Recheck the journal before retrying.`);
            }
            fail(error);
        }
        return;
    }

    if (!opts.token && ids.length === 0) {
        fail(new Error("Name the items to reopen, or pass --token to undo a whole decision."));
        return;
    }

    const store = new MeetingStore();
    const record = requireMeeting(store, ref);

    if (!record) {
        return;
    }

    try {
        const reason = opts.reason ? { reason: opts.reason } : {};
        const decided = await withMeetingsClient((client) =>
            opts.token
                ? client.call("decision.revert", {
                      meeting: record.id,
                      token: opts.token,
                      ...(ids.length > 0 ? { items: ids } : {}),
                      ...reason,
                  })
                : client.call("decision.apply", {
                      meeting: record.id,
                      action: { kind: "reopen", items: ids },
                      ...reason,
                  })
        );
        const result = reopenResult(decided);

        if (opts.json) {
            out.result(SafeJSON.stringify({ ...result, ...(decided.entry ? { entry: decided.entry } : {}) }, null, 2));
            return;
        }

        for (const skip of result.skipped) {
            ui.warn(`${skip.id}: ${skip.reason}`);
        }

        if (result.reopened.length > 0) {
            ui.ok(`suggested again: ${result.reopened.join(" ")} in ${record.id}`);
        }
    } catch (err) {
        fail(err);
    }
}

async function speakersStats(ref: string, opts: { gap?: string; attendance?: string; json?: boolean }): Promise<void> {
    const store = new MeetingStore();
    const record = requireMeeting(store, ref);

    if (!record) {
        return;
    }

    const gapSec = opts.gap === undefined ? DEFAULT_SPAN_GAP_SEC : parseDuration(opts.gap) / 1000;

    if (!(gapSec > 0)) {
        fail(`--gap ${opts.gap} is not a duration (try 90s or 2m).`);
        return;
    }

    try {
        const stats = await speakerStatsRead({ store, record, gapSec, attendance: opts.attendance });

        if (opts.json) {
            out.result(windowJson(withJob(stats)));
            return;
        }

        const from = opts.attendance ?? record.attendance?.from;
        const platform = from && isMeetingPlatformId(from) ? MEETING_PLATFORMS[from].label : undefined;
        printSpeakerStats(stats, {
            renames: record.speakers.labels,
            recorder: record.recordedBy !== undefined,
            ...(platform ? { attendance: `${platform} attendance` } : {}),
        });
    } catch (err) {
        fail(err);
    }
}

async function speakersRename(ref: string, label: string, name: string, opts: { reason?: string }): Promise<void> {
    const store = new MeetingStore();
    const record = requireMeeting(store, ref);

    if (!record) {
        return;
    }

    try {
        // A label the transcript does not have would rename nothing and say it did (MC11): name the labels instead.
        const labels = [...new Set((await meetingTranscript(record, store)).map((entry) => entry.speaker))];

        if (!labels.includes(label) && record.speakers.labels[label] === undefined) {
            fail(`${record.id} has no label "${label}". Its labels: ${labels.map((one) => `"${one}"`).join(", ")}`);
            return;
        }

        await withMeetingsClient((client) =>
            client.call("decision.apply", {
                meeting: record.id,
                action: { kind: "rename", label, name },
                ...(opts.reason ? { reason: opts.reason } : {}),
            })
        );
        ui.ok(
            name.trim() === label
                ? `${record.id}: ${label} is ${label} again (the rename is gone)`
                : `${record.id}: ${label} → ${name.trim()} (transcripts of this meeting use it now)`
        );
    } catch (err) {
        fail(err);
    }
}

/** One warning per item that did not apply: `i42 did not apply: no "X" at 37:43`. */
function reportOutcomes(outcomes: CorrectionOutcome[]): void {
    for (const outcome of outcomes) {
        const text = outcomeText(outcome);

        if (text) {
            ui.warn(text);
        }
    }
}

import { qualityLines, thresholdProbe } from "../lib/listen-quality";
import { printRelayed, printRelayFailure, tryConfirmRelayed } from "./relayed";

async function transcript(
    ref: string,
    opts: {
        format?: string | boolean;
        json?: boolean;
        withSuggested?: boolean;
        applyAbove?: string;
        probeThresholds?: string | boolean;
        dictionary?: boolean;
        timestamps?: boolean;
        playLinks?: boolean;
        frontmatter?: boolean;
    }
): Promise<void> {
    const store = new MeetingStore();
    const record = requireMeeting(store, ref);
    const flag = formatFlag(opts);

    if (!flag) {
        return;
    }

    const format = await pickEnumFlag({
        tool: TOOL,
        given: flag.format,
        fallback: "md",
        values: TRANSCRIPT_FORMATS,
        flag: "--format",
        subcommand: ["transcript"],
    });

    if (!record || !format) {
        return;
    }

    try {
        const config = await new MeetingsConfigStore().read();
        const warning = missingProjectWarning(record, config);
        if (warning) {
            ui.warn(warning);
        }
        if (opts.probeThresholds !== undefined) {
            // A probe writes nothing: the record's source copy answers when the source cannot, but is not refreshed.
            const linked = await linkedSource(record, store, { saveCopy: false });
            const source = await OpenedMeeting.of(store, record, linked).meeting();
            const levels =
                typeof opts.probeThresholds === "string"
                    ? opts.probeThresholds.split(",").map(Number)
                    : [50, 60, 70, 80];
            out.result(SafeJSON.stringify(thresholdProbe(qualityLines(record, source.transcript), levels), null, 2));
            return;
        }
        const { applyAbove, ...flags } = opts;
        const threshold = applyAbove === undefined ? undefined : Number(applyAbove) / 100;
        const {
            markdown,
            applied,
            config: read,
            notes,
        } = await correctedTranscriptRead({
            store,
            record,
            format,
            flags: { ...flags, ...(threshold === undefined ? {} : { applyAbove: threshold }) },
        });
        reportOutcomes(applied.outcomes);
        ui.dim(appliedLine(applied));
        ui.dim(`Suggested agent findings: ${opts.withSuggested ? "applied in preview" : "not applied"}`);

        if (markdown) {
            if (markdown.warning) {
                ui.warn(markdown.warning);
            }

            out.print(markdown.markdown);
            return;
        }

        if (format === "json") {
            const { meetingWordTimingCache } = await import("../lib/word-timings");
            const { timedTranscriptView } = await import("../lib/window-reads");
            const view = timedTranscriptView(record, applied);
            const timed = {
                meeting: view.meeting,
                ...meetingWordTimingCache(record.id).read(view.entries),
                ...(notes.length ? { notes } : {}),
            };
            out.result(windowJson(withJob(timed)));
            return;
        }

        if (format === "srt" || format === "vtt") {
            out.print(format === "srt" ? entriesToSrt(applied.entries) : entriesToVtt(applied.entries));
            return;
        }

        const { entries, unconfirmed } = read.global.export.markUnconfirmed
            ? markUnconfirmed(applied.entries)
            : { entries: applied.entries, unconfirmed: [] };
        const head = [
            record.title,
            localTime(record.start),
            ...(unconfirmed.length ? [UNCONFIRMED_LEGEND] : []),
            ...notes,
            "",
        ];
        const turns = turnsWithGaps(groupTurns(entries), joinGaps(record));
        out.print(`${[...head, ...transcriptTextLines(turns, opts.timestamps === true)].join("\n").trimEnd()}\n`);
    } catch (err) {
        fail(err);
    }
}

/** `decide --action`: the parsed action, or one sentence that names the wrong field, its value and the allowed ones. */
function decisionAction(text: string): DecisionAction {
    let input: unknown;

    try {
        input = SafeJSON.parse(text, { strict: true });
    } catch (error) {
        throw new Error(`--action is not JSON: ${text}. Try {"kind":"confirm","items":["i1"]}.`, { cause: error });
    }

    const parsed = decisionActionSchema.safeParse(input);

    if (!parsed.success) {
        throw new Error(plainIssues({ error: parsed.error, input, within: "--action" }));
    }

    return parsed.data;
}

export function registerItemCommands(program: Command): void {
    program
        .command("decide")
        .argument("<meeting>", MEETING_REF)
        .description("Plan or apply a typed decision through the same journal as the Meetings window")
        .requiredOption("--action <json>", "a decision action, including kind and its fields")
        .option("--reason <text>", "why this decision is made; kept in the journal")
        .option("--plan", "show what the decision would change, without writing")
        .option("--json", "print the typed decision result")
        .action(
            async (meeting: string, options: { action: string; reason?: string; plan?: boolean; json?: boolean }) => {
                try {
                    const action = decisionAction(options.action);
                    const params = { meeting, action, ...(options.reason ? { reason: options.reason } : {}) };
                    const result = await withMeetingsClient(async (client) =>
                        options.plan
                            ? await client.call("decision.plan", params)
                            : await client.call("decision.apply", { ...params, onDecided: "refuse" })
                    );
                    if (options.json) {
                        out.result(SafeJSON.stringify(result));
                    } else {
                        out.print(SafeJSON.stringify(result, null, 2));
                    }
                } catch (error) {
                    fail(error);
                }
            }
        );

    program
        .command("suggest")
        .argument("<meeting>", MEETING_REF)
        .description("Run the rules on the meeting's transcript and add what they find as suggested items")
        .option("--rules <list>", `which rule sets: ${SUGGEST_RULES.join(",")} (default all)`)
        .option(
            "--attendance <platform|file>",
            "who was in the call and when, for rule RA: a platform (teams) or its export file (teams:<file>)"
        )
        .option(
            "--word-check [provider]",
            `${WORD_CHECKS.join(" | ")}: tells ordinary Czech words from unknown ones for the term rules; the dictionaries download on first use (default: each language's languages.<code>.wordCheck, else ${DEFAULT_WORD_CHECK})`
        )
        .option("--json", "print the new items")
        .option(
            "--attendance-id <threadId>",
            "Exact attendance chat id; requires --attendance with a platform supporting ids"
        )
        .action(suggest);

    program
        .command("rows")
        .argument("<meeting>", MEETING_REF)
        .description(
            "The review rows: each item as the window shows it, open rows first in the order listen asks and decided rows after them, with its question as parts, its choices with confidence and who decided it"
        )
        .option("--all", "also the open questions below playback.listen.minPriority")
        .option("--apply-above <percent>", "mark lower-confidence speaker suggestions in the loaded rows")
        .option("--json", "print JSON")
        .action(rows);

    const itemsCommand = program.command("items");
    itemsCommand
        .command("reject")
        .argument("<meeting>", MEETING_REF)
        .argument("[items...]")
        .option("--kind [kind]", "suggested item kind")
        .option("--where <comparison>", "confidence<0.6 or priority>=1")
        .option("--json", "print decision JSON")
        .action(
            (
                ref: string,
                ids: string[],
                opts: { kind?: string | boolean; where?: string; json?: boolean },
                command: Command
            ) => {
                // The parent `items` has `--kind` and `--json` of its own, and Commander gives a shared flag to the
                // parent: read them from there when this command did not get them.
                const shared = command.parent?.opts<{ kind?: string | boolean; json?: boolean }>() ?? {};
                return decide("rejected", ref, ids, {
                    ...opts,
                    kind: opts.kind ?? shared.kind,
                    json: opts.json ?? shared.json,
                });
            }
        );
    itemsCommand
        .command("by-channel")
        .argument("<meeting>", MEETING_REF)
        .requiredOption("--label <label>", "source label carrying room voices")
        .option("--room <names...>", "people at the microphone")
        .option("--remote <json>", "JSON remote seat array, with optional label/fromSec/toSec")
        .option("--mic-max <share>", "remote maximum", "0.2")
        .option("--mic-min <share>", "room minimum", "0.85")
        .option("--min-chars <count>", "skip shorter lines", "25")
        .option("--dry-run", "plan without writes")
        .option("--replace <json>", "JSON {kinds,by:agent} to reject in the same write")
        .option("--ask-room <json>", "JSON {minSec,max} for shared-room questions")
        .action(
            async (
                ref: string,
                opts: {
                    label: string;
                    room?: string[];
                    remote?: string;
                    micMax: string;
                    micMin: string;
                    minChars: string;
                    dryRun?: boolean;
                    replace?: string;
                    askRoom?: string;
                }
            ) => {
                try {
                    const store = new MeetingStore();
                    const record = requireMeeting(store, ref);
                    if (!record) {
                        return;
                    }
                    const result = await attributeByChannel({
                        store,
                        record,
                        input: {
                            label: opts.label,
                            room: opts.room,
                            remote: opts.remote ? SafeJSON.parse(opts.remote) : undefined,
                            micMax: Number(opts.micMax),
                            micMin: Number(opts.micMin),
                            minChars: Number(opts.minChars),
                            dryRun: opts.dryRun === true,
                            replace: opts.replace ? SafeJSON.parse(opts.replace) : undefined,
                            askRoom: opts.askRoom ? SafeJSON.parse(opts.askRoom) : undefined,
                        },
                    });
                    out.result(SafeJSON.stringify(result, null, 2));
                } catch (error) {
                    fail(error);
                }
            }
        );

    itemsCommand
        .argument("<meeting>", MEETING_REF)
        .description("The meeting's items with their status, confidence and rules")
        .option("--status [status]", ITEM_STATUSES.join(" | "))
        .option("--kind [kind]", "speaker-range | label | join | term | question")
        .option("--format [format]", `${ITEM_FORMATS.join(" | ")} (default: table in a terminal, tsv in a pipe)`)
        .option("--json", "print JSON")
        .action(items)
        .command("add")
        .argument("<meeting>", MEETING_REF)
        .description(
            `Add an agent's finding (a speaker range, a join or a term, with a confidence and a reason; a label that tracks no one person in a stretch, with a reason) or a question for ${toolCommand("meetings", "listen")}`
        )
        .option("--kind [kind]", `${FINDING_KINDS.join(" | ")} (default question)`)
        .option("--listen", "same as --kind question")
        .option("--from-file <json>", "a batch: an array of findings in the shape the flags make (see the README)")
        .option("--from <time>", "range start: 37:43, 1:02:10 or seconds (speaker-range, label, question)")
        .option("--to <time>", "range end (speaker-range, label, question)")
        .option("--at <time>", "term: where it is heard; join: the start of the line after the cut")
        .option(
            "--label <label>",
            "speaker-range: the source's label of those lines; label: the label that tracks no one person; join: whose voice speaks it"
        )
        .option("--speaker <name>", "speaker-range: who it really is")
        .option(
            "--heard <words>",
            "term: the words as the transcript has them; question: the words marked until answered"
        )
        .option("--proposed <text>", "term: the right spelling, when known")
        .option("--heard-stem <text>", "term: match this stem and its Czech endings")
        .option("--proposed-stem <text>", "term: replace the stem, keeping each Czech ending")
        .option("--scope <scope>", "term: line (fix only the line at --at) or everywhere (default)")
        .option("--joined <word>", "join: the whole word the two lines make")
        .option("--about [topic]", `question: ${QUESTION_TOPICS.join(" | ")} (default speaker)`)
        .option("--question <text>", "question: what to decide, as the listener reads it")
        .option("--choices <list>", "question: comma-separated answers to offer")
        .option("--decides <ids>", "question: comma-separated items (or batch refs) the answer confirms or rejects")
        .option("--confidence <0..1>", "how sure the finding is (required for speaker-range, join and term)")
        .option(
            "--priority <n>",
            "question: (1 − confidence) × impact × reach, as suggest scores its own (about 1 to 3; under 0.5 asked only with --item)"
        )
        .option(
            "--reason <text>",
            "why: the facts and context it rests on, written in plain words in the meeting's language for the person who reviews the meeting; a leading rule reference (RA:) is removed. Avoid field names, rule ids in prose and labeler codes (required for speaker-range, label, join and term)"
        )
        .option("--plan", "print each finding's affected transcript line indices and first words; write nothing")
        .option("--allow-duplicates", "append even when an equal open finding exists")
        .option("--force", "store a line-scoped term with a dead anchor, retaining its diagnostic")
        .action(addItems);

    registerFromDecisions(itemsCommand);
    registerRecheck(itemsCommand, MEETING_REF);

    for (const [name, status] of [
        ["confirm", "confirmed"],
        ["reject", "rejected"],
    ] as const) {
        const command = program
            .command(name)
            .argument("<meeting>", MEETING_REF)
            .argument("[items...]", "item ids: i1 i2 …, or a question's number: Q12")
            .description(
                status === "confirmed"
                    ? "Confirm items: transcripts apply confirmed items"
                    : "Reject items: they are never suggested again"
            )
            .option("--min-confidence <0..1>", "every suggested item at or above this confidence")
            .option("--reason <text>", `why: kept in the decision journal (${toolCommand("meetings", "journal")})`)
            .option(
                "--relayed",
                "for an agent: the reason quotes what the user said; a window asks the user whether the decision is theirs"
            );

        if (status === "rejected") {
            command
                .option("--kind [kind]", "reject suggested items of this kind")
                .option("--where <comparison>", "confidence<0.6 or priority>=1");
        }
        // Only a confirm takes a value: a reject keeps nothing of the item.
        if (status === "confirmed") {
            command
                .option("--speaker <name>", "whose voice a speaker range is")
                .option("--proposed <text>", "the right spelling of a term, when the proposal is wrong");
        }

        command
            .option(
                "--json",
                "print { decided, token, skipped, entry } as JSON (the token is what reopen --token takes; entry is its decision journal entry)"
            )
            .action(
                (
                    ref: string,
                    ids: string[],
                    opts: {
                        speaker?: string;
                        proposed?: string;
                        minConfidence?: string;
                        reason?: string;
                        json?: boolean;
                    }
                ) => decide(status, ref, ids, opts)
            );
    }

    program
        .command("reopen")
        .argument("<meeting>", MEETING_REF)
        .argument("[items...]", "item ids: i1 i2 …; omit with --token to undo the whole decision")
        .description(
            "Put confirmed or rejected items back to suggested: the Undo of confirm and reject, and with --token of any decision journal entry"
        )
        .option(
            "--token <token>",
            `the decision to undo (confirm/reject --json prints it, ${toolCommand("meetings", "journal")} lists them): refused with [item-changed] when another decision changed an item since; a question named brings back its whole answer`
        )
        .option("--reason <text>", "why: kept in the decision journal")
        .option("--actor <kind>", "agent with --since undoes direct agent journal entries newest first")
        .option("--since <time>", "inclusive date, ISO timestamp or today's local HH:mm")
        .option("--plan", "show eligible agent journal entries without changing the meeting")
        .option("--json", "print { reopened, skipped, entry } or the selected agent decisions as JSON")
        .action(reopen);

    const speakers = program
        .command("speakers")
        .description(
            "The meeting's speakers: statistics (with hints about labels that hold several voices) and renames"
        );

    speakers
        .command("stats")
        .argument("<meeting>", MEETING_REF)
        .description("Per label: origin, turns, spoken time and spans, with hints")
        .option("--gap <duration>", "a pause shorter than this keeps two turns in one span", "2m")
        .option(
            "--attendance <platform|file>",
            "who was in the call and when: a platform (teams) or its export file (teams:<file>)"
        )
        .option("--json", "print JSON")
        .action(speakersStats);

    speakers
        .command("rename")
        .argument("<meeting>", MEETING_REF)
        .argument("<label>", "the source's label, as the transcript shows it")
        .argument("<name>", "the right name")
        .description("Rename a label for this meeting")
        .option("--reason <text>", "why: kept in the decision journal")
        .action(speakersRename);

    program
        .command("transcript")
        .argument("<meeting>", MEETING_REF)
        .description("The transcript with renames, confirmed items and the dictionary applied")
        .option("--format [format]", `${TRANSCRIPT_FORMATS.join(" | ")} (default md)`)
        .option("--json", "the same as --format json")
        .option("--with-suggested", "also apply the suggested items")
        .option(
            "--apply-above <percent>",
            "apply suggestions above this confidence; show lower speaker guesses with percentages"
        )
        .option(
            "--probe-thresholds [percentages]",
            "show applied/open lines and long-stretch questions per level, without writes"
        )
        .option("--no-dictionary", "do not apply the dictionary")
        .option("--no-frontmatter", "md: omit the frontmatter")
        .option("--timestamps", "show the start time of each paragraph")
        .option(
            "--play-links",
            "md: link each start time to its moment (router preset meetings-play); implies --timestamps"
        )
        .action(transcript);
}
