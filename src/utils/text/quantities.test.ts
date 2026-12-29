import { describe, expect, test } from "bun:test";
import { compareQuantities, type NumberLanguage, quantitiesIn } from "./quantities";
import { UNREAD_SPLIT } from "./unread";

const valuesIn = (text: string, language: NumberLanguage) => quantitiesIn(text, language).map(({ value }) => value);
/** "500 mass", "30 length/3600" */
const shown = (text: string, language: NumberLanguage) =>
    quantitiesIn(text, language).map(({ value, unit }) =>
        unit
            ? `${Math.round(value * unit.factor * 1e6) / 1e6} ${unit.kind}${unit.per ? `/${unit.per}` : ""}`
            : `${value}`
    );

describe("numbers", () => {
    test.each([
        ["en", "500,000 and 1.3", [500_000, 1.3]],
        ["en", "500 000 people", [500_000]],
        ["en", "In 2019 100 people came", [2019, 100]],
        ["en", "nine hundred, fifty and five", [900, 50, 5]],
        ["en", "One hundred and five of twenty-five thousand", [105, 25_000]],
        ["en", "half a million, two and a half billion, 1.1 million", [500_000, 2.5e9, 1.1e6]],
        ["en", "one point three five", [1.35]],
        ["en", "one droplet of H2O in a km3, below zero", []],
        ["en", "10^9 droplets, 1.5 × 10^9 and 10^-3", [1e9, 1.5e9, 1e-3]],
        ["en", "2 1/2 tonnes, 24/7", [2.5, 24, 7]],
        ["en", "twice as many", [2]],
        ["cs", "500 000 a 1,3", [500_000, 1.3]],
        ["cs", "devět set, pět set, sto dvacet tři", [900, 500, 123]],
        ["cs", "dva tisíce pět set a půl milionu", [2500, 500_000]],
        ["cs", "jednu celou tři desetiny, dva a půl", [1.3, 2.5]],
        ["cs", "pětadvacet, jednadvacet, stokrát, třikrát", [25, 21, 100, 3]],
        ["cs", "Není to jeden kus", []],
        ["sk", "päťsto, dvadsaťpäť, dvetisíc, tristo päťdesiat", [500, 25, 2000, 350]],
    ] as const)("%s: %s", (language, text, values) => {
        expect(valuesIn(text, language)).toEqual([...values]);
    });
});

test.each([
    ["cs", "500.000 kilogramů", 500_000],
    ["cs", "1.234.567 lidí", 1_234_567],
    ["cs", "21. století", 21],
    ["cs", "dvacátého osmého prosince", 28],
    ["cs", "metr a půl", 1.5],
    ["cs", "setina milimetru", 0.01],
    ["cs", "dvě třetiny vody", 2 / 3],
    ["en", "1.234.567 people", 1_234_567],
    ["en", "in the 1990s", 1990],
    ["sk", "v deväťdesiatych rokoch", 90],
] as const)("%s: %s", (language, text, value) => {
    expect(valuesIn(text, language)).toEqual([value]);
});

describe("units", () => {
    test.each([
        ["en", "500,000 kilograms or 1.1 million pounds", ["500000 mass", "498951.607 mass"]],
        ["en", "5 MW and 5 mW", ["5000000 power", "0.005 power"]],
        ["en", "3,500 to 6,000 kg", ["3500 mass", "6000 mass"]],
        ["en", "10^2 m, 5 m^2, 1 cubic kilometer", ["100 length", "5 area", "1000000000 volume"]],
        [
            "en",
            "1.3 cm per second, 30 km/h, 1.3 centimetres in a second",
            ["0.013 length/1", "30000 length/3600", "0.013 length/1"],
        ],
        ["en", "100 elephants, $500 million, 20 %", ["100", "500000000 money:usd", "0.2 share"]],
        ["cs", "500 tun, 5 metrů čtverečních, 100 km za hodinu", ["500000 mass", "5 area", "100000 length/3600"]],
        ["sk", "päťsto ton, 10 hodín", ["500000 mass", "36000 time"]],
    ] as const)("%s: %s", (language, text, units) => {
        expect(shown(text, language)).toEqual([...units]);
    });
});

test.each([
    ["500 tonnes", "500,000 kilograms", "same"],
    ["5 tonnes", "11,000 pounds", "same"],
    ["500 tonnes", "500 kilograms", "other"],
    ["500 metres", "500 kilograms", "other"],
    ["460 °C", "860 °F", "same"],
    ["500 tonnes", "500 elephants", "unsure"],
    ["500 elephants", "500 whales", "same"],
    ["1.3 cm", "1.3 cm per second", "unsure"],
    ["10 hours", "more than 10 hours", "unsure"],
    ["180 degrees", "180 degrees below zero", "unsure"],
    ["5 acres", "5 hectares", "other"],
    ["12.4 acres", "5 hectares", "same"],
    ["50 knots", "50 km/h", "other"],
    ["50 knots", "93 km/h", "same"],
    ["3 gallons", "3 litres", "other"],
    ["3 gallons", "11.4 litres", "unsure"],
    ["500 tons", "500 tonnes", "unsure"],
    ["500 tons", "500 tons", "same"],
    ["1,000 feet", "305 metres", "same"],
    ["0 °C", "41 °F", "other"],
    // Metric amounts need no rounding, so 4 % more is another number.
    ["500 tonnes", "520,000 kg", "other"],
    ["500,000 kg", "500.000 kg", "unsure"],
    ["500^2 tonnes", "500 tonnes", "unsure"],
    ["500^2 tonnes", "5 tonnes", "other"],
    [`10${UNREAD_SPLIT}9 drops`, "109 drops", "unsure"],
    [`10${UNREAD_SPLIT}9 drops`, "a billion drops", "unsure"],
    ["0.01 mm", "a hundredth of a millimetre", "same"],
    ["an hour and a half", "1.5 h", "same"],
    ["the 21st century", "the twenty-first century", "same"],
    ["the 5th planet", "5 planets", "unsure"],
] as const)("%s against %s: %s", (one, two, is) => {
    const [a, b] = [quantitiesIn(one, "en")[0], quantitiesIn(two, "en")[0]];
    expect(a && b && compareQuantities(a, b)).toBe(is);
});

test("a bound is a whole word", () => {
    const boundOf = (text: string) => quantitiesIn(text, "en").map(({ bound }) => bound);
    expect([boundOf("a cover 5 m wide"), boundOf("thunder 5 km away"), boundOf("over 5 km")]).toEqual([[0], [0], [1]]);
});

test("a currency sign at the end of a text is not one before the number at its start", () => {
    expect(shown("500 kg for a $", "en")).toEqual(["500 mass"]);
});

test("temperatures below zero are converted with their sign", () => {
    const of = (text: string) => quantitiesIn(text, "en")[0];
    expect(compareQuantities(of("-40 °F"), of("-40 °C"))).toBe("same");
    expect(compareQuantities(of("14 °F"), of("-10 °C"))).toBe("same");
    expect(compareQuantities(of("-14 °F"), of("10 °C"))).toBe("other");
});

test("a sign right after a hyphen ends a number and not the reading of the text", () => {
    expect(valuesIn("5 - (about 6)", "en")).toEqual([5, 6]);
});
