import type { MeetingRecord } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import type { LineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { speakingStateFor } from "../../speaker-eligibility";
import type { EvidenceFinding, LineSpeakers } from "../../speaker-evidence";
import type { Hearing } from "../input/RecordingObservations";

/** An account can identify the far end of an actual call even if the importer
 * did not identify this computer's owner. The activity and display name are one
 * observation, checked against the physical audio. Never infer a name from silence. */
export class CallActivity {
    protected readonly heard;
    protected readonly people;
    protected readonly cues;
    protected readonly record: MeetingRecord;
    protected readonly speakers: LineSpeakers;
    protected readonly alternatives: ReadonlyMap<number, Hearing>;
    constructor({
        record,
        speakers,
        hearings,
        captions = [],
        alternatives = new Map(),
    }: {
        record: MeetingRecord;
        speakers: LineSpeakers;
        hearings: readonly Hearing[];
        captions?: readonly import("../context/ScreenActivity").ScreenSpeakerCue[];
        alternatives?: ReadonlyMap<number, Hearing>;
    }) {
        this.record = record;
        this.speakers = speakers;
        this.alternatives = alternatives;
        this.cues = new Map(captions.map((cue) => [cue.index, cue]));
        this.heard = new Map(hearings.map((row) => [row.index, row]));
        this.people = record.participants.filter((p) => !p.self).map((p) => p.name);
    }

    protected device(person: string) {
        return (
            this.speakers.isRoomDevice(person) ||
            this.record.seats?.microphones?.some((input) => input.deviceId && sameName(input.deviceId, person))
        );
    }

    evaluate(line: LineEvidence, earlier?: EvidenceFinding): EvidenceFinding | undefined {
        const eligible = this.speakers.eligibility.get(line.index);
        const local = this.speakers.paired?.localAt(line.index);
        if (
            local &&
            eligible?.channel.side === "mic" &&
            !earlier &&
            !this.device(local) &&
            eligible.choices.length === 1 &&
            sameName(eligible.choices[0]!, local) &&
            (!line.liveName || sameName(local, line.liveName)) &&
            !this.people.some((person) => sameName(person, line.label) && !sameName(person, local)) &&
            (!line.voice?.person || sameName(line.voice.person, local))
        ) {
            const caption = this.cues.get(line.index);
            if (!caption?.bounded || sameName(local, caption.person)) {
                return {
                    speaker: local,
                    confidence: 0.8,
                    activity: "paired",
                    rules: [MeetingRule.Channel, MeetingRule.Energy, MeetingRule.SpeakingIndicator],
                };
            }
        }
        if (
            eligible?.channel.side !== "call" ||
            earlier?.conflict ||
            earlier?.echo ||
            earlier?.rules.includes(MeetingRule.Voice)
        ) {
            return earlier;
        }
        const heard = this.heard.get(line.index);
        const signal = speakingStateFor({
            ...line,
            ignoredIndicator: this.speakers.assessment.ignored.has(line.index),
        });
        const active = signal.kind === "speaking" && signal.names.length === 1 ? signal.names[0] : undefined;
        const roster = active ? this.people.filter((name) => sameName(name, active)) : [];
        const person = roster.length === 1 ? roster[0] : undefined;
        const exact =
            heard?.verified && heard.fromSec === line.startSec && heard.toSec === line.endSec && heard.side === "call";
        const provider = this.people.some((name) => sameName(line.label, name));
        const caption = this.cues.get(line.index);
        const opposition = caption?.bounded && active && !sameName(caption.person, active);
        const agrees = person && (line.liveName ? sameName(line.liveName, person) : sameName(line.label, person));
        if (
            person &&
            agrees &&
            !opposition &&
            (!provider || sameName(line.label, person)) &&
            !line.tie &&
            !this.device(person) &&
            eligible.channel.strong &&
            eligible.channel.source === "both" &&
            eligible.choices.filter((name) => sameName(name, person)).length === 1 &&
            exact &&
            heard.kind === "single" &&
            heard.samples >= 16000 &&
            heard.group &&
            heard.opposite !== "speech" &&
            (!line.voice?.person || sameName(line.voice.person, person)) &&
            (!earlier?.speaker || sameName(earlier.speaker, person))
        ) {
            return {
                speaker: person,
                confidence: 0.8,
                rules: [
                    MeetingRule.Channel,
                    MeetingRule.SpeakingIndicator,
                    ...(line.liveName ? [MeetingRule.LiveName] : []),
                ],
                activity: "current",
                screen: caption?.frames,
            };
        }
        // A carried indicator is specifically missing information. A source
        // label must not become the fallback winner of a dispute with itself.
        const stale = signal.kind === "ignored" || (signal.kind === "unknown" && Object.keys(line.speaking).length > 0);
        const conflict =
            opposition ||
            (active && !agrees) ||
            (active && !sameName(line.label, active)) ||
            (exact && (heard.kind === "multiple" || heard.kind === "overlap")) ||
            !eligible.choices.some((name) => sameName(name, line.label));
        if (
            opposition ||
            (provider && (stale || conflict) && (!earlier?.speaker || sameName(earlier.speaker, line.label)))
        ) {
            return {
                candidates: eligible.choices,
                confidence: 0.4,
                rules: [MeetingRule.Channel],
                listen: true,
                activity: stale ? "stale" : "disputed",
                screen: caption?.frames,
                screenConflict: !!opposition,
            };
        }
        return earlier;
    }
}
