/** GitHub: a pull request that waits for the owner's review, and an issue or pull request that is assigned to him. */
import type { GitHubReads } from "@app/github/lib/my-work";
import {
    assignedCursor,
    assignedPage,
    cursorOf,
    findAssigned,
    movedPlaces,
} from "@genesiscz/utils/work/integrations/assigned";
import { defineIntegration } from "@genesiscz/utils/work/integrations/define";
import type { Integration } from "@genesiscz/utils/work/integrations/types";
import { z } from "zod";
import { githubIssueKind } from "../../triggers/github-issue";
import { githubPrKind } from "../../triggers/github-pr";

const settingsSchema = z.strictObject({
    /** Also the reviews that a team of his is asked for. Off: only the ones that name him. */
    teams: z.boolean().default(false),
});

/** The GitHub tool loads on the first read only: every `tools work` command imports this file. */
const github = () => import("@app/github/lib/my-work");
const ownReads = async () => (await github()).gitHubReads();

const noLogin = (reason: string) =>
    ({
        kind: "blocked",
        code: "grant-missing",
        reason,
        fix: { command: "gh auth login", sentence: "Sign in to GitHub on this Mac." },
    }) as const;

export function githubIntegration(
    connect: () => Promise<GitHubReads | null> = ownReads,
    now = () => new Date()
): Integration<"github"> {
    return defineIntegration({
        id: "github",
        label: "GitHub",
        glyph: "code",
        privacy: "work",
        settings: settingsSchema,
        evidence: { request: githubPrKind(), issue: githubIssueKind() },
        reads: {
            everyMinutes: 10,
            // Named, although it is his work: else each open-source project that asks him becomes an item.
            scopes: "named",
            cursor: assignedCursor,
            async read({ settings: { teams }, cursor, from, named, looking, limit, signal }) {
                const reads = await connect();

                if (reads === null) {
                    return noLogin("This Mac has no GitHub token.");
                }

                try {
                    const { gitHubWork } = await github();
                    const me = await reads.login(signal);
                    const reader = `github.com/${me}`;
                    const after = cursorOf(cursor, reader);
                    const since = after === null ? from : new Date(after.at);
                    const repos = looking ? null : [...named];
                    const moved =
                        repos === null
                            ? null
                            : await movedPlaces({
                                  integration: "github",
                                  named: repos,
                                  nameNow: (name) => reads.repository(name, signal),
                              });

                    if (moved !== null) {
                        return moved;
                    }

                    const lists = await gitHubWork({ reads, me, since, now: now(), teams, repos, signal });
                    return await assignedPage({ lists, cursor, reader, limit, named });
                } catch (error) {
                    if (error instanceof Error && "status" in error && error.status === 401) {
                        return noLogin("GitHub refused the token of this Mac.");
                    }

                    throw error;
                }
            },
            find(work) {
                const { kind, role, url: target, me, byTeam } = work;

                if (role !== "review") {
                    const on = kind === "issue" ? "closed" : "ended";
                    return findAssigned(work, { kind, target, on, effect: "finish" });
                }

                // A review that a team is asked for does not name him, so there the last open request counts.
                const arg = byTeam ? {} : { arg: me };
                return findAssigned(work, { kind, target, on: "review-done", ...arg, effect: "finish" });
            },
        },
    });
}
