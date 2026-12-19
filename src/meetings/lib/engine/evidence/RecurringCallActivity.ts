import { sha256Json } from "@genesiscz/utils/hash";
import { nameKey } from "@genesiscz/utils/meetings/people";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import type { LineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { echoChangesSide } from "../../energy";
import { speakingStateFor } from "../../speaker-eligibility";
import type { EvidenceFinding } from "../../speaker-evidence";
import type { Hearing } from "../input/RecordingObservations";
import { CallActivity } from "./CallActivity";
import { persistent } from "./RecordingSupport";

/** Within one recording, a consistent voice can corroborate an independently
 * supplied line name during a gap in the indicator. A cluster never supplies
 * a missing name, and a continuation never becomes another anchor. */
export class RecurringCallActivity extends CallActivity {
    private readonly anchors = new Map<string, string>();

    /** The same acoustic group can span two different sets of people. Only observations that
     * could distinguish the current alternatives can corroborate an otherwise unobserved name. */
    private anchorKey(row: Hearing): string {
        const names = this.speakers.eligibility.get(row.index)?.choices ?? [];
        return sha256Json([row.group, names.map(nameKey).sort()]);
    }

    protected anchor(row: Hearing) {
        return row.group && this.anchors.get(this.anchorKey(row));
    }

    constructor(...args: ConstructorParameters<typeof CallActivity>) {
        super(...args);
        const [{ record, speakers }] = args;
        if (record.join || record.recordedBy || record.speakers.assignments?.length) {
            return;
        }
        const groups = new Map<string, { person: string; rows: Hearing[] }>();
        const conflicts = new Set<string>();
        for (const line of speakers.observations()) {
            const row = this.heard.get(line.index);
            if (
                !row?.verified ||
                row.side !== "call" ||
                row.kind !== "single" ||
                !row.group ||
                row.fromSec !== line.startSec ||
                row.toSec !== line.endSec ||
                line.tie ||
                speakers.assessment.ignored.has(line.index) ||
                // The attribution judge holds these for a channel conflict, so they anchor nothing.
                (row.opposite === "speech" && echoChangesSide(line))
            ) {
                continue;
            }
            const signal = speakingStateFor(line);
            if (signal.kind !== "speaking" || signal.names.length !== 1) {
                continue;
            }
            const person = this.people.find((p) => sameName(p, signal.names[0]!));
            if (!person) {
                continue;
            }
            const group = groups.get(row.group) ?? { person, rows: [] };
            groups.set(row.group, group);
            if (!sameName(group.person, person)) {
                conflicts.add(row.group);
                continue;
            }
            if (line.liveName && super.evaluate(line)?.activity === "current") {
                group.rows.push(row);
            }
        }
        for (const [id, group] of groups) {
            if (conflicts.has(id) || !persistent(group.rows)) {
                continue;
            }
            const byRoster = new Map<string, Hearing[]>();
            for (const row of group.rows) {
                const key = this.anchorKey(row);
                const same = byRoster.get(key) ?? [];
                same.push(row);
                byRoster.set(key, same);
            }
            for (const [key, observations] of byRoster) {
                if (persistent(observations)) {
                    this.anchors.set(key, group.person);
                }
            }
        }
    }

    override evaluate(line: LineEvidence, earlier?: EvidenceFinding): EvidenceFinding | undefined {
        const original = super.evaluate(line, earlier);
        const row = this.heard.get(line.index);
        const person = row && this.anchor(row);
        if (
            !row ||
            !person ||
            original?.activity === "current" ||
            original?.activity === "disputed" ||
            earlier?.echo ||
            earlier?.conflict ||
            earlier?.rules.includes(MeetingRule.Voice) ||
            (earlier?.speaker && !sameName(earlier.speaker, person))
        ) {
            return original;
        }

        const eligible = this.speakers.eligibility.get(line.index);
        const caption = this.cues.get(line.index);
        const observed = Object.keys(line.speaking).filter((name) => line.speaking[name]! > 0);
        const provider = this.record.participants.find((p) => sameName(p.name, line.label));
        if (
            row.side !== "call" ||
            !row.verified ||
            row.kind !== "single" ||
            row.samples < 16000 ||
            row.fromSec !== line.startSec ||
            row.toSec !== line.endSec ||
            (row.opposite !== "clear" && row.opposite !== "edge") ||
            eligible?.channel.side !== "call" ||
            eligible.channel.source !== "both" ||
            !eligible.channel.strong ||
            eligible.choices.filter((name) => sameName(name, person)).length !== 1 ||
            this.speakers.assessment.ignored.has(line.index) ||
            line.tie ||
            this.device(person) ||
            (line.voice?.person && !sameName(line.voice.person, person)) ||
            (caption?.bounded && !sameName(caption.person, person)) ||
            observed.some((name) => !sameName(name, person)) ||
            !line.liveName ||
            !sameName(line.liveName, person) ||
            (provider && !sameName(provider.name, person))
        ) {
            return original;
        }
        return {
            speaker: person,
            activity: "recurring",
            confidence: 0.75,
            rules: [MeetingRule.Channel, MeetingRule.LiveName],
        };
    }
}
