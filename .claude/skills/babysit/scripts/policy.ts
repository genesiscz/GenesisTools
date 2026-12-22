import { HIGH_SEVERITY_LABELS } from "@genesiscz/utils/review-text/declared-class";

/**
 * One policy for generated worker briefs, judging and reply disposition (2026-10-18): rounds 1 and 2 fix every valid finding whatever the PR's size; later rounds fix Critical, Major, High
 * and security, plus a Medium or Low that is cheap or of an earlier fix's class. Dedicated user reviews are fixed in full.
 */
export function roundPolicy(options: { round: number; changedFiles: number; dedicatedReview?: boolean }) {
    const { round, changedFiles, dedicatedReview = false } = options;
    if (!Number.isSafeInteger(round) || round < 1 || !Number.isSafeInteger(changedFiles) || changedFiles < 0) {
        throw new Error("round and changed-file count must be finite integers (round >= 1, files >= 0)");
    }
    const throughRound = 2;
    const fixAll = dedicatedReview || round <= throughRound;
    const text = [
        `Round ${round} (${changedFiles} changed files${dedicatedReview ? ", dedicated user review" : ""}): ` +
            (fixAll
                ? "fix EVERY valid finding, from critical, major and high to low."
                : "fix Critical, Major and High findings (three names of one level), and a valid Medium or Low only when the fix is cheap (about 20 changed lines) or the same class as an earlier round's fix."),
        "A valid security finding is always fixed, at any severity and in any round; use the reviewer's Security category. No round cap (stopAfter, a campaign limit) applies to it: fix it before the stop, and never answer it with a deferral.",
        fixAll
            ? "Fix every valid finding in this PR, including every file it needs; no deferral is accepted."
            : 'Other valid Medium/Low findings get an explained reply and stay OPEN. Use verdict "deferred" with a "reason" and explain the policy deferral; integrate posts them with --no-resolve.',
        "A rejection or no-change needs a cited file:line proving the finding wrong.",
    ].join(" ");
    return { fixAll, throughRound, text };
}

export function shouldFixFinding(policy: { fixAll: boolean }, severity: string, security = false): boolean {
    return policy.fixAll || security || HIGH_SEVERITY_LABELS.includes(severity.toLowerCase());
}

/** Deferred replies are never included in the batch that resolves threads, regardless of reviewer. */
export function isDeferredReply(item: { verdict?: unknown; deferred?: unknown }): boolean {
    return item.deferred === true || item.verdict === "deferred" || item.verdict === "belongs-elsewhere";
}
