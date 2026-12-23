import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { AGREED_MOST } from "../../words/agreement";
import { type GroupName, groupBand } from "../GroupNaming";
import { measuredShare, WITNESS_IDS, type WitnessId, type WitnessRow, witnesses } from "./registry";
import type { MeetingFacts, Testimony } from "./types";

/** What one witness of the table says of one voice. */
export interface Said extends Testimony {
    readonly witness: WitnessId;
}

type Fact = WitnessRow["rests"];

function hear(facts: MeetingFacts, after: boolean): Said[] {
    return WITNESS_IDS.filter((witness) => (witnesses[witness].after ?? false) === after).flatMap((witness) =>
        witnesses[witness].witness.testify(facts).map((said) => ({ ...said, witness }))
    );
}

/**
 * Hears every witness and joins what they say with the names of the sound. `usable` drops a statement that something
 * surer already rules out.
 */
export function nameByFacts(options: {
    facts: Omit<MeetingFacts, "named">;
    sound: readonly GroupName[];
    usable: (said: Said) => boolean;
}): { names: GroupName[]; said: Said[] } {
    const { facts, usable } = options;
    const first = hear({ ...facts, named: new Map() }, false).filter(usable);
    const names = withWitnesses(options.sound, first);
    const named = new Map(
        names.flatMap(({ group, person, outcome }) =>
            person === undefined || outcome === "unknown" ? [] : [[group, person] as const]
        )
    );
    // These only propose: a name that rests on the names of the others would carry their errors on.
    const second = hear({ ...facts, named }, true).filter((said) => usable(said) && !named.has(said.voice));
    return { names, said: [...first, ...second] };
}

/** Independent reasons for one name: it is wrong only when each of them is. */
function together(shares: Iterable<number>): number {
    let wrong = 1;
    for (const share of shares) {
        wrong *= 1 - share;
    }

    return Math.min(AGREED_MOST, 1 - wrong);
}

interface Claim {
    readonly person: string;
    /** The best share of each fact: two witnesses of one fact count once. */
    readonly shares: ReadonlyMap<Fact, number>;
    /** The witness whose basis the name shows. */
    readonly lead: WitnessRow;
    /** It needs no answer: one witness names alone, or two different facts agree. */
    readonly stands: boolean;
}

/** The one person whom the witnesses name for a voice. Nobody when two of them disagree or one rules the person out. */
function claimOf(said: readonly Said[]): Claim | undefined {
    const claims = said.filter((one) => one.says === "is");
    const person = claims[0]?.person;
    if (
        person === undefined ||
        claims.some((one) => !sameName(one.person, person)) ||
        said.some((one) => one.says === "is-not" && sameName(one.person, person))
    ) {
        return undefined;
    }

    const shares = new Map<Fact, number>();
    for (const { witness, confidence = measuredShare(witnesses[witness]) } of claims) {
        const { rests } = witnesses[witness];
        shares.set(rests, Math.max(shares.get(rests) ?? 0, confidence));
    }

    const rows = claims.map((one) => witnesses[one.witness]);
    const strong = rows.find((row) => row.power === "names");
    return { person, shares, lead: strong ?? rows[0]!, stands: strong !== undefined || shares.size > 1 };
}

/** A name of the sound rests on the call window too when the display gave it. */
const SAME_FACT: Partial<Record<NonNullable<GroupName["basis"]>, Fact>> = {
    call: "call-window",
    channel: "who-was-there",
    elimination: "who-was-there",
};

type Named = GroupName & { readonly person: string };

/** A guess that a witness rules out. An answer and a sure match of a saved voice stand. */
function ruledOut(name: Named, said: readonly Said[]): boolean {
    return (
        name.basis !== "answered" &&
        groupBand(name) !== "sure" &&
        said.some((one) => one.says === "is-not" && sameName(one.person, name.person))
    );
}

/** A name that the witnesses share grows surer. A name that comes from the same fact as theirs counts once. */
function surer(name: Named, claim: Claim): GroupName {
    const own = name.basis && SAME_FACT[name.basis];
    const shares = new Map<Fact | "sound", number>(claim.shares);
    const fact = own ?? "sound";
    shares.set(fact, Math.max(shares.get(fact) ?? 0, name.confidence));
    return {
        ...name,
        confidence: together(shares.values()),
        ...(claim.stands || shares.size > 1 ? { witnessed: true } : {}),
    };
}

/**
 * The names of the sound joined with the facts of the meeting. An answer and a sure match of a saved voice stand. A
 * name that a witness shares grows surer, and a guess that a witness rules out goes away. A voice without a name takes
 * the one that all its witnesses share.
 */
function withWitnesses(sound: readonly GroupName[], said: readonly Said[]): GroupName[] {
    const heard = new Map(sound.map((name) => [name.group, name]));
    const byVoice = Map.groupBy(said, (one) => one.voice);
    return [...new Set([...heard.keys(), ...byVoice.keys()])].flatMap((group): GroupName[] => {
        const own = byVoice.get(group) ?? [];
        const claim = claimOf(own);
        const name = heard.get(group);
        const named =
            name?.person !== undefined && name.outcome !== "unknown" ? { ...name, person: name.person } : null;
        if (named && !ruledOut(named, own)) {
            if (!claim || !sameName(claim.person, named.person)) {
                return [named];
            }

            const shared = surer(named, claim);
            // An answer teaches the voice by itself, so the facts add to its number and to nothing else.
            return [named.basis === "answered" ? { ...named, confidence: shared.confidence } : shared];
        }

        const nobody: GroupName = { group, cosine: 0, normalised: 0, lead: 0, confidence: 0, outcome: "unknown" };
        if (!claim?.lead.basis) {
            return name ? [named ? nobody : name] : [];
        }

        return [
            {
                ...nobody,
                person: claim.person,
                confidence: together(claim.shares.values()),
                outcome: "guess",
                basis: claim.lead.basis,
                ...(claim.stands ? { witnessed: true } : {}),
            },
        ];
    });
}
