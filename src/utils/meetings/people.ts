import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { MeetingsConflictError } from "./conflict";

const isoTime = z.string().min(1);

/** The id Teams gives a bot in a call (a recorder, a note taker). It stands in the name when the bot has none. */
const TEAMS_BOT = /^28:[0-9a-f-]{36}$/iu;

/** Some call clients emit participant-shaped rows for controls and for bots. Neither is ever a speaker. */
export function isRosterControl(value: string): boolean {
    const name = value.trim().replace(/\s+/gu, " ");
    return /^has control of production tools$/iu.test(name) || TEAMS_BOT.test(name);
}

/** A room by its word, by its number, or by its floor (`3.NP`). */
const ROOM_WORDS =
    /(?<!\p{L})(?:(?:meeting|conference|board|class)\s?room|room\s?\d+|zasedac[ií]\p{L}*|zasedačk\p{L}*|místnost\p{L}*|\d+\.?\s?(?:np|patro|floor))(?!\p{L})/iu;

/**
 * Whether a roster name reads like the account of a meeting room and not like a person: it names a room or a floor, or
 * it is an address (a comma and a number outside the brackets, where a company puts a person's team). It is a reason
 * to ask the owner and nothing more: a person can carry such a name.
 */
export function looksLikeRoomAccount(value: string): boolean {
    const name = value.replace(/\([^)]*\)/gu, " ");
    return !isRosterControl(value) && !name.includes("@") && (ROOM_WORDS.test(name) || /,.*\d|\d.*,/u.test(name));
}

const rosterName = z.string().trim().min(1);
export const roomDeviceSchema = z.object({ account: rosterName, group: rosterName.optional() });
export type RoomDevice = z.infer<typeof roomDeviceSchema>;
export const roomDeviceOfferSchema = roomDeviceSchema.extend({
    question: z.string(),
    meetings: z.array(rosterName).min(1),
    titles: z.record(z.string(), z.string()).optional(),
});
export type RoomDeviceOffer = z.infer<typeof roomDeviceOfferSchema>;
export const deviceDecisionSchema = roomDeviceSchema
    .extend({
        action: z.enum(["map", "unmap", "refuse"]),
        actor: z.enum(["window", "listen", "cli"]),
        at: isoTime,
        token: rosterName.optional(),
        meeting: rosterName.optional(),
        meetings: z.array(rosterName).optional(),
    })
    .loose();
export type DeviceDecision = z.infer<typeof deviceDecisionSchema>;

/** Roster labels have no stable account ID. Keep suffixes, accents and word order to avoid hiding a different guest. */
export function rosterAccountKey(account: string): string {
    return account.trim().normalize("NFC").toLowerCase();
}

export function roomDeviceAccountKeys(devices: readonly RoomDevice[] = []): Set<string> {
    return new Set(devices.map(({ account }) => rosterAccountKey(account)));
}

export function latestDeviceDecisions(history: readonly DeviceDecision[]): Map<string, DeviceDecision> {
    return new Map(history.map((entry) => [rosterAccountKey(entry.account), entry]));
}

export function mappedRoomDevices(history: readonly DeviceDecision[]): RoomDevice[] {
    return [...latestDeviceDecisions(history).values()].flatMap(({ action, account, group }) =>
        action === "map" ? [{ account, ...(group ? { group } : {}) }] : []
    );
}

/**
 * Where one pairing of a person with a project came from. A person keeps one entry per source, and unpairing a source
 * removes only that entry: the person leaves the project when no entry is left.
 */
export const pairedBySchema = z.discriminatedUnion("kind", [
    /** The owner confirmed this calendar entry for a meeting of the project, so its attendees belong to the project. */
    z.object({
        kind: z.literal("calendar"),
        /** The calendar that holds the entry: "apple-calendar", or the id of a source with its own calendar. */
        from: z.string().min(1),
        entryId: z.string().min(1),
        calendar: z.string().optional(),
        title: z.string().optional(),
        start: isoTime.optional(),
        /** The meeting whose answer confirmed the entry. */
        meetingId: z.string().optional(),
        at: isoTime,
    }),
    /** Paired by hand (`tools meetings projects pair`). */
    z.object({ kind: z.literal("manual"), at: isoTime, note: z.string().optional() }),
]);
export type PairedBy = z.infer<typeof pairedBySchema>;

export const pairedPersonSchema = z.object({
    name: z.string().trim().min(1),
    email: z.string().trim().min(1).optional(),
    role: z.string().trim().min(1).optional(),
    aliases: z.array(z.string().trim().min(1)).optional(),
    pairedBy: z.array(pairedBySchema).min(1),
});
export type PairedPerson = z.infer<typeof pairedPersonSchema>;

/** A person as a calendar or a transcript names them. */
export interface PersonRef {
    name: string;
    email?: string;
    /** The owner: never paired with a project, since the owner is in every meeting. */
    self?: boolean;
}

/** Name tokens without accents, case, dots or a bracketed suffix: "Nováková Jana (XY)" and "jana.novakova" are one key. */
export function nameKey(name: string): string {
    return name
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .toLowerCase()
        .replace(/\([^)]*\)/g, " ")
        .split(/[\s._,-]+/)
        .filter((token) => token.length > 0)
        .sort()
        .join(" ");
}

/** The titles and suffixes that follow a comma in one person's name, without their periods. */
const NAME_ADDITIONS: ReadonlySet<string> = new Set(
    (
        "jr sr ii iii iv esq mba mpa dba md jd phd thd csc drsc dsc dis msc bsc mphil llm llb " +
        "ing mgr mga bc bca dr doc prof mudr mvdr mddr judr phdr rndr paeddr pharmdr thdr"
    ).split(" ")
);

/**
 * A part of a name that is only titles: known ones ("MD", "Ph. D."), or words that a period cuts short ("M.Sc.",
 * "Ing. arch."). "J. Smith" is a person, because "Smith" is neither.
 */
function isNameAddition(part: string): boolean {
    const known = (text: string) => NAME_ADDITIONS.has(text.toLowerCase().replace(/[\s.]/g, ""));
    return known(part) || part.split(/\s+/).every((word) => word.endsWith(".") || known(word));
}

/**
 * Two people in one name ("Ann Example,Bea"): a part before or after a comma is the whole name of somebody in `known`,
 * and another part is no title. "Example, Ann" is one person, also beside a "Bea Example".
 */
export function joinsTwoPeople(name: string, known: readonly string[]): boolean {
    const parts = name.split(",").flatMap((part) => part.trim() || []);
    const people = parts.filter((part) => !isNameAddition(part));
    const whole = new Set(known.flatMap((other) => (nameKey(other).includes(" ") ? [nameKey(other)] : [])));
    return people.length > 1 && people.some((part) => whole.has(nameKey(part)));
}

/** The same person: the same email, or, when either has no email, the same name tokens. */
export function samePerson(a: PersonRef, b: PersonRef): boolean {
    if (a.email && b.email) {
        return a.email.toLowerCase() === b.email.toLowerCase();
    }

    const key = nameKey(a.name);
    return key !== "" && key === nameKey(b.name);
}

function sameSource(a: PairedBy, b: PairedBy): boolean {
    if (a.kind === "manual" || b.kind === "manual") {
        return a.kind === b.kind;
    }

    return a.from === b.from && a.entryId === b.entryId;
}

/** Drops the owner and anyone with the owner's name ("Nováková Jana (XY)" beside the owner's "Jana Nováková"). */
export function withoutSelf(people: PersonRef[]): PersonRef[] {
    const selves = people.filter((person) => person.self);
    return people.filter((person) => !person.self && !selves.some((self) => samePerson(self, person)));
}

/**
 * Pairs each person with the project's list through `by`. A known person gains the source (once) and an email they
 * did not have; a new one joins. The owner is never paired. Returns a new list.
 */
export function addPairings(list: PairedPerson[], people: PersonRef[], by: PairedBy): PairedPerson[] {
    const next = list.map((person) => ({ ...person, pairedBy: [...person.pairedBy] }));

    for (const person of withoutSelf(people)) {
        const known = next.find((existing) => samePerson(existing, person));

        if (!known) {
            next.push({ name: person.name, ...(person.email ? { email: person.email } : {}), pairedBy: [by] });
            continue;
        }

        known.email ??= person.email;

        if (!known.pairedBy.some((existing) => sameSource(existing, by))) {
            known.pairedBy.push(by);
        }
    }

    return next;
}

export interface UnpairResult {
    people: PairedPerson[];
    /** Each person who lost a source, and whether they left the list (no other source pairs them). */
    removed: Array<{ name: string; email?: string; left: boolean }>;
}

/** Removes the pairings that came from one calendar entry; a person stays while another source still pairs them. */
export function removeEntryPairings(list: PairedPerson[], entryId: string): UnpairResult {
    const removed: UnpairResult["removed"] = [];
    const people: PairedPerson[] = [];

    for (const person of list) {
        const kept = person.pairedBy.filter((by) => by.kind !== "calendar" || by.entryId !== entryId);

        if (kept.length === person.pairedBy.length) {
            people.push(person);
            continue;
        }

        removed.push({ name: person.name, ...(person.email ? { email: person.email } : {}), left: kept.length === 0 });

        if (kept.length > 0) {
            people.push({ ...person, pairedBy: kept });
        }
    }

    return { people, removed };
}

/** Removes only the recorded source from one person. A later source or re-created pairing stays. */
export function removeSourcePairing(list: PairedPerson[], person: PersonRef, source: PairedBy): UnpairResult {
    const removed: UnpairResult["removed"] = [];
    const people: PairedPerson[] = [];
    for (const existing of list) {
        if (!samePerson(existing, person)) {
            people.push(existing);
            continue;
        }
        if (existing.pairedBy.some((by) => sameSource(by, source) && !isDeepStrictEqual(by, source))) {
            throw new MeetingsConflictError(
                "config-stale",
                `The pairing for ${existing.name} changed after it was added; nothing was removed.`
            );
        }
        const kept = existing.pairedBy.filter((by) => !isDeepStrictEqual(by, source));
        if (kept.length === existing.pairedBy.length) {
            people.push(existing);
            continue;
        }
        removed.push({
            name: existing.name,
            ...(existing.email ? { email: existing.email } : {}),
            left: kept.length === 0,
        });
        if (kept.length > 0) {
            people.push({ ...existing, pairedBy: kept });
        }
    }
    return { people, removed };
}

/** The paired people of a list who are among `attendees`. */
export function pairedAmong(list: PairedPerson[], attendees: PersonRef[]): PairedPerson[] {
    const present = withoutSelf(attendees);
    return list.filter((person) => present.some((attendee) => samePerson(person, attendee)));
}
