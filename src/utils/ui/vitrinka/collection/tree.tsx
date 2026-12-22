// Copied from vitrinka/internal/web/src/kit/collection/tree.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// Tree (vitr:dec/28e20jc; VIT-2473): a folder tree in the
// sidebar's own voice — the explorer's left pane. Rows stand --row-nav
// tall in `meta`, --text-2 at rest and body ink on hover (the wash), the
// current one lit (the L3 ground, body ink, 600, aria-selected), never an
// accent bar; each level steps in by one lead box, so a child's glyph
// stands on its parent's words. A row with children leads with the ONE
// FoldChevron and unfolds through FoldBody (the fold's clock); a row
// whose children are not read yet says so with `pending` while its host
// reads them.
//
// It is the WAI-ARIA tree: role tree / treeitem / group, aria-level,
// aria-expanded, ONE tab stop (the current row, else the first) and the
// arrows walk the shown rows — ↑ ↓, → opens or steps into the first child,
// ← closes or steps out to the parent, Home · End, Enter and Space pick.
//
// A row is a drop target when the host says so (`canDrop`): a drag over it
// lights it with the selection ground (the lane-under-a-drag fade) and a
// drop hands the host the DataTransfer, so one gesture moves rows already
// in the app and lands files from the desktop. The kit owns no data: the
// host passes the nodes, what is open and what is current.
import { useCallback, useId, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { FoldChevron } from "../atoms/fold-chevron";
import { Spinner } from "../atoms/spinner";
import { cn } from "../core/cn";
import { FOCUS_RING } from "../core/focus";
import { FoldBody } from "../layout/fold";

export interface TreeNode {
  id: string;
  label: string;
  /** The 16 lead glyph (a folder's). */
  lead?: ReactNode;
  /** Children as read; `undefined` while not read yet (the row still folds
   *  when `branch`). */
  children?: readonly TreeNode[];
  /** It may hold children even before they are read. */
  branch?: boolean;
  /** Words a reader hears after the label, after a comma (", restricted"). */
  said?: string;
  /** A quiet mark after the label (a restricted folder's lock). */
  end?: ReactNode;
}

export interface TreeProps {
  nodes: readonly TreeNode[];
  "aria-label": string;
  /** The ids shown open. */
  open: ReadonlySet<string>;
  onOpen: (id: string, open: boolean) => void;
  /** The current row (aria-selected, the tab stop). */
  current?: string;
  onSelect: (id: string) => void;
  /** Ids whose children are being read. */
  pending?: ReadonlySet<string>;
  /** Whether a drag may land on a row (its DataTransfer types read only). */
  canDrop?: (id: string, data: DataTransfer) => boolean;
  onDrop?: (id: string, data: DataTransfer) => void;
  className?: string;
}

interface Flat {
  node: TreeNode;
  level: number;
  parent: string | null;
}

/** The rows a reader can reach, in order: every node whose ancestors are open. */
function shownRows(nodes: readonly TreeNode[], open: ReadonlySet<string>): Flat[] {
  const out: Flat[] = [];
  const walk = (list: readonly TreeNode[], level: number, parent: string | null) => {
    for (const node of list) {
      out.push({ node, level, parent });
      if (open.has(node.id) && node.children) walk(node.children, level + 1, node.id);
    }
  };
  walk(nodes, 1, null);
  return out;
}

const isBranch = (n: TreeNode) => n.branch === true || (n.children?.length ?? 0) > 0;

export function Tree({ nodes, "aria-label": label, open, onOpen, current, onSelect, pending, canDrop, onDrop, className }: TreeProps) {
  const rows = useMemo(() => shownRows(nodes, open), [nodes, open]);
  const ref = useRef<HTMLUListElement>(null);
  const [over, setOver] = useState<string | null>(null);
  // (GenesisTools) The tab stop follows the focused row, so Tab comes back to where the arrows left; a new current row
  // takes it over.
  const [focused, setFocused] = useState<{ id: string; current: string | undefined } | null>(null);
  const shownId = (id: string | undefined) => rows.some((r) => r.node.id === id);
  const stop = focused && focused.current === current && shownId(focused.id) ? focused.id : shownId(current) ? current : rows[0]?.node.id;
  const indexOf = useMemo(() => new Map(rows.map((r, i) => [r.node.id, i])), [rows]);
  const treeId = useId();

  const focusRow = useCallback((id: string | undefined) => {
    if (!id) return;
    ref.current?.querySelector<HTMLElement>(`[data-tree-id="${CSS.escape(id)}"]`)?.focus();
  }, []);

  const onKeyDown = (e: KeyboardEvent<HTMLElement>, at: number) => {
    const row = rows[at];
    if (!row) return;
    const { node, parent } = row;
    const branch = isBranch(node);
    switch (e.key) {
      case "ArrowDown":
        focusRow(rows[at + 1]?.node.id);
        break;
      case "ArrowUp":
        focusRow(rows[at - 1]?.node.id);
        break;
      case "Home":
        focusRow(rows[0]?.node.id);
        break;
      case "End":
        focusRow(rows[rows.length - 1]?.node.id);
        break;
      case "ArrowRight":
        if (!branch) return;
        if (!open.has(node.id)) onOpen(node.id, true);
        else focusRow(node.children?.[0]?.id);
        break;
      case "ArrowLeft":
        if (branch && open.has(node.id)) onOpen(node.id, false);
        else if (parent) focusRow(parent);
        break;
      case "Enter":
      case " ":
        onSelect(node.id);
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  const dropProps = (id: string) => (onDrop && canDrop ? {
    onDragOver: (e: DragEvent) => {
      if (!canDrop(id, e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      if (over !== id) setOver(id);
    },
    onDragLeave: (e: DragEvent) => {
      if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) setOver((o) => (o === id ? null : o));
    },
    onDrop: (e: DragEvent) => {
      if (!canDrop(id, e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      setOver(null);
      onDrop(id, e.dataTransfer);
    },
  } : {});

  const renderLevel = (list: readonly TreeNode[], level: number): ReactNode =>
    list.map((node) => {
      const at = indexOf.get(node.id) ?? -1;
      // (GenesisTools) The group of children is a sibling of its treeitem in the DOM, so the treeitem owns it by id.
      const groupId = `${treeId}-group-${at}`;
      const branch = isBranch(node);
      const expanded = branch && open.has(node.id);
      const lit = node.id === current;
      const busy = pending?.has(node.id) ?? false;
      return (
        <li key={node.id} role="none" className="min-w-0">
          <div
            role="treeitem"
            tabIndex={node.id === stop ? 0 : -1}
            aria-level={level}
            aria-expanded={branch ? expanded : undefined}
            aria-selected={lit}
            aria-busy={busy || undefined}
            aria-owns={expanded && node.children?.length ? groupId : undefined}
            onFocus={(e) => { if (e.target === e.currentTarget) setFocused({ id: node.id, current }); }}
            data-tree-id={node.id}
            data-drop-over={over === node.id || undefined}
            data-tip={node.label}
            onClick={() => onSelect(node.id)}
            onKeyDown={(e) => onKeyDown(e, at)}
            {...dropProps(node.id)}
            style={{ paddingInlineStart: `calc(var(--sp-2) + ${level - 1} * var(--x-lead))` }}
            className={cn(
              "kit-tree-row flex min-h-[var(--row-nav)] w-full min-w-0 cursor-pointer select-none items-center gap-2 rounded-[var(--r-ctl)] pr-2 [font:var(--t-meta)] text-vk-muted-foreground",
              "transition-colors duration-[var(--duration-quick)] ease-[var(--ease-smooth-out)] motion-reduce:transition-none hover:bg-surface hover:text-vk-foreground",
              "data-[drop-over]:bg-surface data-[drop-over]:text-vk-foreground",
              lit && "bg-surface font-semibold text-vk-foreground",
              FOCUS_RING,
            )}
          >
            {branch ? (
              // The pointer's fold; the keyboard folds with ← → and a reader
              // hears aria-expanded, so the button stays out of the row's name.
              // Hidden from readers, it never takes focus: a press hands the
              // focus to its row, which owns the arrows (a focused aria-hidden
              // button is what the browser blocks and warns about).
              <button
                type="button"
                tabIndex={-1}
                aria-hidden="true"
                onMouseDown={(e) => {
                  e.preventDefault();
                  e.currentTarget.closest<HTMLElement>('[role="treeitem"]')?.focus();
                }}
                onClick={(e) => { e.stopPropagation(); onOpen(node.id, !expanded); }}
                className="-ml-1 flex size-4 shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 text-faint hover:text-vk-foreground"
              >
                <FoldChevron open={expanded} size={12} />
              </button>
            ) : <span aria-hidden="true" className="-ml-1 size-4 shrink-0" />}
            <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center">{node.lead}</span>
            <span className="min-w-0 flex-1 truncate" title={node.label}>{node.label}</span>
            {busy ? <Spinner size={12} aria-hidden="true" /> : node.end}
            {node.said ? <span className="sr-only">, {node.said}</span> : null}
          </div>
          {branch ? (
            <FoldBody open={expanded}>
              {node.children?.length ? <ul role="group" id={groupId} className="m-0 flex list-none flex-col p-0">{renderLevel(node.children, level + 1)}</ul> : null}
            </FoldBody>
          ) : null}
        </li>
      );
    });

  return (
    <ul ref={ref} role="tree" aria-label={label} className={cn("kit-tree m-0 flex list-none flex-col p-0", className)}>
      {renderLevel(nodes, 1)}
    </ul>
  );
}
