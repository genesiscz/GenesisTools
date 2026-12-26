import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatCount } from "@genesiscz/utils/format";
import { SafeJSON } from "@genesiscz/utils/json";
import { type Block, json2md } from "@genesiscz/utils/json2md";
import { type MeetingRecord, microphoneOwner, selfMark } from "@genesiscz/utils/meetings/record";
import { AUDIO_SOURCES } from "@genesiscz/utils/screen-recorder/control";
import { truncateDisplay } from "@genesiscz/utils/table";
import { formatClock, localTime } from "@genesiscz/utils/transcribe/render";
import { type VoiceReport, voiceReports } from "./engine/words/report";
import { factSentences, peopleOfFacts } from "./engine/words/why";
import { microphoneSentences } from "./recorded-microphones";
import { recordingSummary } from "./screen";
import { TOOL } from "./shared";
import { askedInText } from "./shared-voices/evidence";
import type { ShowFacts } from "./show-json";
import { present } from "./source-audio";
import { assignedTo, assignmentText } from "./speaker-assign";

/** A source block as a person reads it: the source meeting and its folders, not the raw JSON (MC24). */
function sourceLine(block: Record<string, unknown>): string {
    const id = typeof block.meetingId === "string" ? block.meetingId : undefined;

    if (!id) {
        return truncateDisplay(SafeJSON.stringify(block), 140);
    }

    const folders = Array.isArray(block.folders) ? block.folders.filter((one) => typeof one === "string") : [];
    return `meeting ${id}, ${folders.length > 0 ? `folders ${folders.join(", ")}` : "in no folder"}`;
}

const SOUND_NAMES = { mic: "microphone", system: "computer sound" } as const;

/** What `tools meetings show` prints: the record's facts, context, renames, item counts and recent history. */
export function showText(record: MeetingRecord, { lostSound = {}, olderExports = [] }: ShowFacts = {}): string {
    const when = record.end ? `${localTime(record.start)}–${localTime(record.end).slice(11)}` : localTime(record.start);
    const facts = [
        `id: ${record.id}`,
        `when: ${when}`,
        record.project
            ? `project: ${record.project}`
            : `project: none (set it: ${TOOL} set ${record.id} --project <name>)`,
        ...(record.labels.length > 0 ? [`labels: ${record.labels.join(", ")}`] : []),
        ...Object.entries(record.sources).map(([source, block]) => `${source}: ${sourceLine(block)}`),
    ];

    if (record.calendar) {
        const event = record.calendar;
        facts.push(
            `calendar (${event.from}): ${event.title ?? "?"}${event.attendees.length ? `, ${event.attendees.length} invited` : ""}`
        );
    }

    if (record.participants.length > 0) {
        facts.push(
            `people: ${record.participants.map((person) => person.name + (person.self ? selfMark(record) : "")).join(", ")}`
        );
    }

    facts.push(...recordingSummary(record));
    const microphones = microphoneSentences(record.recording, (iso) => localTime(iso).slice(11));

    if (microphones.length > 0) {
        facts.push(`microphone: ${microphones.join(" ")}`);
    }

    const lost = AUDIO_SOURCES.flatMap((source) => {
        const seconds = lostSound[source];
        return seconds === undefined ? [] : [`${SOUND_NAMES[source]} ${seconds} s`];
    });

    if (lost.length > 0) {
        facts.push(`recorder sound lost: ${lost.join(", ")}`);
    }

    for (const { path, at, by, speakersChangedAt, missing } of olderExports) {
        const module = path.replace(/\.md$/, ".ts");
        const again =
            by === "polish"
                ? toolCommand("meetings", "polish", "build", existsSync(module) ? module : "<its .polished.ts>")
                : toolCommand("meetings", "export", record.id, "--to", dirname(path));
        facts.push(
            `export with older names: ${path}, written ${localTime(at)}; a speaker's name changed ${localTime(speakersChangedAt)}. ${missing ? "The file is not there any more." : `Make it again: ${again}`}`
        );
    }

    for (const [sourceId, audio] of Object.entries(record.audio?.sources ?? {})) {
        facts.push(
            `source audio (${sourceId}): ${present(audio) ? "preserved" : "file missing or changed"}, ${audio.bytes} bytes, SHA256 ${audio.sha256}, ${audio.path}`
        );

        for (const piece of audio.pieces ?? []) {
            facts.push(
                `  recording ${piece.sourceMeetingId} at ${formatClock(piece.offsetMs / 1000)}: ${present(piece) ? "preserved" : "file missing or changed"}, ${piece.bytes} bytes, ${piece.path}`
            );
        }
    }

    const blocks: Block[] = [{ ul: facts }];
    const reports = voiceReports(record);
    const voices = reports.filter((voice) => peopleOfFacts(voice).length > 0);
    const called = ({ person, shownAs, confidence, lines }: VoiceReport) => {
        const sure = person && confidence !== undefined ? `, ${Math.round(confidence * 100)} %` : "";
        return `${person ?? shownAs ?? "nobody"} (${formatCount(lines, "line")}${sure})`;
    };

    if (voices.length > 0) {
        blocks.push(
            { h2: "Voices that a fact of the meeting names" },
            {
                ul: voices.map(
                    (voice) =>
                        `${called(voice)}: ${factSentences(voice.facts ?? [], { owner: microphoneOwner(record) }).join(" ")}`
                ),
            }
        );
    }

    const elsewhere = reports.flatMap((voice) =>
        voice.askedIn ? [`${called(voice)}: ${askedInText(voice.askedIn)}`] : []
    );

    if (elsewhere.length > 0) {
        blocks.push({ h2: "Voices that another meeting asks about" }, { ul: elsewhere });
    }

    if (record.context.length > 0) {
        blocks.push(
            { h2: "Context" },
            {
                ul: record.context.map((entry) => {
                    const label = entry.kind === "note" ? truncateDisplay(entry.ref, 80) : entry.ref;

                    return `${entry.id} ${entry.kind}: ${entry.title ? `${entry.title}: ` : ""}${label}${entry.note ? ` (${entry.note})` : ""}`;
                }),
            }
        );
    }

    const renames = Object.entries(record.speakers.labels);

    if (renames.length > 0) {
        blocks.push({ h2: "Speaker renames" }, { ul: renames.map(([label, name]) => `${label} → ${name}`) });
    }

    const assignments = record.speakers.assignments ?? [];

    if (assignments.length > 0) {
        blocks.push(
            { h2: "Speaker assignments" },
            { ul: assignments.map((assignment) => `${assignmentText(assignment)} → ${assignedTo(assignment)}`) }
        );
    }

    if (record.items.length > 0) {
        const count = (status: string) => record.items.filter((item) => item.status === status).length;
        blocks.push({
            h2: `Items: ${count("suggested")} suggested, ${count("confirmed")} confirmed, ${count("rejected")} rejected`,
        });
    }

    blocks.push({ h2: "History" });

    if (record.history.length > 0) {
        blocks.push({
            ul: record.history.slice(-8).map((entry) => `${localTime(entry.at)} ${entry.command}: ${entry.change}`),
        });
    }

    return json2md(blocks, { title: record.title || "Untitled meeting" });
}
