import { defineMeetingPart } from "../modes/defineMeetingPart";
import { type AttributionPolicy, GuardedAttribution, LegacyAttribution } from "./AttributionPolicy";
import { CorroboratedAttribution } from "./CorroboratedAttribution";

export const assignments = defineMeetingPart<AttributionPolicy>()({
    legacy: () => new LegacyAttribution(),
    guarded: () => new GuardedAttribution(),
    corroborated: () => new CorroboratedAttribution(),
});
