/**
 * The blocks by id, so a screen that shows the blocks a setting names needs no switch (round 4).
 */
import type { ComponentType } from "react";
import type { BlockProps } from "./BlockFrame";
import { ChangedLatelyBlock } from "./ChangedLatelyBlock";
import type { BlockId } from "./ids";
import { LastOpenedBlock } from "./LastOpenedBlock";
import { MyActiveBlock } from "./MyActiveBlock";
import { NeedsAttentionBlock } from "./NeedsAttentionBlock";
import { NewlyAddedBlock } from "./NewlyAddedBlock";
import { PinnedBlock } from "./PinnedBlock";
import { RecentSearchesBlock } from "./RecentSearchesBlock";
import { SavedViewsBlock } from "./SavedViewsBlock";
import { SinceLastLookBlock } from "./SinceLastLookBlock";
import { WaitsForMeBlock } from "./WaitsForMeBlock";

export const BLOCKS: Record<BlockId, ComponentType<BlockProps>> = {
    "needs-attention": NeedsAttentionBlock,
    "since-last-look": SinceLastLookBlock,
    "recent-searches": RecentSearchesBlock,
    "last-opened": LastOpenedBlock,
    pinned: PinnedBlock,
    "my-active": MyActiveBlock,
    "waits-for-me": WaitsForMeBlock,
    "newly-added": NewlyAddedBlock,
    "changed-lately": ChangedLatelyBlock,
    "saved-views": SavedViewsBlock,
};
