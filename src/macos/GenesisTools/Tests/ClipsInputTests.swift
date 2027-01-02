import AppKit
import GenesisKitTestSupport
import SwiftUI
import XCTest
@testable import GenesisToolsClips

/// Real key, mouse, scroll and pinch events, sent to the window's own views. The window is never shown.
@MainActor
final class ClipsInputTests: ClipsWindowCase {
    /// A pinch: AppKit makes these only for a trackpad, so the test brings its own.
    private final class Pinch: NSEvent {
        var amount: CGFloat = 0
        var place = NSPoint.zero
        var step = NSEvent.Phase.changed
        override var magnification: CGFloat { amount }
        override var locationInWindow: NSPoint { place }
        /// An event that AppKit did not make raises an Objective-C exception here, and that ends the whole test process.
        override var phase: NSEvent.Phase { step }
    }

    private func window(_ view: NSView) -> NSWindow {
        let window = NSWindow(contentRect: view.frame, styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = view
        return window
    }

    private func mouse(_ type: NSEvent.EventType, _ x: CGFloat, _ y: CGFloat, in window: NSWindow, clicks: Int = 1) throws -> NSEvent {
        let height = window.contentView?.bounds.height ?? 0
        return try XCTUnwrap(NSEvent.mouseEvent(with: type, location: NSPoint(x: x, y: height - y), modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                                windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: clicks, pressure: 1))
    }

    private func key(_ code: UInt16, _ characters: String, _ flags: NSEvent.ModifierFlags = [], in window: NSWindow) throws -> NSEvent {
        try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: 0, windowNumber: window.windowNumber,
                                       context: nil, characters: characters, charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code))
    }

    /// The timeline of a clip, wired to its state as the pane wires it.
    private func plot(_ model: ClipsWindowModel) throws -> (TimelinePlotView, NSWindow, () -> Void) {
        let view = TimelinePlotView(frame: NSRect(x: 0, y: 0, width: 1124, height: 300))
        let state = model.timeline
        _ = try XCTUnwrap(model.content)
        let update = { view.update(content: model.content!, scale: state.scale, selected: model.selectedProposal, taken: state.taken, range: state.range, playhead: model.player.second, word: model.edit.word) }
        view.actions.pickWord = { model.pick(word: $0); update() }
        view.actions.writeWord = { model.write($1, for: $0) }
        view.actions.leaveWord = { model.edit.word = nil; update() }
        view.actions.setScale = { state.scale = $0; update() }
        view.actions.setRange = { state.range = $0; update() }
        view.actions.seek = { model.player.seek($0) }
        view.actions.take = { state.taken = $0; update() }
        view.actions.pull = { model.pull($0, isAfter: $1, to: $2) }
        view.actions.close = { model.close($0) }
        update()
        return (view, window(view), update)
    }

    // MARK: Timeline

    func testADoubleClickOnABlockOfWordsOpensItToType() async throws {
        let backend = try fixture()
        let model = try await openWindow(backend, clip: "the-bridge")
        try await until("the words") { model.saidLines != nil }
        let (view, window, _) = try plot(model)
        let words = try XCTUnwrap(model.clip.value?.words), at = try XCTUnwrap(words.firstIndex { $0.text == "the" }), block = model.block(of: at).map(\.text)
        let place = try XCTUnwrap(view.block(ofWord: at)?.frame)
        view.mouseDown(with: try mouse(.leftMouseDown, place.minX + 2, place.midY, in: window))
        view.mouseUp(with: try mouse(.leftMouseUp, place.minX + 2, place.midY, in: window))
        XCTAssertNil(model.edit.word, "one click goes there")
        view.actions.pickWord(at)
        XCTAssertEqual(model.edit.word, at, "the field stays open")
        let editor = try XCTUnwrap(window.firstResponder as? NSTextView)
        XCTAssertEqual(editor.string, block.joined(separator: " "))
        XCTAssertEqual((editor.string as NSString).substring(with: editor.selectedRange()), "the", "the word that was clicked is chosen")
        editor.insertText("van", replacementRange: editor.selectedRange())
        editor.doCommand(by: #selector(NSResponder.insertNewline(_:)))
        XCTAssertNil(model.edit.word)
        await model.changing?.value
        XCTAssertEqual(backend.calls.filter { $0 == "clip.words.set" }.count, 1)
        XCTAssertEqual(model.clip.value?.words?[at].text, "van")

        view.mouseDown(with: try mouse(.leftMouseDown, place.minX + 2, place.midY, in: window, clicks: 2))
        view.mouseUp(with: try mouse(.leftMouseUp, place.minX + 2, place.midY, in: window, clicks: 2))
        XCTAssertNotNil(model.edit.word, "a second click opens the block")
    }

    func testADragSelectsARangeAndItsEdgeMoves() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        let (view, window, _) = try plot(model)
        let left = TimelineLayout.labels, width = view.bounds.width - left - TimelineLayout.trailing, duration = model.timeline.scale.duration
        // On the pictures, away from the words and the effects.
        let y = TimelineLayout(size: view.bounds.size, content: try XCTUnwrap(model.content)).pictureFrame.midY
        view.mouseDown(with: try mouse(.leftMouseDown, left + width * 0.3, y, in: window))
        view.mouseDragged(with: try mouse(.leftMouseDragged, left + width * 0.3 + 2, y, in: window))
        XCTAssertNil(model.timeline.range, "a hand that shakes is still a click")
        view.mouseDragged(with: try mouse(.leftMouseDragged, left + width * 0.4, y, in: window))
        view.mouseUp(with: try mouse(.leftMouseUp, left + width * 0.4, y, in: window))
        let range = try XCTUnwrap(model.timeline.range)
        XCTAssertEqual(range.lowerBound, duration * 0.3, accuracy: duration / 500)
        XCTAssertEqual(range.upperBound, duration * 0.4, accuracy: duration / 500)

        view.mouseDown(with: try mouse(.leftMouseDown, left + width * 0.4, y, in: window))
        view.mouseDragged(with: try mouse(.leftMouseDragged, left + width * 0.5, y, in: window))
        view.mouseUp(with: try mouse(.leftMouseUp, left + width * 0.5, y, in: window))
        XCTAssertEqual(model.timeline.range?.upperBound ?? 0, duration * 0.5, accuracy: duration / 500)
        XCTAssertEqual(model.timeline.range?.lowerBound ?? 0, duration * 0.3, accuracy: duration / 500)

        view.mouseDown(with: try mouse(.leftMouseDown, left + width * 0.8, y, in: window))
        view.mouseUp(with: try mouse(.leftMouseUp, left + width * 0.8, y, in: window))
        XCTAssertNil(model.timeline.range)
        XCTAssertEqual(model.player.second, duration * 0.8, accuracy: duration / 500)
    }

    /// The picture follows a block that is dragged, so the playhead comes along. The block held on to that line once, and it
    /// went in steps of five points and stayed behind the hand.
    func testABlockFollowsTheHandAndNotThePlayheadThatItTakesAlong() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        let (view, window, update) = try plot(model)
        var drops: [Double] = []
        view.actions.glance = { model.player.seek($0); update() }
        view.actions.moveBar = { _, from, _, _ in drops.append(from) }
        let content = try XCTUnwrap(model.content), layout = TimelineLayout(size: view.bounds.size, content: content), scale = view.scale
        let bar = try XCTUnwrap(content.bars.first { $0.moves && scale.x($0.to) - scale.x($0.from) > 20 }), frame = layout.barFrame(bar, scale: scale)
        var edges: [Double] = [0, content.duration]
        for other in content.bars where other.id != bar.id { edges += [other.from, other.to] }
        for word in content.words { edges += [word.fromSec, word.toSec] }
        let by = try XCTUnwrap(stride(from: CGFloat(20), to: 300, by: 1).first { by in
            let shift = scale.seconds(by)
            return bar.to + shift < content.duration && !edges.contains { abs($0 - bar.from - shift) < scale.seconds(7) || abs($0 - bar.to - shift) < scale.seconds(7) }
        }, "a place where nothing else pulls")
        let start = TimelineLayout.labels + frame.midX
        view.mouseDown(with: try mouse(.leftMouseDown, start, frame.midY, in: window))
        for step in stride(from: CGFloat(1), through: by, by: 1) { view.mouseDragged(with: try mouse(.leftMouseDragged, start + step, frame.midY, in: window)) }
        view.mouseUp(with: try mouse(.leftMouseUp, start + by, frame.midY, in: window))
        XCTAssertEqual(try XCTUnwrap(drops.first), bar.from + scale.seconds(by), accuracy: scale.seconds(0.6))
    }

    func testAClickTakesAPieceAndAHandPullsAndClosesTheCut() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        model.takeOut(10...16)
        await model.changing?.value
        let (view, window, update) = try plot(model)
        let left = TimelineLayout.labels, y = TimelineLayout(size: view.bounds.size, content: try XCTUnwrap(model.content)).pictureFrame.midY
        func x(_ second: Double) -> CGFloat { left + view.scale.x(second) }
        view.mouseDown(with: try mouse(.leftMouseDown, x(20), y, in: window))
        view.mouseUp(with: try mouse(.leftMouseUp, x(20), y, in: window))
        XCTAssertEqual(model.takenPiece?.fromSec, 16)
        XCTAssertEqual(model.player.second, 20, accuracy: 0.1)

        // The left side of the cut goes to the right: two seconds come back.
        let grip = x(10) - 2, by = x(8) - x(6)
        view.mouseDown(with: try mouse(.leftMouseDown, grip, y, in: window))
        XCTAssertNotNil(model.takenJoin)
        view.mouseDragged(with: try mouse(.leftMouseDragged, grip + by, y, in: window))
        view.mouseUp(with: try mouse(.leftMouseUp, grip + by, y, in: window))
        await model.changing?.value
        XCTAssertEqual(try XCTUnwrap(model.joins.first?.from), 12, accuracy: 0.3)
        update()
        view.mouseDown(with: try mouse(.leftMouseDown, x(model.joins[0].from) - 2, y, in: window, clicks: 2))
        await model.changing?.value
        XCTAssertEqual(model.pieces.count, 1, "a double click closes the cut")
    }

    func testAPinchZoomsAtThePointerAndAScrollPans() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        let (view, window, _) = try plot(model)
        let left = TimelineLayout.labels, width = view.bounds.width - left - TimelineLayout.trailing
        let under = { view.scale.second(width * 0.5) }
        let before = under(), whole = model.timeline.scale.span
        let pinch = Pinch()
        pinch.amount = 1
        pinch.place = NSPoint(x: left + width * 0.5, y: 100)
        view.magnify(with: pinch)
        XCTAssertEqual(model.timeline.scale.span, whole / 2, accuracy: 0.01)
        XCTAssertEqual(under(), before, accuracy: 0.5)
        let start = model.timeline.scale.start
        let wheel = try XCTUnwrap(CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: 0, wheel2: -80, wheel3: 0).flatMap(NSEvent.init(cgEvent:)))
        view.scrollWheel(with: wheel)
        XCTAssertGreaterThan(model.timeline.scale.start, start)
        XCTAssertEqual(model.timeline.scale.span, whole / 2, accuracy: 0.01)
        _ = window
    }

    // MARK: Keys

    func testKeysReachTheModelThroughTheWindow() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        let window = window(NSView(frame: NSRect(x: 0, y: 0, width: 400, height: 300)))
        let press = { (code: UInt16, text: String, flags: NSEvent.ModifierFlags) in
            ClipsKeyMonitor.takes(try self.key(code, text, flags, in: window), in: window, model: model)
        }
        XCTAssertTrue(try press(125, "\u{F701}", []))
        let first = model.selectedProposal
        XCTAssertNotNil(first)
        XCTAssertTrue(try press(125, "\u{F701}", []))
        XCTAssertNotEqual(model.selectedProposal, first)
        XCTAssertTrue(try press(126, "\u{F700}", []))
        XCTAssertEqual(model.selectedProposal, first)
        XCTAssertTrue(try press(45, "n", []))
        XCTAssertEqual(model.tool, .notes)
        XCTAssertNil(model.chosen, "another tool lets go of the effect")
        XCTAssertTrue(try press(34, "i", []))
        XCTAssertNotNil(model.timeline.range)
        XCTAssertTrue(try press(53, "\u{1b}", []))
        XCTAssertNil(model.timeline.range)
        XCTAssertTrue(try press(53, "\u{1b}", []))
        XCTAssertEqual(model.tool, .clip, "then back to the whole clip")
        XCTAssertFalse(try press(53, "\u{1b}", []), "and then Esc belongs to the window")
        XCTAssertFalse(try press(45, "n", .command))

        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 100, height: 22))
        window.contentView?.addSubview(field)
        window.makeFirstResponder(field)
        XCTAssertTrue(window.firstResponder is NSText)
        XCTAssertFalse(try press(45, "n", []), "a text field keeps its letters")
    }

    func testTheWebcamQuestionIsAnsweredWithKeysOnly() async throws {
        let model = try await openWindow(try fixture(), clip: "wrong-message")
        model.showWebcam()
        let window = window(NSView(frame: NSRect(x: 0, y: 0, width: 400, height: 300)))
        let press = { (code: UInt16, flags: NSEvent.ModifierFlags) in ClipsKeyMonitor.takes(try self.key(code, "", flags, in: window), in: window, model: model) }
        let found = try XCTUnwrap(model.webcam?.box)
        XCTAssertTrue(try press(123, [.numericPad, .function]))
        XCTAssertEqual(model.webcam?.box.x ?? 0, found.x - 0.01, accuracy: 1e-9)
        XCTAssertTrue(try press(125, [.numericPad, .function, .shift]))
        XCTAssertEqual(model.webcam?.box.height ?? 0, found.height + 0.01, accuracy: 1e-9)
        XCTAssertTrue(try press(36, []))
        XCTAssertNil(model.webcam)
    }

    func testAWrongAddressStaysInTheSheetWithItsReason() async throws {
        let model = try await openWindow(try fixture())
        model.asksForAddress = true
        model.find(address: "https://www.twitch.tv/videos/1")
        try await until("the job") { model.finding?.job != nil || !model.asksForAddress }
        let id = try XCTUnwrap(model.finding?.job)
        model.heard(try job(id, "recording.open", "failed", message: "Twitch has no such recording."))
        XCTAssertTrue(model.asksForAddress)
        XCTAssertEqual(model.finding?.failure, "Twitch has no such recording.")
        XCTAssertNil(model.notice, "the sheet says it, and the line below does not repeat it")
        XCTAssertFalse(model.jobs.contains { $0.kind == "recording.open" })
        model.find(address: "https://www.twitch.tv/videos/2")
        try await until("the second job") { model.finding?.job != nil }
        let second = try XCTUnwrap(model.finding?.job)
        model.heard(try job(second, "recording.open", "running", progress: 0.1))
        XCTAssertFalse(model.asksForAddress, "the address was right, so the sheet is done")
    }

    func testAFailureGoesWhenTheSameThingWorks() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        model.heard(try job("a", "clip.pair", "failed", message: "The clips do not fit."))
        XCTAssertEqual(model.notice?.isError, true)
        model.heard(try job("b", "clip.scan", "done"))
        XCTAssertEqual(model.notice?.isError, true, "something else that works says nothing about it")
        model.heard(try job("c", "clip.pair", "done"))
        XCTAssertNil(model.notice)
    }

    private func job(_ id: String, _ kind: String, _ state: String, message: String? = nil, progress: Double? = nil) throws -> ClipsJob {
        let row: [String: Any?] = ["id": id, "kind": kind, "label": "A job", "state": state, "message": message, "progress": progress, "target": [String: String](), "result": nil]
        return try JSONDecoder().decode(ClipsJob.self, from: JSONSerialization.data(withJSONObject: row.compactMapValues { $0 }))
    }

    func testAStretchOfColourStaysChosenWhenTheElementsAreReadAgain() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        model.element = ItemRef(kind: ClipsKind.colour, id: "g1")
        model.took(model.items, of: "the-bridge")
        XCTAssertEqual(model.element?.id, "g1", "the service does not list it, and it is there")
        model.element = ItemRef(kind: "zoom", id: "gone")
        model.took(model.items, of: "the-bridge")
        XCTAssertNil(model.element)
    }

    func testAClickOnTheSourceNamesTheThingToFollow() async throws {
        let backend = try fixture()
        let model = try await openWindow(backend, clip: "the-bridge")
        model.tool = .effects
        model.startPointing()
        XCTAssertEqual(model.preview.picture, .source)
        XCTAssertEqual(model.tool, .clip, "only this page and the one of the layout show the stream")
        XCTAssertTrue(ClipsKey.clear.run(on: model))
        XCTAssertFalse(model.isPointing)
        model.point(x: 0.5, y: 0.5)
        XCTAssertFalse(backend.calls.contains("clip.point"), "a click without the question follows nothing")
        model.startPointing()
        model.point(x: 0.25, y: 0.5)
        try await until("the job") { backend.calls.contains("clip.point") }
        XCTAssertEqual(model.preview.picture, .result)
    }

    /// The chat message on the picture: a click takes it, a drag moves it as one change, a corner makes it larger.
    func testAHandTakesMovesAndSizesTheTextOnThePicture() async throws {
        let backend = try fixture()
        let model = try await openWindow(backend, clip: "the-bridge")
        model.set(try XCTUnwrap(model.proposals.first { $0.id == "p4" }), on: true)
        await model.changing?.value
        model.selectedProposal = nil
        // The fixture has no movie. The player gives it up a moment later and stands at 0 then, so a jump has to come after that.
        try await until("the player to give up") { if case .unavailable = model.player.status { true } else { false } }
        model.player.seek(22)
        try await until("the message on the picture") { model.marks.contains { $0.proposal == "p4" } }
        let picture = NSHostingView(rootView: PictureEdit(model: model).frame(width: 360, height: 640))
        picture.frame = NSRect(x: 0, y: 0, width: 360, height: 640)
        // SwiftUI hears a hand only in a window that is ordered in and has no title bar; this one is clear and off every screen.
        let window = NSWindow(contentRect: NSRect(x: -30000, y: -30000, width: 360, height: 640), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.contentView = picture
        window.orderFrontRegardless()
        defer { window.orderOut(nil) }
        try await Task.sleep(for: .milliseconds(200))
        func hand(_ from: CGPoint, by: CGSize) async throws {
            window.sendEvent(try mouse(.leftMouseDown, from.x, from.y, in: window))
            for step in [0.1, 0.4, 0.8, 1] where by != .zero {
                window.sendEvent(try mouse(.leftMouseDragged, from.x + by.width * step, from.y + by.height * step, in: window))
                try await Task.sleep(for: .milliseconds(20))
            }
            window.sendEvent(try mouse(.leftMouseUp, from.x + by.width, from.y + by.height, in: window))
            try await Task.sleep(for: .milliseconds(20))
        }
        func box() throws -> CGRect {
            WebcamFrame.rect(try XCTUnwrap(model.marks.first { $0.proposal == "p4" }).box, in: CGRect(x: 0, y: 0, width: 360, height: 640))
        }
        let tunes = { backend.calls.filter { $0 == "proposal.tune" }.count }
        let before = try box(), calls = tunes()

        try await hand(CGPoint(x: before.midX, y: before.midY), by: .zero)
        XCTAssertEqual(model.selectedProposal, "p4")
        XCTAssertEqual(tunes(), calls, "a click changes nothing")

        try await hand(CGPoint(x: before.midX, y: before.midY), by: CGSize(width: 0, height: 40))
        await model.changing?.value
        try await until("the moved message") { (try? box().midY) ?? 0 > before.midY + 1 }
        XCTAssertEqual(try box().midY, before.midY + 40, accuracy: 8)
        XCTAssertEqual(tunes(), calls + 1, "a drag is one change")

        let moved = try box()
        try await hand(CGPoint(x: moved.maxX + 5, y: moved.maxY + 4), by: CGSize(width: 30, height: 12))
        await model.changing?.value
        try await until("the larger message") { (try? box().width) ?? 0 > moved.width + 1 }
        XCTAssertEqual(try box().midY, moved.midY, accuracy: 2, "it grows round its middle")
    }

    private struct Control: View {
        let model: ClipsWindowModel
        let proposal: String
        let kind: ClipsParam.Kind

        var body: some View {
            if let proposal = model.clip.value?.proposals.first(where: { $0.id == proposal }), let param = model.param(kind, of: proposal) {
                ParamControl(handle: model.handle(param, of: proposal)).frame(width: 340)
            }
        }
    }

    /// The text of an effect and a caption line: what is typed stays on screen, and the end of it is one change.
    func testTypedWordsAreOneChangeWhenTheHandRests() async throws {
        let backend = try fixture()
        let model = try await openWindow(backend, clip: "the-bridge")
        let tunes = { backend.calls.filter { $0 == "proposal.tune" }.count }
        for (id, kind) in [("hook-text-0", ClipsParam.Kind.text), ("p2", .lines)] {
            let quiet = QuietWindow(AnyView(Control(model: model, proposal: id, kind: kind)), size: NSSize(width: 360, height: 300))
            quiet.claimKey()
            await quiet.settle(0.3)
            // The first field, from the top.
            let field = try XCTUnwrap(quiet.viewFrames(named: "AppKitTextField").max { $0.maxY < $1.maxY }, id)
            let calls = tunes()
            await quiet.click(at: NSPoint(x: field.minX + 30, y: field.midY))
            await quiet.settle(0.2)
            XCTAssertNotNil(quiet.editingText, "\(id): a click starts to type, \(quiet.responderChain)")
            quiet.editingText?.selectAll(nil)
            quiet.type("Hold on")
            await quiet.settle(0.2)
            XCTAssertEqual(quiet.editingText?.string, "Hold on", "\(id): nothing typed goes away")
            XCTAssertEqual(tunes(), calls, "\(id): the hand still types")
            quiet.window.makeFirstResponder(nil)
            try await until("the change of \(id)") { tunes() == calls + 1 }
            await model.changing?.value
            await quiet.settle(1.8)
            XCTAssertEqual(tunes(), calls + 1, "\(id): one change")
            let now = try XCTUnwrap(model.clip.value?.proposals.first { $0.id == id })
            if kind == .lines { XCTAssertEqual(now.ownLines.map(\.text), ["Hold on"]) } else { XCTAssertEqual(now.values?["text"]??.text, "Hold on") }
            quiet.close()
        }
    }

    func testEveryKeyOfAPageIsListedOnce() {
        let rows = WebcamKey.allCases.map(\.row)
        XCTAssertEqual(Set(rows.map(\.keys)).count, rows.count)
        XCTAssertEqual(Set(rows.map(\.words)).count, rows.count)
    }
}
