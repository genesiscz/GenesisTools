import GenesisKitEditing
import SwiftUI
import XCTest
@testable import GenesisToolsClips

/// Keys over time and copied looks in the window of the clips: what a page and a hand send to the service, and what lies under a click.
@MainActor
final class ClipsKeysTests: ClipsWindowCase {
    private func openText(at second: Double = 3) async throws -> (ClipsWindowModel, FixtureBackend, ClipsItem) {
        let backend = try fixture(), model = try await openWindow(backend, clip: "the-bridge")
        try await until("the elements") { !model.items.isEmpty }
        model.noteLooks = ["bar-plate"]
        model.player.seek(second)
        model.add(.text)
        await model.changing?.value
        return (model, backend, try XCTUnwrap(model.textItems(notes: false).last))
    }

    /// The page as it reads the chosen element, with the playhead at a second. The preview of the clip is still read at the start
    /// and puts the playhead back, so it is placed after the last wait.
    private func shelf(_ model: ClipsWindowModel, _ id: String, at second: Double? = nil) async throws -> ClipsShelf {
        let shelf = model.textShelf, item = try XCTUnwrap(model.item(id))
        shelf.read(item)
        try await until("the values") { shelf.element?.item == item && !model.edit.isBusy }
        if let second { model.player.seek(second) }
        return shelf
    }

    private func number(_ shelf: ClipsShelf, _ place: LookPlace, _ id: String) throws -> InspectorRow.Number {
        let row = try XCTUnwrap(shelf.rows(place).first { $0.id == "clips.look.\(id)" })
        guard case .number(let number) = row.control else { throw ClipsFailure(sentence: "\(id) is no number", code: 0) }
        return number
    }

    /// A line of words leaves room for the picture, and an emoji has to cover a mouth that is near.
    func testATextOfOnlyEmojiCanBeMadeAsLargeAsInTheRecordingEditor() async throws {
        let (model, _, text) = try await openText()
        var page = try await shelf(model, text.id)
        XCTAssertEqual(try number(page, .size, "size").range, 0.02...0.15)
        model.set(try XCTUnwrap(model.item(text.id)), ["text": .text("🤐")], named: "Words")
        await model.changing?.value
        page = try await shelf(model, text.id)
        XCTAssertEqual(try number(page, .size, "size").range, 0.02...0.4)
    }

    func testATextFadesInWithTwoKeysThatThePageSets() async throws {
        let (model, _, text) = try await openText()
        var page = try await shelf(model, text.id, at: text.fromSec)
        XCTAssertNil(page.keys?.track)
        page.keys?.toggle()
        await model.changing?.value
        XCTAssertEqual(model.undoTitle, "Undo Add Key")
        XCTAssertEqual(model.item(text.id)?.keys?.map(\.at), [text.fromSec])

        page = try await shelf(model, text.id, at: text.fromSec)
        try number(page, .place, "opacity").settle?(0)
        await model.changing?.value
        // From now on every change is a key where the playhead stands.
        page = try await shelf(model, text.id, at: text.fromSec + 1)
        XCTAssertEqual(try number(page, .place, "opacity").value, 0, "it is as it was at the last key")
        try number(page, .place, "opacity").settle?(1)
        await model.changing?.value
        page = try await shelf(model, text.id, at: text.fromSec + 1)
        try number(page, .letters, "turn").settle?(10)
        await model.changing?.value

        let moving = try XCTUnwrap(model.item(text.id)), motion = try XCTUnwrap(moving.motion)
        XCTAssertEqual(motion.keys.count, 2)
        XCTAssertEqual(motion.place(at: Int64((text.fromSec + 0.5) * 1_000_000)).opacity, 0.5, accuracy: 0.01)
        XCTAssertEqual(moving.turn(at: text.fromSec + 5), 10)
        XCTAssertEqual(moving.turn(at: text.fromSec), 0)

        // The dot on the timeline goes to another second, and the page takes all of them away as it stands now.
        model.moveKey(of: text.id, from: text.fromSec + 1, to: text.fromSec + 2)
        await model.changing?.value
        XCTAssertEqual(model.item(text.id)?.keys?.map(\.at) ?? [], [text.fromSec, text.fromSec + 2])
        page = try await shelf(model, text.id)
        page.keys?.clear()
        await model.changing?.value
        XCTAssertNil(model.item(text.id)?.keys)
        model.undo()
        await model.changing?.value
        try await until("the keys again") { model.item(text.id)?.keys?.count == 2 }
    }

    func testTheBoxOfAnElementGoesWithItsKeys() {
        var text = ClipsItem(id: "t", kind: "text", title: "Hi", fromSec: 2, toSec: 6, box: ClipsBox(x: 0.4, y: 0.45, width: 0.2, height: 0.1), by: .init(who: .you), depth: 1)
        XCTAssertEqual(text.box(at: 4), text.box)
        XCTAssertEqual(text.placed(["x": .number(0.7)], at: 4), ["x": .number(0.7)], "without keys a new place is only that")
        text.keys = [.init(at: 2, x: 0.5, y: 0.5, size: 0.05, opacity: 1, turn: 0, ease: .linear), .init(at: 4, x: 0.7, y: 0.5, size: 0.1, opacity: 1, turn: 20, ease: .linear)]
        let half = text.box(at: 3)
        XCTAssertEqual(half?.middle.x ?? 0, 0.6, accuracy: 1e-6)
        XCTAssertEqual(half?.width ?? 0, 0.3, accuracy: 1e-6)
        XCTAssertEqual(text.placed(["x": .number(0.9), "text": .text("Hi")], at: 9), ["key": .fields(["at": .number(6), "x": .number(0.9)]), "text": .text("Hi")], "inside its own time")
        // A measured movement ends with a new place.
        text.keys = (0..<40).map { .init(at: 2 + Double($0) / 10, x: 0.5, y: 0.5, size: 0.05, opacity: 1, turn: 0, ease: .linear) }
        XCTAssertTrue(text.motion?.isByHand == true, "the service says an ease for each, so these are of a hand")
    }

    func testADotIsTakenBeforeTheBlockUnderIt() async throws {
        let (model, _, text) = try await openText()
        for second in [0.0, 1.5] {
            model.set(text, ["key": .fields(["at": .number(text.fromSec + second), "opacity": .number(second)])], named: "Key")
            await model.changing?.value
        }
        let content = try XCTUnwrap(model.content), bar = try XCTUnwrap(content.bars.first { $0.id == text.id })
        XCTAssertEqual(bar.keys, [text.fromSec, text.fromSec + 1.5])
        var scale = ClipWindow(duration: content.duration)
        scale.width = 900
        let layout = TimelineLayout(size: CGSize(width: 1000, height: 300), content: content), painter = TimelinePainter(content: content, scale: scale, layout: layout)
        let frame = layout.barFrame(bar, scale: scale), y = frame.minY + TimelinePainter.KeyRow(height: frame.height).y
        XCTAssertEqual(painter.key(of: bar, at: CGPoint(x: scale.x(text.fromSec + 1.5), y: y)), 1)
        XCTAssertNil(painter.key(of: bar, at: CGPoint(x: scale.x(text.fromSec + 0.75), y: y)), "between them is the block")
        XCTAssertNil(painter.key(of: bar, at: CGPoint(x: scale.x(text.fromSec + 1.5), y: frame.minY + 1)), "and over them")
    }

    func testTheLookGoesToChosenTextsAndToOtherClips() async throws {
        let (model, backend, first) = try await openText()
        for second in [9.0, 14] {
            model.player.seek(second)
            model.add(.text)
            await model.changing?.value
        }
        let texts = model.textItems(notes: false)
        XCTAssertEqual(texts.count, 3)
        model.set(first, ["look": .text("neon")], named: "Style")
        await model.changing?.value
        let source = try XCTUnwrap(model.item(first.id)), others = model.alike(source)
        XCTAssertEqual(Set(others.map(\.id)), Set(texts.map(\.id)).subtracting([first.id]), "no note is among them")
        model.copyLook(of: source, to: [others[0].id])
        await model.changing?.value
        XCTAssertEqual(model.items.filter { $0.look == "neon" }.count, 2, "only the chosen one got it")
        XCTAssertTrue(model.undoTitle?.contains("for One More") == true, model.undoTitle ?? "")

        let clips = try XCTUnwrap(model.overview.value?.clips.map(\.id).filter { $0 != "the-bridge" })
        model.copyLook(of: source, to: [], clips: Set(clips))
        await model.changing?.value
        XCTAssertEqual(backend.calls.filter { $0 == "item.copyLook" }.count, 2)
        for (target, wanted) in [(ClipsAPI.CopyLook.Target.items(["a"]), #"["a"]"#), (.clips(["b"]), #"{"clips":["b"]}"#)] {
            XCTAssertEqual(String(decoding: try JSONEncoder().encode(target), as: UTF8.self), wanted, "as the service reads it")
        }
        XCTAssertNotNil(model.notice)
    }

    func testTheClipsSayWhatTheyHaveBeforeALookIsCopiedAndTheAnswerIsSaid() async throws {
        let (model, backend, first) = try await openText()
        // The other invented clip gets one text and no note.
        var clips = try XCTUnwrap(backend.data["clips"] as? [String: Any]), other = try XCTUnwrap(clips["wrong-message"] as? [String: Any])
        other["items"] = [["id": "text-9", "kind": "text", "fromSec": 1, "toSec": 3, "by": ["who": "you"], "depth": 1, "values": ["text": "Hi", "x": 0.5, "y": 0.3]] as [String: Any]]
        clips["wrong-message"] = other
        backend.data["clips"] = clips
        let source = try XCTUnwrap(model.item(first.id))
        XCTAssertFalse(model.lookRows(for: source).isEmpty)
        XCTAssertTrue(model.lookRows(for: source).allSatisfy { !$0.takes }, "nothing can be ticked before the service answered")
        model.readTakers(of: source)
        try await until("the counts") { model.lookRows(for: source).contains { $0.takes } }
        let rows = model.lookRows(for: source)
        XCTAssertEqual(rows.map(\.takes), [true])
        XCTAssertTrue(rows.first?.note?.hasSuffix("1 text") == true, "\(rows.map { $0.note ?? "" })")
        // A note goes to notes, and the other clip has none.
        let note = try XCTUnwrap(model.item("note-1"))
        model.readTakers(of: note)
        try await until("the counts of the note") { model.lookRows(for: note).first?.note?.contains("no note") == true }
        XCTAssertEqual(model.lookRows(for: note).map(\.takes), [false])

        let can = Set(rows.filter(\.takes).map(\.id))
        model.copyLook(of: source, to: [], clips: can)
        XCTAssertEqual(model.notice?.text, "Copying the look to \(Plural.count(can.count, "clip"))\u{2026}", "it takes a while, so it says so at once")
        await model.changing?.value
        XCTAssertTrue(model.notice?.text.contains("looks like this one now") == true, model.notice?.text ?? "")
    }

    func testAnElementOfASharedToolIsNamedInItsPanel() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        let words = ["layer", "shape", "redaction", "zoom"].map { model.word(for: ClipsItem(id: "a", kind: $0, title: "", fromSec: 0, toSec: 1, box: nil, by: .init(who: .you), depth: 1)) }
        XCTAssertEqual(words, ["picture", "mark", "hidden part", "zoom"])
    }

    func testTheWordsAfterACopySayWhoTookIt() {
        typealias Copied = ClipsAPI.CopyLook.Copied
        XCTAssertEqual(ClipsWindowModel.says([Copied(clipId: "a", count: 1, why: nil), Copied(clipId: "b", count: 2, why: nil)], word: "hook").text, "The hook of 2 clips looks like this one now. Undo in each clip takes it back.")
        let some = ClipsWindowModel.says([Copied(clipId: "a", count: 1, why: nil), Copied(clipId: "b", count: 0, why: "This clip has no hook")], word: "hook")
        XCTAssertEqual(some.text, "The hook of 1 clip looks like this one now. Undo in that clip takes it back. 1 did not take it: This clip has no hook")
        XCTAssertFalse(some.isError)
        XCTAssertTrue(ClipsWindowModel.says([Copied(clipId: "b", count: 0, why: "This clip has no hook")], word: "hook").isError)
    }

    func testATextTakenOnTheTimelineLeavesThePageOfTheHook() async throws {
        let (model, _, text) = try await openText()
        model.openHook()
        XCTAssertTrue(model.isHookInHand)
        model.choose(model.ref(of: text))
        XCTAssertFalse(model.isHookInHand)
        XCTAssertEqual(model.chosenText?.id, text.id)
    }

    func testASecondClickAtTheSamePlaceTakesTheTextBelow() async throws {
        let (model, _, first) = try await openText()
        model.add(.text)
        await model.changing?.value
        try await until("the second text") { model.textItems(notes: false).last?.id != first.id }
        let second = try XCTUnwrap(model.textItems(notes: false).last), at = second.fromSec + 0.5, box = try XCTUnwrap(second.box(at: at)), size = CGSize(width: 270, height: 480)
        model.player.seek(at)
        model.letGo()
        let middle = CGPoint(x: box.middle.x, y: box.middle.y)
        XCTAssertEqual(model.things(at: middle).map(\.id), [second.id, first.id])
        XCTAssertTrue(model.click(at: middle, in: size))
        XCTAssertEqual(model.chosen?.id, second.id)
        XCTAssertTrue(model.click(at: middle, in: size))
        XCTAssertEqual(model.chosen?.id, first.id)
        XCTAssertTrue(model.lets(through: second), "the hand of the upper one does not take the drag of the lower one")
        XCTAssertTrue(model.click(at: middle, in: size))
        XCTAssertEqual(model.chosen?.id, second.id)
        XCTAssertFalse(model.click(at: CGPoint(x: 0.01, y: 0.99), in: size))
    }

    /// Every slider of the pages that are this window's own.
    func testEveryInspectorSliderOfTheClipsPagesHasANumber() async throws {
        let (model, _, text) = try await openText()
        var without: Set<String> = [], typed = 0, counted = 0
        defer { SliderAudit.saw = nil }
        func walk(_ name: String) {
            SliderAudit.saw = { number, range in
                if number == .none { without.insert("\(name): \(range)") } else if number == .typed { typed += 1 }
            }
            guard let tool = model.tool, let page = model.toolTable[tool]?.page(model.context) else { return XCTFail("no page of \(name)") }
            let host = NSHostingView(rootView: page.frame(width: 380, height: 4000))
            host.frame = CGRect(x: 0, y: 0, width: 380, height: 4000)
            host.layoutSubtreeIfNeeded()
            // The sections under the edge come pass by pass. With a limit: without one this loop stood still for eight minutes.
            for _ in 0..<150 {
                RunLoop.main.run(until: Date().addingTimeInterval(0.02))
                if BuildTurns.shared.isDone { break }
            }
            XCTAssertTrue(BuildTurns.shared.isDone, "the page of \(name) is not whole after 3 s")
        }
        for tool in [EditorToolID.clip, .layout, .words, .captions, .notes, .effects, .check] {
            model.tool = tool
            walk(tool.rawValue)
        }
        for proposal in model.proposals {
            model.pick(proposal: proposal.id)
            let before = typed
            walk(proposal.effect)
            // An effect of another tool (a layout, the captions) has its values on the page of that tool.
            guard model.tool == .effects, proposal.apart != true else { continue }
            let numbers = (proposal.params ?? []).filter { $0.kind == .number && !model.waits($0, in: proposal) }.count
            XCTAssertGreaterThanOrEqual(typed - before, numbers, "a number of \(proposal.effect) has no slider")
            counted += numbers
        }
        XCTAssertGreaterThan(counted, 1, "the fixture has effects with numbers")
        model.choose(text.ref)
        _ = try await shelf(model, text.id)
        walk("text")
        XCTAssertEqual(without.sorted(), [])
        XCTAssertGreaterThan(typed, 0, "the walk saw no slider at all")
    }
}
