// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/layout/record-presence.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The record's presence from its frame (RM4; DESIGN.md § Motion "drawer or
// sheet open / close"): a host that keeps a record on screen after its
// caller let it go — PageFrame's queue holding the last detail once its
// children go absent — says so here, and RecordHost reads it the way
// RightPanel reads an island's PanelPresenceContext: `open` false plays the
// close, then `onExited` lets the held copy go. Outside such a host it is
// null and a record reads its own props.
import { createContext } from "react";

export interface RecordPresence {
  open: boolean;
  onExited?: () => void;
}

export const RecordPresenceContext = createContext<RecordPresence | null>(null);
