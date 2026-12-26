import { expect, test } from "bun:test";
import { meetingRecordSchema } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { type LineEvidence, lineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { guardedSpeakerReview, guardSpeakerAttribution } from "./engine/evidence/attribution";
import type { SpeakerFacts } from "./speaker-eligibility";
import { type EvidenceFinding, LineSpeakers } from "./speaker-evidence";

// Load inside each case so that the orchestrator's base replay reports each missing eligibility check separately.
const eligibility = () => import("./speaker-eligibility");
const room = "Quill Example";
const remote = "Lark Example";
const guest = "Finch Example";
const desk = "Table input";
const line = { index: 0, fromSec: 20, toSec: 21 };
const facts: SpeakerFacts = {
    people: [room, remote, guest],
    seats: { room: [room], remote: [{ name: remote }] },
    callStays: [room, remote, guest].map((name) => ({ name, fromSec: 0, toSec: 80 })),
    speaking: {},
};

test("where the recorder and the sound disagree, only a clear sound says where to listen", async () => {
    const { energySideFor } = await eligibility();
    for (const [readings, side] of [
        [{ micShare: 0, energyMic: 1 }, "mic"],
        [{ micShare: 0.7, energyMic: 0.2 }, "call"],
        [{ micShare: 0.7, energyMic: 0.21 }, undefined],
        // The raw share is the sound as recorded: the shares without echo leave out the lines that need this answer.
        [{ micShare: 0, energyMic: 0.6, energyMicRaw: 0.9 }, "mic"],
        [{ micShare: 0, energyMic: 0.9, energyMicRaw: 0.6 }, undefined],
        // A line with a channel keeps it, and a line without the recorder's segments has the sound's own answer.
        [{ micShare: 0.9, energyMic: 0.9 }, undefined],
        [{ energyMic: 0.9 }, undefined],
        [{ energyMicRaw: 0.9 }, undefined],
        [{ micShare: 0.5 }, undefined],
        [{}, undefined],
    ] as const) {
        expect(energySideFor(readings)).toBe(side);
    }
});

test("the recorder's own words choose where to listen before the sound, and a disagreement chooses nothing", async () => {
    const { guessSideFor } = await eligibility();
    const quiet = { micShare: 0.7, energyMic: 0.4 };
    const onCall = { micShare: 0.7, energyMic: 0.1 };
    const said = (mic: number, call: number, words = 5) => ({ words, mic, call });
    for (const [readings, words, chosen] of [
        [quiet, said(0.1, 0.9), { side: "call", channel: "words" }],
        [quiet, said(0.9, 0.2), { side: "mic", channel: "words" }],
        [onCall, said(0, 1), { side: "call", channel: "words" }],
        // Both channels hold the words (an echo), neither does, or the line is too short: the sound decides alone.
        [onCall, said(0.8, 0.9), { side: "call", channel: "energy" }],
        [onCall, said(0.2, 0.55), { side: "call", channel: "energy" }],
        [onCall, said(0, 1, 2), { side: "call", channel: "energy" }],
        [onCall, undefined, { side: "call", channel: "energy" }],
        [quiet, said(0, 1, 2), undefined],
        [onCall, said(1, 0), undefined],
        [onCall, said(1, 0, 1), undefined],
        // A line with a channel keeps it.
        [{ micShare: 0.9, energyMic: 0.9 }, said(0, 1), undefined],
        [{}, said(0, 1), undefined],
    ] as const) {
        expect(guessSideFor(readings, words)).toEqual(chosen);
    }
});

test("channel provenance and the call-majority and naming thresholds agree on a complete line", async () => {
    const { speakersFor, isPredominantlyCall, isStrongCallForNaming } = await eligibility();
    for (const [readings, side, source, majority, strong] of [
        [{ micShare: 0.35 }, "call", "segments", true, true],
        [{ energyMic: 0.350001 }, "call", "energy", true, false],
        [{ energyMic: 0.49999 }, "call", "energy", true, false],
        [{ micShare: 0.5 }, "mixed", "segments", false, false],
        [{}, "unknown", "none", false, false],
        [{ energyMic: 0.2, micShare: 0.7 }, "mixed", "both", false, false],
        [{ energyMic: 0.7, micShare: 0.2 }, "mixed", "both", false, false],
        [{ energyMic: Number.NaN, micShare: 0.25 }, "call", "segments", true, true],
        [{ energyMic: 0.1, micShare: 0.4 }, "call", "both", true, false],
        // An uncalibrated recording: the raw energy only breaks the segments' side, never decides one.
        [{ micShare: 0.7, energyMicRaw: 0.01 }, "mixed", "both", false, false],
        [{ micShare: 0, energyMicRaw: 0.56 }, "mixed", "both", false, false],
        [{ micShare: 0.2, energyMicRaw: 0.3 }, "call", "segments", true, true],
        [{ micShare: 0.3, energyMicRaw: 0.5 }, "call", "segments", true, true],
        [{ energyMicRaw: 0.1 }, "unknown", "none", false, false],
        [{ energyMic: 0.3, micShare: 0.2, energyMicRaw: 0.9 }, "call", "both", true, true],
    ] as const) {
        const result = speakersFor(line, { ...facts, ...readings, muted: [remote] });
        expect(result.channel).toMatchObject({ side, source });
        expect(isPredominantlyCall(result.channel)).toBe(majority);
        expect(isStrongCallForNaming(result.channel)).toBe(strong);
        expect(result.choices.includes(remote)).toBe(!majority);
        expect(result.reviewOnly).toBe(true);
    }
});

test("an uncalibrated line whose raw energy contradicts its segments excludes nobody by occupancy", async () => {
    const { speakersFor } = await eligibility();
    // Mic segments, but the microphone barely heard the line: the remote voice stays a choice.
    const quietMic = speakersFor(line, { ...facts, micShare: 0.7, energyMicRaw: 0.01 });
    expect(quietMic.channel).toMatchObject({ side: "mixed", strong: false });
    expect(quietMic.choices).toEqual(expect.arrayContaining([room, remote]));
    expect(quietMic.reviewOnly).toBe(true);
    // Call segments, but the microphone carried most of the energy: the room voice stays a choice.
    const loudMic = speakersFor(line, { ...facts, micShare: 0, energyMicRaw: 0.56 });
    expect(loudMic.choices).toEqual(expect.arrayContaining([room, remote]));
    // Agreeing raw energy keeps the segments' decision: the remote voice is outside the microphone's occupancy.
    const sureMic = speakersFor(line, { ...facts, micShare: 0.98, energyMicRaw: 0.98 });
    expect(sureMic.choices).toEqual([room]);
    expect(sureMic.excluded.map((row) => row.person)).toContain(remote);
});

test("guarded seat evidence needs calibrated energy and undisputed sole occupancy", async () => {
    const { seatSupportsName, speakersFor } = await eligibility();
    const measured = (micShare: number, energyMic?: number) =>
        seatSupportsName(speakersFor(line, { ...facts, micShare, energyMic }), energyMic);
    expect(measured(0.51)).toBe(false);
    expect(measured(0.51, 0.9)).toBe(false);
    expect(measured(0.9)).toBe(false);
    expect(measured(0.9, 0.1)).toBe(false);
    expect(measured(0.9, 0.9)).toBe(true);
    const mute = { micShare: 0.05, energyMic: 0.05, muted: [guest] };
    const survivor = speakersFor(line, { ...facts, ...mute });
    expect(survivor.choices).toEqual([remote]);
    expect(seatSupportsName(survivor, mute.energyMic)).toBe(false);
});

test("guarded attribution can use new positive indicator evidence only at its source target", () => {
    const instant = "2026-11-02T15:00:00Z";
    const transcript = [0, 15].map((startSec) => ({
        speaker: "S1",
        text: "A distinct utterance.",
        startSec,
        endSec: startSec + 5,
    }));
    const meeting = {
        sourceMeetingId: "fixture",
        start: instant,
        title: "Planning",
        transcript,
        participants: [],
        speakers: [],
        folders: [],
    };
    const record = meetingRecordSchema.parse({
        id: "2026-11-02_15-00-planning",
        start: instant,
        title: meeting.title,
        createdAt: instant,
        createdBy: "new",
        seats: facts.seats,
    });
    const observed = (tSec: number) =>
        new LineSpeakers({
            meeting,
            record,
            presence: facts.callStays?.map(({ name, fromSec, toSec = Infinity }) => ({ name, fromSec, toSec })),
            lines: lineEvidence(transcript, {
                segments: [{ startSec: 0, endSec: 20, channel: "system" }],
                speaking: [{ tSec, speaking: [remote] }],
            }),
        });
    const item = {
        id: "i1",
        kind: "speaker-range" as const,
        status: "suggested" as const,
        label: "S1",
        speaker: remote,
        fromSec: 15,
        toSec: 15,
        confidence: 0.95,
        rules: [MeetingRule.SpeakingIndicator],
        suggestedAt: instant,
        evidence: { transcriptLine: 1 },
    };
    const provisional = guardSpeakerAttribution(item, observed(0));
    expect(guardedSpeakerReview(provisional)).toBe(true);
    const supported = guardSpeakerAttribution(provisional, observed(15));
    expect(guardedSpeakerReview(supported)).toBe(false);
    expect(supported).toMatchObject({
        id: item.id,
        speaker: remote,
        confidence: 0.95,
        evidence: { reviewOnly: false },
    });
    const disputed = guardSpeakerAttribution(
        { ...item, evidence: { ...item.evidence, labelConflict: true } },
        observed(15)
    );
    expect(guardedSpeakerReview(disputed)).toBe(true);
});

test("a muted room voice remains eligible on the mic before, during and after its call stay", async () => {
    const { speakersFor } = await eligibility();
    const input = { ...facts, callStays: [{ name: room, fromSec: 10, toSec: 15 }], muted: [room] };
    for (const fromSec of [8, 10, 14, 15, 20]) {
        const span = { ...line, fromSec, toSec: fromSec + 1 };
        expect(speakersFor(span, { ...input, micShare: 1 }).choices).toEqual([room]);
        const call = speakersFor(span, { ...input, micShare: 0 });
        expect(call.choices).toEqual([remote, guest]);
        expect(call.excluded.map((x) => x.person)).toContain(room);
    }
});

test("two close yes turns on distinct inputs keep independent choices with an unmuted or unread room laptop", async () => {
    const { speakersFor } = await eligibility();
    const turns = [
        { ...line, text: "yes", micShare: 0.9 },
        { index: 1, fromSec: 20.16, toSec: 21.16, text: "yes", micShare: 0.1 },
    ];
    for (const muted of [[], undefined]) {
        expect(turns.map((turn) => speakersFor(turn, { ...facts, micShare: turn.micShare, muted }).choices)).toEqual([
            [room],
            [remote, guest],
        ]);
    }
});

test("a mapped transmitting account offers only its human occupants regardless of their personal call state", async () => {
    const { speakersFor } = await eligibility();
    const other = "Pip Example";
    const input: SpeakerFacts = {
        ...facts,
        people: [room, desk, guest, other],
        seats: {
            room: [room, { name: other, fromSec: 12, toSec: 40 }],
            remote: [{ name: guest }],
            microphones: [{ id: "table", deviceId: desk, people: [room, other] }],
        },
        callStays: [
            { name: desk, fromSec: 10, toSec: 50 },
            { name: room, fromSec: 0, toSec: 10 },
        ],
        energyMic: 0.1,
        muted: [room, other],
        speaking: { [desk]: 1 },
    };
    const call = speakersFor(line, input);
    expect(call.choices).toEqual([room, other]);
    expect(call.reviewOnly).toBe(true);
    expect(speakersFor(line, { ...input, endpoint: "table", speaking: {} }).choices).toEqual([room, other]);
    expect(speakersFor(line, { ...input, muted: [desk] }).choices).toEqual([]);
    expect(speakersFor({ ...line, fromSec: 49, toSec: 51 }, input).choices).toEqual([]);
    expect(speakersFor({ ...line, fromSec: 39, toSec: 41 }, input)).toMatchObject({
        choices: [room],
        reviewOnly: true,
    });
    for (const loss of [{ speakingUnknown: true }, { ignoredIndicator: true }]) {
        expect(speakersFor(line, { ...input, ...loss }).choices).toEqual([guest]);
    }
    expect(speakersFor(line, { ...input, energyMic: 1, endpoint: "unmapped-input" }).choices).toEqual([]);
});

test("occluded and ignored speaking observations are distinct from known silence and a known speaker", async () => {
    const { speakingStateFor } = await eligibility();
    expect(speakingStateFor({ speaking: {} })).toEqual({ kind: "empty" });
    expect(speakingStateFor({ speaking: {}, speakingUnknown: true })).toEqual({ kind: "unknown" });
    expect(speakingStateFor({ speaking: { [remote]: 2 }, ignoredIndicator: true })).toEqual({ kind: "ignored" });
    expect(speakingStateFor({ speaking: { [remote]: 2 } })).toEqual({ kind: "speaking", names: [remote] });
});

test("J7 routes a book-mapped account to the room occupants and never treats its mute as a personal mute", async () => {
    const { speakersFor } = await eligibility();
    const account = "Boardroom PC";
    const input: SpeakerFacts = {
        ...facts,
        people: [room, account, guest],
        seats: {
            room: [room, account],
            remote: [{ name: guest }],
            microphones: [{ id: "table", people: [room, account] }],
        },
        devices: [{ account, group: "table" }],
        speaking: { [account]: 1 },
        micShare: 0,
    };
    expect(speakersFor(line, { ...input, muted: [room] }).choices).toEqual([room]);
    expect(speakersFor(line, { ...input, muted: [account] }).choices).toEqual([]);
    expect(speakersFor(line, { ...input, micShare: 1, muted: [account] }).choices).toEqual([room]);
    expect(
        speakersFor(line, { ...input, devices: [{ account }], seats: { room: [room], remote: [] } }).choices
    ).toEqual([room]);
    expect(speakersFor(line, { ...input, devices: [{ account, group: "absent" }] }).choices).toEqual([]);
    expect(speakersFor(line, { ...input, devices: [], seats: undefined }).choices).toContain(account);
    const otherAccount = "Boardroom PC (Guest)";
    expect(
        speakersFor(line, {
            ...input,
            people: [account, otherAccount],
            speaking: {},
            muted: [account],
            seats: {
                room: [room],
                remote: [{ name: otherAccount }],
                microphones: [{ id: "table", deviceId: account, people: [room] }],
            },
        }).choices
    ).toContain(otherAccount);
});

test("room and call choices use the whole half-open seat and attendance intervals", async () => {
    const { speakersFor } = await eligibility();
    const input: SpeakerFacts = {
        people: [room, remote],
        speaking: {},
        seats: { room: [{ name: room, fromSec: 60, toSec: 120 }], remote: [{ name: room, toSec: 60 }] },
        callStays: [
            { name: room, fromSec: 0, toSec: 80 },
            { name: remote, fromSec: 50, toSec: 60 },
            { name: remote, fromSec: 61, toSec: 75 },
        ],
    };
    const choices = (fromSec: number, toSec: number, micShare: number) =>
        speakersFor({ index: 0, fromSec, toSec }, { ...input, micShare }).choices;
    expect(choices(59, 60, 0)).toEqual([room, remote]);
    expect(choices(59, 61, 1)).toEqual([]);
    expect(choices(59, 61, 0)).toEqual([]);
    expect(choices(60, 61, 1)).toEqual([room]);
    expect(choices(60, 61, 0)).toEqual([]);
    expect(choices(90, 91, 1)).toEqual([room]);
    expect(choices(120, 121, 1)).toEqual([]);
});

test("a quiet roster guest returns after unmute, positive speaking, expiry or a line crossing the mute boundary", async () => {
    const { speakersFor } = await eligibility();
    const starts = [1, 4, 5, 10, 598, 605, 609, 611, 615, 620];
    const lines = lineEvidence(
        starts.map((startSec) => ({ startSec, speaker: "S1", text: "Yes" })),
        {
            segments: [{ startSec: 0, endSec: 700, channel: "system" }],
            speaking: [
                { tSec: 0, speaking: [], muted: [guest] },
                { tSec: 3, speaking: [], speakingUnknown: true },
                { tSec: 5, speaking: [guest] },
                { tSec: 10, speaking: [], muted: [guest] },
                { tSec: 615, speaking: [], muted: [guest] },
                { tSec: 617, speaking: [], muted: [] },
            ],
        }
    );
    const offer = lines.map((row) =>
        speakersFor(
            { index: row.index, fromSec: row.startSec, toSec: row.endSec },
            {
                ...row,
                people: [remote, guest],
            }
        )
    );
    expect(offer.map((result) => result.choices.includes(guest))).toEqual([
        false,
        false,
        true,
        false,
        false,
        false,
        true,
        true,
        true,
        true,
    ]);
    expect(offer.every((result) => result.reviewOnly)).toBe(true);
});

test("a recurring personal input needs corroboration and loses it on a shared microphone or conflicting playback", async () => {
    const { supportForRecord } = await import("./engine/evidence/RecordingSupport");
    const now = "2026-03-01T10:00:00Z";
    const record = meetingRecordSchema.parse({
        id: "case",
        title: "Example",
        start: now,
        createdAt: now,
        createdBy: "new",
        participants: [
            { name: room, self: true, from: ["platform-roster"] },
            { name: remote, from: ["platform-roster"] },
        ],
    });
    const rows = Array.from({ length: 16 }, (_, index) => ({
        index,
        startSec: index * 8,
        endSec: index * 8 + 5,
        label: "Voice",
        text: "A full sentence.",
        speaking: {},
        micShare: index < 12 ? 1 : 0,
        energyMic: index < 12 ? 0.98 : 0.01,
        energyMicRaw: index < 12 ? 0.99 : 0.01,
        echoOfCall: 0,
    }));
    const heard = rows.slice(0, 12).map((row) => ({
        index: row.index,
        fromSec: row.startSec,
        toSec: row.endSec,
        kind: "single" as const,
        side: "mic" as const,
        group: "g",
        verified: true,
        samples: 48000,
        seconds: 60,
        share: 0.92,
        digest: "e".repeat(64),
    }));
    const input = { record, lines: rows, heard };
    const { microphoneQuestion } = await import("./voice-readiness");
    expect(microphoneQuestion(record, heard)).toContain("--room-only");
    expect(microphoneQuestion(record, heard.slice(0, 3))).toBeUndefined();
    expect(microphoneQuestion({ ...record, seats: { room: [room, guest], remote: [] } }, heard)).toBeUndefined();
    expect(
        microphoneQuestion(
            record,
            heard.map((h) => ({ ...h, verified: false }))
        )
    ).toBeUndefined();
    expect(
        microphoneQuestion(
            record,
            heard.map((h) => ({ ...h, kind: "echo" as const }))
        )
    ).toBeUndefined();
    expect(supportForRecord(input).get(0)?.person).toBe(room);
    const overSpeech = heard.map((h) => ({ ...h, opposite: "speech" as const }));
    expect(supportForRecord({ ...input, heard: overSpeech }).size).toBe(0);
    const minor = {
        record,
        lines: rows.map((row) => (row.index === 0 ? { ...row, micShare: 0.84, energyMic: 0.96 } : row)),
        heard: heard.map((h) => ({ ...h, opposite: "edge" as const })),
    };
    expect(supportForRecord(minor).get(0)?.person).toBe(room);
    const change = (patch: Partial<import("./engine/input/RecordingObservations").Hearing>) =>
        supportForRecord({ ...minor, heard: minor.heard.map((row) => (row.index ? row : { ...row, ...patch })) }).has(
            0
        );
    expect(change({ opposite: "clear" })).toBe(true);
    for (const patch of [
        { opposite: undefined },
        { opposite: "speech" },
        { kind: "multiple" },
        { kind: "echo" },
        { kind: "overlap" },
        { group: "other" },
        { fromSec: 0.01 },
        { samples: 3000 },
        { verified: false },
    ] as const) {
        expect(change(patch)).toBe(false);
    }
    for (const patch of [
        { energyMicRaw: 0.32 },
        { micShare: 0.42 },
        { liveName: remote },
        { tie: true },
        { echoOfCall: 0.31 },
    ]) {
        expect(
            supportForRecord({ ...minor, lines: minor.lines.map((l) => (l.index ? l : { ...l, ...patch })) }).has(0)
        ).toBe(false);
    }
    // A group cannot bootstrap itself from weak lines.
    expect(
        supportForRecord({ ...minor, lines: minor.lines.map((l) => (l.index < 12 ? { ...l, micShare: 0.84 } : l)) })
            .size
    ).toBe(0);
    expect(supportForRecord({ ...input, heard: heard.map((row) => ({ ...row, verified: false })) }).size).toBe(0);
    expect(supportForRecord({ ...input, heard: heard.map((row) => ({ ...row, share: 0.6 })) }).size).toBe(0);
    expect(supportForRecord({ ...input, lines: rows.map((row) => ({ ...row, echoOfCall: 0.8 })) }).size).toBe(0);
    expect(supportForRecord({ ...input, lines: rows.slice(0, 12) }).size).toBe(0);
    expect(
        supportForRecord({ ...input, record: { ...record, recordedBy: { owner: false, from: "other-device" } } }).size
    ).toBe(0);
    expect(supportForRecord({ ...input, record: { ...record, seats: { room: [room, guest], remote: [] } } }).size).toBe(
        0
    );
    expect(supportForRecord({ ...input, heard: heard.map((row) => ({ ...row, kind: "overlap" })) }).size).toBe(0);
});

test("a control captured as the recorder is never offered as a person on an old meeting", async () => {
    const { speakersFor } = await eligibility();
    const status = "Has control of production tools";
    const result = speakersFor(line, {
        people: [room, status],
        selfName: status,
        speaking: {},
        seats: { room: [room, status], remote: [] },
        micShare: 1,
        energyMic: 1,
    });
    expect(result.choices).toEqual([room]);
    expect(result.excluded).toContainEqual({ person: status, reason: "The platform reported a call control." });
});

test("two names the meeting shows as one person are one candidate, and a name with no second spelling stays", async () => {
    const { speakersFor, onePersonNames } = await eligibility();
    const account = "quill@example.com";
    const twin = "Lark Example Guest";
    const shown = (name: string) => (name === account ? room : name === twin ? remote : name === "Q" ? room : name);
    const names = [room, remote, account, twin];
    const personName = onePersonNames(names, shown)!;
    expect([...names, guest].map(personName)).toEqual([room, remote, room, remote, guest]);
    // The shown name stands when the meeting holds it; else the first spelling that is not an account.
    expect(["Q", room, account].map(onePersonNames([account, "Q", room], shown)!)).toEqual([room, room, room]);
    expect(["Q", account].map(onePersonNames([account, "Q"], shown)!)).toEqual(["Q", "Q"]);
    // No second spelling of a person in the meeting: nothing is renamed, whatever the merge would show.
    expect(onePersonNames(["Q", remote], shown)).toBeUndefined();

    const input: SpeakerFacts = {
        people: names,
        seats: { room: [room, { name: account, fromSec: 10 }], remote: [{ name: remote }, { name: twin }] },
        callStays: [account, remote, twin].map((name) => ({ name, fromSec: 0, toSec: 80 })),
        speaking: {},
    };
    // Unfolded, the user's own microphone has two "people", and the call side offers one remote person twice.
    expect(speakersFor(line, { ...input, micShare: 1 }).choices).toEqual([room, account]);
    expect(speakersFor(line, { ...input, micShare: 0 }).choices).toEqual([remote, twin]);

    const mic = speakersFor(line, { ...input, micShare: 1, personName });
    expect(mic).toMatchObject({ choices: [room], reviewOnly: false });
    const call = speakersFor(line, { ...input, micShare: 0, personName });
    expect(call.choices).toEqual([remote]);
    // The account's seat starts at 10 s, the name's seat covers the meeting: together they cover a line before it.
    expect(speakersFor({ ...line, fromSec: 2, toSec: 3 }, { ...input, micShare: 1, personName }).choices).toEqual([
        room,
    ]);
});

test("the current pass's echo and each line's own confidence hold a saved name a range mean would release", async () => {
    const { CorroboratedAttribution } = await import("./engine/evidence/CorroboratedAttribution");
    const now = "2026-03-01T10:00:00Z";
    const record = meetingRecordSchema.parse({
        id: "case",
        title: "Example",
        start: now,
        createdAt: now,
        createdBy: "new",
        participants: [{ name: room, self: true, from: ["platform-roster"] }],
    });
    const line = {
        index: 0,
        startSec: 0,
        endSec: 5,
        label: "Voice",
        text: "A full sentence.",
        speaking: {},
        micShare: 1,
        energyMic: 0.98,
        energyMicRaw: 0.99,
    };
    const speakers = new LineSpeakers({
        record,
        lines: [line],
        selfName: room,
        meeting: {
            title: "Example",
            start: now,
            sourceMeetingId: "test",
            speakers: [],
            folders: [],
            participants: record.participants,
            transcript: [{ speaker: "Voice", startSec: 0, endSec: 5, text: line.text }],
        },
    });
    class Recurring extends (await import("./engine/evidence/CallActivity")).CallActivity {
        override evaluate(_line: LineEvidence, earlier?: EvidenceFinding): EvidenceFinding | undefined {
            return earlier?.echo
                ? undefined
                : { speaker: room, activity: "recurring", confidence: 0.75, rules: [MeetingRule.Channel] };
        }
    }
    const policy = new CorroboratedAttribution();
    const context = {
        speakers,
        activity: new Recurring({ record, speakers, hearings: [] }),
        support: new Map([
            [0, { person: room, basis: "personal-input" as const, observation: { group: "g" } as never }],
        ]),
    };
    const item = (evidence: Record<string, unknown>) => ({
        kind: "speaker-range" as const,
        status: "suggested" as const,
        label: "Voice",
        fromSec: 0,
        toSec: 0,
        speaker: room,
        confidence: 0.95,
        rules: [MeetingRule.Channel, MeetingRule.Energy],
        evidence: { transcriptLine: 0, ...evidence },
    });
    const recurring = item({ callActivity: "recurring", reviewOnly: true });
    expect(policy.judge(recurring, context).evidence?.reviewOnly).toBe(false);
    const echoed = new Map([[0, { confidence: 0.75, echo: true }]]);
    expect(policy.judge(recurring, { ...context, findings: echoed }).evidence?.reviewOnly).toBe(true);

    const supported = item({ recordingSupport: "g" });
    expect(policy.judge(supported, context).evidence?.reviewOnly).toBe(false);
    const weak = new Map([[0, { confidence: 0.7 }]]);
    expect(policy.judge(supported, { ...context, findings: weak }).evidence?.reviewOnly).toBe(true);
});

test("a muted account leaves a person who is in the call with a second account a candidate", async () => {
    const { speakersFor } = await eligibility();
    const [work, personal] = ["work@shop", "personal@shop"];
    const stay = (name: string, toSec = 80) => ({ name, fromSec: 0, toSec });
    const choices = (muted: string[], callStays = [stay(work), stay(personal)]) =>
        speakersFor(line, {
            people: [remote],
            micShare: 0,
            energyMic: 0,
            speaking: {},
            callStays,
            muted,
            personName: (name) => (name === work || name === personal ? remote : name),
        }).choices;
    expect(choices([work])).toEqual([remote]);
    expect(choices([work, personal])).toEqual([]);
    // The second account had left before the line, so it cannot carry the voice.
    expect(choices([work], [stay(work), stay(personal, 10)])).toEqual([]);
});

test("a call that sounds while everybody on it is muted has an out-of-date mute list", async () => {
    const { speakersFor } = await eligibility();
    const onCall = { ...facts, micShare: 0.02, energyMic: 0.02 };

    expect(speakersFor(line, { ...onCall, muted: [remote] }).choices).toEqual([guest]);

    const everybody = speakersFor(line, { ...onCall, muted: [remote, guest] });
    expect(everybody.choices).toEqual([remote, guest]);
    expect(everybody.reviewOnly).toBe(true);
});

test("the first reading of the roster is no join time, and a later one is", async () => {
    const { baselineStays, storedPresentAt } = await import("./person-stays");
    const seen = (name: string, firstSeenSec: number, self = false) => ({
        name,
        self,
        firstSeenSec,
        from: ["platform-roster"],
        stays: [{ fromSec: firstSeenSec, source: "platform-roster", confidence: 1 }],
    });
    const record = meetingRecordSchema.parse({
        id: "late-roster",
        title: "Test",
        start: "2026-02-02T10:00:00.000Z",
        createdAt: "2026-02-02T10:00:00.000Z",
        createdBy: "new",
        participants: [seen(room, 2598, true), seen(remote, 2598), seen(guest, 2700)],
    });

    expect(baselineStays(record, room)?.[0]?.stay.fromSec).toBe(0);
    expect(storedPresentAt(record, remote, 60)).toBe(true);
    expect(storedPresentAt(record, guest, 60)).toBe(false);
});
