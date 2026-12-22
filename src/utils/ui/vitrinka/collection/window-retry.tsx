// Copied from vitrinka/internal/web/src/kit/collection/window-retry.tsx at 2026-12-07T13:43:57+01:00 at commit hash 105f7bf7946714080091c3cc3efe965a1f2b22ab
// The one quiet line a windowed surface shows when its next page failed:
// automatic continuation has stopped (core/virtual-rows), the reader
// retries. A sentence, so the meta voice (grammar rule 7: mono is for keys,
// ages, counts, dates and kickers only).
import { TextAction } from "../atoms/text-action";
import type { VirtualRows } from "../core/virtual-rows";

export function WindowRetry({ virtual, what }: { virtual: Pick<VirtualRows, "stalled" | "retry" | "drained"> & { /** (GenesisTools) Stopped at the automatic size bound. */ capped?: boolean }; what: string }) {
  if (!virtual.stalled) return null;
  if (virtual.capped) {
    return (
      <p className="m-0 flex items-center gap-3 py-2 [font:var(--t-meta)]">
        <span className="text-faint">more {what} are waiting</span>
        <TextAction onClick={virtual.retry} aria-label={`Load more ${what}`}>more…</TextAction>
      </p>
    );
  }
  return (
    <p className="m-0 flex items-center gap-3 py-2 [font:var(--t-meta)]">
      <span className="text-faint">{virtual.drained ? `no more ${what} in the last pages` : `the next ${what} did not load`}</span>
      <TextAction onClick={virtual.retry} aria-label={virtual.drained ? `Load more ${what}` : `Retry loading ${what}`}>{virtual.drained ? "more…" : "retry…"}</TextAction>
    </p>
  );
}
