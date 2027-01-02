// Pictures of each state, drawn in a window that is never ordered in. Set GK_CHAT_PICTURES to a folder to keep them.
import XCTest
import AppKit
import SwiftUI
import GenesisKitAIBorder
import GenesisKitAITestHelpers
@testable import GenesisKitAIAssistant
@testable import GenesisKitAIAssistantComponents

@MainActor
final class ChatWindowPicturesTests: XCTestCase {
    private func desk(step: Duration = .zero, writes: Bool = true) -> AssistantDesk {
        let shelf = ChatShelf(kept: ChatMemory(), doNotSave: { false }, mask: { $0 }, keys: AssistantKeys(prefix: "pictures."))
        var setup = AssistantSetup.inventedApp(talker: ScriptedChat(store: shelf, step: step) { [] }, store: shelf)
        setup.writesAnswers = { writes }
        setup.words.barTitle = "Ask the invented app"
        return AssistantDesk(setup)
    }

    /// The colours of a grid of points: a picture that drew nothing has one.
    private func draw(_ name: String, _ view: some View, size: NSSize) async throws -> Data {
        _ = NSApplication.shared
        let host = NSHostingView(rootView: view.frame(width: size.width, height: size.height)
            .environment(\.colorScheme, .dark))
        host.frame = NSRect(origin: .zero, size: size)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = host
        defer { window.close() }
        for _ in 0..<8 {
            host.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(25))
        }
        let picture = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: picture)
        var colours = Set<String>()
        for x in stride(from: 0, to: picture.pixelsWide, by: 7) {
            for y in stride(from: 0, to: picture.pixelsHigh, by: 7) {
                colours.insert(picture.colorAt(x: x, y: y)?.description ?? "")
            }
        }
        XCTAssertGreaterThan(colours.count, 3, "\(name) drew nothing")
        let data = try XCTUnwrap(picture.representation(using: .png, properties: [:]))
        if let folder = ProcessInfo.processInfo.environment["GK_CHAT_PICTURES"] {
            try data.write(to: URL(fileURLWithPath: folder).appendingPathComponent(name + ".png"))
        }
        return data
    }

    private func bar(_ desk: AssistantDesk) -> some View {
        let model = BarModel(desk: desk, findFront: { nil }, readWindow: { _ in nil })
        return BarView(model: model, desk: desk, tallest: 520)
    }

    func testEveryStateHasItsPicture() async throws {
        let size = NSSize(width: 680, height: 560)
        let empty = desk()
        var pictures = [try await draw("bar-empty", bar(empty), size: size)]

        let growing = desk(step: .milliseconds(400))
        growing.open.draft = "Where is the boat ticket?"
        growing.open.send()
        try await waitFor { growing.open.live.reply != nil }
        pictures.append(try await draw("bar-growing", bar(growing), size: size))
        growing.open.stop()

        let card = desk()
        card.open.draft = "Write a draft to Alice"
        card.open.send()
        await card.settled()
        XCTAssertFalse(card.open.entries.last?.orders.isEmpty ?? true, "the script offers a card")
        pictures.append(try await draw("bar-card", bar(card), size: size))

        let list = desk()
        for question in ["Where is the boat ticket?", "What did the lamp cost?"] {
            list.newChat()
            list.open.draft = question
            list.open.send()
            await list.settled()
        }
        await list.appeared()
        XCTAssertEqual(list.chats.count, 2)
        pictures.append(try await draw("window-list", ChatWindowView(desk: list), size: NSSize(width: 760, height: 620)))

        let blocked = desk(writes: false)
        await blocked.appeared()
        XCTAssertNotNil(blocked.open.blocker)
        pictures.append(try await draw("bar-blocked", bar(blocked), size: size))

        XCTAssertEqual(Set(pictures).count, pictures.count, "each state looks like itself")
    }
}
