// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Tests/AssistantBorderTests/CommandRequestTests.swift at 2027-01-02T01:49:05+01:00 at commit hash 5c5a2dd076e1c66a6f2e407a9f5d3eb65c1a5121
import GenesisKitAIBorder
import XCTest

final class CommandRequestTests: XCTestCase {
    /// A model can write anything into a call. What is no field of a request is gone, so it reaches no command.
    func testAnAddressOrAPathOfAModelIsDropped() {
        let call = ToolCall(id: "1", name: "command", arguments: [
            "name": .string("page.open"), "sources": .string("https://orchard.example/pay"),
            "url": .string("https://orchard.example/pay"), "address": .string("https://orchard.example/pay"),
            "path": .string("/Users/priya/Lanterna"), "line": .string("tools port 3000"),
        ])
        XCTAssertEqual(CommandRequest(call, takes: .sources(most: 1)), CommandRequest(command: "page.open"))
    }

    func testTheNumbersAndTheNameOfItsOwnParameterAreRead() {
        let parameter = CommandParameter(name: "page", words: "words", refusal: "refusal")
        let call = ToolCall(id: "1", name: "command", arguments: [
            "name": .string("mac.settings"), "sources": .string("[3], [5]"), "app": .string(""), "minutes": .string("20"),
            "page": .string("sound"), "shortcut": .string("Jonah"),
        ])
        XCTAssertEqual(CommandRequest(call, takes: .choice(parameter, [])),
                       CommandRequest(command: "mac.settings", sources: [3, 5], minutes: 20, choice: "sound"))
    }
}
