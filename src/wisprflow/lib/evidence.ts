import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { isRosterControl } from "@genesiscz/utils/meetings/people";
import type { MeetingEvidence } from "@genesiscz/utils/meetings/sources";
import type { EvidenceSegment, SpeakingObservation } from "@genesiscz/utils/transcribe/evidence";
import { z } from "zod";
import { parseLive } from "./live";

const { log } = logger.scoped("wisprflow-evidence");

/**
 * The notice a call platform writes after a name in its roster when the person leaves or joins, in English and in
 * Czech ("Ann Lee left the meeting", "Ann Lee opustil(a) schůzku", "Ann Lee se připojil(a) ke schůzce").
 */
const ROSTER_NOTICES: ReadonlyArray<{ kind: "left" | "joined"; words: RegExp }> = [
    { kind: "left", words: /\s+(?:has\s+)?left the meeting\s*$/i },
    { kind: "joined", words: /\s+(?:has\s+)?joined the meeting\s*$/i },
    { kind: "left", words: /\s+(?:opustil(?:a|\(a\))?\s+schůzku|odeš(?:el|la)\s+ze\s+schůzky)\s*$/iu },
    { kind: "joined", words: /\s+se\s+připojil(?:a|\(a\))?\s+ke\s+schůzce\s*$/iu },
];

/** A roster name that is a leave or join notice: the notice's kind and the name without it. */
export function rosterNotice(raw: string): { kind: "left" | "joined"; name: string } | undefined {
    const text = raw.normalize("NFC");

    for (const notice of ROSTER_NOTICES) {
        if (notice.words.test(text)) {
            return { kind: notice.kind, name: text.replace(notice.words, "") };
        }
    }

    return undefined;
}

/**
 * Teams adds status text to a participant's name ("Bob Example External unfamiliar left the meeting"); the person is the
 * name before it.
 */
export function participantName(raw: string): string {
    const name = rosterNotice(raw)?.name ?? raw;
    return name.replace(/(?:\s+External)?(?:\s+unfamiliar)?\s*$/i, "").trim();
}

const observationLine = z.union([
    z.object({
        participant: z.object({
            pid: z.string(),
            name: z.string(),
            self: z.boolean().optional(),
            firstSeenMs: z.number().optional(),
        }),
    }),
    z.object({
        obs: z.object({
            tMs: z.number(),
            reason: z.string().optional(),
            speaking: z.array(z.string()).nullish(),
            muted: z.array(z.string()).nullish(),
        }),
    }),
    z.object({ meta: z.unknown() }),
]);

/**
 * `speakers.observations.ndjson`: Teams' speaking indicator about every 5 s. A failed read has no `speaking`. Teams
 * names the user by email; with `selfName` the user is called that instead.
 */
export function parseObservations(raw: string, selfName?: string): SpeakingObservation[] {
    const names = new Map<string, string>();
    const observations: SpeakingObservation[] = [];

    for (const row of raw.split("\n")) {
        if (!row.trim()) {
            continue;
        }

        const parsed = observationLine.safeParse(SafeJSON.parse(row, { strict: true }));

        if (!parsed.success) {
            continue;
        }

        const line = parsed.data;

        if ("participant" in line) {
            const rawName = participantName(line.participant.name);
            const name = line.participant.self && selfName ? selfName : rawName;
            names.set(line.participant.pid, isRosterControl(rawName) || isRosterControl(name) ? "" : name);
        } else if ("obs" in line) {
            const named = (pids: string[]) =>
                pids.map((pid) => names.get(pid) ?? pid).filter((name) => name && !isRosterControl(name));
            observations.push({
                tSec: line.obs.tMs / 1000,
                speaking: line.obs.reason ? [] : named(line.obs.speaking ?? []),
                ...(!line.obs.speaking || line.obs.reason ? { speakingUnknown: true } : {}),
                ...(line.obs.reason ? { reason: line.obs.reason } : {}),
                ...(line.obs.muted ? { muted: named(line.obs.muted) } : {}),
            });
        }
    }

    const sorted = observations.sort((a, b) => a.tSec - b.tSec);
    return sorted.map((observation, index) => ({
        ...observation,
        validUntilSec: Math.round(Math.min(observation.tSec + 10, sorted[index + 1]?.tSec ?? Infinity) * 1000) / 1000,
    }));
}

/**
 * The people of the call's roster. A row whose name is a notice ("Ann Lee left the meeting") is no person of its own:
 * its time is when the roster showed the notice, so the named person's stay ends (or starts) there. Read as a person,
 * such a row was someone present from the notice to the end of the call.
 */
export function parseRoster(raw: string, selfName?: string): NonNullable<MeetingEvidence["participants"]> {
    type Person = NonNullable<MeetingEvidence["participants"]>[number];
    const people: Person[] = [];
    const notices: Array<{ kind: "left" | "joined"; name: string; atSec: number }> = [];
    const keyOf = (name: string) => name.normalize("NFC").trim().toLowerCase();

    for (const row of raw.split("\n")) {
        if (!row.trim()) {
            continue;
        }
        const parsed = observationLine.safeParse(SafeJSON.parse(row, { strict: true }));
        if (!parsed.success || !("participant" in parsed.data)) {
            continue;
        }
        const person = parsed.data.participant;
        const rawName = participantName(person.name);
        const display = person.self && selfName ? selfName : rawName;
        if (isRosterControl(rawName) || isRosterControl(display)) {
            continue;
        }
        const notice = person.self ? undefined : rosterNotice(person.name);

        if (notice) {
            notices.push({
                kind: notice.kind,
                name: participantName(person.name),
                atSec: (person.firstSeenMs ?? 0) / 1000,
            });
            continue;
        }

        people.push({
            name: display,
            // A roster row without the field says nothing about self: no key, so a merge keeps a known marker.
            ...(person.self !== undefined ? { self: person.self } : {}),
            firstSeenSec: (person.firstSeenMs ?? 0) / 1000,
            from: ["platform-roster"],
        });
    }

    for (const notice of notices.sort((a, b) => a.atSec - b.atSec)) {
        let known = people.find((person) => keyOf(person.name) === keyOf(notice.name));

        if (!known) {
            // The roster never listed the person by the plain name: they are known only from the notice.
            known = { name: notice.name, from: ["platform-roster"] };
            people.push(known);
        }

        if (notice.kind === "joined") {
            const open = known.stays?.at(-1);

            if (known.stays && open?.toSec !== undefined) {
                // Back after a leave: a second stay.
                known.stays.push({ fromSec: notice.atSec, source: "platform-roster", confidence: 1 });
            } else if (!known.stays) {
                known.firstSeenSec = Math.min(known.firstSeenSec ?? notice.atSec, notice.atSec);
            }

            continue;
        }

        const stays = known.stays ?? [
            { fromSec: known.firstSeenSec ?? 0, source: "platform-roster" as const, confidence: 1 },
        ];
        const last = stays.at(-1);

        if (last && last.toSec === undefined && notice.atSec >= last.fromSec) {
            last.toSec = notice.atSec;
            last.leaveSource = "platform-roster";
        }

        known.stays = stays;
    }

    return people;
}

const metaSchema = z.object({ meta: z.object({ platform: z.string().optional() }) });

/** The call platform the observations came from, in Wispr's words (`teams`, `google_meet`); from the `meta` line. */
export function observationsPlatform(raw: string): string | undefined {
    for (const row of raw.split("\n")) {
        if (!row.includes('"meta"')) {
            continue;
        }

        const parsed = metaSchema.safeParse(SafeJSON.parse(row, { strict: true }));

        if (parsed.success && parsed.data.meta.platform) {
            return parsed.data.meta.platform;
        }
    }

    return undefined;
}

const tokensSchema = z.object({
    mic: z.object({ total_tokens: z.number() }),
    system: z.object({ total_tokens: z.number() }),
});

function readJson(path: string): unknown {
    return existsSync(path) ? SafeJSON.parse(readFileSync(path, "utf8")) : undefined;
}

/**
 * The raw evidence in a Wispr meeting folder (the app's own \`meetings/<id>\`, or an imported export): the channel of
 * every live segment (\`live.ndjson\`, on the same recording clock as the refined transcript), Teams' speaking
 * indicator, the token count per channel and the audio setup. Read-only; a missing file leaves its part empty.
 */
export function readEvidence(folder: string, selfName: string | undefined): MeetingEvidence {
    const files = existsSync(folder)
        ? readdirSync(folder).map((name) => ({ name, bytes: statSync(join(folder, name)).size }))
        : [];
    const livePath = join(folder, "live.ndjson");
    const segments: EvidenceSegment[] = existsSync(livePath)
        ? parseLive(readFileSync(livePath, "utf8")).flatMap((line) => {
              const source = line.speaker?.source;

              if ((source !== "mic" && source !== "system") || line.endRecordingMs === undefined) {
                  return [];
              }

              return [
                  {
                      startSec: line.startRecordingMs! / 1000,
                      endSec: line.endRecordingMs / 1000,
                      channel: source,
                      ...(line.text?.trim() ? { text: line.text.trim() } : {}),
                      ...(line.speaker?.id !== undefined ? { voiceId: line.speaker.id } : {}),
                      ...(source === "system" && line.speaker?.name
                          ? { liveName: participantName(line.speaker.name) }
                          : {}),
                  },
              ];
          })
        : [];
    const observationsPath = join(folder, "speakers.observations.ndjson");
    const observationsRaw = existsSync(observationsPath) ? readFileSync(observationsPath, "utf8") : "";
    const speaking = observationsRaw ? parseObservations(observationsRaw, selfName) : [];
    const platform = observationsRaw ? observationsPlatform(observationsRaw) : undefined;
    const tokens = tokensSchema.safeParse(readJson(join(folder, "native-language-evidence.json")));
    const devices = z.record(z.string(), z.unknown()).safeParse(readJson(join(folder, "audio-devices.json")));
    log.debug(
        { folder, segments: segments.length, observations: speaking.length, files: files.length },
        "evidence read"
    );

    return {
        ...(selfName ? { selfName } : {}),
        ...(platform ? { platform } : {}),
        segments,
        speaking,
        participants: parseRoster(observationsRaw, selfName),
        ...(tokens.success
            ? { tokens: { mic: tokens.data.mic.total_tokens, system: tokens.data.system.total_tokens } }
            : {}),
        ...(devices.success ? { devices: devices.data } : {}),
        ...(existsSync(join(folder, "upload.ogg")) ? { audioPath: join(folder, "upload.ogg") } : {}),
        files,
    };
}
