/**
 * The copy menus: one on an item (link, ref, ref with title, markdown link) and one on a view (link to the view,
 * markdown, standup, refs, CSV and JSON of the rows on screen). A selection narrows the view menu to the selected
 * rows. The trigger shows a check and "Copied" for a moment after a copy (W2-30).
 */
import {
    csvSummary,
    DEFAULT_EXPORT_COLUMNS,
    exportedRows,
    exportName,
    itemLink,
    markdownLink,
    markdownList,
    refsText,
    rowsAsCsv,
    rowsAsJson,
    type ShareNode,
    standupText,
    viewLink,
} from "@app/work/ui/features/share/share";
import { useSelection } from "@app/work/ui/lib/selection";
import { Button } from "@ui/arc/button/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@ui/vitrinka/atoms/dropdown-menu";
import { Check, Copy, Share2 } from "lucide-react";
import { toast } from "sonner";
import { copyText, downloadText, useCopied } from "./clipboard";

function here(): string {
    return window.location.href;
}

/** The copy choices of one item (W3-5, M3-15, M2-24). */
export function ItemCopyMenu({ itemRef, title, project }: { itemRef: string; title?: string; project?: string }) {
    const [copied, copy] = useCopied();
    const link = () => itemLink(here(), itemRef, project);
    const choices: { id: string; label: string; text: () => string }[] = [
        { id: "link", label: "Copy link", text: link },
        { id: "ref", label: `Copy the ref ${itemRef}`, text: () => itemRef },
        ...(title === undefined
            ? []
            : [
                  { id: "ref-title", label: "Copy ref and title", text: () => `${itemRef} ${title}` },
                  { id: "markdown", label: "Copy as markdown link", text: () => markdownLink(itemRef, title, link()) },
              ]),
    ];

    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <Button
                    variant="ghost"
                    size="sm"
                    className="flex-none px-1.5"
                    aria-label={copied === null ? "Copy the link or the ref" : "Copied"}
                    title={copied === null ? "Copy the link or the ref" : "Copied"}
                    data-e2e="work-item-copy"
                >
                    {copied === null ? <Copy className="size-3.5" /> : <Check className="size-3.5" />}
                    {copied !== null && <span className="text-xs">Copied</span>}
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
                {choices.map((choice) => (
                    <DropdownMenuItem key={choice.id} onSelect={() => void copy(choice.id, choice.text())}>
                        {choice.label}
                    </DropdownMenuItem>
                ))}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

export interface ViewShareMenuProps {
    /** The rows on screen, in their order. */
    nodes: readonly ShareNode[];
    /** The visible column ids, in their order, for the CSV; absent writes the default set. */
    columns?: readonly string[];
    /** The titles of the rows on screen by ref, so the CSV's Parent column names the parent. */
    titles?: ReadonlyMap<string, string>;
    /** The project, or "all", for the file name. */
    scope: string;
}

/** Copy and export of what the view shows (M2-25, M3-16); a selection narrows it to the selected rows. */
export function ViewShareMenu({ nodes, columns, titles, scope }: ViewShareMenuProps) {
    const selected = useSelection();
    const [copied, copy] = useCopied();
    const picked = selected.size > 0 ? nodes.filter((node) => selected.has(node.ref)) : nodes;
    const rows = exportedRows(picked);
    const what = selected.size > 0 ? `the ${rows.length} selected` : `the ${rows.length} shown`;
    const linkOf = (node: ShareNode) => itemLink(here(), node.ref, node.project);
    const say = (count: number) => `Copied ${count} ${count === 1 ? "item" : "items"}`;
    // The CSV holds the columns the view shows, in its order (w_h1ccwkuh); its note says how many it wrote.
    const csvShown = columns ?? DEFAULT_EXPORT_COLUMNS;
    const csv = () => rowsAsCsv(rows, csvShown, { titles });
    const csvWrote = csvSummary(rows.length, csvShown);

    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="sm" data-e2e="work-view-share">
                    {copied === null ? <Share2 className="size-3.5" /> : <Check className="size-3.5" />}
                    {copied === null ? "Copy" : "Copied"}
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-64">
                <DropdownMenuItem onSelect={() => void copy("view", viewLink(here()), "Copied the link to this view")}>
                    Copy link to this view
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
                    {rows.length === 0 ? "No rows to copy" : `Of ${what} ${rows.length === 1 ? "item" : "items"}`}
                </DropdownMenuLabel>
                <DropdownMenuItem
                    disabled={rows.length === 0}
                    onSelect={() => void copy("markdown", markdownList(rows, linkOf), say(rows.length))}
                >
                    Copy as markdown list
                </DropdownMenuItem>
                <DropdownMenuItem
                    disabled={rows.length === 0}
                    onSelect={() => void copy("standup", standupText(rows), "Copied the standup text")}
                >
                    Copy as standup text
                </DropdownMenuItem>
                <DropdownMenuItem
                    disabled={rows.length === 0}
                    onSelect={() => void copy("refs", refsText(rows), say(rows.length))}
                >
                    Copy refs
                </DropdownMenuItem>
                <DropdownMenuItem
                    disabled={rows.length === 0}
                    onSelect={() => void copyText(csv(), `Copied ${csvWrote} as CSV`)}
                >
                    Copy as CSV
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                    disabled={rows.length === 0}
                    onSelect={() => {
                        const name = exportName(scope, "csv");
                        downloadText(name, "text/csv;charset=utf-8", csv());
                        toast(`Saved ${name}: ${csvWrote}`);
                    }}
                >
                    Download CSV
                </DropdownMenuItem>
                <DropdownMenuItem
                    disabled={rows.length === 0}
                    onSelect={() => downloadText(exportName(scope, "json"), "application/json", rowsAsJson(rows))}
                >
                    Download JSON
                </DropdownMenuItem>
            </DropdownMenuContent>
        </DropdownMenu>
    );
}
