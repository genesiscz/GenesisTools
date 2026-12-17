import { type IdentityMatcher, type IdentityRequest, measureIdentities } from "./matching";

export class IndependentMatcher implements IdentityMatcher {
    match(request: IdentityRequest) {
        return measureIdentities(request);
    }
}
