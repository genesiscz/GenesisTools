import type { MeetingItem } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";

/** The rules of a finding that rules made, without the agent whose own range says the same and stands beside it. */
export function rulesOfFinding(rules: readonly string[]): string[] {
    return rules.filter((rule) => rule !== MeetingRule.Agent);
}

/**
 * Gives back to the rules the open findings that an earlier run marked as an agent's too, because an agent's range
 * agreed with them. With that mark no later run could change them, and a voice that is sure stayed a weak guess. The
 * first rule says who made a finding, so a range that an agent made keeps its mark.
 */
export function releaseAgreedFindings(items: readonly MeetingItem[]): void {
    for (const item of items) {
        if (
            item.kind === "speaker-range" &&
            item.status === "suggested" &&
            !item.decision &&
            item.evidence?.labeler !== undefined &&
            item.rules[0] !== MeetingRule.Agent &&
            item.rules.includes(MeetingRule.Agent) &&
            !item.rules.includes(MeetingRule.User)
        ) {
            item.rules = rulesOfFinding(item.rules);
        }
    }
}

/** A guess that only rules made. A later run may change it, and nothing else. */
export function automated(item: MeetingItem) {
    return (
        item.rules.length > 0 &&
        !item.decision &&
        !item.rules.includes(MeetingRule.Agent) &&
        !item.rules.includes(MeetingRule.User)
    );
}
