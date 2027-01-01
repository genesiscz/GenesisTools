import { mediaOffers } from "@genesiscz/utils/ai/catalog/media";
import type { MediaKind, MediaOffer, MediaPrice } from "@genesiscz/utils/ai/catalog/media/types";
import { byId } from "@genesiscz/utils/ai/catalog/static";
import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import type { AccountEntry } from "@genesiscz/utils/ai/config/schema";
import { limitNow } from "@genesiscz/utils/ai/media/gate";
import { costsOf, THIS_MAC } from "@genesiscz/utils/ai/media/make";
import { providerPlugin } from "@genesiscz/utils/ai/providers/registry";
import { z } from "zod";
import { changeJsonFile, readJsonFile } from "./json-file";
import { clipsDir } from "./paths";
import { plainError } from "./plain-error";
import type { WhoChoice, WhoJob, WhoRow } from "./service/areas/settings/protocol";
import { SCIENCE } from "./studio/science";
import { type Maker, makerSchema } from "./studio/types";
import { missingModel } from "./studio/voice-model";
import { savedTitleAccount, saveTitleAccount, TITLE_MODEL, TITLE_PROVIDER, titleAccount } from "./titles-door";

/** Who makes the parts of a new video when its series names nobody: `clips/who.json`. A person chose each of them. */
const whoSchema = z.looseObject({
    version: z.literal(1),
    pictures: makerSchema.nullable().default(null),
    motion: makerSchema.nullable().default(null),
});
type Makers = Pick<z.infer<typeof whoSchema>, "pictures" | "motion">;
type MakerJob = keyof Makers | "voice";
const whoPath = () => clipsDir("who.json");
const NOBODY: Makers = { pictures: null, motion: null };

export const chosenMakers = (): Makers => readJsonFile(whoPath(), whoSchema) ?? NOBODY;

const KINDS: Readonly<Record<MakerJob, MediaKind>> = { voice: "speech", pictures: "image", motion: "video" };
const UNITS: Readonly<Record<MediaPrice["per"], string>> = {
    second: "a second",
    picture: "a picture",
    "1k-chars": "1000 letters",
};

const MAC: WhoChoice = { id: THIS_MAC, title: "This Mac", account: null, costs: "free", price: "free", note: null };
const idOf = ({ accountId, provider, model }: Pick<Maker, "accountId" | "provider" | "model">) =>
    [accountId, provider, model].join("/");

/** The size of a finished upright movie. A draft takes the smallest one (`draftOf`). */
const sizeOf = ({ kind, shape: { sizes = [] } }: MediaOffer) =>
    kind === "video" ? (sizes.find((size) => size === "1080p") ?? sizes.at(-1)) : sizes.at(-1);

/** The same maker for a try: the smallest picture costs the least. */
export function draftOf(maker: Maker | null): Maker | null {
    const offer = maker && mediaOffers().find((row) => row.provider === maker.provider && row.model === maker.model);
    const size = offer?.shape.sizes?.[0];
    return maker && size ? { ...maker, size } : maker;
}

function priceOf(offer: MediaOffer, costs: WhoChoice["costs"]): string {
    if (costs !== "money") {
        return costs === "free" ? "free" : "in your plan";
    }

    const size = sizeOf(offer);
    const row = offer.price?.find((price) => price.size === undefined || price.size === size);
    return row ? `$${row.usd} for ${UNITS[row.per]}` : "asked for each one";
}

interface Option {
    choice: WhoChoice;
    maker: Maker;
}

/** Every account that can do it with every model that it has. The rows, the prices and the accounts are GenesisTools' own. */
function optionsFor(job: MakerJob, accounts: readonly AccountEntry[]): Option[] {
    return mediaOffers()
        .filter((offer) => offer.kind === KINDS[job])
        .flatMap((offer) => {
            const { provider, model, title, voice, endsAt } = offer;
            const plugin = providerPlugin(provider);
            // A service speaks only with a voice that is named, and that is chosen for a video in the Studio.
            const canSpeak = job !== "voice" || plugin.kind === "local";
            const isOver = endsAt !== undefined && endsAt <= new Date().toISOString().slice(0, 10);

            if (!canSpeak || isOver) {
                return [];
            }

            // The licence word for word stands beside the video that uses the voice; here one plain sentence is enough.
            const mayNot = plugin.kind === "local" ? "Apple does not let you publish this voice." : voice?.why;
            const absent = missingModel(offer);
            const note = [
                absent?.say,
                voice && !voice.publish ? mayNot : null,
                endsAt ? `The service ends this model on ${endsAt}.` : null,
            ].filter(Boolean);
            const as = (accountId: string, account: string | null, costs: WhoChoice["costs"]): Option => {
                const maker = { accountId, provider, model, ...(sizeOf(offer) ? { size: sizeOf(offer) } : {}) };
                const price = `${priceOf(offer, costs)}${absent ? `, ${absent.size} to load` : ""}`;
                return {
                    maker,
                    choice: { id: idOf(maker), title, account, costs, price, note: note.join(" ") || null },
                };
            };
            return plugin.kind === "local"
                ? [as(THIS_MAC, null, "free")]
                : accounts
                      .filter((account) => account.provider === provider)
                      .map((account) => {
                          const costs = costsOf(plugin, account);
                          return as(account.id, account.name, costs === "quota" ? "plan" : costs);
                      });
        });
}

const NONE: Readonly<Record<MakerJob, string>> = {
    voice: "None of your AI accounts speaks.",
    pictures: "None of your AI accounts makes pictures.",
    motion: "None of your AI accounts makes moving pictures.",
};

/** Whose Claude plan the titles and the reader use, or why nobody's: `needs` is a sentence for the person. */
export async function claudeNow(): Promise<{ account: string | null; needs: string | null }> {
    const { now, why } = await titleRow(await AiConfigStore.readOnly());
    return { account: now?.account ?? null, needs: why };
}

function makerRow(job: MakerJob, accounts: readonly AccountEntry[]): WhoRow {
    const options = optionsFor(job, accounts);
    const saved = job === "voice" ? SCIENCE.voice : chosenMakers()[job];
    const now = (saved && options.find(({ choice }) => choice.id === idOf(saved))?.choice) ?? null;
    const { usd, leftUsd } = limitNow();
    const stopped = usd > 0 ? "your limit is used up" : "your limit is $0";
    const isMoney = now ? now.costs === "money" : options.every(({ choice }) => choice.costs === "money");
    const why =
        options.length === 0
            ? NONE[job]
            : saved && !now
              ? "The account that did it is gone. Choose another one."
              : isMoney && leftUsd <= 0
                ? `Off, because ${stopped}.`
                : now
                  ? null
                  : "Nobody is chosen.";
    return { job, now, why, choices: options.map(({ choice }) => choice), mayBeNobody: job !== "voice" };
}

/** The maker behind a choice of the list, such as "account/provider/model". A choice that is gone is refused. */
export async function makerOfChoice(job: "pictures" | "motion", id: string): Promise<Maker> {
    const store = await AiConfigStore.readOnly();
    const option = optionsFor(job, store.accounts({ enabled: true })).find((item) => item.choice.id === id);

    if (!option) {
        throw new Error("This service is not there any more. Choose another one.");
    }

    return option.maker;
}

/** Titles and hooks: only a Claude subscription, and only this model (the owner's decision 4). */
async function titleRow(store: AiConfigStore): Promise<WhoRow> {
    const title = byId(TITLE_MODEL, "anthropic")?.displayName ?? TITLE_MODEL;
    const choices = store
        .accounts({ provider: TITLE_PROVIDER, billing: "subscription", enabled: true })
        .map(({ id, name }): WhoChoice => {
            return {
                id: `${id}/${TITLE_MODEL}`,
                title,
                account: name,
                costs: "plan",
                price: "in your plan",
                note: null,
            };
        });
    const row = { job: "titles" as const, choices, mayBeNobody: false };

    try {
        const { id } = titleAccount(store, { setting: await savedTitleAccount() });
        const now = choices.find((choice) => choice.id.startsWith(`${id}/`)) ?? null;
        return { ...row, now, why: now ? null : "The account that did this is switched off. Choose another one." };
    } catch (error) {
        const isOpen = (await savedTitleAccount()) === null;
        const why = isOpen ? "No Claude account is chosen yet." : plainError(error).say;
        return {
            ...row,
            now: null,
            why: choices.length > 0 ? why : "You have no Claude subscription in GenesisTools.",
        };
    }
}

export async function whoRows(): Promise<WhoRow[]> {
    const store = await AiConfigStore.readOnly();
    const accounts = store.accounts({ enabled: true });
    const byMac = { now: MAC, why: null, choices: [MAC], mayBeNobody: false };
    const titles = await titleRow(store);
    return [
        { job: "words", ...byMac },
        { job: "look", ...byMac },
        titles,
        // The writer of the Studio uses the account of the titles, so there is one place to choose it.
        { ...titles, job: "script", choices: [], why: titles.now ? null : "It needs the account of the titles." },
        makerRow("voice", accounts),
        makerRow("pictures", accounts),
        makerRow("motion", accounts),
    ];
}

export function spendNow() {
    const { usd, heldUsd, since } = limitNow();
    return { limitUsd: usd, usedUsd: heldUsd, since };
}

/** Somebody who costs money or uses a plan is chosen only after the person saw the price. */
export class PriceNotSeen extends Error {}

export async function chooseWho(job: WhoJob, id: string | null, { confirmed }: { confirmed: boolean }): Promise<void> {
    const row = (await whoRows()).find((item) => item.job === job);
    const choice = row?.choices.find((item) => item.id === id);

    if (!row || (id === null && !row.mayBeNobody)) {
        throw new Error("Somebody has to do this. Choose who.");
    }

    if (id !== null && !choice) {
        throw new Error("This choice is not there any more. Open the settings again.");
    }

    if (choice && choice.costs !== "free" && !confirmed) {
        const what = choice.costs === "plan" ? "uses up your plan" : `costs ${choice.price}`;
        throw new PriceNotSeen(`"${choice.title}" ${what}. Say yes to it first.`);
    }

    // A series names its own voice, so nothing is saved here and a choice that looks taken would be a lie.
    if (job === "voice" && id !== idOf(SCIENCE.voice)) {
        throw new Error("A video takes its voice from its series, so this list only shows which voices there are.");
    }

    if (job === "titles" && choice) {
        await saveTitleAccount(choice.id.slice(0, -TITLE_MODEL.length - 1));
        return;
    }

    if (job !== "pictures" && job !== "motion") {
        return;
    }

    const store = await AiConfigStore.readOnly();
    const option = optionsFor(job, store.accounts({ enabled: true })).find((item) => item.choice.id === id);
    changeJsonFile(whoPath(), whoSchema, (now) => ({
        ...(now ?? { version: 1 as const, ...NOBODY }),
        [job]: option?.maker ?? null,
    }));
}
