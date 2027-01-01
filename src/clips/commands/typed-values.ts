import { checkValues, type EffectParam, type ParamValue, type ParamValues } from "../lib/params";

const SWITCH_WORDS: ReadonlyMap<string, boolean> = new Map([
    ["true", true],
    ["on", true],
    ["false", false],
    ["off", false],
]);

/** A value as it is typed: a number, a switch, "none" for one that is taken back, else words. */
function typedValue(param: EffectParam | undefined, text: string): ParamValue | null {
    if (text === "none" && !(param?.kind === "choice" && param.options.some((option) => option.id === "none"))) {
        return null;
    }

    if (param?.kind === "number") {
        // `Number("")` is 0, which nobody typed. The words go on, and the control refuses them.
        return text.trim() === "" ? text : Number(text);
    }

    if (param?.kind !== "switch") {
        return text;
    }

    // Anything else stays a word, which the control refuses.
    return SWITCH_WORDS.get(text) ?? text;
}

/** `color=#30D158 turn=-3` as the values of the controls. */
export function changesOf(list: readonly string[], params: readonly EffectParam[]): ParamValues {
    const values = Object.fromEntries(
        list.map((item) => {
            const [id, ...rest] = item.split("=");
            return [
                id,
                typedValue(
                    params.find((param) => param.id === id),
                    rest.join("=")
                ),
            ];
        })
    );
    return checkValues(params, values);
}
