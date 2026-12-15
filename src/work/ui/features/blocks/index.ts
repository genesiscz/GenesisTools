/**
 * The building blocks (round 4): lists of items, places and searches that any screen can place, each with its own
 * heading, count, loading, empty and error state and its "Show all". `BLOCKS` holds one component per id, and
 * `BlockGrid` places the ones a screen's setting names, in its order.
 */
export { BlockFrame, BlockItemRow, type BlockProps, PlaceRow, useBlockRows } from "./BlockFrame";
export { BlockGrid } from "./BlockGrid";
export { ChangedLatelyBlock } from "./ChangedLatelyBlock";
export { BLOCK_IDS, BLOCK_LABEL, BLOCK_SCREENS, BLOCKS_DEFAULT, type BlockId, type BlockScreen } from "./ids";
export { LastOpenedBlock } from "./LastOpenedBlock";
export { MyActiveBlock } from "./MyActiveBlock";
export { NeedsAttentionBlock } from "./NeedsAttentionBlock";
export { NewlyAddedBlock } from "./NewlyAddedBlock";
export { PinnedBlock } from "./PinnedBlock";
export { ProjectGlance } from "./ProjectGlance";
export { RecentSearchesBlock } from "./RecentSearchesBlock";
export { BLOCKS } from "./registry";
export { SavedViewsBlock } from "./SavedViewsBlock";
export { SinceLastLookBlock } from "./SinceLastLookBlock";
export { rememberSearch, useRecentSearches } from "./searches";
export { WaitsForMeBlock } from "./WaitsForMeBlock";
