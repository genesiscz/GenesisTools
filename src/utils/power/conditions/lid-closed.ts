import { definePowerCondition } from "../define";
import { yesNo } from "./values";

export const lidClosed = definePowerCondition("lidClosed", {
    reads: "lid",
    word: "lid-closed",
    label: "Lid closed",
    value: yesNo,
    // A Mac without a lid has none to close.
    holds: (closed, now) => (now.lidClosed ?? false) === closed,
    says: (closed) => (closed ? "the lid is closed" : "the lid is open"),
    rule: (closed) => (closed ? "the lid is closed" : "the lid is open"),
});
