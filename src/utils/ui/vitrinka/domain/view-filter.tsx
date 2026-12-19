// Copied from /Users/Martin/Tresors/Projects/LEFTEQ/vitrinka/internal/web/src/kit/domain/view-filter.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// ViewFilter (Vitrinka for Teams D12, AC 7): a collection's named saved
// views as a quiet Segmented — the first `max` as words, the rest in a
// "More views" menu — harvested from the PM Display menu's saved views
// (pm/components/filter-bar.tsx `DisplayMenu`: the menu lists the views, and
// "Save current as view…" unfolds into an inline name field without closing
// the menu). It fills the ViewBar's `views` slot.
//
// - The view in use always shows as a word: picked from the menu, it takes
//   the last visible place (the Segmented checks only what it shows).
// - Unify Phase 1 (DESIGN.md § Component map, "saved views"): ViewFilter is
//   the ONE saved-views face, and its save is a `Modal sm` ("Save view"):
//   the name on the kit Field's one underline, Cancel (the quiet verb) and
//   the one primary carrying its key — never a field folded into the menu.
// - Saving under a name a view already has ASKS first (Confirm: "Replace
//   the view “Mine”?"), never overwrites; the names compare with case and
//   accents folded. A save that fails keeps the modal open with the name
//   and says so on the field's line (a replace that fails reopens it).
// - The name field keeps its keys from any type-ahead around it.
// e2e: the radiogroup `label` ("Views"), the menu button "More views" (or
// "Save view" when every view shows), the field "View name".
import { useRef, useState, type FormEvent } from "react";
import { cn } from "../core/cn";
import { Button, IconButton } from "../atoms/button";
import { Field } from "../atoms/field";
import { More, Plus } from "../atoms/icons";
import { Input } from "../atoms/input";
import { Segmented } from "../atoms/segmented";
import { TextAction } from "../atoms/text-action";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../atoms/dropdown-menu";
import { Confirm } from "../layout/confirm";
import { Modal, ModalBody, ModalFooter } from "../layout/modal";

export interface SavedView {
  id: string;
  name: string;
}

export interface ViewFilterProps {
  views: readonly SavedView[];
  /** The id of the view in use. */
  value: string;
  onChange: (id: string) => void;
  /** Saves what is on screen as `name`; `replaces` is the view of that name
   *  the person agreed to replace. Without it the menu offers no save. */
  onSave?: (name: string, replaces?: SavedView) => void | Promise<void>;
  /** Names the radiogroup (default "Views"). */
  label?: string;
  /** Views shown as words before the menu takes the rest (default 4). */
  max?: number;
  className?: string;
}

/** Two view names that read as one: case, accents and spacing folded. */
export function sameViewName(a: string, b: string): boolean {
  const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
  return fold(a) === fold(b);
}

/** The views shown as words and the ones the menu holds; the view in use
 *  is always among the shown, taking the last place when it sat beyond. */
export function splitViews(views: readonly SavedView[], value: string, max: number): { shown: SavedView[]; rest: SavedView[] } {
  const cap = Math.max(1, max);
  const shown = views.slice(0, cap);
  const current = views.find((v) => v.id === value);
  if (current && !shown.includes(current)) shown.splice(shown.length - 1, 1, current);
  return { shown, rest: views.filter((v) => !shown.includes(v)) };
}

export function ViewFilter({ views, value, onChange, onSave, label = "Views", max = 4, className }: ViewFilterProps) {
  // `naming`: the Save view modal is up; `failed`: the last save of `name`
  // was refused (said on the field's line, the name kept for another try).
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [ask, setAsk] = useState<{ name: string; replaces: SavedView } | null>(null);
  // The menu hands focus to the modal, never back to its trigger.
  const toModal = useRef(false);
  const { shown, rest } = splitViews(views, value, max);

  const openNaming = (open: boolean, next = "", error: string | null = null) => {
    setNaming(open);
    setName(next);
    setFailed(error);
  };
  const save = async (next: string, replaces?: SavedView) => {
    if (!onSave) return;
    setBusy(true);
    try {
      await onSave(next, replaces);
      openNaming(false);
    } catch (error: unknown) {
      console.error(`view filter: saving the view “${next}” failed`, error);
      openNaming(true, next, next);
    } finally {
      setBusy(false);
    }
  };
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const next = name.trim();
    if (!next || busy) return;
    const replaces = views.find((v) => sameViewName(v.name, next));
    if (replaces) {
      setNaming(false);
      setAsk({ name: next, replaces });
    } else void save(next);
  };

  return (
    <div className={cn("flex min-w-0 items-center gap-1", className)}>
      {shown.length ? <Segmented quiet items={shown.map((v) => ({ value: v.id, label: v.name }))} value={value} onChange={onChange} aria-label={label} /> : null}
      {rest.length || onSave ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton size="sm" aria-label={rest.length ? "More views" : "Save view"} icon={rest.length ? <More /> : <Plus />} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" onCloseAutoFocus={(e) => { if (toModal.current) e.preventDefault(); toModal.current = false; }}>
            {rest.length ? (
              <DropdownMenuRadioGroup value={value} onValueChange={onChange}>
                {rest.map((v) => <DropdownMenuRadioItem key={v.id} value={v.id}><span className="min-w-0 flex-1 truncate">{v.name}</span></DropdownMenuRadioItem>)}
              </DropdownMenuRadioGroup>
            ) : null}
            {rest.length && onSave ? <DropdownMenuSeparator /> : null}
            {onSave ? (
              <DropdownMenuItem lead={<Plus />} onSelect={() => { toModal.current = true; openNaming(true); }}>Save current as view…</DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {onSave ? (
        <Modal open={naming} onOpenChange={(o) => { if (!o && !busy) openNaming(false); }} title="Save view" size="sm">
          <form className="flex min-h-0 flex-1 flex-col" onSubmit={submit}>
            <ModalBody>
              <Field label="View name" error={failed !== null ? <>Couldn’t save “{failed}”. Try again.</> : undefined}>
                <Input
                  autoFocus
                  variant="line"
                  value={name}
                  maxLength={120}
                  aria-label="View name"
                  onChange={(e) => { setName(e.target.value); setFailed(null); }}
                  onKeyDown={(e) => e.stopPropagation()}
                />
              </Field>
            </ModalBody>
            <ModalFooter>
              <TextAction onClick={() => openNaming(false)} disabled={busy}>Cancel</TextAction>
              <Button type="submit" variant="primary" shortcut="↵" disabled={busy || !name.trim()}>Save view</Button>
            </ModalFooter>
          </form>
        </Modal>
      ) : null}
      <Confirm
        open={ask !== null}
        onOpenChange={(o) => { if (!o) setAsk(null); }}
        title={`Replace the view “${ask?.replaces.name ?? ""}”?`}
        detail="It takes what is on screen now; what it held before is gone."
        confirm="Replace view"
        destructive
        onConfirm={() => { if (ask) void save(ask.name, ask.replaces); setAsk(null); }}
      />
    </div>
  );
}
