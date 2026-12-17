import { type AutomaticPolishInput, type AutomaticPolishResult, buildAutomaticPolished } from "../../polish/automatic";
import { defineMeetingPart } from "../modes/defineMeetingPart";

export interface Publication {
    build(input: AutomaticPolishInput): AutomaticPolishResult;
}

class AuthoredPublication implements Publication {
    build(): never {
        throw new Error("An authored document requires the manual polish command");
    }
}

class LocalExtracts implements Publication {
    build(input: AutomaticPolishInput) {
        return buildAutomaticPolished(input);
    }
}

export const publications = defineMeetingPart<Publication>()({
    authored: () => new AuthoredPublication(),
    extract: () => new LocalExtracts(),
});
