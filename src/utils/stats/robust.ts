import { median } from "@genesiscz/utils/math";

/** Median of the values and their robust spread (1.4826 times the MAD); 0 and 0 for none. */
export function usualAndSpread(values: readonly number[]): { usual: number; spread: number } {
    const usual = median([...values]) ?? 0;
    const spread = 1.4826 * (median(values.map((entry) => Math.abs(entry - usual))) ?? 0);
    return { usual, spread };
}

/** How far above the usual a value stands, in robust units: median and MAD of the baseline, with a floor for a flat one. */
export function robustZ(value: number, baseline: readonly number[], floor: number): { z: number; usual: number } {
    return scaleOf(baseline, floor)(value);
}

/** `robustZ` for many values of one baseline, which is measured once and not once for each value. */
export function scaleOf(baseline: readonly number[], floor: number): (value: number) => { z: number; usual: number } {
    if (baseline.length === 0) {
        return (value) => ({ z: 0, usual: value });
    }

    const { usual, spread } = usualAndSpread(baseline);
    return (value) => ({ z: (value - usual) / Math.max(spread, floor), usual });
}

/**
 * The values before `index` that a value is compared with: the last `span` of them, without the `skip` nearest ones,
 * which overlap it. At the start of a stream there is too little history, so the first `span` values stand in.
 */
export function baselineFor(series: readonly number[], index: number, { span, skip }: { span: number; skip: number }) {
    const end = Math.max(0, index - skip);

    if (end >= span / 6) {
        return series.slice(Math.max(0, end - span), end);
    }

    return series.slice(0, span);
}
