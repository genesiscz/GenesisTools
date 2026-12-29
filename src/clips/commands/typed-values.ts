import { checkValues, type EffectParam, type ParamValue, type ParamValues } from "../lib/params";

/** A value as it is typed: a number, a switch, "none" for one that is taken back, else words. */
function typedValue(param: EffectParam | undefined, text: string): ParamValue | null {
    if (text === "none" && !(param?.kind === "choice" && param.options.some((option) => option.id === "none"))) {
        return null;
    }

    if (param?.kind === "number") {
        return Number(text);
    }

    return param?.kind === "switch" ? text === "true" || text === "on" : text;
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
