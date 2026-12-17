import { groupMatches, type IdentityMatcher, type IdentityRequest, measureIdentities } from "./matching";

export class GroupSupportedMatcher implements IdentityMatcher {
    match(request: IdentityRequest) {
        return groupMatches(request, measureIdentities(request));
    }
}
