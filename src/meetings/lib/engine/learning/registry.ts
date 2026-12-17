import { defineMeetingPart } from "../modes/defineMeetingPart";
import { CurrentLibrary } from "./CurrentLibrary";
import type { LibraryPolicy } from "./LibraryPolicy";
import { MeetingOnlyLibrary } from "./MeetingOnlyLibrary";
import { VerifiedLibrary } from "./VerifiedLibrary";
export const libraries = defineMeetingPart<LibraryPolicy>()({
    current: () => new CurrentLibrary(),
    "meeting-only": () => new MeetingOnlyLibrary(),
    verified: () => new VerifiedLibrary(),
});
