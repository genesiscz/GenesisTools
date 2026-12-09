/**
 * The shape of `defaults.ts` and its neutral values. A fork that always talks to one company
 * instance replaces `defaults.ts` with company-specific values; this file and every test read only
 * the neutral ones, so the fork's values never leak into an upstream assertion.
 */

import type { GitLabToolConfig } from "@app/gitlab/lib/config";
import { type GitLabTokenDefaults, NEUTRAL_CLIENT_DEFAULTS } from "@genesiscz/utils/gitlab/client";

export type { GitLabTokenDefaults };

export type DeepPartial<T> = {
    [K in keyof T]?: T[K] extends readonly unknown[] ? T[K] : T[K] extends object ? DeepPartial<T[K]> : T[K];
};

export interface GitLabDefaults {
    /** Host used after --host and GITLAB_HOST, before glab's default host. Null: no default. */
    host: string | null;
    /**
     * Project used after --project and GITLAB_PROJECT. A command that names no checkout uses it
     * before the origin remote; one that does reads the checkout's origin first. Null: no default.
     */
    project: string | null;
    /** Folder under ~/.genesis-tools that holds config.json and the ledgers. */
    storageName: string;
    token: GitLabTokenDefaults;
    /** Project that ledger lines written before the `project` field belong to. Null: none. */
    legacyLedgerProject: string | null;
    /** Laid over the built-in config defaults, under the user's config.json. */
    config: DeepPartial<GitLabToolConfig>;
}

export const NEUTRAL_DEFAULTS: GitLabDefaults = {
    host: null,
    project: null,
    storageName: "gitlab",
    token: NEUTRAL_CLIENT_DEFAULTS.token,
    legacyLedgerProject: null,
    config: {},
};
