import { defineMeetingPart } from "../modes/defineMeetingPart";
import { GroupSupportedMatcher } from "./GroupSupportedMatcher";
import { IndependentMatcher } from "./IndependentMatcher";
import type { IdentityMatcher, IdentityRequest } from "./matching";

export const matchers = defineMeetingPart<IdentityMatcher>()({
    independent: () => new IndependentMatcher(),
    "group-supported": () => new GroupSupportedMatcher(),
});
export function matchIdentities(binding: (typeof matchers.ids)[number], request: IdentityRequest) {
    return matchers.create(binding).match(request);
}
