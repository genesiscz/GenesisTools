// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/collection/kanban-item.ts at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// A Kanban card's sortable binding (collection/kanban.tsx), its own leaf so
// a face module (the PM TaskCard, whose row twin rides the List and the
// Backlog) takes the binding without the lane engine.
import { useSortable } from "@dnd-kit/sortable";
import { CSS as DndCSS } from "@dnd-kit/utilities";
import { createContext, useContext, type CSSProperties } from "react";
import type { UniqueIdentifier } from "@dnd-kit/core";
import { sortableTransition } from "../core/drag";
import { useMotionOff } from "../core/media";

export type KanbanId = UniqueIdentifier;

/** A card's drag data: the lane it is painted in. */
export interface KanbanItemData { type: "item"; lane: string }

/** The lane a card is painted in (the Kanban provides it per lane). */
export const KanbanLaneContext = createContext("");

/** The sortable binding for a card's face: spread `attributes` and
 *  `listeners` on the one focusable element, `ref` on it, `style` for the
 *  drag's transform. Outside a Kanban (or `disabled`) it is inert. */
export function useKanbanItem(id: KanbanId, opts: { disabled?: boolean } = {}) {
  const lane = useContext(KanbanLaneContext);
  // The siblings a drag pushes aside move on the ONE drag core's clock,
  // still under reduced motion or press.
  const still = useMotionOff();
  const s = useSortable({ id, data: { type: "item", lane } satisfies KanbanItemData, disabled: opts.disabled, transition: sortableTransition(still) });
  const style: CSSProperties = { transform: DndCSS.Transform.toString(s.transform), transition: s.transition ?? undefined };
  return { ref: s.setNodeRef, attributes: { ...s.attributes, "data-kanban-item": String(id) }, listeners: s.listeners, style, dragging: s.isDragging };
}
