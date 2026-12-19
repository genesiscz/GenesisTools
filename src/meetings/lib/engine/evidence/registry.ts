import { defineMeetingPart } from "../modes/defineMeetingPart";
import { type AttributionPolicy, GuardedAttribution, LegacyAttribution } from "./AttributionPolicy";
import { CorroboratedAttribution } from "./CorroboratedAttribution";
import { DeclaredInputActivity, IsolatedCallActivity } from "./DeclaredInputActivity";
import { RecurringCallActivity } from "./RecurringCallActivity";

export const assignments = defineMeetingPart<AttributionPolicy>()({
    legacy: () => new LegacyAttribution(),
    guarded: () => new GuardedAttribution(),
    corroborated: () => new CorroboratedAttribution(),
    recurring: () => new CorroboratedAttribution(RecurringCallActivity),
    declared: () => new CorroboratedAttribution(DeclaredInputActivity),
    isolated: () => new CorroboratedAttribution(IsolatedCallActivity),
});
