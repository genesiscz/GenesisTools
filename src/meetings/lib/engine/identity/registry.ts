import type { AttributionMode } from "../evidence/attribution";
import { defineMeetingPart } from "../modes/defineMeetingPart";
import { GroupSupportedMatcher } from "./GroupSupportedMatcher";
import { IndependentMatcher } from "./IndependentMatcher";
import type { IdentityMatcher, IdentityRequest } from "./matching";

export const matchers = defineMeetingPart<IdentityMatcher>()({
    independent: () => new IndependentMatcher(),
    "group-supported": () => new GroupSupportedMatcher(),
});

/** A label policy needs live attendance and seat evidence. An identity trial needs actual encoded windows. */
class LabelIdentity {
    readonly kind = "label";
    constructor(readonly policy: AttributionMode) {}
}
class WindowIdentity {
    readonly kind = "comparison";
    constructor(readonly matcher: IdentityMatcher) {}
}
export const identities = defineMeetingPart<LabelIdentity | WindowIdentity>()({
    legacy: () => new LabelIdentity("legacy"),
    guarded: () => new LabelIdentity("guarded"),
    independent: () => new WindowIdentity(matchers.create("independent")),
    "group-supported": () => new WindowIdentity(matchers.create("group-supported")),
});

export function matchIdentities(binding: (typeof matchers.ids)[number], request: IdentityRequest) {
    return matchers.create(binding).match(request);
}
