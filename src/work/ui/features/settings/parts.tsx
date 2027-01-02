/**
 * The parts every row of the Settings page is made of, shared by the page and by each area's settings file (the
 * labels, the times, the calendar, the people, the notes, the blocks, the detail): a group, a row, an exclusive
 * choice, a list choice, a number with its unit, and the page search that hides the rows that do not match. A row
 * drawn anywhere else would miss the next change to the look of a row, and the search would not find it.
 */
import { Fold } from "@app/work/ui/components/Fold";
import type { WebSettings } from "@app/work/ui/lib/settings";
import SegmentedControl from "@genesiscz/utils/ui/arc/segmented-control/segmented-control";
import { isOneOf } from "@genesiscz/utils/work/model/vocab";
import { useLocation } from "@tanstack/react-router";
import { cn } from "@ui/vitrinka/core/cn";
import { Search } from "lucide-react";
import {
    createContext,
    type ReactNode,
    type RefObject,
    useContext,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
} from "react";

/**
 * What a row sets: a key of the settings document, a key with its field ("time.soonDays"), or a row of the machine
 * file ("triggers", "reminders") or the theme, which live outside the document.
 */
export type SettingName =
    | keyof WebSettings
    | `${keyof WebSettings}.${string}`
    | "theme"
    | "triggers"
    | "reminders"
    | "integrations"
    | "routines"
    | "week";

/** The lib's guard, kept under this module's name for the settings files that read it here. */
export { isOneOf };

/** The words of a search, lower case; an empty search has none. */
export function searchWords(query: string | undefined): string[] {
    return (query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
}

/** True when every word of the search is in one of the texts; no words match everything. */
export function matchesSearch(words: readonly string[], ...texts: readonly (string | undefined)[]): boolean {
    if (words.length === 0) {
        return true;
    }

    const haystack = texts
        .filter((text) => text !== undefined)
        .join(" ")
        .toLowerCase();
    return words.every((word) => haystack.includes(word));
}

const NO_WORDS: readonly string[] = [];
const SearchContext = createContext<readonly string[]>(NO_WORDS);

/** The words of the page search, for a part that filters rows of its own (the labels). */
export function useSettingsSearch(): readonly string[] {
    return useContext(SearchContext);
}

export function SettingsSearchProvider({ words, children }: { words: readonly string[]; children: ReactNode }) {
    return <SearchContext.Provider value={words}>{children}</SearchContext.Provider>;
}

/** The anchor of a group (`/settings#settings-times`), so a link can open the page at it. */
export function groupAnchor(title: string): string {
    return `settings-${title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")}`;
}

/**
 * A group of rows under a short heading. While the page is searched, a group whose title matches shows all of its
 * rows; any other group shows only its matching rows, and hides when none match (styles.css, "Settings search").
 */
export function Group({ title, keywords, children }: { title: string; keywords?: string; children: ReactNode }) {
    const words = useSettingsSearch();
    const whole = words.length > 0 && matchesSearch(words, title, keywords);

    return (
        <section
            className="pt-5"
            aria-label={title}
            id={groupAnchor(title)}
            data-settings-group=""
            data-settings-group-match={whole ? "" : undefined}
        >
            <h2 className="px-[var(--work-pad-x)] pb-1 text-[0.75rem] font-medium text-muted-foreground">{title}</h2>
            <div className="border-t border-[var(--work-hairline)]">
                <SearchContext.Provider value={whole ? NO_WORDS : words}>{children}</SearchContext.Provider>
            </div>
        </section>
    );
}

interface SettingProps {
    name: SettingName;
    /** The anchor a link from another screen lands on (`/settings#setting-blocks-project`). */
    id?: string;
    label: string;
    detail: string;
    /** More words the search finds the row by (the names of its choices). */
    keywords?: string;
    /** The control takes the whole width under the words (a set of chips, a list). */
    wide?: boolean;
    /**
     * Why the row does nothing now, when another setting turns it off ("No list is picked above"). The row reads
     * quiet and says so; the caller disables the control.
     */
    off?: string;
    children: ReactNode;
}

/** One setting: its name and what it decides on the left, the control on the right or, when wide, under them. */
export function Setting({ name, id, label, detail, keywords, wide = false, off, children }: SettingProps) {
    const words = useSettingsSearch();

    if (!matchesSearch(words, label, detail, keywords)) {
        return null;
    }

    return (
        <div
            className={
                wide
                    ? "flex flex-col gap-2 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] py-3"
                    : "flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] py-2.5"
            }
            id={id}
            data-setting={name}
            data-setting-off={off === undefined ? undefined : ""}
        >
            {/* The words keep a readable width; a control that does not fit beside them goes under them (Y-08). */}
            <div className={cn("min-w-[min(100%,16rem)] flex-1", off !== undefined && "text-muted-foreground")}>
                <p className="text-[0.8125rem] leading-5 font-medium">{label}</p>
                <p className="text-[0.75rem] leading-4 text-muted-foreground">
                    {detail}
                    {off !== undefined && <span className="work-tone-warn"> Off now: {off}.</span>}
                </p>
            </div>
            <div className={wide ? "min-w-0" : "max-w-full flex-none"}>{children}</div>
        </div>
    );
}

interface FoldSettingProps {
    name: SettingName;
    label: string;
    /** What it does now: the line a person reads without opening it. */
    detail: string;
    keywords?: string;
    /** The control of the line; it may open the form (a setup that is not made yet has nothing to turn on). */
    control: (form: { open: boolean; show: () => void }) => ReactNode;
    status?: ReactNode;
    children: ReactNode;
}

/**
 * A setting with a form of its own (an integration, a routine): one line with its name, what it does now and its switch,
 * and the form under it after a press. A search that finds it opens it, because what it found can be in the form.
 */
export function FoldSetting({ name, label, detail, keywords, control, status, children }: FoldSettingProps) {
    const words = useSettingsSearch();
    const [chosen, setChosen] = useState<boolean>();
    const open = chosen ?? words.length > 0;

    if (!matchesSearch(words, label, detail, keywords)) {
        return null;
    }

    return (
        <div className="border-b border-[var(--work-hairline)]" data-setting={name}>
            <Fold
                title={label}
                summary={detail}
                open={open}
                onOpenChange={setChosen}
                control={control({ open, show: () => setChosen(true) })}
                status={status}
            >
                {children}
            </Fold>
        </div>
    );
}

interface ChoiceProps<T extends string> {
    label: string;
    list: readonly T[];
    labels?: Record<T, string>;
    /** Undefined when the saved value is none of the choices (a value another door wrote): no choice is marked. */
    value: T | undefined;
    onChange: (value: T) => void;
}

/**
 * One exclusive choice: Arc's segmented control, narrowed back to the setting's own values. The kit's Segmented
 * needs vitrinka's `vt-seg` rules, which the kit snapshot does not carry.
 */
export function Choice<T extends string>(props: ChoiceProps<T>) {
    const { label, list, labels, value, onChange } = props;
    const fits = useChoiceFits();

    if (!fits.fits) {
        return <ListChoice {...props} />;
    }

    return (
        <span ref={fits.slot} className="block max-w-full">
            <span ref={fits.whole} className="inline-block w-max">
                <SegmentedControl
                    label={label}
                    options={list.map((option) => ({ value: option, label: labels?.[option] ?? option }))}
                    value={value ?? ""}
                    onValueChange={(next) => {
                        if (isOneOf(list, next)) {
                            onChange(next);
                        }
                    }}
                />
            </span>
        </span>
    );
}

/**
 * Whether a segmented choice fits its settings row (Y-08): its whole width, measured while it shows, against the
 * width inside the row. One that does not fit is a list choice instead, so no row scrolls the page sideways (five
 * "Day it …" choices made the page 693 px wide in a 480 px window); it comes back when the row is wide enough again.
 */
function useChoiceFits(): {
    fits: boolean;
    slot: RefObject<HTMLSpanElement | null>;
    whole: RefObject<HTMLSpanElement | null>;
} {
    const slot = useRef<HTMLSpanElement | null>(null);
    const whole = useRef<HTMLSpanElement | null>(null);
    const natural = useRef(0);
    const [fits, setFits] = useState(true);

    useLayoutEffect(() => {
        const row =
            slot.current?.closest<HTMLElement>("[data-fold-body], [data-setting]") ?? slot.current?.parentElement;

        if (row === null || row === undefined || typeof ResizeObserver === "undefined") {
            return;
        }

        const check = () => {
            if (whole.current !== null) {
                natural.current = whole.current.offsetWidth;
            }

            const style = getComputedStyle(row);
            const room = row.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight);
            setFits(natural.current <= room);
        };

        check();
        const observer = new ResizeObserver(check);
        observer.observe(row);

        // The words of a choice can arrive later (the openers of this Mac), and then the control is wider.
        if (whole.current !== null) {
            observer.observe(whole.current);
        }

        return () => observer.disconnect();
    }, []);

    return { fits, slot, whole };
}

/** The look of a field of a settings row: a number, a list. */
export const CONTROL_CLASS =
    "h-8 rounded-md border border-input bg-background px-2 text-sm tabular-nums outline-none hover:bg-[var(--work-wash)] focus:ring-1 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-50";

/** One choice of a longer list, as a menu: the same values and words as `Choice`. */
export function ListChoice<T extends string>({
    label,
    list,
    labels,
    value,
    onChange,
    disabled = false,
}: ChoiceProps<T> & { disabled?: boolean }) {
    return (
        <select
            aria-label={label}
            className={CONTROL_CLASS}
            value={value ?? ""}
            disabled={disabled}
            onChange={(event) => {
                const next = event.currentTarget.value;

                if (isOneOf(list, next)) {
                    onChange(next);
                }
            }}
        >
            {value === undefined && <option value="">Pick one</option>}
            {list.map((option) => (
                <option key={option} value={option}>
                    {labels?.[option] ?? option}
                </option>
            ))}
        </select>
    );
}

/**
 * A whole number in its bounds with its unit beside it ("14 days", "600 ms"). It is written on Enter or when the
 * field loses focus, never on each key; a number out of bounds is not written, says the bounds, and Escape puts the
 * saved one back.
 */
export function NumberField({
    label,
    value,
    min,
    max,
    step = 1,
    unit,
    disabled = false,
    onCommit,
}: {
    label: string;
    value: number;
    min: number;
    max: number;
    step?: number;
    unit: string;
    disabled?: boolean;
    onCommit: (value: number) => void;
}) {
    const [draft, setDraft] = useState<string>();
    const typed = draft === undefined ? undefined : Number(draft);
    const fits = typed !== undefined && draft !== "" && Number.isInteger(typed) && typed >= min && typed <= max;
    const commit = (): void => {
        if (typed !== undefined && fits && typed !== value) {
            onCommit(typed);
        }

        setDraft(undefined);
    };

    return (
        <span className="flex flex-col items-end gap-1">
            <label className="flex items-center gap-1.5 text-sm">
                <input
                    type="number"
                    min={min}
                    max={max}
                    step={step}
                    inputMode="numeric"
                    aria-label={label}
                    title={`${min} to ${max} ${unit}; Enter saves, Escape puts it back`}
                    className={`${CONTROL_CLASS} w-20`}
                    value={draft ?? String(value)}
                    disabled={disabled}
                    onChange={(changed) => setDraft(changed.currentTarget.value)}
                    onBlur={commit}
                    onKeyDown={(pressed) => {
                        if (pressed.key === "Enter") {
                            pressed.preventDefault();
                            commit();
                        } else if (pressed.key === "Escape") {
                            setDraft(undefined);
                        }
                    }}
                />
                <span className="text-muted-foreground">{unit}</span>
            </label>
            {draft !== undefined && !fits && (
                <span className="work-tone-warn text-xs" role="status">
                    {min} to {max} {unit}
                </span>
            )}
        </span>
    );
}

/** A row the page search counts: a setting, a label's look, or a group whose title matched and that has no rows. */
const COUNTED =
    "[data-setting], [data-label-row], [data-settings-group-match]:not(:has([data-setting], [data-label-row]))";

/**
 * How many rows a search shows under `root`, read again when the rows change (a late list, the next word). One
 * observer while a search runs, taken back when it ends or the page closes.
 */
export function useShownRows(root: RefObject<HTMLElement | null>, searching: boolean): number {
    const [count, setCount] = useState(0);

    useEffect(() => {
        const element = root.current;

        if (!searching || element === null) {
            return;
        }

        const read = (): void => setCount(element.querySelectorAll(COUNTED).length);
        read();
        const observer = new MutationObserver(read);
        observer.observe(element, { childList: true, subtree: true });
        return () => observer.disconnect();
    }, [root, searching]);

    return count;
}

/**
 * The search over the page: a word of a setting's name or of what it decides keeps that row; Escape clears it. The
 * line under it counts what shows, or says that nothing matched with the way back.
 */
export function SettingsSearchField({
    query,
    shown,
    onChange,
}: {
    query: string;
    shown: number;
    onChange: (query: string) => void;
}) {
    return (
        <div className="flex w-full flex-wrap items-center gap-x-3 gap-y-1">
            <label className="relative flex items-center">
                <Search
                    aria-hidden="true"
                    className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground"
                />
                <input
                    type="search"
                    value={query}
                    placeholder="Find a setting"
                    aria-label="Find a setting"
                    className={cn(CONTROL_CLASS, "w-64 pl-7")}
                    data-settings-search=""
                    onChange={(event) => onChange(event.currentTarget.value)}
                    onKeyDown={(event) => {
                        if (event.key === "Escape" && query !== "") {
                            event.preventDefault();
                            onChange("");
                        }
                    }}
                />
            </label>
            {searchWords(query).length > 0 && (
                <p className="m-0 text-[0.75rem] text-muted-foreground" role="status">
                    {shown === 0 ? (
                        <>
                            {`No setting matches "${query.trim()}". `}
                            <button type="button" className="work-link" onClick={() => onChange("")}>
                                Show every setting
                            </button>
                        </>
                    ) : (
                        `${shown} ${shown === 1 ? "row matches" : "rows match"} "${query.trim()}"`
                    )}
                </p>
            )}
        </div>
    );
}

/** How long a landing holds its row in place while the page settles under it. */
const HOLD_MS = 2000;

/** What a person does to scroll on their own: the landing lets go at once. */
const TAKEOVERS = ["wheel", "touchstart", "keydown", "pointerdown"] as const;

/** The nearest box that scrolls the row; null for the page itself. */
function scrollerOf(row: HTMLElement): HTMLElement | null {
    for (let node = row.parentElement; node !== null; node = node.parentElement) {
        const { overflowY } = getComputedStyle(node);

        if ((overflowY === "auto" || overflowY === "scroll") && node.scrollHeight > node.clientHeight) {
            return node;
        }
    }

    return null;
}

/**
 * Scroll only the box that holds the row, so the row stands in the middle of the room under the sticky top bar (its
 * scroll margin, styles.css). `scrollIntoView` also scrolls every other box around the row, and its "start" ignores
 * nothing a later layout does.
 */
function centerUnderBar(row: HTMLElement): void {
    const scroller = scrollerOf(row);
    const bar = Number.parseFloat(getComputedStyle(row).scrollMarginTop) || 0;
    const top = scroller === null ? 0 : scroller.getBoundingClientRect().top;
    const height = scroller === null ? window.innerHeight : scroller.clientHeight;
    const box = row.getBoundingClientRect();
    const target = top + bar + Math.max(0, (height - bar - box.height) / 2);
    (scroller ?? window).scrollBy({ top: box.top - target, behavior: "instant" });
}

/**
 * The row an address names (`#label-type-bug`), when it starts with `prefix`: once `ready` and the row exists, it
 * is scrolled to the middle of the room under the top bar and takes the focus, again for each new click of a link to
 * it. Rows that come later (a list read from the server) are waited for a second. The caller marks the row with
 * `data-anchored`.
 *
 * The landing holds (V-04): for two seconds, or until the person scrolls or types, a row that something else moves (the
 * router's own scroll to the hash, which runs on its own schedule, or a section that finishes its read) is put back
 * where it landed. A link to a row passes `hashScrollIntoView={false}`, so this is the only scroll it starts.
 */
export function useLandOnAnchor(prefix: string, ready: boolean): string | undefined {
    const hash = useLocation({ select: (location) => location.hash });
    const visit = useLocation({ select: (location) => location.state.__TSR_key });
    const anchor = hash.startsWith(prefix) ? hash : undefined;

    useEffect(() => {
        if (anchor === undefined || !ready) {
            return;
        }

        let frame = 0;
        let tries = 0;
        let until = 0;
        let landedAt = 0;
        const letGo = (): void => {
            until = 0;

            for (const type of TAKEOVERS) {
                window.removeEventListener(type, letGo, true);
            }
        };
        const hold = (): void => {
            const row = document.getElementById(anchor);

            if (row === null || performance.now() > until) {
                letGo();
                return;
            }

            if (Math.abs(row.getBoundingClientRect().top - landedAt) > 1) {
                centerUnderBar(row);
                landedAt = row.getBoundingClientRect().top;
            }

            frame = requestAnimationFrame(hold);
        };
        const land = (): void => {
            const row = document.getElementById(anchor);

            if (row === null) {
                if (tries < 60) {
                    tries += 1;
                    frame = requestAnimationFrame(land);
                }

                return;
            }

            centerUnderBar(row);
            row.focus({ preventScroll: true });
            landedAt = row.getBoundingClientRect().top;
            until = performance.now() + HOLD_MS;

            for (const type of TAKEOVERS) {
                window.addEventListener(type, letGo, { capture: true, passive: true });
            }

            frame = requestAnimationFrame(hold);
        };

        land();
        return () => {
            cancelAnimationFrame(frame);
            letGo();
        };
    }, [anchor, ready, visit]);

    return anchor;
}
