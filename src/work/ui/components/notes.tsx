import { Skeleton } from "@genesiscz/utils/ui/components/skeleton";

/** The place of a feature that a later package builds. */
export function FeatureStub({ name, item }: { name: string; item: string }) {
    return (
        <div className="work-note">
            <p className="font-medium text-foreground">{name}</p>
            <p>
                This part is not built yet. Its work item is <span className="work-ref">{item}</span>.
            </p>
        </div>
    );
}

export function ErrorNote({ error }: { error: unknown }) {
    return (
        <p className="work-note work-tone-danger" role="alert">
            {error instanceof Error ? error.message : String(error)}
        </p>
    );
}

const SKELETON_ROWS = [
    { id: "a", width: "60%" },
    { id: "b", width: "42%" },
    { id: "c", width: "74%" },
    { id: "d", width: "51%" },
    { id: "e", width: "66%" },
    { id: "f", width: "38%" },
    { id: "g", width: "57%" },
    { id: "h", width: "70%" },
];

/** Rows in the shape of the list they stand in for. */
export function LoadingRows() {
    return (
        <div className="work-rows" aria-busy="true">
            {SKELETON_ROWS.map((row) => (
                <div key={row.id} className="work-row">
                    <Skeleton className="h-3" style={{ width: row.width }} />
                </div>
            ))}
        </div>
    );
}
