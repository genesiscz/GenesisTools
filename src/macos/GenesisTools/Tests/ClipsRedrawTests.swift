import AppKit
import GenesisKitBase
import GenesisKitEditing
import SwiftUI
import XCTest
@testable import GenesisToolsClips

/// What a choice and an answer of the service draw again: only what differs. Each test counts bodies (`RenderProbe`).
extension ClipsShellTests {
    /// A window that is never seen, as in `LiveTimeTests`, with the counts of its first draw taken away.
    private func hosted(_ view: some View, width: CGFloat = 900, height: CGFloat = 700) -> NSWindow {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: width, height: height), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: view.environment(\.clipsSkin, .cutouts))
        window.alphaValue = 0
        window.ignoresMouseEvents = true
        window.level = .init(rawValue: Int(CGWindowLevelForKey(.desktopWindow)) - 1)
        window.orderFrontRegardless()
        draw()
        // On a loaded Mac the first drawing comes later than that, and a test would count it as an answer to its press.
        for _ in 0..<40 where !RenderProbe.take().isEmpty { RunLoop.main.run(until: Date().addingTimeInterval(0.1)) }
        return window
    }

    private func draw() { RunLoop.main.run(until: Date().addingTimeInterval(0.4)) }

    private func counting(_ body: () async throws -> Void) async rethrows {
        let was = RenderProbe.enabled
        RenderProbe.enabled = true
        defer { RenderProbe.enabled = was }
        try await body()
    }

    func testAChoiceDrawsTheTwoCardsItConcernsAndNotTheWall() async throws {
        try await counting {
            let (shell, _) = try await openShell()
            let cards = try Self.clips.map { try XCTUnwrap(shell.card($0)) }
            let window = hosted(HStack { ForEach(cards, id: \.id) { ClipCell(shell: shell, card: $0) } })
            defer { window.close() }
            XCTAssertEqual(shell.chosen, "laugh")
            shell.choose("shout", plays: false)
            draw()
            XCTAssertEqual(RenderProbe.take()["clips.clipCell"], 2, "the card that is left and the card that is taken")
            XCTAssertTrue(shell.mark("shout").isChosen)
            XCTAssertFalse(shell.mark("laugh").isChosen)
            XCTAssertTrue(shell.mark("shout") === shell.mark("shout"))
        }
    }

    func testAnAnswerThatSaysTheSameIsNotToldToTheViews() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        try await until("the elements") { !model.items.isEmpty }
        try await Task.sleep(for: .milliseconds(300))
        await model.changing?.value
        final class Told: @unchecked Sendable { var names: [String] = [] }
        let told = Told()
        // lint-rules-ignore: one shot on purpose, the test asks whether anything is told at all
        withObservationTracking { _ = model.overview } onChange: { told.names.append("overview") }
        await model.loadOverview()
        await model.loadOverview()
        // lint-rules-ignore: one shot on purpose, as above
        withObservationTracking { _ = model.clip } onChange: { told.names.append("clip") }
        await model.refreshClip("the-bridge")
        XCTAssertEqual(told.names, [], "nothing differs, so nothing is drawn again")
    }

    func testTheRailDoesNotDrawSignsThatSayTheSame() async throws {
        try await counting {
            let model = try await openWindow(try fixture(), clip: "the-bridge")
            try await until("the elements") { !model.items.isEmpty }
            let again = Again()
            let window = hosted(RailHolder(model: model, again: again), width: 120)
            defer { window.close() }
            again.count += 1
            draw()
            let ran = RenderProbe.take()
            XCTAssertNotNil(ran["kit.toolRail"], "the rail itself is drawn again")
            XCTAssertNil(ran["kit.toolSign"], "its signs say what they said")
        }
    }

    func testAChosenLineDrawsItsRowAndNotEveryLine() async throws {
        try await counting {
            let model = try await openWindow(try fixture(), clip: "the-bridge")
            try await until("the elements") { !model.items.isEmpty }
            model.turnCaptions(on: true)
            await model.changing?.value
            try await until("the lines") { model.captionItems.count > 2 }
            let lines = model.captionItems
            model.element = lines[0].ref
            try await Task.sleep(for: .milliseconds(300))
            let window = hosted(ScrollView { CaptionLines(model: model) }, width: 420, height: 2000)
            defer { window.close() }
            // The lines after the first twelve come in a later pass, on a busy Mac in the middle of the measurement.
            try await until("the whole list") { BuildTurns.shared.isDone }
            _ = RenderProbe.take()
            model.element = lines[1].ref
            draw()
            XCTAssertLessThanOrEqual(RenderProbe.take()["clips.captionRow"] ?? 0, 2, "of \(lines.count) lines")
        }
    }

    /// The rows rest until the pointer is on them, and a resting row must take the first press all the same.
    func testOnePressChoosesALineThatRests() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        try await until("the elements") { !model.items.isEmpty }
        model.turnCaptions(on: true)
        await model.changing?.value
        try await until("the lines") { model.captionItems.count > 2 }
        let lines = model.captionItems
        model.element = nil
        // A window with a title bar that is not the key window keeps the first press for itself, so this one has none.
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 420, height: 900), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.level = .init(rawValue: Int(CGWindowLevelForKey(.desktopWindow)) - 1)
        window.contentView = NSHostingView(rootView: ScrollView { CaptionLines(model: model) }.environment(\.clipsSkin, .cutouts))
        window.orderFrontRegardless()
        defer { window.close() }
        draw()
        var chosen: Set<String> = []
        for y in stride(from: CGFloat(890), to: 300, by: -12) {
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                let event = try XCTUnwrap(NSEvent.mouseEvent(with: type, location: NSPoint(x: 200, y: y), modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                                             windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
                window.sendEvent(event)
            }
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
            if let element = model.element { chosen.insert("\(element)") }
        }
        XCTAssertGreaterThan(chosen.count, 1, "a press on a line chooses it: \(chosen.count) of \(lines.count) lines")
    }

    /// Another size of the captions moves the box of every line, and no row shows a box. This holds while the lines keep their
    /// ids. A change of the look seems to add them anew with new ones, and then every row is still drawn (109 ms for 29 rows).
    func testANewLookOfTheCaptionsDrawsNoRow() async throws {
        try await counting {
            let model = try await openWindow(try fixture(), clip: "the-bridge")
            model.turnCaptions(on: true)
            await model.changing?.value
            try await until("the lines") { model.captionItems.count > 2 }
            try await Task.sleep(for: .milliseconds(300))
            let window = hosted(ScrollView { CaptionLines(model: model) }, width: 420, height: 2000)
            defer { window.close() }
            let count = model.captionItems.count
            model.items = model.items.map { item in
                ClipsItem(id: item.id, kind: item.kind, title: item.title, fromSec: item.fromSec, toSec: item.toSec, box: ClipsBox(x: 0.1, y: 0.7, width: 0.8, height: 0.2), by: item.by, depth: item.depth,
                          look: "other", space: item.space, keys: item.keys, turn: item.turn)
            }
            draw()
            XCTAssertNil(RenderProbe.take()["clips.captionRow"], "of \(count) lines")
        }
    }

    /// A tool answers with its sign in the pass of the press. Its page and its list come after that, part by part: whole, the
    /// captions held the window for 359 ms.
    func testAToolAnswersBeforeItsPageIsBuilt() async throws {
        try await counting {
            let model = try await openWindow(try fixture(), clip: "the-bridge")
            model.turnCaptions(on: true)
            await model.changing?.value
            try await until("the lines") { model.captionItems.count > 2 }
            try await Task.sleep(for: .milliseconds(300))
            let window = hosted(ShellHolder(model: model), width: 1440, height: 900)
            defer { window.close() }
            XCTAssertTrue(BuildTurns.shared.isDone)
            model.tool = .captions
            window.contentView?.layoutSubtreeIfNeeded()
            let first = RenderProbe.take()
            XCTAssertEqual(first["kit.toolSign"], 2, "the sign that was left and the one that was pressed")
            XCTAssertNil(first["clips.captionsPage"])
            XCTAssertNil(first["clips.captionLines"])
            // That every part of a page comes in the end is asked by BuildTurnsTests and by the audit of the sliders.
            for _ in 0..<150 {
                RunLoop.main.run(until: Date().addingTimeInterval(0.02))
                if BuildTurns.shared.isDone { break }
            }
            let all = RenderProbe.take()
            XCTAssertNotNil(all["clips.captionsPage"])
            XCTAssertNotNil(all["clips.captionLines"])
        }
    }

    private struct ShellHolder: View {
        let model: ClipsWindowModel

        var body: some View {
            ToolShell(model.toolTable, open: model.tool, context: model.context, shape: 9.0 / 16, timelineHeight: { $0 * 0.33 }) { _ in Color.clear } stage: { Color.clear } start: { EmptyView() } keys: { Color.clear } timeline: { _ in Color.clear }
        }
    }

    @Observable @MainActor final class Again { var count = 0 }

    private struct RailHolder: View {
        let model: ClipsWindowModel
        let again: Again

        var body: some View {
            let count = again.count, context = model.context
            // A context of its own each time: with the same one the rail is not drawn at all, and nothing is proven of its signs.
            ToolRail(model.toolTable, open: model.tool, context: ToolContext(editPath: context.editPath, chosen: context.chosen, clock: context.clock,
                                                                             choose: context.choose, open: { [count] in if count >= 0 { context.open($0) } }))
                .frame(height: 700)
        }
    }
}
