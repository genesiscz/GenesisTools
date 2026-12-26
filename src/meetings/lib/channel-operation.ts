import { meetingNamer } from "@genesiscz/utils/meetings/meeting-names";
import type { MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import {
    remoteSeatNames,
    roomSeatNames,
    seatsFingerprint,
    wholeMeetingRoomPeople,
} from "@genesiscz/utils/meetings/seats";
import { lineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { type ByChannelOptions, byChannelOptionsSchema, type ChannelLine, planByChannel } from "./by-channel";
import { callerActor, DecisionJournal } from "./decision-journal";
import { echoChangesSide } from "./energy";
import { OpenedMeeting } from "./opened-meeting";
import { rawMeeting } from "./raw";
import { onePersonNames, speakersFor } from "./speaker-eligibility";
import { assessIndicator } from "./speaker-indicator";

/** Evaluate the source line at its original index. A stuck indicator is assessed across the meeting. */
export async function lineEligibilityFor(opened: OpenedMeeting, index: number) {
    const meeting = await opened.meeting();
    if (!Number.isSafeInteger(index) || meeting.transcript[index]?.startSec === undefined) {
        throw new Error(`No timed transcript line ${index} in ${opened.record.id} (line indices start at 0).`);
    }
    const [evidence, energy, callStays] = await Promise.all([opened.evidence(), opened.energy(), opened.presence()]);
    const lines = lineEvidence(meeting.transcript, evidence ?? { segments: [], speaking: [] }, callStays, energy.share);
    const line = lines.find((row) => row.index === index);
    if (!line) {
        throw new Error(`No evidence span for transcript line ${index}.`);
    }
    const { participants, seats } = opened.record;
    const selfName = participants.find((person) => person.self)?.name ?? evidence?.selfName;
    const personName = onePersonNames(
        [
            ...participants.map((person) => person.name),
            ...roomSeatNames(seats),
            ...remoteSeatNames(seats),
            ...(callStays ?? []).map((stay) => stay.name),
        ],
        meetingNamer(opened.record, opened.peopleMerges)
    );
    const indicator = assessIndicator({ lines, selfName: selfName ?? "", roomPeople: wholeMeetingRoomPeople(seats) });
    return speakersFor(
        { index, fromSec: line.startSec, toSec: line.endSec },
        {
            ...line,
            devices: opened.roomDevices,
            seats,
            callStays,
            selfName,
            people: participants.map((person) => person.name),
            ignoredIndicator: indicator.ignored.has(index),
            ...(personName ? { personName } : {}),
        }
    );
}

/**
 * The channel evidence of a meeting; with a window, only the lines that start in it are measured. Each line's
 * microphone share is the calibrated one from the recording's audio when it was measured, as `evidence --raw` reads it.
 */
export async function channelEvidence(opened: OpenedMeeting, window?: { fromSec: number; toSec: number }) {
    const [config, meeting, evidence, energy] = await Promise.all([
        opened.config(),
        opened.meeting(),
        opened.evidence(),
        opened.energy(),
    ]);
    return rawMeeting({
        record: opened.record,
        meeting,
        evidence,
        channelLayout: energy.calibration?.layout,
        energyMicShare: energy.share,
        points: [],
        people: config.projects[opened.record.project ?? ""]?.match?.people,
        merges: opened.peopleMerges,
        ...(window ? { window } : {}),
    });
}

/**
 * Pass the measured share at full precision. Capture tags cannot authorize a channel assignment.
 * When echo removal changes sides, the channel alone cannot settle the speaker.
 */
export async function channelLines(opened: OpenedMeeting): Promise<ChannelLine[]> {
    const [meeting, evidence, energy] = await Promise.all([opened.meeting(), opened.evidence(), opened.energy()]);
    return lineEvidence(meeting.transcript, evidence ?? { segments: [], speaking: [] }, undefined, energy.share).map(
        (line) => ({
            index: line.index,
            fromSec: line.startSec,
            toSec: line.endSec,
            label: line.label,
            text: line.text,
            channel: {
                micShare: echoChangesSide(line) ? null : (line.energyMicRaw ?? line.energyMic ?? null),
            },
        })
    );
}

export async function attributeByChannel(options: {
    store: MeetingStore;
    record: MeetingRecord;
    input: ByChannelOptions;
}) {
    const input = byChannelOptionsSchema.parse(options.input);
    const open = input.dryRun ? OpenedMeeting.of : OpenedMeeting.forChange;
    const opened = open(options.store, options.record);
    const lines = await channelLines(opened);
    const plan = planByChannel({ lines, seats: options.record.seats, input, devices: opened.roomDevices });
    if (input.dryRun) {
        return { ...plan, dryRun: true };
    }
    const findings = [...plan.ranges, ...plan.targets, ...plan.questions];
    // A replacement applies even when the new plan found nothing: the old suggestions of this label go.
    if (findings.length === 0 && !input.replace) {
        return { ...plan, dryRun: false };
    }
    const decision = await new DecisionJournal({ store: options.store }).apply({
        meeting: options.record.id,
        actor: callerActor(),
        action: {
            kind: "add",
            findings,
            ...(input.replace ? { replace: { ...input.replace, label: input.label } } : {}),
            fence: { seats: seatsFingerprint(options.record.seats) },
        },
    });
    return { ...plan, dryRun: false, decision };
}
