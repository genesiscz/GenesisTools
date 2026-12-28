import { mediaOffers } from "@genesiscz/utils/ai/catalog/media";
import { MEDIA_KINDS, type MediaOffer, type MediaPrice } from "@genesiscz/utils/ai/catalog/media/types";
import { openOrders } from "@genesiscz/utils/ai/media/drive";
import { limitNow } from "@genesiscz/utils/ai/media/gate";
import { finishOrder } from "@genesiscz/utils/ai/media/make";
import { heldUsd, type MediaOrder, ORDER_STATES } from "@genesiscz/utils/ai/media/order";
import { setLimit, settleOrder, stopOrder } from "@genesiscz/utils/ai/media/person";
import { listOrders, readOrder } from "@genesiscz/utils/ai/media/store";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { refuseWithoutPerson } from "@genesiscz/utils/cli/person";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import { createBoxTable, truncateDisplay } from "@genesiscz/utils/table";
import type { Command } from "commander";
import pc from "picocolors";

const TOOL = "tools ai";
const ANSWERS = ["paid", "not-paid"] as const;
const dollars = (usd: number) => `$${usd.toFixed(2)}`;
const printJson = (value: unknown) => out.result(SafeJSON.stringify(value, null, 2));

const limitLine = ({ usd, heldUsd: held, leftUsd }: ReturnType<typeof limitNow>) =>
    `Spending limit ${dollars(usd)}: ${dollars(held)} used or held, ${dollars(leftUsd)} left.`;

function priceText(price: readonly MediaPrice[] | null): string {
    if (!price) {
        return "not known";
    }

    return price
        .map(({ size, sound, per, usd }) => {
            const what = [size, sound === undefined ? undefined : sound ? "with sound" : "silent"]
                .filter(Boolean)
                .join(" ");
            return usd === 0 ? "free" : `${what ? `${what} ` : ""}$${usd}/${per}`;
        })
        .join(", ");
}

function canText({ shape, voice, endsAt }: MediaOffer): string {
    return [
        shape.seconds && `${shape.seconds.min} to ${shape.seconds.max} s`,
        shape.languages?.join(" "),
        shape.firstFrame && "first picture",
        shape.lastFrame && "last picture",
        shape.references && `${shape.references} references`,
        shape.wordTimes && "word times",
        voice && (voice.publish ? "may be published" : "not for publishing"),
        endsAt && `ends ${endsAt}`,
    ]
        .filter((part) => typeof part === "string")
        .join(", ");
}

const STATE_COLOR = {
    queued: pc.dim,
    sending: pc.yellow,
    running: pc.cyan,
    ready: pc.green,
    failed: pc.red,
    unsure: pc.red,
} as const;

function moneyText(order: MediaOrder): string {
    if (order.costs === "free") {
        return "free";
    }

    if (order.costs === "quota") {
        return order.quote.credits === null ? "subscription" : `${order.quote.credits} credits`;
    }

    const held = heldUsd(order);

    if (order.cost) {
        return `${dollars(order.cost.usd)} paid`;
    }

    return held > 0
        ? `${dollars(held)} held`
        : `up to ${order.quote.maxUsd === null ? "?" : dollars(order.quote.maxUsd)}`;
}

function printOrders(orders: readonly MediaOrder[]): void {
    const table = createBoxTable(["ORDER", "STATE", "MODEL", "COST", "FOR", "RESULT"]);

    for (const order of orders) {
        table.push([
            order.id,
            STATE_COLOR[order.state](order.state),
            `${order.provider}/${order.model}`,
            moneyText(order),
            truncateDisplay(order.scope, 40),
            order.file?.path ?? truncateDisplay(order.why?.text ?? "", 70),
        ]);
    }

    out.println(table.toString());
}

/** Nothing is asked twice: what runs is followed, and a start passes the gate again. */
async function resume(orders: readonly MediaOrder[]): Promise<MediaOrder[]> {
    return withInterrupt(
        (signal) =>
            Promise.all(
                orders.map(async ({ id }) => {
                    try {
                        const left = await finishOrder(id, { app: "ai-media", signal });
                        // Ctrl-C is a person's stop: what was not sent yet is not sent later by another process.
                        return signal.aborted ? await stopOrder(left.id) : left;
                    } catch (error) {
                        out.log.error(`${id}: ${error instanceof Error ? error.message : String(error)}`);
                        process.exitCode = 1;
                        return readOrder(id);
                    }
                })
            ),
        { handleTermination: true }
    );
}

export function registerMediaCommands(program: Command): void {
    const media = program
        .command("media")
        .description("Videos, pictures and voices made to order: the models, the orders and the spending limit");

    media
        .command("offers")
        .description("Every model that can make a part, with its price and what it can do")
        .option("--kind [kind]", `Only these: ${MEDIA_KINDS.join(" | ")}`)
        .option("--json", "Print JSON")
        .action(async (flags: { kind?: string | true; json?: boolean }) => {
            const kind = await pickEnumFlag({
                tool: TOOL,
                subcommand: ["media", "offers"],
                flag: "--kind",
                given: flags.kind,
                values: MEDIA_KINDS,
            });

            if (kind === null) {
                return;
            }

            const offers = mediaOffers().filter((offer) => kind === undefined || offer.kind === kind);

            if (flags.json) {
                printJson(offers);
                return;
            }

            const table = createBoxTable(["MODEL", "KIND", "TITLE", "PRICE", "CAN"]);

            for (const offer of offers) {
                table.push([
                    `${offer.provider}/${offer.model}`,
                    offer.kind,
                    offer.title,
                    priceText(offer.price),
                    canText(offer),
                ]);
            }

            out.println(table.toString());
            out.println(limitLine(limitNow()));
        });

    media
        .command("list [scope]")
        .description("The orders, oldest first; a scope is the start of what an order is for, such as clips/studio/")
        .option("--state [state]", `Only these: ${ORDER_STATES.join(" | ")}`)
        .option("--json", "Print JSON")
        .action(async (scope: string | undefined, flags: { state?: string | true; json?: boolean }) => {
            const state = await pickEnumFlag({
                tool: TOOL,
                subcommand: ["media", "list"],
                flag: "--state",
                given: flags.state,
                values: ORDER_STATES,
            });

            if (state === null) {
                return;
            }

            const orders = listOrders(scope).filter((order) => state === undefined || order.state === state);

            if (flags.json) {
                printJson({ limit: limitNow(), orders });
                return;
            }

            if (orders.length === 0) {
                out.println("There are no orders here.");
            } else {
                printOrders(orders);
            }

            out.println(limitLine(limitNow()));
        });

    media
        .command("show <id>")
        .description("One order with everything that is known about it")
        .action((id: string) => printJson(readOrder(id)));

    media
        .command("resume [id]")
        .description(
            "Go on with every open order after a crash or a restart; a start still needs the limit and the yes"
        )
        .option("--scope <start>", "Only orders for this, such as clips/studio/")
        .option("--json", "Print JSON")
        .action(async (id: string | undefined, flags: { scope?: string; json?: boolean }) => {
            const orders = await resume(id ? [readOrder(id)] : openOrders(flags.scope));

            if (flags.json) {
                printJson(orders);
            } else if (orders.length === 0) {
                out.println("No order is open.");
            } else {
                printOrders(orders);
            }
        });

    media
        .command("limit [usd]")
        .description(
            "How many dollars the services may cost from now on; 0 until a person raises it, never filled up again"
        )
        .option("--json", "Print JSON")
        .action(async (value: string | undefined, flags: { json?: boolean }) => {
            if (value !== undefined) {
                const usd = Number(value.replace(/^\$/, ""));

                if (!Number.isFinite(usd) || usd < 0 || value.trim() === "") {
                    out.log.error(`"${value}" is not an amount of dollars, such as 10 or 2.50`);
                    process.exitCode = 1;
                    return;
                }

                if (refuseWithoutPerson("The spending limit")) {
                    return;
                }

                const waits = openOrders().filter((order) => order.costs === "money" && order.state === "queued");
                const waiting = waits.length > 0 ? ` ${waits.length} orders wait for it.` : "";
                const message = `Let the services cost up to ${dollars(usd)} from now on?${waiting}`;

                if (!(await p.confirm({ message, initialValue: false }))) {
                    out.println("Nothing changed.");
                    return;
                }

                await setLimit(usd);
            }

            const now = limitNow();

            if (flags.json) {
                printJson(now);
            } else {
                out.println(limitLine(now));
            }
        });

    media
        .command("settle <id>")
        .description("Say how an order ended that nobody knows the end of, after you looked at the service")
        .option("--as [answer]", `${ANSWERS.join(" | ")}`)
        .action(async (id: string, flags: { as?: string | true }) => {
            const order = readOrder(id);

            if (refuseWithoutPerson("Settling an order")) {
                return;
            }

            out.println(
                `${order.provider}/${order.model}, ${moneyText(order)}, sent ${order.sentAt ?? "never"}: ${order.ask.prompt.slice(0, 120)}`
            );
            out.println(order.why?.text ?? "");
            const answer =
                flags.as === undefined
                    ? await p.select({
                          message: "What does the service show?",
                          options: [
                              {
                                  value: "not-paid" as const,
                                  label: "It was not paid: the order goes back in the queue",
                              },
                              { value: "paid" as const, label: "It was paid, and the result is lost" },
                          ],
                      })
                    : await pickEnumFlag({
                          tool: TOOL,
                          subcommand: ["media", "settle"],
                          flag: "--as",
                          given: flags.as,
                          values: ANSWERS,
                      });

            if (!answer) {
                return;
            }

            const settled = await settleOrder(id, answer);
            out.println(`${id} is ${settled.state} now. ${limitLine(limitNow())}`);

            if (settled.state === "queued") {
                out.println(`Go on with it: ${toolCommand(`ai media resume ${id}`)}`);
            }
        });
}
