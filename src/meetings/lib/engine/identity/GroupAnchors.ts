import { dotOf, type GroupCandidate, type GroupName, type GroupVoice, poolVoice, unitOf } from "./GroupNaming";

/** A line of this meeting that a person named: the strongest evidence of who a voice group is. */
export interface GroupAnchor {
    readonly group: string;
    readonly person: string;
    /** The line's own vector. Without it the answer counts inside its group only. */
    readonly vector?: readonly number[];
}

/**
 * The rule values. Measured on the owner's ear-named lines (103 lines, 4 meetings, 40 random splits for each count of
 * answers, groups of the global grouping): the answers inside a group named 80 % of the other lines with 2 answers in
 * the meeting and 98 % with 16, and 0.3 to 1.3 % wrongly; the comparison with the answered voices named 82 to 99 %,
 * wrongly 7 % with 2 answers and 0.7 % with 16.
 */
export interface GroupAnchorRule {
    /** Answers of one person in a group, with no answer for anybody else there, from which the group is `sure`. */
    readonly sureAnswers: number;
    /** A group without answers takes the answered person its voice is closest to, from this cosine. */
    readonly floor: number;
    /** That person leads the next answered person by this cosine. */
    readonly lead: number;
    /** With one answered person there is nobody to lead: the cosine alone decides, and the group stays a guess. */
    readonly loneFloor: number;
    /** A line whose own vector prefers another answered person by this cosine is shown as unsure. */
    readonly dissentLead: number;
    /** Answers of the person behind a compared group, from which that group is `sure`. */
    readonly sureCompared: number;
    /** No group is more certain than this: an answer names a line, the group is still a grouping. */
    readonly ceiling: number;
    /** The top confidence when the grouping found fewer voices than people sit at the microphone. */
    readonly merged: number;
}

export const groupAnchors: GroupAnchorRule = Object.freeze({
    sureAnswers: 3,
    floor: 0.45,
    lead: 0.05,
    loneFloor: 0.55,
    dissentLead: 0.15,
    sureCompared: 4,
    ceiling: 0.97,
    merged: 0.75,
});

export interface AnsweredGroups {
    /** One name for every group the answers decide; a group they do not decide is absent. */
    readonly names: readonly GroupName[];
    /** The answered people with the vectors of their answered lines, for the dissent of single lines. */
    readonly candidates: readonly GroupCandidate[];
}

/**
 * The share of a group's lines that are its person's, from `count` answers for the person among `total` answers in the
 * group (the rule of succession): 1 of 1 gives 0.67, 3 of 3 give 0.8, 12 of 12 give 0.93, 13 of 14 give 0.88, 7 of 12
 * give 0.57. Answers for somebody else lower it, because they show a second voice in the group.
 */
export function answeredShare(count: number, total: number, rule: GroupAnchorRule = groupAnchors): number {
    return Math.min(rule.ceiling, (count + 1) / (total + 2));
}

/**
 * Names voice groups from the lines a person named in this meeting. A group with answers takes the person most of
 * them name. A group without answers takes the answered person whose lines its voice is closest to. Every name is a
 * guess (`basis: "answered"`): it is shown with its confidence and never applied by itself.
 */
export function nameGroupsByAnswers(input: {
    groups: readonly GroupVoice[];
    anchors: readonly GroupAnchor[];
    /** People who sit at this microphone, when known. Fewer groups than people means merged voices. */
    seated?: number;
    rule?: GroupAnchorRule;
}): AnsweredGroups {
    const rule = input.rule ?? groupAnchors;
    const people = [...new Set(input.anchors.map((anchor) => anchor.person))];
    const answers = (person: string) => input.anchors.filter((anchor) => anchor.person === person);
    const candidates = people.flatMap((person): GroupCandidate[] => {
        const prints = answers(person).flatMap((anchor) => (anchor.vector ? [anchor.vector] : []));
        return prints.length > 0 ? [{ person, prints }] : [];
    });
    const voices = candidates.flatMap((candidate) => {
        const pooled = poolVoice(candidate.prints.map((vector) => ({ vector, seconds: 1 })));
        return pooled ? [{ person: candidate.person, vector: pooled.vector }] : [];
    });
    const cap = input.seated !== undefined && input.groups.length < input.seated ? rule.merged : rule.ceiling;
    const names: GroupName[] = [];
    for (const group of input.groups) {
        const own = unitOf(group.vector);
        const scored = voices
            .filter((voice) => own?.length === voice.vector.length)
            .map((voice) => ({ person: voice.person, cosine: dotOf(own!, voice.vector) }))
            .sort((a, b) => b.cosine - a.cosine);
        const counts = new Map<string, number>();
        for (const anchor of input.anchors) {
            if (anchor.group === group.group) {
                counts.set(anchor.person, (counts.get(anchor.person) ?? 0) + 1);
            }
        }
        const [top, second] = [...counts].sort((a, b) => b[1] - a[1]);
        if (top && top[1] > (second?.[1] ?? 0)) {
            const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
            const confidence = answeredShare(top[1], total, rule);
            names.push({
                group: group.group,
                person: top[0],
                cosine: scored.find((one) => one.person === top[0])?.cosine ?? 0,
                normalised: 0,
                lead: (top[1] - (second?.[1] ?? 0)) / top[1],
                confidence: Math.min(cap, confidence),
                outcome: "guess",
                basis: "answered",
            });
            continue;
        }

        // Answers that split evenly decide nothing, and a group without answers is compared by its voice.
        const best = scored[0];
        if (!best || top) {
            continue;
        }

        const lead = best.cosine - (scored[1]?.cosine ?? 0);
        const lone = scored.length === 1;
        if (best.cosine < (lone ? rule.loneFloor : rule.floor) || (!lone && lead < rule.lead)) {
            continue;
        }

        // A compared group has no answer of its own: it needs more answers of its person than an answered group.
        // An answer without a vector was no part of the comparison.
        const count = answers(best.person).filter((anchor) => anchor.vector).length;
        const compared = Math.max(0, count + rule.sureAnswers - rule.sureCompared);
        const confidence = lone
            ? Math.min(rule.merged, answeredShare(count, count, rule))
            : answeredShare(compared, compared, rule);
        names.push({
            group: group.group,
            person: best.person,
            cosine: best.cosine,
            normalised: 0,
            lead,
            confidence: Math.max(0, Math.min(cap, confidence)),
            outcome: "guess",
            basis: "answered",
        });
    }
    return { names, candidates };
}
