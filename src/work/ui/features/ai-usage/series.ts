import { OTHER } from "./ai-usage-model";

export function seriesColor(slot: number | null): string {
    return `var(--ai-series-${slot ?? OTHER})`;
}
