/** One voice group of one recording: the pooled vector of its clean speech and how much speech it pools. */
export interface GroupVoice {
    readonly group: string;
    readonly vector: readonly number[];
    readonly seconds: number;
}

/**
 * A person who attended at the group's seat, with the saved prints of that seat and track. An empty `prints` list is a
 * person without a usable print: they can speak a group nobody else can name.
 */
export interface GroupCandidate {
    readonly person: string;
    readonly prints: ReadonlyArray<readonly number[]>;
}

export interface GroupName {
    readonly group: string;
    readonly person?: string;
    readonly cosine: number;
    /** The cosine standardised against the cohort; comparable between recordings. */
    readonly normalised: number;
    readonly lead: number;
    /** 0 to 1, shown to the owner as a percentage. */
    readonly confidence: number;
    readonly outcome: "named" | "guess" | "unknown";
    /**
     * Why a guess names `person` without a match against prints of the group's own seat and track: `elimination` is
     * the only attendee without prints, given the only substantial group that no printed person took; `any-seat`
     * matched only with the person's prints from another seat (the engine path sets it); `everybody` matched one of all
     * saved voices, because nothing says who was there (`LibraryNames`); `answered` comes from lines
     * of this meeting that a person named (`GroupAnchors`); `call` is the person the call showed speaking on most of
     * its lines (`CallGroupNames`); `channel` is the owner, as the only voice at the owner's microphone that nobody
     * else has (`SharedMicrophone`); the last five come from a fact of the meeting itself (`witnesses/registry.ts`). Absent: that match.
     */
    readonly basis?: GroupBasis;
    /** Facts of the meeting itself name this person for sure (`withWitnesses`), so nobody has to be asked. */
    readonly witnessed?: boolean;
}

export const GROUP_BASES = [
    "elimination",
    "any-seat",
    "answered",
    "call",
    "channel",
    "everybody",
    "transcript",
    "alone",
    "call-of-two",
    "owner-label",
    "left-over",
] as const;
export type GroupBasis = (typeof GROUP_BASES)[number];

/** The bases of a name that only a fact of the meeting gives, without a saved voice. */
export const FACT_BASES: ReadonlySet<GroupBasis | undefined> = new Set([
    "call",
    "alone",
    "call-of-two",
    "owner-label",
    "transcript",
    "left-over",
]);

/** How the owner reads a group's confidence: only the top band held on the public test, so the rest is one band. */
export type GroupBand = "sure" | "check";

/** From this confidence a group is `sure`. On the AMI report set 89 to 100 % of these groups were right. */
export const SURE_CONFIDENCE = 0.8;

/**
 * The band shown beside the number. A guess with a `basis` has no same-track match behind it (P6 measured guesses from
 * prints of any seat 69 % right on the owner's lines), so it is always `check`. A group named from a person's own
 * answers in this meeting has stronger evidence than prints, so its confidence decides. So does that of the only voice
 * at the owner's microphone: every other rule gives such a line to the owner too. So does that of a name that the facts
 * of the meeting settle (`witnessed`).
 */
export function groupBand(name: Pick<GroupName, "confidence" | "basis" | "witnessed">): GroupBand {
    const matched =
        name.witnessed === true || name.basis === undefined || name.basis === "answered" || name.basis === "channel";
    return matched && name.confidence >= SURE_CONFIDENCE ? "sure" : "check";
}

/**
 * The rule values. The scores are in standardised units: how many spreads a group stands above the level of people
 * who are not in the room. They were chosen on the AMI development and tuning meetings with
 * `scripts/benchmarks/meetings/diar/naming.ts tune`, never on the owner's truth lines.
 */
export interface GroupNamingRule {
    /**
     * The closest cohort vectors of each side that give its mean and spread (adaptive s-norm). A cohort smaller than
     * this is used whole, which was the better choice for the 50 to 60 people measured.
     */
    readonly topCohort: number;
    /** With fewer cohort vectors the cosine is standardised with `prior` instead. */
    readonly minCohort: number;
    /** The cosine of two different people for this model (798 pairs of AMI speakers); used only without a cohort. */
    readonly prior: { readonly mean: number; readonly spread: number };
    /** Under this score a group resembles nobody: it is unknown. From here a person is shown as a guess. */
    readonly floor: number;
    /** From this score a group can be named, not only guessed. */
    readonly nameFloor: number;
    /** The lead over the next person that lets a spare group join its best person. */
    readonly clearLead: number;
    /**
     * A group with this much speech can be the voice of an attendee without prints. While m attendees have none, at
     * least m such groups keep no applied name: the weakest names become guesses. A smaller group is a fragment that
     * must not hold the place of a missing person (`naming.ts tune-strangers`).
     */
    readonly substantialSeconds: number;
    /**
     * The confidence of a guess by elimination: the share of such guesses that were right on the AMI tuning meetings
     * with one person held back (75 of 82 groups, `naming.ts tune-strangers`). The voice fit does not apply to it. When
     * the other groups have guesses and no applied names, the weakest of them lowers it.
     */
    readonly eliminationConfidence: number;
    /** A group with less speech than this is never named, only guessed: its vector is one short sound. */
    readonly minSeconds: number;
    /** A group with this much speech has full weight in the whole match. */
    readonly reliableSeconds: number;
    /** The cosine lead of a line's own vector for another person that makes the line a guess. */
    readonly dissentLead: number;
    /**
     * `1 / (1 + exp(-(bias + score * normalised + lead * lead)))`: the share of groups whose best person was the right
     * one at that evidence, fitted on 4,210 groups of the AMI tuning meetings. It is a fit on public rooms, not on the
     * owner's meetings.
     */
    readonly confidence: { readonly bias: number; readonly score: number; readonly lead: number };
}

export const groupNaming: GroupNamingRule = Object.freeze({
    topCohort: 300,
    minCohort: 8,
    prior: Object.freeze({ mean: 0.23, spread: 0.133 }),
    floor: 2,
    nameFloor: 5,
    clearLead: 2,
    substantialSeconds: 60,
    eliminationConfidence: 0.9,
    minSeconds: 8,
    reliableSeconds: 30,
    dissentLead: 0.05,
    confidence: Object.freeze({ bias: -3.885, score: 1.244, lead: 0.193 }),
});

type Vector = readonly number[];

export function unitOf(vector: Vector): number[] | undefined {
    let squares = 0;
    for (const value of vector) {
        squares += value * value;
    }
    const length = Math.sqrt(squares);
    return length > 0 && Number.isFinite(length) ? vector.map((value) => value / length) : undefined;
}

export function dotOf(a: Vector, b: Vector): number {
    let score = 0;
    for (let i = 0; i < a.length; i++) {
        score += a[i]! * b[i]!;
    }
    return score;
}

/** The mean direction of weighted vectors: each one is brought to length one first, so a loud piece does not lead. */
export function poolVoice(
    pieces: ReadonlyArray<{ readonly vector: Vector; readonly seconds: number }>
): { vector: number[]; seconds: number } | undefined {
    const first = pieces.find((piece) => piece.vector.length > 0);
    if (!first) {
        return undefined;
    }

    const sum = Array<number>(first.vector.length).fill(0);
    let seconds = 0;
    for (const piece of pieces) {
        const vector = piece.vector.length === sum.length && piece.seconds > 0 ? unitOf(piece.vector) : undefined;
        if (!vector) {
            continue;
        }

        for (let i = 0; i < sum.length; i++) {
            sum[i]! += vector[i]! * piece.seconds;
        }
        seconds += piece.seconds;
    }
    const vector = unitOf(sum);
    return vector ? { vector, seconds } : undefined;
}

interface Stats {
    readonly mean: number;
    readonly spread: number;
}

/** Mean and spread of the closest cohort scores of one vector. The spread never falls to zero. */
function cohortStats(vector: Vector, cohort: readonly Vector[], top: number): Stats {
    const scores = cohort.map((other) => dotOf(vector, other)).sort((a, b) => b - a);
    const kept = scores.slice(0, Math.max(2, Math.min(top, scores.length)));
    const mean = kept.reduce((sum, score) => sum + score, 0) / kept.length;
    const variance = kept.reduce((sum, score) => sum + (score - mean) ** 2, 0) / kept.length;
    return { mean, spread: Math.max(Math.sqrt(variance), 0.01) };
}

/**
 * The cheapest whole match of rows to columns, each row to one column (rows <= columns). Kuhn-Munkres with potentials;
 * the sizes here are a handful of people against the groups of one recording.
 */
function assignRows(cost: readonly (readonly number[])[]): number[] {
    const rows = cost.length;
    const columns = cost[0]?.length ?? 0;
    const u = Array<number>(rows + 1).fill(0);
    const v = Array<number>(columns + 1).fill(0);
    const rowOf = Array<number>(columns + 1).fill(0);
    const way = Array<number>(columns + 1).fill(0);
    for (let row = 1; row <= rows; row++) {
        rowOf[0] = row;
        let column = 0;
        const least = Array<number>(columns + 1).fill(Number.POSITIVE_INFINITY);
        const used = Array<boolean>(columns + 1).fill(false);
        do {
            used[column] = true;
            const current = rowOf[column]!;
            let delta = Number.POSITIVE_INFINITY;
            let next = 0;
            for (let j = 1; j <= columns; j++) {
                if (used[j]) {
                    continue;
                }

                const reduced = cost[current - 1]![j - 1]! - u[current]! - v[j]!;
                if (reduced < least[j]!) {
                    least[j] = reduced;
                    way[j] = column;
                }

                if (least[j]! < delta) {
                    delta = least[j]!;
                    next = j;
                }
            }
            for (let j = 0; j <= columns; j++) {
                if (used[j]) {
                    u[rowOf[j]!]! += delta;
                    v[j]! -= delta;
                } else {
                    least[j]! -= delta;
                }
            }
            column = next;
        } while (rowOf[column] !== 0);
        do {
            const previous = way[column]!;
            rowOf[column] = rowOf[previous]!;
            column = previous;
        } while (column !== 0);
    }
    const columnOf = Array<number>(rows).fill(-1);
    for (let j = 1; j <= columns; j++) {
        if (rowOf[j]! > 0) {
            columnOf[rowOf[j]! - 1] = j - 1;
        }
    }
    return columnOf;
}

interface Enrolled {
    readonly person: string;
    readonly vector: number[];
}

/** One vector for each person with a usable print, and the cohort when it is large enough to standardise with. */
function prepare(
    input: { candidates: readonly GroupCandidate[]; cohort: ReadonlyArray<Vector> },
    dimension: number,
    rule: GroupNamingRule
) {
    const cohortUnits = input.cohort.flatMap((vector) => {
        const one = vector.length === dimension ? unitOf(vector) : undefined;
        return one ? [one] : [];
    });
    const cohort = cohortUnits.length >= rule.minCohort ? cohortUnits : [];
    const enrolled: Enrolled[] = [];
    for (const candidate of input.candidates) {
        const pooled = poolVoice(candidate.prints.map((vector) => ({ vector, seconds: 1 })));
        if (pooled && pooled.vector.length === dimension) {
            enrolled.push({ person: candidate.person, vector: pooled.vector });
        }
    }
    return { cohort, enrolled };
}

function confidenceOf(rule: GroupNamingRule, normalised: number, lead: number): number {
    const { bias, score, lead: perLead } = rule.confidence;
    // The fit saw leads between minus five and five; a larger one says no more.
    const value = 1 / (1 + Math.exp(-(bias + score * normalised + perLead * Math.max(-5, Math.min(5, lead)))));
    return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

interface Measured {
    readonly voice: GroupVoice;
    /** Per enrolled person, in the order of `enrolled`. */
    readonly cosine: number[];
    readonly normalised: number[];
    readonly best: number;
}

/**
 * Names whole voice groups. Each group is compared with every person who attended, the score is standardised against
 * the cohort (adaptive s-norm), groups and people are matched as a whole with one group per person first, and a spare
 * group joins its best person when that person leads clearly. A group that resembles a person less than the rule needs
 * for a name is a guess, and a group far from everyone stays unknown. While attendees without prints are present, one
 * substantial group per such attendee keeps no applied name, and with exactly one such attendee and one such group
 * left, the group is that attendee's guess by elimination. A group with a clear best person is not left, also when that
 * name is only a guess, and the elimination is as weak as the weakest of those guesses. It needs a group that no printed
 * person can claim: it resembles nobody, or every printed person already has another group. A group that resembles a
 * printed person who has no other group keeps that person's guess.
 */
export function nameGroupsWith(
    input: {
        groups: readonly GroupVoice[];
        candidates: readonly GroupCandidate[];
        cohort: ReadonlyArray<readonly number[]>;
    },
    rule: GroupNamingRule
): readonly GroupName[] {
    const dimension = input.groups.find((group) => group.vector.length > 0)?.vector.length ?? 0;
    const { cohort, enrolled } = prepare(input, dimension, rule);
    const statsOf = (vector: Vector) => (cohort.length ? cohortStats(vector, cohort, rule.topCohort) : undefined);
    const standard = (score: number, a: Stats | undefined, b: Stats | undefined) =>
        a && b
            ? 0.5 * ((score - a.mean) / a.spread + (score - b.mean) / b.spread)
            : (score - rule.prior.mean) / rule.prior.spread;
    const people = enrolled.map((one) => statsOf(one.vector));
    const unknown = (group: string): GroupName => ({
        group,
        cosine: 0,
        normalised: 0,
        lead: 0,
        confidence: 0,
        outcome: "unknown",
    });
    const measured = input.groups.map((voice): Measured | undefined => {
        const vector = voice.vector.length === dimension ? unitOf(voice.vector) : undefined;
        if (!vector || !enrolled.length) {
            return undefined;
        }

        const own = statsOf(vector);
        const cosine = enrolled.map((one) => dotOf(vector, one.vector));
        const normalised = cosine.map((score, i) => standard(score, people[i], own));
        let best = 0;
        for (let i = 1; i < normalised.length; i++) {
            if (normalised[i]! > normalised[best]!) {
                best = i;
            }
        }
        return { voice, cosine, normalised, best };
    });

    // The whole match: people are rows, groups are columns, and one spare column per person means "no group".
    const columns = measured.length + enrolled.length;
    const refused = 1e6;
    const cost = enrolled.map((_, person) =>
        Array.from({ length: columns }, (_unused, column) => {
            const group = measured[column];
            if (column >= measured.length) {
                return 0;
            }

            if (!group) {
                return refused;
            }

            const score = group.normalised[person]!;
            const behind = group.normalised[group.best]! - score;
            if (score < rule.floor || behind >= rule.clearLead) {
                return refused;
            }

            const weight = Math.min(1, Math.max(0.1, group.voice.seconds / rule.reliableSeconds));
            return -(score - rule.floor + 1e-6) * weight;
        })
    );
    const matched = new Map<number, number>();
    assignRows(cost).forEach((column, person) => {
        if (column >= 0 && column < measured.length && cost[person]![column]! < 0) {
            matched.set(column, person);
        }
    });

    // Attendees without a usable print: each one may speak a group that no printed person can take.
    const strangers = input.candidates.filter((candidate) => !enrolled.some((one) => one.person === candidate.person));
    // The groups with a clear best person. Such a group is taken, whether its name is applied or a guess.
    const taken = new Set<number>();
    const names = measured.map((group, index): GroupName => {
        if (!group) {
            return unknown(input.groups[index]!.group);
        }

        const assigned = matched.get(index);
        const person = assigned ?? group.best;
        const score = group.normalised[person]!;
        // The rival is the best other person; with one person in the room it is the cohort's own level.
        let rival = enrolled.length > 1 ? Number.NEGATIVE_INFINITY : 0;
        for (let i = 0; i < group.normalised.length; i++) {
            if (i !== person && group.normalised[i]! > rival) {
                rival = group.normalised[i]!;
            }
        }
        const lead = score - rival;
        const base = {
            group: group.voice.group,
            cosine: group.cosine[person]!,
            normalised: score,
            lead,
            confidence: confidenceOf(rule, score, lead),
        };
        if (score < rule.floor) {
            return { ...base, outcome: "unknown" };
        }

        const name = enrolled[person]!.person;
        const enough = group.voice.seconds >= rule.minSeconds && score >= rule.nameFloor;
        // A matched group is its person's first group. A spare one joins only by a clear lead.
        const clear = assigned === undefined ? lead >= rule.clearLead : assigned === group.best;
        if (clear) {
            taken.add(index);
        }

        return { ...base, person: name, outcome: enough && clear ? "named" : "guess" };
    });
    if (!strangers.length) {
        return names;
    }

    // Keep one substantial group without an applied name for each attendee without prints: the weakest names yield.
    const substantial = input.groups.flatMap((group, index) =>
        group.seconds >= rule.substantialSeconds ? [index] : []
    );
    const open = substantial.filter((index) => names[index]!.outcome !== "named");
    const weakest = substantial
        .filter((index) => names[index]!.outcome === "named")
        .sort((a, b) => names[a]!.confidence - names[b]!.confidence || names[a]!.normalised - names[b]!.normalised);
    for (const index of weakest.slice(0, Math.max(0, strangers.length - open.length))) {
        names[index] = { ...names[index]!, outcome: "guess" };
        taken.delete(index);
        open.push(index);
    }

    // One attendee without prints and one substantial group left: the group is that person's, as a guess.
    const holders = new Map([...matched].map(([column, person]) => [person, column]));
    const unclaimed = (index: number) =>
        names[index]!.outcome === "unknown" ||
        enrolled.every((_, person) => holders.has(person) && holders.get(person) !== index);
    const left = open.filter((index) => !taken.has(index));
    if (strangers.length === 1 && left.length === 1 && unclaimed(left[0]!)) {
        const index = left[0]!;
        // The guess is as weak as the weakest guess it rests on.
        const others = open.filter((other) => other !== index).map((other) => names[other]!.confidence);
        names[index] = {
            group: names[index]!.group,
            person: strangers[0]!.person,
            cosine: 0,
            normalised: 0,
            lead: 0,
            confidence: rule.eliminationConfidence * Math.min(1, ...others),
            outcome: "guess",
            basis: "elimination",
        };
    }

    return names;
}

export function nameGroups(input: {
    groups: readonly GroupVoice[];
    candidates: readonly GroupCandidate[];
    cohort: ReadonlyArray<readonly number[]>;
}): readonly GroupName[] {
    return nameGroupsWith(input, groupNaming);
}

export interface GroupLine {
    readonly line: number;
    readonly group: string;
    /** The line's own vector, when it has one. Without it the line cannot dissent. */
    readonly vector?: readonly number[];
}

export interface GroupLineName {
    readonly line: number;
    readonly group: string;
    readonly person?: string;
    readonly confidence: number;
    readonly outcome: GroupName["outcome"];
    /** The person the line's own vector prefers over the group's person, and by how much cosine. */
    readonly dissent?: { readonly person: string; readonly lead: number };
}

/**
 * A line takes the name and the confidence of its group. A line whose own vector prefers another person by a clear
 * lead is a guess: it is shown with the group's name, never withheld and never applied by itself.
 */
export function nameGroupLines(input: {
    names: readonly GroupName[];
    lines: readonly GroupLine[];
    candidates: readonly GroupCandidate[];
    rule?: GroupNamingRule;
}): readonly GroupLineName[] {
    const rule = input.rule ?? groupNaming;
    const byGroup = new Map(input.names.map((name) => [name.group, name]));
    const enrolled = input.candidates.flatMap((candidate) => {
        const pooled = poolVoice(candidate.prints.map((vector) => ({ vector, seconds: 1 })));
        return pooled ? [{ person: candidate.person, vector: pooled.vector }] : [];
    });
    return input.lines.map((line): GroupLineName => {
        const name = byGroup.get(line.group);
        if (!name?.person || name.outcome === "unknown") {
            return { line: line.line, group: line.group, confidence: name?.confidence ?? 0, outcome: "unknown" };
        }

        const base = { line: line.line, group: line.group, person: name.person, confidence: name.confidence };
        const own = line.vector && unitOf(line.vector);
        const mine = enrolled.find((one) => one.person === name.person);
        if (!own || !mine || own.length !== mine.vector.length) {
            return { ...base, outcome: name.outcome };
        }

        const held = dotOf(own, mine.vector);
        let dissent: GroupLineName["dissent"];
        for (const other of enrolled) {
            const lead = other === mine || other.vector.length !== own.length ? 0 : dotOf(own, other.vector) - held;
            if (lead >= rule.dissentLead && lead > (dissent?.lead ?? 0)) {
                dissent = { person: other.person, lead };
            }
        }
        return dissent ? { ...base, outcome: "guess", dissent } : { ...base, outcome: name.outcome };
    });
}
