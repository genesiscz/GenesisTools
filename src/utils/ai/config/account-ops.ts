import { aiConfigAccountListCommand } from "@genesiscz/utils/genesis-tools/tools/ai";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { type MaybeSecret, resolveSecret, secrets } from "@genesiscz/utils/security";
import type { LoginOutcome } from "../providers/account-features";
import { describeCredential } from "../providers/credentials";
import type { ProviderBinding } from "../providers/plugin-types";
import { providerPlugin, tryProviderPlugin } from "../providers/registry";
import { AiConfigStore } from "./AiConfigStore";
import { slugifyAccountId } from "./migrations/2026-08-configV4";
import { vaultPathFor } from "./migrations/2026-08-secretsToVault";
import type { Referrer } from "./refs";
import { accountRef, referrersOf } from "./refs";
import type { AccountBilling, AccountCredentials, AccountEntry, AiConfigData, UseEnvApiKey } from "./schema";

/**
 * Account CRUD as one library, so the CLI, the TUI and any future surface share
 * a single set of rules: secrets go to the vault and never to the config file,
 * ids are minted once and never rewritten, and a delete that would break a live
 * reference has to be forced.
 *
 * Every write takes the config lock first and the vault lock inside it, which is
 * the order `AiConfigStore.withLock` documents; reversing it deadlocks two
 * processes rotating a token at the same time.
 */

/** Credential fields whose values are secrets and therefore vault-bound. */
export const SECRET_CREDENTIAL_FIELDS = ["apiKey", "accessToken", "refreshToken"] as const;
export type SecretCredentialField = (typeof SECRET_CREDENTIAL_FIELDS)[number];

export interface AddAccountInput {
    provider: string;
    name: string;
    billing?: AccountBilling["mode"];
    label?: string;
    tags?: string[];
    /** Base URL for gateway / self-hosted providers; `credential.fields` cannot express it. */
    endpoint?: string;
    /** Secret values, written to the vault. The config only ever gets the ref back. */
    secrets?: Partial<Record<SecretCredentialField, string>>;
    /** Filesystem references (a CLI's auth file, a data dir). Paths, not secrets. */
    authFile?: string;
    dataDir?: string;
    useEnvApiKey?: UseEnvApiKey;
    enabled?: boolean;
}

export interface EditAccountPatch {
    enabled?: boolean;
    label?: string;
    tags?: string[];
    rename?: string;
    endpoint?: string;
    useEnvApiKey?: UseEnvApiKey;
    /**
     * Both were settable at `account add` time and nowhere else, so an account
     * whose auth file moved could not be repaired through the CLI at all, and the
     * repair hint for a missing one had no command to name.
     */
    authFile?: string;
    dataDir?: string;
    /**
     * Same story for an API key: an account added without one (the seeded
     * env-only accounts) had no command that could give it one, and
     * `secret set` writes the vault entry without linking it to the account.
     */
    apiKey?: string;
}

export class AccountNotFoundError extends Error {
    constructor(idOrName: string) {
        super(`No AI account matches "${idOrName}". List them with: ${aiConfigAccountListCommand()}`);
        this.name = "AccountNotFoundError";
    }
}

/**
 * The entry a login's guards were decided against is not the entry the lock found.
 *
 * Every policy in `write-outcome.ts` (identity, guessed name, auth-file ownership)
 * runs BEFORE `applyLoginOutcome` takes the config lock, because a policy may
 * have to prompt and a prompt must never be held open across the lock. That gap
 * is minutes wide on an OAuth flow, so the decision is re-checked against the
 * live entry inside the lock and the write is refused when it no longer holds
 * (PR #368 review t2).
 */
export class AccountChangedError extends Error {
    constructor(
        readonly accountName: string,
        detail: string
    ) {
        super(
            `Account "${accountName}" changed while this login was running (${detail}). ` +
                "Nothing was written. Re-run the login, or pass --name to choose another account."
        );
        this.name = "AccountChangedError";
    }
}

export class AccountInUseError extends Error {
    constructor(
        readonly account: AccountEntry,
        readonly referrers: Referrer[]
    ) {
        super(
            `Account "${account.name}" is referenced by ${referrers.length} place(s): ${referrers
                .map((referrer) => referrer.path)
                .join(", ")}. Re-run with --force to remove it anyway.`
        );
        this.name = "AccountInUseError";
    }
}

function requireAccount(config: AiConfigData, idOrName: string): AccountEntry {
    const byId = config.accounts.find((entry) => entry.id === idOrName);
    if (byId) {
        return byId;
    }

    const byName = config.accounts.filter((entry) => entry.name === idOrName);
    if (byName.length > 1) {
        throw new Error(
            `Account name "${idOrName}" is ambiguous (${byName.length} accounts share it). Use the id: ${byName
                .map((entry) => entry.id)
                .join(", ")}.`
        );
    }

    if (!byName[0]) {
        throw new AccountNotFoundError(idOrName);
    }

    return byName[0];
}

/**
 * Every vault entry this account owns, deleted.
 *
 * Keyed by the immutable account id, so a prefix list catches fields no constant
 * in this file names — the dotted `secondary.*` paths, and anything a future
 * credential adds. Used both when the account goes away and when a provider
 * switch makes its old secrets unreachable.
 */
async function deleteAccountSecrets(accountId: string): Promise<string[]> {
    const vault = await secrets();
    const owned = await vault.list(vaultPathFor(accountId, ""));
    const deleted: string[] = [];

    for (const path of owned) {
        if (await vault.delete(path)) {
            deleted.push(path);
        }
    }

    return deleted;
}

/** Subscription providers bill a flat plan; everything else meters per token. */
function defaultBilling(provider: string): AccountBilling["mode"] {
    const plugin = tryProviderPlugin(provider);

    if (!plugin) {
        return "metered";
    }

    if (plugin.kind === "subscription") {
        return "subscription";
    }

    return plugin.kind === "local" ? "free" : "metered";
}

export async function addAccount(input: AddAccountInput): Promise<AccountEntry> {
    // Fail before any write when the provider is unknown, so a typo cannot leave
    // an account nothing can ever bind.
    providerPlugin(input.provider);

    const store = await AiConfigStore.load();

    return store.withLock(async (config) => {
        if (config.accounts.some((entry) => entry.name === input.name)) {
            throw new Error(`An account named "${input.name}" already exists. Pick another name or edit that one.`);
        }

        const id = slugifyAccountId(input.name, new Set(config.accounts.map((entry) => entry.id)));
        const account: AccountEntry = {
            id,
            name: input.name,
            provider: input.provider,
            enabled: input.enabled ?? true,
            billing: { mode: input.billing ?? defaultBilling(input.provider) },
            credentials: {},
            useEnvApiKey: input.useEnvApiKey ?? false,
            ...(input.label ? { label: input.label } : {}),
            ...(input.tags?.length ? { tags: input.tags } : {}),
            ...(input.endpoint ? { endpoint: input.endpoint } : {}),
        };

        if (input.authFile) {
            account.credentials.authFile = input.authFile;
        }

        if (input.dataDir) {
            account.credentials.dataDir = input.dataDir;
        }

        const vault = await secrets();
        for (const field of SECRET_CREDENTIAL_FIELDS) {
            // A piped key keeps a CR or trailing spaces, which the provider rejects in its Bearer header.
            const value = input.secrets?.[field]?.trim();
            if (!value) {
                continue;
            }

            account.credentials[field] = await vault.set(vaultPathFor(id, field), value);
        }

        config.accounts.push(account);
        logger.info({ id, provider: input.provider }, "added AI account");
        return account;
    });
}

/** Credential fields a login flow can produce whose values are secrets. */
const LOGIN_SECRET_FIELDS = ["apiKey", "accessToken", "refreshToken", "longLivedToken"] as const;
const LOGIN_PATH_FIELDS = ["authFile", "dataDir"] as const;
const LOGIN_EXPIRY_FIELDS = ["expiresAt", "refreshExpiresAt", "longLivedTokenExpiresAt"] as const;
const SECONDARY_SECRET_FIELDS = ["accessToken", "refreshToken"] as const;

export interface ApplyLoginOutcomeInput {
    /** Account to write. An existing account of this name is merged, not replaced. */
    name: string;
    /**
     * The immutable id of the account being written, when the caller already
     * resolved one. Two accounts may share a name, so a name-only write from
     * `login-secondary` landed the grant on the first namesake, whichever
     * provider it belonged to, and a provider switch there deleted that
     * stranger's vault entries (PR #360 review t4). With an id the target is
     * exact; the name is used only to CREATE an account that does not exist.
     */
    id?: string;
    /**
     * The entry the caller's guards were decided against: the account they
     * inspected, or null when they concluded there was none.
     *
     * Required rather than optional on purpose. An optional safety parameter
     * only protects the callers that remember to pass it, and this one guards a
     * write that switches providers and deletes vault secrets.
     */
    guardedAgainst: AccountEntry | null;
    outcome: LoginOutcome;
    /** Apps to record on an account that lists none yet. */
    apps?: string[];
    /**
     * Apps whose `chat.model` default should point at this account when they have
     * none. Mirrors the retired v3 `addAccountWithDefaults`, which is how
     * a first `tools claude login` made itself the default for `claude` and `ask`.
     */
    defaultForApps?: string[];
}

export interface ApplyLoginOutcomeResult {
    account: AccountEntry;
    created: boolean;
    /** Apps whose empty default this login filled. */
    defaultsSet: string[];
}

/**
 * The identity fingerprint an entry carries: primary and secondary grant as four separate
 * slots. A `primary ?? secondary` fallback hid a secondary identity behind a present primary
 * one, so a concurrent change to the secondary grant passed the guard (PR #383 review t2).
 */
function fingerprintOf(entry: AccountEntry): string {
    const secondary = entry.credentials.secondary;

    return SafeJSON.stringify(
        [
            entry.provider,
            entry.accountUuid ?? null,
            entry.organizationUuid ?? null,
            secondary?.accountUuid ?? null,
            secondary?.organizationUuid ?? null,
        ],
        { strict: true }
    );
}

/**
 * Refuse the write when the live entry is not the one the caller's guards saw.
 *
 * The dangerous case is the FIRST login of a name: the caller found nothing, so
 * no identity check and no provider check ran, and by the time the lock is taken
 * another login has created that name. The merge below would then switch that
 * stranger's provider and delete its vault secrets without a single guard having
 * looked at it (PR #368 review t2). An entry that merely changed under a caller
 * that DID inspect it is refused for the same reason.
 */
function assertUnchangedSinceGuard(
    name: string,
    guardedAgainst: AccountEntry | null,
    existing: AccountEntry | undefined
): void {
    if (guardedAgainst === null) {
        if (existing !== undefined) {
            throw new AccountChangedError(name, "another login created it in the meantime");
        }

        return;
    }

    if (existing === undefined) {
        throw new AccountChangedError(name, "it was removed in the meantime");
    }

    if (existing.id !== guardedAgainst.id) {
        throw new AccountChangedError(name, `the name now belongs to ${existing.id}, not ${guardedAgainst.id}`);
    }

    if (fingerprintOf(existing) !== fingerprintOf(guardedAgainst)) {
        throw new AccountChangedError(name, "its provider or identity was rewritten in the meantime");
    }
}

/**
 * Write what a login obtained, merging onto an account of the same name.
 *
 * `addAccount` throws on a duplicate name and `editAccount` cannot set secrets,
 * so a re-login could use neither. A plain overwrite is not an option either:
 * a flow returns only the credentials it obtained, so writing them wholesale
 * dropped `longLivedToken`, `secondary`, `label` and `apps` — the bug
 * the retired v3 `mergeAccountEntry` existed to prevent. A provider switch
 * still replaces the credentials outright, since the stored ones mean nothing to
 * the new vendor.
 */
export async function applyLoginOutcome(input: ApplyLoginOutcomeInput): Promise<ApplyLoginOutcomeResult> {
    // Fail before any write when the provider is unknown, exactly as `addAccount` does.
    providerPlugin(input.outcome.provider);

    const store = await AiConfigStore.load();

    return store.withLock(async (config) => {
        const existing =
            input.id === undefined
                ? config.accounts.find((entry) => entry.name === input.name)
                : config.accounts.find((entry) => entry.id === input.id);

        if (input.id !== undefined && existing === undefined) {
            throw new Error(`Account "${input.id}" no longer exists; nothing written.`);
        }

        // Before ANY mutation below: the merge switches providers and deletes the
        // old vault entries, so an entry the caller never inspected must not reach it.
        assertUnchangedSinceGuard(input.name, input.guardedAgainst, existing);

        const created = existing === undefined;
        const providerChanged = existing !== undefined && existing.provider !== input.outcome.provider;

        const account: AccountEntry = existing ?? {
            id: slugifyAccountId(input.name, new Set(config.accounts.map((entry) => entry.id))),
            name: input.name,
            provider: input.outcome.provider,
            enabled: true,
            billing: { mode: defaultBilling(input.outcome.provider) },
            credentials: {},
            useEnvApiKey: false,
        };

        if (created) {
            config.accounts.push(account);
        }

        if (providerChanged) {
            // Drop the vault entries BEFORE the config fields that name them.
            // Clearing `credentials` alone left the old vendor's tokens in the
            // encrypted store with nothing left to reach them by: `clearCredentials`
            // works off the config, so those secrets became permanent unreachable
            // orphans in the OS keychain (PR #360 review t11).
            const orphaned = await deleteAccountSecrets(account.id);

            account.provider = input.outcome.provider;
            account.billing = { mode: defaultBilling(input.outcome.provider) };
            account.credentials = {};

            logger.info({ id: account.id, secretsDeleted: orphaned }, "provider switch: deleted the old vault entries");
        }

        if (input.apps?.length && !account.apps?.length) {
            account.apps = [...input.apps];
        }

        const vault = await secrets();
        const incoming = input.outcome.credentials;

        for (const field of LOGIN_SECRET_FIELDS) {
            const value = incoming[field];

            if (value === undefined) {
                continue;
            }

            account.credentials[field] =
                typeof value === "string" ? await vault.set(vaultPathFor(account.id, field), value) : value;
        }

        for (const field of LOGIN_PATH_FIELDS) {
            if (incoming[field] !== undefined) {
                account.credentials[field] = incoming[field];
            }
        }

        for (const field of LOGIN_EXPIRY_FIELDS) {
            if (incoming[field] !== undefined) {
                account.credentials[field] = incoming[field];
            }
        }

        if (incoming.secondary) {
            const merged = { ...account.credentials.secondary, ...incoming.secondary };

            for (const field of SECONDARY_SECRET_FIELDS) {
                const value = incoming.secondary[field];

                if (typeof value === "string") {
                    merged[field] = await vault.set(vaultPathFor(account.id, `secondary.${field}`), value);
                }
            }

            account.credentials.secondary = merged;
        }

        applyAccountFields(account, input.outcome.accountFields);

        const defaultsSet: string[] = [];

        for (const app of input.defaultForApps ?? []) {
            if (config.defaults.app?.[app]?.chat?.model) {
                continue;
            }

            config.defaults.app = { ...(config.defaults.app ?? {}) };
            config.defaults.app[app] = {
                ...(config.defaults.app[app] ?? {}),
                chat: { model: accountRef(account.id) },
            };
            defaultsSet.push(app);
        }

        logger.info(
            { id: account.id, provider: account.provider, created, providerChanged, defaultsSet },
            "applied AI account login outcome"
        );

        return { account, created, defaultsSet };
    });
}

/** Spelled out rather than looped, so a new top-level field cannot be written by accident. */
function applyAccountFields(account: AccountEntry, fields: LoginOutcome["accountFields"]): void {
    if (!fields) {
        return;
    }

    if (fields.label !== undefined) {
        account.label = fields.label;
    }

    if (fields.organizationUuid !== undefined) {
        account.organizationUuid = fields.organizationUuid;
    }

    if (fields.accountUuid !== undefined) {
        account.accountUuid = fields.accountUuid;
    }

    if (fields.subscriptionPlan !== undefined) {
        account.subscriptionPlan = fields.subscriptionPlan;
    }

    if (fields.subscriptionStatus !== undefined) {
        account.subscriptionStatus = fields.subscriptionStatus;
    }

    if (fields.subscriptionCreatedAt !== undefined) {
        account.subscriptionCreatedAt = fields.subscriptionCreatedAt;
    }

    if (fields.subscriptionCheckedAt !== undefined) {
        account.subscriptionCheckedAt = fields.subscriptionCheckedAt;
    }
}

export async function editAccount(idOrName: string, patch: EditAccountPatch): Promise<AccountEntry> {
    // Before the lock and before any other field: a half-applied edit that
    // renamed the account but stored no key is worse than a refused one.
    if (patch.apiKey !== undefined && patch.apiKey.trim().length === 0) {
        throw new Error("The API key is empty; nothing was changed.");
    }

    const store = await AiConfigStore.load();

    return store.withLock(async (config) => {
        const account = requireAccount(config, idOrName);

        if (patch.rename !== undefined && patch.rename !== account.name) {
            // A name is a handle people type, so two that differ only in case would be one too many. Checked here,
            // inside the lock, so two concurrent renames to `Work` and `work` cannot both commit.
            const lower = patch.rename.toLowerCase();

            if (config.accounts.some((entry) => entry.id !== account.id && entry.name.toLowerCase() === lower)) {
                throw new Error(`An account named "${patch.rename}" already exists.`);
            }

            // Refs are built from the immutable id, so nothing else needs rewriting.
            account.name = patch.rename;
        }

        if (patch.enabled !== undefined) {
            account.enabled = patch.enabled;
        }

        if (patch.label !== undefined) {
            account.label = patch.label;
        }

        if (patch.tags !== undefined) {
            account.tags = patch.tags.length > 0 ? patch.tags : undefined;
        }

        if (patch.endpoint !== undefined) {
            account.endpoint = patch.endpoint.length > 0 ? patch.endpoint : undefined;
        }

        if (patch.useEnvApiKey !== undefined) {
            account.useEnvApiKey = patch.useEnvApiKey;
        }

        if (patch.authFile !== undefined) {
            account.credentials.authFile = patch.authFile.length > 0 ? patch.authFile : undefined;
        }

        if (patch.dataDir !== undefined) {
            account.credentials.dataDir = patch.dataDir.length > 0 ? patch.dataDir : undefined;
        }

        if (patch.apiKey !== undefined) {
            const vault = await secrets();
            account.credentials.apiKey = await vault.set(vaultPathFor(account.id, "apiKey"), patch.apiKey.trim());
        }

        logger.info({ id: account.id }, "edited AI account");
        return account;
    });
}

export interface RemoveAccountResult {
    account: AccountEntry;
    referrers: Referrer[];
    /** Vault entries deleted along with the account, so no orphan is left behind. */
    secretsDeleted: string[];
    /**
     * In-config refs (`defaults.*`, `models.*`) a forced removal cleared, so no default points at a missing account.
     * A ref another config holds (`ai-proxy:…`) is not this file's to edit: it stays in `referrers` for the caller.
     */
    refsCleared: string[];
}

/**
 * Delete the value a referrer's key segments lead to (`["models", "aliases", "work.fast"]`, `["models", "list", 2]`);
 * false when absent. The keys are the real ones: a record key may hold a dot, so a display path is never split.
 */
function deleteConfigSegments(root: object, segments: readonly (string | number)[]): boolean {
    let parent: unknown = root;

    for (const segment of segments.slice(0, -1)) {
        if (!parent || typeof parent !== "object") {
            return false;
        }

        parent = (parent as Record<string, unknown>)[segment];
    }

    const last = segments.at(-1);

    if (!parent || typeof parent !== "object" || last === undefined) {
        return false;
    }

    if (Array.isArray(parent)) {
        if (typeof last !== "number" || last >= parent.length) {
            return false;
        }

        parent.splice(last, 1);
        return true;
    }

    const record = parent as Record<string, unknown>;
    if (!(last in record)) {
        return false;
    }

    delete record[last];
    return true;
}

/**
 * Delete an account, refusing while anything still points at it.
 *
 * Its vault entries go with it: leaving them behind would be an unreadable
 * orphan that `doctor` flags forever and that nothing can ever use again,
 * because the id it is keyed by is gone.
 */
export async function removeAccount(idOrName: string, options: { force?: boolean } = {}): Promise<RemoveAccountResult> {
    const store = await AiConfigStore.load();

    return store.withLock(async (config) => {
        const account = requireAccount(config, idOrName);
        const referrers = await referrersOf(config, account.id);

        if (referrers.length > 0 && !options.force) {
            throw new AccountInUseError(account, referrers);
        }

        const secretsDeleted = await deleteAccountSecrets(account.id);
        // As the v3 facade did for its defaultAccounts: a forced removal leaves no in-config default naming the
        // account. Deepest paths first, so removing an array item cannot shift the index of a later one.
        // Only an in-config ref carries `segments`; one another config holds (`ai-proxy:…`) has none.
        const refsCleared = referrers
            .filter((referrer) => referrer.segments !== undefined)
            .sort((a, b) => b.path.localeCompare(a.path, "en", { numeric: true }))
            .filter((referrer) => deleteConfigSegments(config, referrer.segments ?? []))
            .map((referrer) => referrer.path);

        config.accounts = config.accounts.filter((entry) => entry.id !== account.id);
        logger.info({ id: account.id, referrers: referrers.length, secretsDeleted, refsCleared }, "removed AI account");
        return { account, referrers, secretsDeleted, refsCleared };
    });
}

/** Credential fields a caller may clear without deleting the account. */
export type ClearableCredential =
    | "apiKey"
    | "accessToken"
    | "refreshToken"
    | "longLivedToken"
    | "secondary"
    | "authFile";

const EXPIRY_OF: Partial<Record<ClearableCredential, string[]>> = {
    accessToken: ["expiresAt"],
    refreshToken: ["refreshExpiresAt"],
    longLivedToken: ["longLivedTokenExpiresAt", "longLivedTokenScopes"],
};

/**
 * Vault entries a cleared field owns.
 *
 * Not derivable from the field name: the secondary grant keeps two secrets under
 * a dotted path while the `secondary` config key itself holds none, and
 * `authFile` is a filesystem path with nothing in the vault at all. Deleting
 * `ai/<id>/secondary` would therefore have left both real secrets behind.
 */
const VAULT_PATHS_OF: Record<ClearableCredential, readonly string[]> = {
    apiKey: ["apiKey"],
    accessToken: ["accessToken"],
    refreshToken: ["refreshToken"],
    longLivedToken: ["longLivedToken"],
    secondary: ["secondary.accessToken", "secondary.refreshToken"],
    authFile: [],
};

/**
 * Revoke specific credentials, keeping the account.
 *
 * This exists because a legacy caller CANNOT express a deletion. The v3 view is
 * a projection built from whatever currently resolves (`toV3Account`), so a
 * field the caller deleted and a field whose vault read merely failed look
 * identical by the time they reach `applyV3Tokens`, which skips both. That is
 * how `tools claude logout` came to report "Removed access + refresh token"
 * while the vault refs, and therefore the working credentials, survived.
 *
 * Deleting is destructive, so it is stated explicitly here rather than inferred
 * from an absence.
 */
export async function clearCredentials(
    idOrName: string,
    fields: readonly ClearableCredential[]
): Promise<{ account: AccountEntry; secretsDeleted: string[] }> {
    const store = await AiConfigStore.load();

    return store.withLock(async (config) => {
        const account = requireAccount(config, idOrName);
        const vault = await secrets();
        const secretsDeleted: string[] = [];

        for (const field of fields) {
            for (const owned of VAULT_PATHS_OF[field]) {
                if (await vault.delete(vaultPathFor(account.id, owned))) {
                    secretsDeleted.push(vaultPathFor(account.id, owned));
                }
            }

            delete account.credentials[field];

            for (const expiry of EXPIRY_OF[field] ?? []) {
                delete (account.credentials as Record<string, unknown>)[expiry];
            }
        }

        logger.info({ id: account.id, fields, secretsDeleted }, "cleared AI account credentials");
        return { account, secretsDeleted };
    });
}

/**
 * Store an API key on the provider's first account, or create an account named `name` for it.
 * For a provider with one shared key (a Hugging Face token pasted at a prompt): the caller
 * has a key, not an account, and must not mint a second account on every paste.
 */
export async function setProviderApiKey(input: {
    provider: string;
    name: string;
    apiKey: string;
}): Promise<AccountEntry> {
    const { registerBuiltInPlugins } = await import("../providers/plugins");
    registerBuiltInPlugins();

    const existing = (await AiConfigStore.load()).accounts({ provider: input.provider })[0];
    if (existing) {
        return editAccount(existing.id, { apiKey: input.apiKey });
    }

    return addAccount({ provider: input.provider, name: input.name, secrets: { apiKey: input.apiKey } });
}

/** Top-level fields a provider learns about an account after login: plan, identity, billing anchor. */
export type AccountFieldsPatch = Partial<
    Pick<
        AccountEntry,
        | "label"
        | "apps"
        | "organizationUuid"
        | "accountUuid"
        | "subscriptionPlan"
        | "subscriptionStatus"
        | "subscriptionCreatedAt"
        | "subscriptionCheckedAt"
        | "subscriptionReactivatedAt"
        | "longLivedProfileFailedAt"
        | "planContradictedAt"
    >
>;

/** A secondary (Claude Code keychain) login with plain token values; they go to the vault. */
export type SecondaryLoginPatch = Omit<NonNullable<AccountCredentials["secondary"]>, "accessToken" | "refreshToken"> & {
    accessToken?: string;
    refreshToken?: string;
};

export interface AccountPatch {
    /** A field left `undefined` keeps its stored value: a partial reading never erases data. */
    fields?: AccountFieldsPatch;
    /** Merged onto the stored secondary login; its tokens are vaulted. */
    secondary?: SecondaryLoginPatch;
}

/**
 * Update the fields of ONE account found by its immutable id, under the config lock.
 *
 * For writes that are not a login and not a token refresh: a profile read that learned the
 * plan, a probe that contradicted it, a keychain rotation pulled back into the secondary
 * login. Needs no provider plugin, so it works in a process that registered none.
 */
export async function patchAccount(accountId: string, patch: AccountPatch): Promise<AccountEntry> {
    const store = await AiConfigStore.load();

    return store.withLock(async (config) => {
        const account = config.accounts.find((entry) => entry.id === accountId);
        if (!account) {
            throw new AccountNotFoundError(accountId);
        }

        for (const [key, value] of Object.entries(patch.fields ?? {})) {
            if (value !== undefined) {
                Object.assign(account, { [key]: value });
            }
        }

        if (patch.secondary) {
            const { accessToken, refreshToken, ...rest } = patch.secondary;
            const merged = { ...account.credentials.secondary, ...rest };

            if (accessToken) {
                merged.accessToken = await vaultOrLiteral(
                    vaultPathFor(account.id, "secondary.accessToken"),
                    accessToken
                );
            }

            if (refreshToken) {
                merged.refreshToken = await vaultOrLiteral(
                    vaultPathFor(account.id, "secondary.refreshToken"),
                    refreshToken
                );
            }

            account.credentials.secondary = merged;
        }

        return account;
    });
}

/** The OAuth pair stored for an account, resolved from the vault. */
export interface StoredOAuthTokens {
    accessToken?: string;
    refreshToken?: string;
    expiresAt?: number;
    refreshExpiresAt?: number;
}

/** What one refresh grant returned. */
export interface RefreshedOAuthTokens {
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
    refreshExpiresAt?: number;
}

export type StoreRefreshedTokensResult =
    /** The producer refreshed and the new pair is persisted. */
    | { status: "stored"; tokens: StoredOAuthTokens }
    /** The stored refresh token is not the caller's: another process refreshed. Do not refresh again. */
    | { status: "already-refreshed"; tokens: StoredOAuthTokens }
    /** The producer declined (nothing to refresh with, or the stored pair is still fresh). */
    | { status: "kept"; tokens: StoredOAuthTokens };

/**
 * Store a value in the vault, or keep it as a literal when no master key is reachable.
 *
 * Only for a token that was just obtained and cannot be obtained again: a refresh grant is
 * single-use, so throwing here would lose the only copy of the rotated pair. The next
 * interactive run vaults the literal, and the warning keeps the state visible.
 */
async function vaultOrLiteral(path: string, value: string): Promise<MaybeSecret> {
    try {
        const vault = await secrets();
        return await vault.set(path, value);
    } catch (err) {
        logger.warn({ err, path }, "vault unavailable; storing credential as a literal for now");
        return value;
    }
}

async function storedOAuthTokens(credentials: AccountCredentials): Promise<StoredOAuthTokens> {
    return {
        accessToken: await resolveSecret(credentials.accessToken),
        refreshToken: await resolveSecret(credentials.refreshToken),
        expiresAt: credentials.expiresAt,
        refreshExpiresAt: credentials.refreshExpiresAt,
    };
}

/**
 * The one write of an OAuth refresh, for the account with this immutable id.
 *
 * A refresh token is SINGLE-USE. Everything happens under the config file lock: the stored
 * refresh token is read again inside the lock and compared with `previousRefreshToken`, the
 * value the caller read before it decided to refresh. When they differ another process has
 * already refreshed (or a re-login replaced the pair), so the stored tokens are returned and
 * `tokens` is never called: spending the old token again would answer `invalid_grant` and
 * brick the account. Only when they match does `tokens` run, still inside the lock, and its
 * pair is persisted before the lock is released.
 *
 * `tokens` is the producer of the new pair (the upstream refresh call), not the pair itself,
 * because the compare must come BEFORE the spend: two processes that both refreshed first and
 * compared afterwards would have spent the grant twice. It gets the stored pair and may answer
 * null to keep it (no refresh token, or the stored pair is still fresh).
 */
export async function storeRefreshedTokens(
    accountId: string,
    previousRefreshToken: string | undefined,
    tokens: (stored: StoredOAuthTokens) => Promise<RefreshedOAuthTokens | null>,
    options: { lockTimeout?: number } = {}
): Promise<StoreRefreshedTokensResult> {
    const store = await AiConfigStore.load();

    return store.withLock(async (config) => {
        const account = config.accounts.find((entry) => entry.id === accountId);
        if (!account) {
            throw new AccountNotFoundError(accountId);
        }

        const stored = await storedOAuthTokens(account.credentials);
        if (stored.refreshToken !== previousRefreshToken) {
            logger.info({ id: accountId }, "[token-refresh] the stored refresh token moved on; not refreshing again");
            return { status: "already-refreshed", tokens: stored };
        }

        const fresh = await tokens(stored);
        if (!fresh) {
            return { status: "kept", tokens: stored };
        }

        account.credentials.accessToken = await vaultOrLiteral(
            vaultPathFor(account.id, "accessToken"),
            fresh.accessToken
        );
        account.credentials.refreshToken = await vaultOrLiteral(
            vaultPathFor(account.id, "refreshToken"),
            fresh.refreshToken
        );
        account.credentials.expiresAt = fresh.expiresAt;
        account.credentials.refreshExpiresAt = fresh.refreshExpiresAt ?? account.credentials.refreshExpiresAt;

        return {
            status: "stored",
            tokens: {
                accessToken: fresh.accessToken,
                refreshToken: fresh.refreshToken,
                expiresAt: fresh.expiresAt,
                refreshExpiresAt: account.credentials.refreshExpiresAt,
            },
        };
    }, options.lockTimeout);
}

export interface AccountTestResult {
    account: AccountEntry;
    credential: { ok: boolean; detail: string };
    /** Undefined when the plugin declares no health probe. */
    health?: { ok: boolean; detail: string };
    /** Whether the provider could actually be bound with the resolved credential. */
    binding: { ok: boolean; detail: string };
    ok: boolean;
}

/**
 * Prove an account works: resolve its credential, run the plugin's health probe,
 * and bind the provider once. Binding is the cheap end-to-end call — it is what
 * every task facade does before its first token, and it needs no network.
 *
 * Every plugin call here carries `probe: true`. Testing an account must observe
 * it, never change it: a subscription bind that refreshed would spend the
 * single-use grant that `test` was supposed to be reporting on.
 */
export async function testAccount(idOrName: string, options: { live?: boolean } = {}): Promise<AccountTestResult> {
    const store = await AiConfigStore.load();
    const account = requireAccount(store.data(), idOrName);
    const plugin = providerPlugin(account.provider);

    const described = await describeCredential(account, plugin.credential);
    const credential = { ok: described.ok, detail: described.detail };

    let health: AccountTestResult["health"];
    if (options.live && plugin.health) {
        try {
            health = await plugin.health({ account, probe: true });
        } catch (err) {
            logger.debug({ err, account: account.name }, "health probe threw during account test");
            health = { ok: false, detail: err instanceof Error ? err.message : String(err) };
        }
    }

    let binding: AccountTestResult["binding"];
    let bound: ProviderBinding | undefined;

    try {
        bound = await plugin.bind({ account, probe: true });
        binding = { ok: true, detail: `bound ${plugin.id} (${bound.billed ? "billed" : "not billed"})` };
    } catch (err) {
        logger.debug({ err, account: account.name }, "bind failed during account test");
        binding = { ok: false, detail: err instanceof Error ? err.message : String(err) };
    } finally {
        bound?.dispose?.();
    }

    return {
        account,
        credential,
        health,
        binding,
        ok: credential.ok && binding.ok && health?.ok !== false,
    };
}
