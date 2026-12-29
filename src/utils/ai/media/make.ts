import { mediaOffer } from "@genesiscz/utils/ai/catalog/media";
import { type MediaAsk, type MediaOffer, quoteMedia, shapeProblems } from "@genesiscz/utils/ai/catalog/media/types";
import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import type { AccountEntry } from "@genesiscz/utils/ai/config/schema";
import { resolveCredential } from "@genesiscz/utils/ai/providers/credentials";
import type { BindContext, ProviderBinding, ProviderPlugin } from "@genesiscz/utils/ai/providers/plugin-types";
import { registerBuiltInPlugins } from "@genesiscz/utils/ai/providers/plugins";
import { providerPlugin } from "@genesiscz/utils/ai/providers/registry";
import { speechEngineFor } from "@genesiscz/utils/ai/providers/speech-engines";
import { getAudioInfo } from "@genesiscz/utils/audio/probe";
import { logger } from "@genesiscz/utils/logger";
import { withVaultPurpose } from "@genesiscz/utils/security/vault-purpose";
import { type DriveDeps, driveOrder, type Made, type Maker } from "./drive";
import { imageMaker, speechMaker, videoMaker } from "./makers";
import { type CostClass, costClassOf, type MediaOrder, usdText, type Wish } from "./order";
import { keepFile, placeOrder, readOrder, readRef } from "./store";
import { rememberVoice } from "./voice-prints";

/** The real makers: from an order to the plugin, the row and the account behind it. */

/** The account of everything that this Mac makes itself. */
export const THIS_MAC = "this-mac";

function thisMac(provider: string): AccountEntry {
    return {
        id: THIS_MAC,
        name: "This Mac",
        provider,
        enabled: true,
        billing: { mode: "free" },
        credentials: {},
        useEnvApiKey: false,
    };
}

const DEARER: Record<CostClass, number> = { free: 0, quota: 1, money: 2 };

/**
 * What a call on this account costs. The dearer of two answers wins, the kind of the provider and what the account says,
 * so an account with a key that somebody marked "free" still stands under the limit.
 */
export function costsOf(plugin: Pick<ProviderPlugin, "kind">, account: Pick<AccountEntry, "billing">): CostClass {
    const byKind = { "api-key": "money", gateway: "quota", subscription: "quota", local: "free" } as const;
    const [kind, mode] = [byKind[plugin.kind], costClassOf(account.billing.mode)];

    if (plugin.kind === "local") {
        return "free";
    }

    return DEARER[kind] >= DEARER[mode] ? kind : mode;
}

interface Backing {
    plugin: ProviderPlugin;
    account: AccountEntry;
    offer: MediaOffer | undefined;
    costs: CostClass;
}

/** Reads no secret. */
async function backingOf(order: Pick<Wish, "provider" | "model" | "accountId" | "ask">): Promise<Backing> {
    registerBuiltInPlugins();
    const plugin = providerPlugin(order.provider);
    // Read-only: the ordinary load can migrate secrets, and then the app asks the person for the key of the vault.
    const account =
        plugin.kind === "local" ? thisMac(plugin.id) : (await AiConfigStore.readOnly()).account(order.accountId);

    if (!account) {
        throw new Error(`There is no account "${order.accountId}" any more`);
    }

    return { plugin, account, offer: mediaOffer(order), costs: costsOf(plugin, account) };
}

const today = () => new Date().toISOString().slice(0, 10);

function problemOf(order: Pick<Wish, "provider" | "model" | "costs" | "ask">, backing: Backing): string | undefined {
    const { plugin, account, offer, costs } = backing;

    if (account.provider !== plugin.id) {
        return `The account ${account.name} belongs to ${account.provider}, not to ${plugin.id}.`;
    }

    if (!account.enabled) {
        return `The account ${account.name} is switched off.`;
    }

    if (DEARER[order.costs] < DEARER[costs]) {
        return `The order says "${order.costs}", and the account ${account.name} costs ${costs === "money" ? "money" : "a subscription"}.`;
    }

    if (!offer) {
        return `The catalog has no ${order.ask.kind} row for ${order.provider}/${order.model}, so nobody knows its price.`;
    }

    if (order.ask.kind === "speech" && costs !== "free" && !order.ask.voice) {
        return "Name the voice: without one the service picks it.";
    }

    const problems = shapeProblems(offer, order.ask, today());
    return problems.length > 0 ? `${offer.title}: ${problems.join(", ")}.` : undefined;
}

/** The sound is kept first, so a paid one is on the disk before anybody measures it. */
const measuring =
    ({ provider, model, ask, scope }: MediaOrder) =>
    async (audio: Uint8Array, mediaType: string): Promise<number | null> => {
        const { path } = keepFile(audio, mediaType);

        try {
            await rememberVoice({ path, provider, model, name: ask.voice ?? "", scope });
        } catch (error) {
            // It is paid, so it is kept. Whoever looks for made voices notes it before he answers: see voicesHeardIn.
            logger.warn({ error, path }, "media: the sound of a made voice could not be noted yet");
        }

        const { duration } = await getAudioInfo(path, { timeoutMs: 20_000 });
        return duration > 0 ? duration : null;
    };

async function speechOf(order: MediaOrder, { plugin, account }: Backing): Promise<Maker> {
    const key = plugin.kind === "local" ? undefined : (await resolveCredential(account, plugin.credential)).apiKey;

    // Without the key the engine would look for one itself and could take another account.
    if (plugin.kind !== "local" && !key) {
        throw new Error(`The account ${account.name} has no key`);
    }

    const engine = speechEngineFor(plugin.id, { apiKey: key, modelId: order.model });

    if (!engine) {
        throw new Error(`${plugin.id} has no engine for speech`);
    }

    return speechMaker({
        synthesize: (text, options) => engine.synthesize(text, options),
        measure: measuring(order),
        features: plugin.media,
    });
}

const NOUNS = { video: "a video", image: "a picture", speech: "a voice" } as const;

/** What the window that asks a person for the vault key says: the service, the part and its price. */
export function vaultReason({ ask, costs, quote, provider, model, state }: MediaOrder, title?: string): string {
    const what = `${NOUNS[ask.kind]}${ask.seconds ? ` of ${ask.seconds} s` : ""} from ${title ?? model} (${provider})`;
    const words = `"${ask.prompt.replace(/\s+/g, " ").slice(0, 80)}"`;

    if (state === "running") {
        return `load ${what}, which is ordered already: ${words}`;
    }

    const credits = quote.credits === null ? "the subscription" : `${quote.credits} credits`;
    return `order ${what} for ${costs === "money" ? `at most ${usdText(quote.maxUsd ?? 0)}` : credits}: ${words}`;
}

/** What drives an order for real. A test gives its own `fetch`. */
export async function madeOf(order: MediaOrder, transport?: typeof fetch): Promise<Made> {
    const backing = await backingOf(order);
    const { plugin, account, offer } = backing;
    const context: BindContext = { account, ...(transport ? { fetch: transport } : {}) };
    const features = plugin.media;
    let binding: ProviderBinding | undefined;

    const bind = async (): Promise<Maker> => {
        if (order.ask.kind === "speech") {
            return speechOf(order, backing);
        }

        binding = await plugin.bind(context);
        const model = order.ask.kind === "video" ? binding.video?.(order.model) : undefined;

        if (model) {
            const put = features?.upload;
            const purpose = vaultReason(order, offer?.title);
            const upload =
                put &&
                ((bytes: Uint8Array, mediaType: string) =>
                    withVaultPurpose(purpose, () => put({ bytes, mediaType, context })));
            return videoMaker({ model, features, readFile: readRef, upload });
        }

        const picture = order.ask.kind === "image" ? binding.image?.(order.model) : undefined;

        if (typeof picture === "object" && picture.specificationVersion === "v4") {
            return imageMaker({ model: picture, features, readFile: readRef });
        }

        throw new Error(`${plugin.id} makes no ${order.ask.kind}`);
    };
    const find = features?.find;

    return {
        repeat: features?.repeat ?? { how: "ask" },
        problem: problemOf(order, backing),
        ...(offer?.price ? { quote: quoteMedia(offer, order.ask) } : {}),
        ...(find ? { find: (lost) => find({ order: lost, context }) } : {}),
        bind: () => withVaultPurpose(vaultReason(order, offer?.title), bind),
        dispose: () => binding?.dispose?.(),
    };
}

/** A wish with its price of today. It sends nothing that costs; a service that names its own price is asked for it. */
export async function wishFor(want: {
    scope: string;
    /** Id or name. Absent: this Mac. */
    account?: string;
    provider: string;
    model: string;
    ask: MediaAsk;
    take?: number;
    fetch?: typeof fetch;
}): Promise<Wish> {
    const { scope, provider, model, ask, take, account: named = THIS_MAC } = want;
    const backing = await backingOf({ provider, model, ask, accountId: named });
    const { account, costs, offer, plugin } = backing;
    const problem = problemOf({ provider, model, ask, costs }, backing);

    if (problem || !offer) {
        throw new Error(problem);
    }

    const context: BindContext = { account, ...(want.fetch ? { fetch: want.fetch } : {}) };
    const asked = offer.price ? undefined : await plugin.media?.quote?.({ ask, model, context });
    const quote = { ...quoteMedia(offer, ask), ...(asked ? { ...asked, maxUsd: asked.usd } : {}) };
    return { scope, accountId: account.id, provider, model, ask, costs, quote, ...(take ? { take } : {}) };
}

export interface MakeOptions extends Omit<DriveDeps, "made"> {
    made?: DriveDeps["made"];
}

/** Drives an order that is there, also when another process has it: then it waits for that one. */
export async function finishOrder(id: string, options: MakeOptions): Promise<MediaOrder> {
    const deps: DriveDeps = { ...options, made: options.made ?? ((order) => madeOf(order, options.fetch)) };

    for (;;) {
        const order = await driveOrder(id, deps);

        if (order || options.signal.aborted) {
            return order ?? readOrder(id);
        }

        await Bun.sleep(500);
    }
}

/**
 * Makes a wish and answers its finished order. What is there already is taken, and two callers with one wish get one
 * order. An order that did not start says why: `why.code` is "limit", "yes" or "price" when a person has to decide.
 */
export async function makeMedia(wish: Wish, options: MakeOptions): Promise<MediaOrder> {
    const { order } = await placeOrder(wish);
    return finishOrder(order.id, options);
}
