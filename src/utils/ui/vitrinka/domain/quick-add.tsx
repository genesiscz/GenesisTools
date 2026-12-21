// Copied from vitrinka/internal/web/src/kit/domain/quick-add.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// QuickAdd (VIT-2500): the ONE inline-create field. A title typed where the
// person is looking — a list's or a table's last row (TaskList `add`), a
// board lane's head, a sprint's work — with the facts its words set shown as
// removable chips after it. Enter adds and keeps the field for the next
// one; Escape drops the draft, then leaves the field; a blur files nothing.
//
// The host owns the words' meaning (the project's people and labels are
// its vocabulary): it hands `tokens` — the title with the tokens' words
// taken out, and one chip per token — and reads them back in its own
// `onAdd`. Without `tokens` the field is a plain title.
import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { cn } from "../core/cn";
import { FocusChip } from "../atoms/chip";
import { Input } from "../atoms/input";

export interface QuickAddChip {
  key: string;
  label: ReactNode;
  /** The ✕'s accessible name ("Remove Due Fri Nov 13"). */
  removeLabel: string;
  onRemove: () => void;
}

export interface QuickAddTokens {
  /** The draft with every token's words taken out: what Enter adds. */
  title: string;
  chips: readonly QuickAddChip[];
}

export interface QuickAdd {
  /** The field's accessible name ("Add a task"). */
  label: string;
  placeholder?: string;
  /** Enter with a title; the field clears (a controlled caller clears it). */
  onAdd: (title: string) => void | Promise<unknown>;
  /** Controlled: the draft survives a virtualised list's scrolling. */
  value?: string;
  onValueChange?: (v: string) => void;
  /** What the draft's words set besides the title. */
  tokens?: QuickAddTokens;
  disabled?: boolean;
  autoFocus?: boolean;
  /** Escape on an empty field (a host that opened the field closes it). */
  onLeave?: () => void;
}

/** The field's parts for a host that is its own <form> (a list's row):
 *  `submit` for the form, `field` for the title's cell. */
export function useQuickAdd(add: QuickAdd, { wrap = false }: { /** The chips take their own line under the field (a narrow host). */ wrap?: boolean } = {}): { submit: (e: FormEvent) => void; field: ReactNode } {
  const [own, setOwn] = useState("");
  const value = add.value ?? own;
  const set = (v: string) => { if (add.value === undefined) setOwn(v); add.onValueChange?.(v); };
  // (GenesisTools) A refused add gives the draft back and says so, and never over newer typing.
  const [failure, setFailure] = useState<string | null>(null);
  const latest = useRef(value);
  latest.current = value;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const title = (add.tokens ? add.tokens.title : value).trim();
    if (!title || add.disabled) return;
    set("");
    latest.current = "";
    setFailure(null);
    const restore = (error: unknown) => {
      if (latest.current === "") set(value);
      setFailure(error instanceof Error ? error.message : String(error));
    };
    try {
      void Promise.resolve(add.onAdd(title)).catch(restore);
    } catch (error) {
      restore(error);
    }
  };
  const field = (
    <>
      <Input variant="quiet" aria-label={add.label} placeholder={add.placeholder ?? add.label} value={value} disabled={add.disabled} autoFocus={add.autoFocus}
        onChange={(e) => { setFailure(null); set(e.currentTarget.value); }}
        onKeyDown={(e) => {
          if (e.key !== "Escape") return;
          e.stopPropagation();
          if (value) set("");
          else { e.currentTarget.blur(); add.onLeave?.(); }
        }} />
      {failure !== null ? <span role="alert" className="w-full min-w-0 [font:var(--t-caption)] text-[var(--color-type-bug)]">Not added: {failure}</span> : null}
      {add.tokens?.chips.length ? (
        <span role="group" aria-label={`${add.label}: what it sets`} className={wrap ? "flex w-full min-w-0 flex-wrap items-center gap-1 pb-2" : "flex shrink-0 items-center gap-1 pl-2"}>
          {add.tokens.chips.map((c) => <FocusChip key={c.key} label={c.label} removeLabel={c.removeLabel} onRemove={c.onRemove} />)}
        </span>
      ) : null}
    </>
  );
  return { submit, field };
}

/** The field as its own form: a board lane's composer. */
export function QuickAddForm({ add, className, "data-e2e": e2e }: { add: QuickAdd; className?: string; "data-e2e"?: string }) {
  const q = useQuickAdd(add, { wrap: true });
  return (
    <form className={cn("kit-quick-add flex min-h-[var(--row-list)] min-w-0 flex-wrap items-center", className)} data-add={add.label} data-e2e={e2e} onSubmit={q.submit}>
      {q.field}
    </form>
  );
}
