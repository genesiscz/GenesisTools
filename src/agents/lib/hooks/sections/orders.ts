import { asSwitch, type HookConfigSection, partOf, switchOr } from "@genesiscz/utils/agents/hooks/config-section";

/**
 * Standing orders (`src/utils/agents/orders`) in the hooks. `deliver` gives a session the orders in force for it: all of
 * them when it starts or was compacted and to each new subagent, and at a prompt only the ones it has not seen.
 * `detect` tells the agent about a sentence of the prompt that may be such an order. Both are off by default.
 */
export interface OrdersConfig {
    deliver: boolean;
    detect: boolean;
}

const DEFAULT_ORDERS: OrdersConfig = { deliver: false, detect: false };
const SETTABLE = ["orders.deliver", "orders.detect"] as const;

/** The standing orders' part of `hooks.json`. */
export const ORDERS_HOOK_SECTION: HookConfigSection<OrdersConfig> = {
    key: "orders",
    defaults: () => ({ ...DEFAULT_ORDERS }),
    merge: (value, problems) => {
        const stored = partOf(value);
        const read = (name: keyof OrdersConfig): boolean =>
            switchOr(problems, { field: `orders.${name}`, value: stored[name], fallback: DEFAULT_ORDERS[name] });

        return { deliver: read("deliver"), detect: read("detect") };
    },
    settable: SETTABLE,
    owns: (key) => key.startsWith("orders."),
    set: (current, key, value) => {
        if (key !== "orders.deliver" && key !== "orders.detect") {
            throw new Error(`unknown key: ${key}. Settable: ${SETTABLE.join(", ")}`);
        }

        return { ...current, [key.slice("orders.".length)]: asSwitch(key, value) };
    },
    entries: ({ deliver, detect }) => [
        ...(deliver || detect ? (["prompt"] as const) : []),
        ...(deliver ? (["session-start", "subagent-start"] as const) : []),
    ],
    doctor: ({ deliver, detect }) => [["orders", `deliver ${deliver ? "on" : "off"}, detect ${detect ? "on" : "off"}`]],
};
