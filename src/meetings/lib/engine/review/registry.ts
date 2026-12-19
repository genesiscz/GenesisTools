import { defineMeetingPart } from "../modes/defineMeetingPart";
import { ConsequentialReview } from "./ConsequentialReview";
import { FocusedReview } from "./FocusedReview";
import { OrdinaryReview } from "./OrdinaryReview";
import type { ReviewPolicy } from "./ReviewPolicy";

export const reviewPolicies = defineMeetingPart<ReviewPolicy>()({
    ordinary: () => new OrdinaryReview(),
    consequential: () => new ConsequentialReview(),
    focused: () => new FocusedReview(),
});
