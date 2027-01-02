// What an app must write at least to get a chat with one plug-in, over the engine that plays a script. The lines
// between the two marks are the whole app. The setup has no default for what only the app knows.
import XCTest
import AppKit
import SwiftUI
import GenesisKitAIBorder
import GenesisKitAITestHelpers
import GenesisKitAIAssistant
import GenesisKitAIAssistantComponents

// --- the app starts here
private struct Notes: PluginScreen {
    let plugin = PluginID("note")
    let kinds: Set<SourceKind> = [SourceKind("note")]
}

private final class Silent: DictationListening {
    func allowed() async -> Bool { false }
    func start() async throws -> AsyncStream<[DictationReading]> { AsyncStream { $0.finish() } }
    func stop() async {}
    func cancel() {}
}

@MainActor
private func chatDesk() -> AssistantDesk {
    let keys = AssistantKeys(prefix: "smallest.")
    let store = ChatShelf(kept: ChatMemory(), doNotSave: { false }, mask: { $0 }, keys: keys)
    let setup = AssistantSetup(
        talker: ScriptedChat(store: store) { [] }, store: store, keys: keys, catalog: CommandCatalog([]),
        dictation: ChatDictation(listener: Silent()), pictureText: { _ in "" }, isToRemember: { _ in false },
        ticks: { _ in ChatTicks(takesSeveral: { _ in false }, keyRuns: { _ in false }) },
        actionWords: { _ in nil }, lineText: { _ in nil }, lineAction: { _ in nil },
        screens: { _, _ in PluginScreens([Notes()]) }, mentionRows: { _, _, _ in [] }, dateRows: { _, _ in [] },
        datePanel: { _ in AnyView(EmptyView()) })
    return AssistantDesk(setup)
}

@MainActor
private func chatWindow() -> ChatPanelController {
    let desk = chatDesk()
    return ChatPanelController(host: ChatWindowHost(desk: { desk }, title: { "Ask" }, whenUnlocked: { $0() }))
}
// --- the app ends here

@MainActor
final class SmallestAppTests: XCTestCase {
    func testTheSmallestAppHasAChatWindowWithOnePlugIn() {
        _ = NSApplication.shared
        let window = chatWindow()
        XCTAssertFalse(window.isShown, "nothing opens by itself")
    }

    /// An app that has a place of its own for the chat, such as a column beside its content.
    func testAnAppShowsTheChatInAColumnOfItsOwn() {
        _ = NSApplication.shared
        let column = NSHostingView(rootView: ChatView(desk: chatDesk(), openSource: { _ in }, openAnswers: {}, close: {})
            .frame(width: 380, height: 600))
        column.layoutSubtreeIfNeeded()
        XCTAssertEqual(column.fittingSize, NSSize(width: 380, height: 600))
    }

    /// What an app reads for the rows and the chips that it makes itself.
    func testAnAppReadsWhatAThingHoldsTheQuestionToAndATime() {
        let narrow = ChatNarrow(place: "Lanterna")
        let thing = NamedThing(id: "app Lanterna", symbol: "app", title: "Lanterna",
                               chip: ChatChip(.narrow(narrow), label: "Lanterna", symbol: "app"))
        XCTAssertEqual(thing.filter, narrow)
        XCTAssertEqual(thing.label, "Lanterna")
        XCTAssertNil(NamedThing(id: "x", symbol: "x", title: "x").filter)
        let noon = Date(timeIntervalSince1970: 1_767_265_200)
        XCTAssertEqual(ChatWords.when(noon, now: noon), noon.formatted(date: .omitted, time: .shortened))
    }
}
