import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { ui } from "@genesiscz/utils/cli/ui";
import { formatBytes } from "@genesiscz/utils/format";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import type { MeetingLevelRow } from "@genesiscz/utils/meetings/levels";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import { microphoneCandidates } from "@genesiscz/utils/meetings/room-people";
import type { SegmentClockShift } from "@genesiscz/utils/meetings/segment-clock";
import { createBoxTable } from "@genesiscz/utils/table";
import { formatClock } from "@genesiscz/utils/transcribe/clock";
import { labelIdentityTable, lineEvidence, SELF } from "@genesiscz/utils/transcribe/evidence";
import { parseClock } from "@genesiscz/utils/transcribe/render";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { Command } from "commander";
import pc from "picocolors";
import { channelEvidence, lineEligibilityFor } from "../lib/channel-operation";
import { channels as channelAdapters } from "../lib/engine/signal/ChannelEvidence";
import { liveMeetingLevels, savedMeetingLevels } from "../lib/levels";
import { lineTableTsv, readLineTable } from "../lib/line-table";
import { OpenedMeeting } from "../lib/opened-meeting";
import type { EvidenceOutput } from "../lib/output-types";
import { compactEvidence } from "../lib/raw";
import { deviceShare, rawEvidence, withDeviceFacts } from "../lib/raw-evidence";
import {
    DEFAULT_SCREEN_LINES,
    openScreenRecord,
    SCREEN_LEAD_WINDOW_SEC,
    screenRecordFacts,
    screenRecordLine,
} from "../lib/screen-leads";
import { fail, formatFlag, TOOL, unknownMeetingText } from "../lib/shared";
import { ownMicrophone } from "../lib/sound";
import { localCompletionSource } from "../lib/sources";
import { meetingVoices } from "../lib/voice";
import { voiceReadiness } from "../lib/voice-readiness";
import { DEFAULT_WORD_CHECK, WORD_CHECKS } from "../lib/word-check";

const FORMATS = ["table", "json", "lines", "tsv"] as const;
/** The user's microphone recognized this many times more words than their own label holds: they are spread over others. */
const VOLUME_RATIO = 2;
/** A line this sure on the microphone is the user's (the energy rule). */
const SURE_MIC = 0.9;
/** With the energy: the user is spread when this share of their label's words, and this many at least, sit elsewhere. */
const SPREAD_SHARE = 0.25;
const SPREAD_MIN_WORDS = 30;

function segmentShiftLine(shift: SegmentClockShift): string {
    const { channel, shiftSec, toShiftSec, fromSec, toSec, segments } = shift;
    const whose = channel === "both" ? "" : channel === "mic" ? "microphone " : "call ";
    const way = shiftSec > 0 ? "early" : "late";
    const ran =
        toShiftSec === undefined
            ? `ran ${Math.abs(shiftSec)} s ${way}`
            : `lost sound and slid from ${shiftSec} s to ${toShiftSec} s early`;
    return `the recorder's ${whose}segments ${ran} from ${formatClock(fromSec)} to ${formatClock(toSec)}: ${segments} segments were moved back to the clock of the sound`;
}

async function evidence(
    ref: string,
    opts: {
        attendance?: string;
        format?: string | boolean;
        json?: boolean;
        files?: boolean;
        raw?: boolean;
        sourceCopy?: boolean;
        table?: boolean;
        from?: string;
        to?: string;
        wordCheck?: string;
        screenLines?: string;
        voices?: string;
        voiceFeatures?: boolean;
        withVoices?: boolean;
        lineEligibility?: string;
        channel?: string;
        levels?: boolean;
    }
): Promise<void> {
    const flag = formatFlag(opts);

    if (!flag) {
        return;
    }

    const format = await pickEnumFlag({
        tool: TOOL,
        given: flag.format,
        fallback: "table",
        values: FORMATS,
        flag: "--format",
        subcommand: ["evidence"],
    });
    const store = new MeetingStore();

    if (!format) {
        return;
    }

    try {
        if (opts.levels) {
            const rows = savedMeetingLevels(store, ref);
            if (format === "json" || opts.raw) {
                out.result(rows);
            } else if (rows.length === 0) {
                out.println("This meeting has no saved level readings.");
            } else {
                for (const row of rows) {
                    out.println(levelLine(row));
                }
            }
            return;
        }
        const record = store.resolve(ref);

        if (!record) {
            fail(unknownMeetingText(store, ref));
            return;
        }

        const linked = opts.sourceCopy ? await localCompletionSource(record, store, { requireCopy: true }) : undefined;
        const opened = OpenedMeeting.of(store, record, linked);
        if (opts.lineEligibility !== undefined) {
            if (!/^\d+$/.test(opts.lineEligibility)) {
                throw new Error("--line-eligibility requires a zero-based transcript line index.");
            }
            out.result(SafeJSON.stringify(await lineEligibilityFor(opened, Number(opts.lineEligibility))));
            return;
        }
        // A meeting without a transcript source fails in linked() with [no-transcript-source], as every command does.
        const readiness = voiceReadiness(record);
        readiness.hints.forEach(ui.info);
        // The voice measurement decodes the whole recording: only when asked for, and only into an output that shows it.
        const wantsVoice = opts.voiceFeatures === true || opts.voices !== undefined;
        if (wantsVoice && (opts.table || format === "tsv" || (format === "table" && !opts.raw))) {
            throw new Error("--voices and --voice-features print with --format json, --format lines or --raw");
        }

        if (opts.withVoices && format !== "tsv") {
            throw new Error("--with-voices adds the voice columns of --format tsv");
        }

        if (format === "tsv") {
            if (opts.raw || opts.table) {
                throw new Error("--format tsv is the line table; it does not go with --raw or --table");
            }

            const window = clockWindow(opts);
            const table = await readLineTable(opened, {
                ...(window ? { window } : {}),
                withVoices: opts.withVoices === true,
            });
            out.result(lineTableTsv(table));
            return;
        }

        const screenLines = opts.screenLines === undefined ? undefined : Number(opts.screenLines);

        if (screenLines !== undefined && !(Number.isInteger(screenLines) && screenLines >= 0)) {
            throw new Error("--screen-lines needs a whole number of lines, 0 or more");
        }

        const measured = channelAdapters.create("measured");
        if (wantsVoice) {
            await opened.previewChannels(measured);
        } else if (opts.table || opts.raw || format === "lines") {
            await opened.prepareChannels(measured);
        }
        if (opts.table) {
            const raw = await channelEvidence(opened, clockWindow(opts) ?? { fromSec: 0, toSec: Infinity });
            out.print(`${compactEvidence(raw)}\n`);
            return;
        }
        const voice = wantsVoice
            ? new Map(
                  (
                      await meetingVoices({
                          opened,
                          voices: opts.voices === undefined ? undefined : Number(opts.voices),
                          channel: opts.channel === undefined ? undefined : Number(opts.channel),
                      })
                  ).map((measured) => [measured.index, measured])
              )
            : undefined;

        // The facts only, for an agent to reason over (decision 33 a): JSON whatever --format says.
        if (opts.raw || format === "lines") {
            // Without --word-check each language uses its own provider (`languages.<code>.wordCheck`).
            const choice =
                opts.wordCheck === undefined
                    ? undefined
                    : await pickEnumFlag({
                          tool: TOOL,
                          given: opts.wordCheck,
                          values: WORD_CHECKS,
                          flag: "--word-check",
                          subcommand: ["evidence"],
                      });

            if (opts.wordCheck !== undefined && !choice) {
                return;
            }

            const raw = await rawEvidence(opened, {
                savedOnly: opts.sourceCopy,
                attendance: opts.attendance,
                ...(choice ? { wordCheck: choice } : {}),
                screenLines,
                voice,
            });
            const json: EvidenceOutput = raw;
            out.result(format === "lines" ? compactEvidence(raw) : SafeJSON.stringify(json, null, 2));
            return;
        }

        const { source } = await opened.linked();
        const meeting = await opened.meeting();
        const found = await opened.evidence();

        const presence = await opened.presence(opts.attendance);
        const energy = await opened.energy();

        if (!found) {
            fail(`${source.label} keeps no speaker evidence for this meeting on this Mac.`);
            return;
        }

        const screen = screenRecordFacts({
            id: record.id,
            read: await openScreenRecord(store, record, { opened, savedOnly: opts.sourceCopy }),
        });

        const lines = lineEvidence(meeting.transcript, found, presence, energy.share);
        const selfLabelWords = meeting.transcript
            .filter((entry) => found.selfName && sameName(entry.speaker, found.selfName))
            .reduce((sum, entry) => sum + entry.text.split(/\s+/).filter(Boolean).length, 0);
        // With a calibrated channel layout the energy says where the user is: the microphone channel's own word count
        // also holds the call heard through the room, so it called a label right on 52 of 55 clear lines "spread" (MC12).
        const calibrated = energy.calibration !== undefined && energy.calibration.layout !== "unknown";
        const sureMicElsewhere = calibrated
            ? lines
                  .filter(
                      (line) =>
                          !(found.selfName && sameName(line.label, found.selfName)) && (line.energyMic ?? 0) >= SURE_MIC
                  )
                  .reduce((sum, line) => sum + line.text.split(/\s+/).filter(Boolean).length, 0)
            : undefined;
        const sharedNames = new Set(
            lines.flatMap((line) => {
                const people = microphoneCandidates(record, line.startSec);
                return people.length > 1 ? people : [];
            })
        );
        const volume = found.tokens
            ? {
                  micTokens: found.tokens.mic,
                  selfLabelWords,
                  ...(sureMicElsewhere !== undefined ? { sureMicWordsElsewhere: sureMicElsewhere } : {}),
                  spread:
                      sureMicElsewhere !== undefined
                          ? sureMicElsewhere >= Math.max(SPREAD_MIN_WORDS, SPREAD_SHARE * selfLabelWords)
                          : found.tokens.mic >= VOLUME_RATIO * Math.max(1, selfLabelWords),
              }
            : undefined;

        if (format === "json") {
            out.result(
                SafeJSON.stringify(
                    {
                        meeting: record.id,
                        screen,
                        selfName: found.selfName,
                        indicator: {
                            knownLines: lines.filter((line) => !line.speakingUnknown).length,
                            unknownLines: lines.filter((line) => line.speakingUnknown).length,
                        },
                        volume: sharedNames.size > 1 ? { ...volume, spread: false, sharedMic: true } : volume,
                        channels: energy.calibration ?? null,
                        ...(found.segmentShifts ? { segmentShifts: found.segmentShifts } : {}),
                        files: found.files,
                        devices: found.devices,
                        lines: lines.map((line) => {
                            const withCandidates = withDeviceFacts({
                                line,
                                device: {
                                    record,
                                    atSec: line.startSec,
                                    micShare: deviceShare(line.energyMic, line.energyMicRaw),
                                    liveName: line.liveName,
                                },
                                voice,
                            });
                            // A shared device names no winner: several people speak into it, whatever the share.
                            const shared =
                                withCandidates.deviceCandidates.length > 1 ||
                                (line.winner === SELF && microphoneCandidates(record, line.startSec).length > 1);
                            return { ...withCandidates, winner: shared ? undefined : line.winner };
                        }),
                    },
                    null,
                    2
                )
            );
            return;
        }

        const table = labelIdentityTable(lines);
        // A meeting someone else recorded (an imported export): the microphone is theirs, not the user's.
        const recorder = record.recordedBy !== undefined;
        const mine = recorder ? "the recording microphone" : "your microphone";
        const myLabel = recorder ? "the recorder's label" : "your label";
        const identities = [...new Set([...table.values()].flatMap((row) => [...row.keys()]))].sort((a, b) =>
            a === SELF ? -1 : b === SELF ? 1 : a.localeCompare(b)
        );
        const view = createBoxTable([
            "LABEL \\ VOICE",
            ...identities.map((name) =>
                name === SELF
                    ? sharedNames.size > 1
                        ? `microphone group (${[...sharedNames].join(", ")})`
                        : `${recorder ? "the recorder" : "you"} (${found.selfName ?? "mic"})`
                    : name
            ),
        ]);

        for (const [label, row] of table) {
            view.push([pc.white(label), ...identities.map((name) => String(row.get(name) ?? ""))]);
        }

        out.println(view.toString());
        ui.dim(
            `${lines.length} lines · ${found.segments.length} channel segments · ${found.speaking.length} speaking readings · ${lines.filter((line) => line.speakingUnknown).length} lines with unknown indicator · ${lines.filter((line) => line.tie).length} ties (two voices equal) · "?" = no channel segment overlaps the line`
        );

        for (const shift of found.segmentShifts ?? []) {
            ui.warn(segmentShiftLine(shift));
        }

        const channels = energy.calibration;

        if (!channels) {
            ui.dim("audio energy: not checked (no audio on this Mac, or ffmpeg is missing)");
        } else if (channels.layout === "unknown") {
            const { source } = await opened.linked();
            const note = {
                present: ". Our own recording has the microphone in a track of its own",
                gone: ". The files of our own microphone recording are no longer there",
                none: "",
            }[ownMicrophone(opened)];
            ui.warn(
                `audio energy: not used, the sound of ${source.label} does not show which of its channels is the microphone: ${channels.reason}${note}`
            );
        } else if (channels.reason) {
            ui.dim(`audio energy: ${channels.layout} (${channels.reason})`);
        } else {
            ui.dim(
                `audio energy: ${channels.layout} (mic segments median left share ${channels.micMedian}, call ${channels.systemMedian}; ${channels.segments.mic} + ${channels.segments.system} segments)`
            );
        }

        ui.dim(screenRecordLine(screen));

        if (sharedNames.size > 1) {
            ui.dim("A shared microphone identifies its active people as candidates, not its owner as speaker.");
        } else if (volume) {
            const say =
                volume.sureMicWordsElsewhere !== undefined
                    ? `${volume.sureMicWordsElsewhere} words are sure on ${mine} under other labels; ${myLabel} "${found.selfName}" holds ${volume.selfLabelWords}`
                    : `${mine} recognized ${volume.micTokens} words; ${myLabel} "${found.selfName}" holds ${volume.selfLabelWords}`;
            volume.spread
                ? ui.warn(
                      `${say}: ${recorder ? "the recorder is" : "you are"} spread over other labels (${toolCommand("meetings", "suggest", record.id, "--rules", "evidence")})`
                  )
                : ui.dim(say);
        }

        if (opts.files) {
            for (const file of found.files) {
                ui.dim(`  ${file.name} ${formatBytes(file.bytes)}`);
            }
        }
    } catch (err) {
        fail(err);
    }
}

/** `--from`/`--to` as a window of seconds (MM:SS, H:MM:SS or seconds); undefined when neither is given. */
function clockWindow(opts: { from?: string; to?: string }): { fromSec: number; toSec: number } | undefined {
    if (opts.from === undefined && opts.to === undefined) {
        return undefined;
    }

    const from = opts.from === undefined ? 0 : (parseClock(opts.from) ?? NaN);
    const to = opts.to === undefined ? Infinity : (parseClock(opts.to) ?? NaN);
    if (!Number.isFinite(from) || Number.isNaN(to) || from < 0 || to < from) {
        throw new Error("--from/--to need ordered, nonnegative seconds");
    }

    return { fromSec: from, toSec: to };
}

function levelLine(row: MeetingLevelRow): string {
    const source = (one: MeetingLevelRow["mic"]) => {
        const value = one.sampled ? (one.dbfs === null ? "silent" : `${one.dbfs.toFixed(1)} dBFS`) : "no samples";
        return `${one.device ?? "unknown device"} · ${value}${one.muted ? " (muted)" : ""}`;
    };
    const percent = (n: number | null) => (n === null ? "—" : `${Math.round(100 * n)}%`);
    return [
        row.at + (row.paused ? " (paused)" : ""),
        `mic ${source(row.mic)}`,
        `system ${source(row.system)}`,
        `mic share ${percent(row.micShare)}`,
        `loud mic passages ${percent(row.calibration.sourceMicShare ?? null)}`,
        `last-minute calibration ${row.calibration.layout}`,
    ].join("  ");
}

export function registerEvidenceCommand(program: Command): void {
    program
        .command("levels")
        .description("Test the microphone and system sound without saving audio")
        .option("--seconds <n>", "monitor for 1–60 seconds", "3")
        .option("--stream", "print live readings as JSON lines")
        .option("--until-stdin-closes", "also stop when the parent closes stdin")
        .action(async (opts: { seconds: string; stream?: boolean; untilStdinCloses?: boolean }) => {
            const parent = new AbortController();
            const close = () => parent.abort();
            if (opts.untilStdinCloses) {
                process.stdin.once("end", close);
                process.stdin.resume();
            }
            try {
                await withInterrupt(
                    async (interrupt) => {
                        const signal = AbortSignal.any([interrupt, parent.signal]);
                        try {
                            const result = await liveMeetingLevels({
                                seconds: Number(opts.seconds),
                                signal,
                                onRow: opts.stream ? (row) => out.print(`${SafeJSON.stringify(row)}\n`) : undefined,
                                onWarning: opts.stream
                                    ? (warning) => out.print(`${SafeJSON.stringify({ warning })}\n`)
                                    : undefined,
                            });
                            out.print(`${SafeJSON.stringify(result)}\n`);
                        } catch (error) {
                            if (!signal.aborted) {
                                throw error;
                            }
                        }
                    },
                    { handleTermination: true }
                );
            } catch (error) {
                fail(error);
            } finally {
                if (opts.untilStdinCloses) {
                    process.stdin.off("end", close);
                    process.stdin.pause();
                }
            }
        });
    program
        .command("evidence")
        .argument("<meeting>", "meeting id, a unique prefix, last, or wisprflow:<id>")
        .description("Which voice each label's lines are, by audio channel and the platform's speaking indicator")
        .option(
            "--attendance <platform|file>",
            "who was in the call and when: a platform (teams) or its export file (teams:<file>)"
        )
        .option("--voice-features", "measure RMS, low-band share, tilt and pitch for both physical audio channels")
        .option("--voices <n>", "cluster lines into 1..16 voices, anchored by confirmed assignments")
        .option("--channel <0|1>", "physical clustering channel, default calibrated mic channel or left when unknown")
        .option(
            "--source-copy",
            "require the saved transcript and use only saved source evidence, without the provider dictionary"
        )
        .option("--files", "also list the evidence files and their sizes")
        .option("--levels", "recorded level readings, device names, mute state and last-minute calibration")
        .option("--table", "compact per-line evidence table")
        .option(
            "--line-eligibility <index>",
            "print eligible and excluded speakers for one zero-based transcript line as JSON"
        )
        .option("--from <seconds>", "--table and --format tsv: start time")
        .option("--to <seconds>", "--table and --format tsv: end time")
        .option("--with-voices", "--format tsv: fill the voice and next columns with the voice verdicts (slow)")
        .option(
            "--raw",
            "the facts per line as JSON, with no rule or confidence: who, channel, platform, present, terms, summary"
        )
        .option(
            "--word-check [provider]",
            `--raw: ${WORD_CHECKS.join(" | ")} for the term part (default: each language's languages.<code>.wordCheck, else ${DEFAULT_WORD_CHECK})`
        )
        .option(
            "--screen-lines <n>",
            `--raw: screen OCR lines per unknown word, vocabulary run and spoken identifier, from frames within ${SCREEN_LEAD_WINDOW_SEC} s that sound like it (default ${DEFAULT_SCREEN_LINES}, 0 = none)`
        )
        .option(
            "--format [format]",
            "table | json | lines (compact per-line facts with a name legend) | tsv (the line table: one row per line, full text)"
        )
        .option("--json", "the same as --format json")
        .action(evidence);
}
