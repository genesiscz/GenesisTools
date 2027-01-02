import type { FileRef, MediaAsk, MediaOffer } from "@genesiscz/utils/ai/catalog/media/types";
import { quoteMedia } from "@genesiscz/utils/ai/catalog/media/types";
import {
    type CostClass,
    covers,
    fingerprintOf,
    type MediaOrder,
    type OrderState,
    servedBy,
    type Wish,
} from "@genesiscz/utils/ai/media/order";
import { spokenForm, unspoken, voiceNeed, voiceText } from "./spoken";
import type { Maker, StudioScene, StudioVideo } from "./types";

export const UNTIL = ["voice", "pictures", "draft", "final"] as const;
export type Until = (typeof UNTIL)[number];
export const NEED_STATES = [
    "have",
    "to-make",
    "working",
    "waits-for-picture",
    "claims-open",
    "write-as-spoken",
    "asks",
    "no-maker",
] as const;
export type NeedState = (typeof NEED_STATES)[number];
const ORDER_NEEDS: Record<OrderState, NeedState> = {
    queued: "working",
    sending: "working",
    running: "working",
    ready: "have",
    failed: "asks",
    unsure: "asks",
};
/** Why the start of an order was refused. Nothing was sent, and no time brings it further. */
const REFUSED: ReadonlySet<string> = new Set(["limit", "yes", "price", "auth", "bad-ask"]);
/** An order that rests before its start is still a part to make: the next bill names it, and a new yes sends it. */
const rests = ({ state, stoppedAt, why }: MediaOrder) =>
    stoppedAt !== null ? state === "queued" || state === "sending" : state === "queued" && REFUSED.has(why?.code ?? "");

/** The orders and the makers, as the studio needs them. The real one is `openDoor()`; a test has its own. */
export interface OrderDoor {
    offers: readonly MediaOffer[];
    /** All of them, oldest first: a part that another video made serves here too. */
    orders(): readonly MediaOrder[];
    costsOf(maker: Maker): CostClass;
    /** Why the limit or the price would refuse this order now, or null. The order itself knows only the last try. */
    refusal(order: MediaOrder): string | null;
    /** Whether the made file is still there as it was made. */
    hasFile(file: FileRef): boolean;
    /** Why this maker cannot start: its model is not on this Mac yet. Null when nothing has to be loaded. */
    missing(maker: Pick<Maker, "provider" | "model">): { say: string; inTerminal: string } | null;
    /** Why this voice cannot speak here at all: it was forgotten, or it was learned on another Mac. */
    unusable?(maker: { provider: string; name?: string }): { say: string; inTerminal: string } | null;
    /** Places the wish and drives it to its end, or to the point where a person has to say something. */
    make(wish: Wish, signal: AbortSignal): Promise<MediaOrder>;
}

export interface Need {
    scene: string;
    /** "voice", "<shot>/picture" or "<shot>/motion". */
    part: string;
    wish: Wish;
    /** The order that serves it, whatever its state. */
    order: MediaOrder | null;
    /** The made answers to this very ask, when there is more than one to choose from. */
    takes?: readonly MediaOrder[];
    state: NeedState;
    /** One sentence for the person when it does not simply go on. */
    why: string | null;
    /** The same for the terminal, when it can name a command there. */
    inTerminal?: string;
    /**
     * It waits for nothing but its voice: a model that is not here (one load serves every part), or a learned voice that
     * cannot speak here. Said once under the voice, never on each sentence.
     */
    waitsForModel?: true;
}
const WORDS_PER_SECOND = 2.7;
export const guessedSeconds = (say: string) => Math.max(1.2, say.split(/\s+/).length / WORDS_PER_SECOND);

/**
 * What the video still needs. It is worked out each time from the script and the orders and never saved, so no step can
 * be out of date: a changed sentence has another recipe, and everything else is still there.
 */
export function needsOf(input: {
    video: StudioVideo;
    door: Omit<OrderDoor, "make">;
    until: Until;
    mayPay(scene: StudioScene): boolean;
}): Need[] {
    const { video, door, until, mayPay } = input;
    const orders = door.orders();
    /** By the scope of the part: where there is a choice. */
    const choices = new Map<string, MediaOrder[]>();
    const { voice, makers, cast, look, language } = video.series;
    const need = (scene: StudioScene, part: string, maker: Maker | null, ask: MediaAsk): Need => {
        const full = { ...ask, ...(maker?.size ? { size: maker.size } : {}) };
        const offer = door.offers.find(
            (item) => item.provider === maker?.provider && item.model === maker.model && item.kind === ask.kind
        );
        const costs = maker ? door.costsOf(maker) : "free";
        const plain: Wish = {
            scope: ["clips/studio", video.id, scene.id, part].join("/"),
            accountId: maker?.accountId ?? "",
            provider: maker?.provider ?? "",
            model: maker?.model ?? "",
            ask: full,
            costs,
            quote: offer ? quoteMedia(offer, full) : { usd: null, maxUsd: null, credits: null },
        };

        if (!offer) {
            return {
                scene: scene.id,
                part,
                wish: plain,
                order: null,
                state: "no-maker",
                why: maker
                    ? `${maker.provider}/${maker.model} makes no ${ask.kind}`
                    : `The series names no maker for a ${ask.kind}`,
            };
        }

        // A file that somebody took away or exchanged serves nobody, so the part is made once more, as a new take.
        const isLost = ({ state, file }: MediaOrder) => state === "ready" && file !== null && !door.hasFile(file);
        const served = servedBy(orders, plain);
        const answers = orders.filter(({ recipe }) => recipe === served.recipe);
        const there = answers.filter((order) => !isLost(order));
        const made = there.filter(
            (order) => order.state === "ready" && order.file !== null && covers(order, plain.ask.seconds)
        );

        if (made.length > 1) {
            choices.set(plain.scope, made);
        }

        // A person's choice counts as long as it is an answer to this very ask, and long enough for the sentence of now.
        const chosen = there.find(
            (order) => order.id === scene.picked[part] && (order.state !== "ready" || covers(order, plain.ask.seconds))
        );
        const usual = servedBy(there, { ...plain, ...(chosen ? { take: chosen.take } : {}) });
        const hasLost = usual.order === null && answers.length > there.length;
        const { order } = usual;
        const take = hasLost ? Math.max(...answers.map((item) => item.take)) + 1 : usual.take;
        // The take stands in the wish, so that a bill names the part that is really made.
        const wish: Wish = { ...plain, take };

        // A voice that is gone is said by its name, whatever an older try of this part wrote. A made file stays.
        const gone =
            ask.kind === "speech" && maker ? door.unusable?.({ provider: maker.provider, name: ask.voice }) : null;

        const isMade = order?.state === "ready";
        const isWorking = order !== null && !rests(order) && ORDER_NEEDS[order.state] === "working";

        if (gone && !isMade && !isWorking) {
            const { say: why, inTerminal } = gone;
            return { scene: scene.id, part, wish, order, state: "asks", why, inTerminal, waitsForModel: true };
        }

        if (order && !rests(order)) {
            return {
                scene: scene.id,
                part,
                wish,
                order,
                state: ORDER_NEEDS[order.state],
                why: order.why?.text ?? null,
            };
        }

        // No order is placed for a model that is not here: it would fail, and a failed one stays failed.
        const absent = maker && door.missing(maker);

        if (absent) {
            const { say: why, inTerminal } = absent;
            return { scene: scene.id, part, wish, order, state: "asks", why, inTerminal, waitsForModel: true };
        }

        // The limit and the yes of now count, and not the ones of the last try.
        const isMoney = ["limit", "yes", "price"].includes(order?.why?.code ?? "");
        const why = order
            ? isMoney
                ? door.refusal(order)
                : (order.why?.text ?? null)
            : hasLost
              ? "The file of this part is gone or was exchanged, so it has to be made again"
              : null;

        // What costs nothing may be tried before the claims are proved; everything else waits for them.
        return costs === "free" || mayPay(scene)
            ? { scene: scene.id, part, wish, order, state: "to-make", why }
            : {
                  scene: scene.id,
                  part,
                  wish,
                  order,
                  state: "claims-open",
                  why: "Nobody has said yes to what this sentence claims",
              };
    };

    const parts = video.scenes.flatMap((scene) => {
        const own = voiceNeed(scene);
        const made = need(scene, "voice", voice, {
            kind: "speech",
            prompt: voiceText(scene),
            voice: voice.name,
            language,
        });
        const digits = unspoken(spokenForm(scene));
        const sound: Need =
            own.is === "own-is-old"
                ? {
                      ...made,
                      order: null,
                      state: "asks",
                      why: "The own recording speaks other words than the sentence has now",
                      // The load of a model does not repair a recording.
                      waitsForModel: undefined,
                      inTerminal: undefined,
                  }
                : made.state === "to-make" && digits.length > 0
                  ? {
                        ...made,
                        state: "write-as-spoken",
                        why: `Write ${digits.join(", ")} in words, as it is spoken (sayAs)`,
                    }
                  : made;
        const seconds = Math.ceil(sound.order?.file?.seconds ?? guessedSeconds(scene.say));
        const shots = scene.shots.flatMap(({ id, see }): Need[] => {
            if (until === "voice" || (see.from !== "made" && see.from !== "motion")) {
                return [];
            }

            const figures = cast.filter((figure) => see.cast.includes(figure.id));
            const prompt = [
                see.words,
                ...figures.map((figure) => `${figure.title}: ${figure.words}`),
                look.words,
                "No text and no numbers in the picture.",
            ].join("\n");
            const picture = need(scene, `${id}/picture`, makers.picture, {
                kind: "image",
                prompt,
                aspect: "9:16",
                references: [...figures.flatMap((figure) => figure.sheet), ...look.pictures],
            });
            const file = picture.order?.file;

            if (see.from === "made" || until === "pictures") {
                return [picture];
            }

            const motion = need(scene, `${id}/motion`, until === "final" ? makers.motion : makers.motionDraft, {
                kind: "video",
                prompt: see.action,
                aspect: "9:16",
                seconds,
                sound: false,
                firstFrame: file ? { path: file.path, sha: file.sha } : { path: "", sha: "" },
            });
            // Nobody says yes to the movement of a picture that he has not seen.
            return [
                picture,
                file || motion.state !== "to-make"
                    ? motion
                    : { ...motion, state: "waits-for-picture", why: "The picture has to be there first" },
            ];
        });
        return own.is === "own" ? shots : [sound, ...shots];
    });

    return parts.map((part) => {
        const takes = choices.get(part.wish.scope);
        return takes ? { ...part, takes } : part;
    });
}

/** What the yes is asked for now: the asks, their sum and their fingerprint. An empty bill needs no yes. */
export function billOf(needs: readonly Need[]) {
    const wishes = needs
        .filter(({ state, wish }) => wish.costs !== "free" && state === "to-make")
        .map(({ wish }) => wish);
    return {
        wishes,
        fingerprint: fingerprintOf(wishes),
        maxUsd: wishes.reduce((sum, { quote }) => sum + (quote.maxUsd ?? 0), 0),
        quotaAccounts: [...new Set(wishes.flatMap(({ costs, accountId }) => (costs === "quota" ? [accountId] : [])))],
    };
}
