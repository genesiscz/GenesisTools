import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { wholeMeetingRoomPeople } from "@genesiscz/utils/meetings/seats";
import type { LineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { EvidenceFinding } from "../../speaker-evidence";
import type { Hearing } from "../input/RecordingObservations";
import { MATCH_MIN_SEC } from "../sampling/VoiceSampler";
import { persistent } from "./RecordingSupport";
import { RecurringCallActivity } from "./RecurringCallActivity";

/** A declared two-person route gives a second way to check a recorded name.
 * It cannot identify an open guest list, a device, or a changing occupancy. */
export class DeclaredInputActivity extends RecurringCallActivity {
    private readonly peopleByGroup = new Map<string, string>();
    private readonly recorder?: string;
    constructor(...args: ConstructorParameters<typeof RecurringCallActivity>) {
        super(...args);
        const { participants, seats } = this.record;
        const remote = seats?.remote[0];
        const local = wholeMeetingRoomPeople(seats)[0];
        if (
            seats?.room.length !== 1 ||
            !local ||
            seats.remote.length !== 1 ||
            !remote ||
            remote.fromSec ||
            remote.toSec !== undefined ||
            seats.microphones?.length ||
            this.record.join ||
            this.record.recordedBy ||
            this.record.speakers.assignments?.length ||
            participants.length !== 2 ||
            !participants.every((p) => p.from.includes("platform-roster")) ||
            !participants.some((p) => p.self && sameName(p.name, local)) ||
            !participants.some((p) => !p.self && sameName(p.name, remote.name)) ||
            sameName(local, remote.name) ||
            this.device(local) ||
            this.device(remote.name) ||
            this.record.items.some((i) => i.kind === "speaker-range" && (i.decision || i.status === "confirmed"))
        ) {
            return;
        }

        this.recorder = local;
        // A group on the personal microphone must also have independent, timed local speech.
        const groups = new Map<string, Hearing[]>();
        for (const line of this.speakers.observations()) {
            const row = this.heard.get(line.index);
            if (!row?.group || !this.accepts(row, line) || row.opposite !== "clear") {
                continue;
            }
            if (row.side === "call") {
                const match = this.anchors.get(row.group);
                if (match && sameName(match, remote.name)) {
                    this.peopleByGroup.set(row.group, remote.name);
                }
                continue;
            }
            const shown = Object.keys(line.speaking).filter((n) => line.speaking[n]! > 0);
            if (
                !line.speakingUnknown &&
                shown.some((name) => sameName(name, local)) &&
                shown.every((name) => sameName(name, local) || sameName(name, remote.name)) &&
                sameName(line.label, local) &&
                this.speakers.eligibility.get(line.index)?.channel.strong
            ) {
                const found = groups.get(row.group) ?? [];
                found.push(row);
                groups.set(row.group, found);
            }
        }
        for (const [id, anchors] of groups) {
            if (persistent(anchors)) {
                this.peopleByGroup.set(id, local);
            }
        }
    }

    private accepts(row: Hearing, line: LineEvidence, { advisory = false } = {}) {
        const mic = row.side === "mic";
        return (
            row.verified &&
            row.kind === "single" &&
            row.share >= 0.8 &&
            row.samples >= (advisory ? MATCH_MIN_SEC * 16000 : 16000) &&
            row.fromSec === line.startSec &&
            row.toSec === line.endSec &&
            !line.tie &&
            (row.opposite === "clear" || row.opposite === "edge") &&
            !this.speakers.assessment.ignored.has(line.index) &&
            (!mic || (line.echoOfCall !== undefined && line.echoOfCall <= 0.1 && (line.echo ?? 0) < 0.5)) &&
            [line.energyMicRaw, line.energyMic].every((v) => v !== undefined && (mic ? v >= 0.8 : v <= 0.2))
        );
    }

    protected acceptsRecorderTag(_line: LineEvidence): boolean {
        return false;
    }

    override evaluate(line: LineEvidence, earlier?: EvidenceFinding): EvidenceFinding | undefined {
        const prior = super.evaluate(line, earlier);
        if (
            !this.peopleByGroup.size ||
            prior?.activity === "current" ||
            prior?.activity === "recurring" ||
            earlier?.echo ||
            earlier?.rules.includes(MeetingRule.Voice)
        ) {
            return prior;
        }
        const primary = this.heard.get(line.index);
        const row = primary ?? this.alternatives.get(line.index);
        const person = row?.group && this.peopleByGroup.get(row.group);
        const eligible = this.speakers.eligibility.get(line.index);
        const cue = this.cues.get(line.index);
        if (
            !row ||
            !person ||
            !eligible ||
            !this.accepts(row, line, { advisory: !primary }) ||
            !eligible.choices.some((name) => sameName(name, person)) ||
            (line.voice?.person && !sameName(line.voice.person, person)) ||
            (earlier?.speaker && !sameName(earlier.speaker, person)) ||
            (cue?.bounded && !sameName(cue.person, person)) ||
            (row.side === "call" && line.muted?.some((n) => sameName(n, person)))
        ) {
            return prior;
        }

        const agrees = sameName(line.label, person);
        if (!primary && eligible.channel.side === "mixed") {
            // The waveform challenges a coarse provider tag. This route cannot teach, apply,
            // or seed another inference even at a zero display threshold.
            if (!agrees && line.liveName && !sameName(line.liveName, person)) {
                return prior;
            }
            return {
                speaker: person,
                activity: "possible-input",
                confidence: agrees ? 0.65 : 0.5,
                rules: [MeetingRule.Channel, MeetingRule.Energy],
                listen: true,
                conflict: true,
            };
        }
        // Two icons may remain visible together. The second can be the recorder only
        // when there is no speech on their microphone and the remote account is active.
        const active = Object.keys(line.speaking).filter((n) => line.speaking[n]! > 0);
        const recorder = this.recorder;
        const currentPair =
            recorder &&
            row.opposite === "clear" &&
            !line.speakingUnknown &&
            active.some((n) => sameName(n, person)) &&
            active.every((n) => sameName(n, person) || sameName(n, recorder));
        const recorderTag =
            currentPair && line.liveName && sameName(line.liveName, recorder!) && this.acceptsRecorderTag(line);
        const remoteAlone = currentPair && line.liveName && (sameName(line.liveName, person) || recorderTag);
        if (
            !primary ||
            row.side !== "call" ||
            eligible.channel.side !== "call" ||
            !eligible.channel.strong ||
            eligible.channel.source !== "both" ||
            !agrees ||
            earlier?.conflict ||
            (line.liveName && !sameName(line.liveName, person) && !recorderTag) ||
            (!remoteAlone && active.some((name) => !sameName(name, person)))
        ) {
            return prior;
        }
        return {
            speaker: person,
            activity: "declared-input",
            confidence: 0.8,
            rules: [MeetingRule.Channel, MeetingRule.Energy, ...(recorderTag ? [MeetingRule.SpeakingIndicator] : [])],
        };
    }
}

/** With two declared participants, the source may tag the call segment with
 * the recorder's account. Require the current remote indicator, an anchored
 * voice and silence on the recorder input before discounting that tag. */
export class IsolatedCallActivity extends DeclaredInputActivity {
    protected override acceptsRecorderTag(line: LineEvidence) {
        return [line.energyMicRaw, line.energyMic, line.micShare].every(
            (value) => value !== undefined && value >= 0 && value <= 0.1
        );
    }
}
