import GenesisKit
import GenesisKitEditing
import SwiftUI
import XCTest
@testable import GenesisToolsClips

/// The page of one clip: its measures, its keys and the small pictures of its timeline.
@MainActor
final class ClipsEditorTests: ClipsWindowCase {
    func testAWordThatMovedInAListOfTheSameLengthIsStillFound() {
        XCTAssertEqual(SameWords.places(of: ["a", "b", "c", "d", "e"], in: ["a", "c", "d", "x", "e"]), [0...0, nil, 1...1, 2...2, 4...4])
    }

    func testThePointerOnTheVideoBarNeverGoesBackInTimeAndTheWeekEndsAtItsSides() {
        let parts = [VideoBar.Part(id: "a", from: 0, seconds: 10, tint: .streamer(0)), VideoBar.Part(id: "b", from: 10, seconds: 10, tint: .streamer(1))]
        let seconds = stride(from: 0.0, through: 203, by: 0.5).map { VideoBar.second(at: $0, parts: parts, scale: 10, gap: 3, seconds: 20) }
        XCTAssertEqual(seconds, seconds.sorted())
        XCTAssertEqual(VideoBar.second(at: 101.5, parts: parts, scale: 10, gap: 3, seconds: 20), 10, "between two parts stands the second one's start")
        XCTAssertNil(WeekBoard.day(at: -5, width: 100))
        XCTAssertEqual(WeekBoard.day(at: 0, width: 100), 0)
        XCTAssertEqual(WeekBoard.day(at: 750, width: 100), 6)
        XCTAssertNil(WeekBoard.day(at: 760, width: 100))
    }

    func testARuleThatOnlyAPersonCanCheckIsNotDone() {
        XCTAssertEqual(ProgramRules.standing(["ok", "look"]), "1 to look at")
        XCTAssertEqual(ProgramRules.standing(["look", "missing"]), "1 missing")
        XCTAssertEqual(ProgramRules.standing(["ok"]), "All done")
    }

    /// The arrow keys wait for the hands to rest; by then another clip can be open.
    func testArrowKeysOfOneClipDoNotMoveAnElementOfTheNext() async throws {
        let backend = try fixture(), model = try await openWindow(backend, clip: "the-bridge")
        try await until("the elements") { !model.items.isEmpty }
        model.nudge(text: try XCTUnwrap(model.items.first), 0.01, 0)
        model.open(clip: "wrong-message")
        try await Task.sleep(for: .milliseconds(600))
        XCTAssertFalse(backend.calls.contains("item.get"), "nothing of the other clip is asked for")
    }

    /// The tools of a clip stand between the ones that both editors share, in the one order of ToolNames.
    func testTheRailOfAClipHasItsOwnToolsAndTheSharedOnesInOneOrder() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        let page: (ToolContext) -> AnyView = { _ in AnyView(EmptyView()) }
        let shared = [EditorToolID.export, .hide, .cut, .captions, .text, .notes, .zoom, .frame, .picture, .mark, .sound].map { EditorTool($0, owns: $0 == .zoom ? ["zoom"] : [], key: "⌘1", page: page) }
        let table = ClipTools.table(model, shared: shared)
        XCTAssertEqual(table.problems, [])
        XCTAssertEqual(table.shown(model.context).map(\.id), [.clip, .cut, .layout, .frame, .zoom, .words, .captions, .text, .notes, .picture, .mark, .hide, .sound, .effects, .check])
        XCTAssertEqual(table[.zoom]?.key, "Z", "a shared tool has the key of this window")
        XCTAssertNotNil(table[.zoom]?.list, "and the stream stands beside its page")
        XCTAssertEqual(ClipTools.table(model, shared: []).shown(model.context).map(\.id), [.clip, .layout, .words, .captions, .text, .notes, .effects, .check], "without the recorder part only what works")
        for key in ClipsKey.tools { XCTAssertNotNil(table[try XCTUnwrap(key.tool)], "\(key)") }
        for tool in table.tools { XCTAssertEqual(ClipsKey.of(keyCode: 200, characters: tool.key?.lowercased(), modifiers: [])?.tool, tool.id, "the sign says the key that opens it") }
    }

    /// A join has the id of the piece that starts there, and a press on its row opened the tool Cut with that piece.
    func testAJoinIsChosenInItsOwnTool() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        try await until("the elements") { !model.items.isEmpty }
        let page: (ToolContext) -> AnyView = { _ in AnyView(EmptyView()) }
        model.toolTable = ClipTools.table(model, shared: [EditorTool(.cut, owns: ["piece"], key: "⌘1", page: page), EditorTool(.transitions, owns: ["join"], key: "⌘2", page: page)])
        let piece = try JSONDecoder().decode(ClipsItem.self, from: Data(#"{"id":"c2","kind":"piece","title":"Piece 2","fromSec":12,"toSec":20,"box":null,"by":{"who":"you"},"depth":0}"#.utf8))
        model.took(model.items + [piece], of: "the-bridge")
        model.choose(ItemRef(kind: ClipsKind.join, id: "c2"))
        XCTAssertEqual(model.tool, .transitions)
        XCTAssertEqual(model.chosen, ItemRef(kind: ClipsKind.join, id: "c2"))
        XCTAssertEqual(model.player.second, 12, accuracy: 0.05)
        model.choose(ItemRef(kind: "piece", id: "c2"))
        XCTAssertEqual(model.tool, .cut)
    }

    func testAnEffectThatOnlyWarnsSaysSoAndAConditionWithManyWaysHasALineForEach() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        XCTAssertEqual(model.whyNotByHand("cut-warning"), "It only warns, so there is nothing to put in")
        XCTAssertNil(model.whyNotByHand("sticker"))
        XCTAssertEqual(WhenSection.ways("he laughs, or he shouts"), ["He laughs, or he shouts."])
        XCTAssertEqual(WhenSection.ways("he laughs, or he shouts, or he screams"), ["He laughs", "or he shouts", "or he screams."])
    }

    /// The clip opens with nothing chosen. A line, a note or a frame on the stream opens the tool that owns it.
    func testAClickOnAnythingOpensItsTool() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        try await until("the elements") { !model.items.isEmpty }
        model.noteLooks = ["bar-plate"]
        XCTAssertEqual(model.tool, .clip)
        XCTAssertNil(model.chosen)
        model.choose(try XCTUnwrap(model.item("note-1")?.ref))
        XCTAssertEqual(model.tool, .notes)
        XCTAssertEqual(model.chosen?.kind, ClipsKind.note)
        XCTAssertEqual(model.player.second, 25.5, accuracy: 0.05, "the playhead goes to where it stands whole")
        model.choose(ItemRef(kind: ClipsKind.part, id: "camera"))
        XCTAssertEqual(model.tool, .layout)
        model.turnCaptions(on: true)
        await model.changing?.value
        try await until("the lines") { !model.captionItems.isEmpty }
        let line = try XCTUnwrap(model.captionItems.first { $0.fromSec > 3 })
        model.choose(line.ref)
        XCTAssertEqual(model.tool, .captions)
        XCTAssertEqual(model.chosenLine?.id, line.id)
        model.tool = .effects
        XCTAssertNil(model.chosen, "another tool lets go of what it does not own")
        XCTAssertTrue(ClipsKey.clear.run(on: model))
        XCTAssertEqual(model.tool, .clip)
        XCTAssertFalse(ClipsKey.clear.run(on: model), "the window closes the clip then")
    }

    /// The page of a tool was empty until a person found something to click.
    func testAToolOpensWithWhatStandsOnThePictureNow() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        try await until("the elements") { !model.items.isEmpty }
        model.noteLooks = ["bar-plate"]
        model.player.seek(26)
        model.tool = .notes
        XCTAssertEqual(model.chosen, ItemRef(kind: ClipsKind.note, id: "note-1"))
        model.letGo()
        XCTAssertNil(model.chosen, "Esc lets go of it, and the page stays")
        XCTAssertEqual(model.tool, .notes)
        model.tool = .clip
        model.player.seek(5)
        model.tool = .notes
        XCTAssertNil(model.chosen, "nothing stands there")
    }

    func testTheHookOpensWithoutMovingThePlayheadThatStandsOnIt() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        model.type(hook: "Nobody saw it")
        model.saveHook()
        await model.changing?.value
        let hook = try XCTUnwrap(model.clip.value?.hook)
        model.player.seek(hook.toSec - 0.1)
        model.openHook()
        XCTAssertEqual(model.player.second, hook.toSec - 0.1, accuracy: 0.02)
        model.leaveHook()
        model.player.seek(hook.toSec + 5)
        model.openHook()
        XCTAssertTrue((hook.fromSec...hook.toSec).contains(model.player.second), "from elsewhere it goes there")
    }

    func testAHandThatLosesWhatItHeldSavesNothing() async throws {
        let backend = try fixture(), model = try await openWindow(backend, clip: "the-bridge")
        try await until("the elements") { !model.items.isEmpty }
        model.edit.hold("note-1", ["x": .number(0.9)], at: 26)
        XCTAssertTrue(model.edit.isAhead)
        model.edit.drop(item: 26)
        XCTAssertNil(model.edit.item)
        XCTAssertFalse(model.edit.isAhead, "the live picture is right again")
        XCTAssertFalse(backend.calls.contains("item.set"))
    }

    func testASecondZoomInTheSamePlaceIsTheFirstOne() async throws {
        let backend = try fixture(), model = try await openWindow(backend, clip: "the-bridge")
        try await until("the elements") { !model.items.isEmpty }
        model.player.seek(33)
        model.add(.zoom)
        XCTAssertEqual(model.chosen, ItemRef(kind: "zoom", id: "zoom-1"))
        XCTAssertFalse(backend.calls.contains("item.add"))
    }

    func testAnElementIsAddedChangedCopiedAndTakenOutAndEachIsOneStep() async throws {
        let backend = try fixture(), model = try await openWindow(backend, clip: "the-bridge")
        try await until("the elements") { !model.items.isEmpty }
        model.noteLooks = ["bar-plate"]
        let before = model.items.count
        model.player.seek(5)
        model.add(.note)
        await model.changing?.value
        XCTAssertEqual(model.items.count, before + 1)
        XCTAssertEqual(model.undoTitle, "Undo Add Note")
        let note = try XCTUnwrap(model.items.last)
        XCTAssertEqual(note.toSec - note.fromSec, 4, accuracy: 0.01, "a note stands for four seconds")
        XCTAssertEqual(model.chosen, ItemRef(kind: ClipsKind.note, id: note.id), "it is chosen, and its page is open")
        model.move(element: note.id, from: 8, to: 12)
        await model.changing?.value
        XCTAssertEqual(model.item(note.id)?.fromSec, 8)
        model.undo()
        await model.changing?.value
        try await until("the old time") { model.item(note.id)?.fromSec == 5 }
        XCTAssertTrue(ClipsKey.remove.run(on: model))
        await model.changing?.value
        XCTAssertEqual(model.items.count, before)
        XCTAssertNil(model.chosen)
    }

    func testTheLookOfOneTextGoesToAllTextsAndToNoNote() async throws {
        let backend = try fixture(), model = try await openWindow(backend, clip: "the-bridge")
        try await until("the elements") { !model.items.isEmpty }
        model.noteLooks = ["bar-plate"]
        for second in [3.0, 9] {
            model.player.seek(second)
            model.add(.text)
            await model.changing?.value
        }
        let texts = model.textItems(notes: false)
        XCTAssertEqual(texts.count, 2)
        model.set(texts[0], ["look": .text("neon")], named: "Style")
        await model.changing?.value
        model.copyLook(of: try XCTUnwrap(model.item(texts[0].id)), to: [texts[1].id])
        await model.changing?.value
        XCTAssertEqual(model.textItems(notes: false).map(\.look), ["neon", "neon"])
        XCTAssertEqual(model.item("note-1")?.look, "bar-plate")
    }

    /// A zoom goes into the finished picture, and a person points at the stream.
    func testAFrameOnTheStreamIsAZoomOfTheClip() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        try await until("the clip") { !model.stripCuts.isEmpty }
        let game = try XCTUnwrap(model.laid(at: 1).last), focus = CGPoint(x: game.canvas.midX, y: game.canvas.midY)
        let zoom = ClipsItem(id: "z", kind: "zoom", title: "Zoom 2x", fromSec: 1, toSec: 3, box: ClipsBox(x: focus.x - 0.25, y: focus.y - 0.25, width: 0.5, height: 0.5), by: .init(who: .you), depth: 1, space: .canvas)
        let box = try XCTUnwrap(model.streamBox(of: zoom))
        XCTAssertEqual(box.middle.x, game.source.midX, accuracy: 0.001)
        XCTAssertEqual(box.width, game.source.width / game.canvas.width / 2, accuracy: 0.001)
        let back = model.canvasZoom(zoom, at: box)
        XCTAssertEqual(back["scale"], .number(2))
        XCTAssertEqual(back["focus"]?["x"]?.amount ?? 0, focus.x, accuracy: 0.001)
        let far = model.canvasZoom(zoom, at: box.moved(5, 0))
        XCTAssertLessThanOrEqual(far["focus"]?["x"]?.amount ?? 9, 1, "it stays on what the clip shows")
    }

    /// A zoom of the whole picture is wider than one piece of the clip: its frame stays on the stream.
    func testTheFrameOfAZoomOfTheWholePictureStaysOnTheStream() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        try await until("the clip") { !model.stripCuts.isEmpty }
        let game = try XCTUnwrap(model.laid(at: 1).last)
        let zoom = ClipsItem(id: "z", kind: "zoom", title: "Zoom", fromSec: 1, toSec: 3, box: ClipsBox(x: 0.02, y: game.canvas.maxY - 0.5, width: 0.96, height: 0.96), by: .init(who: .you), depth: 1, space: .canvas)
        let mapped = try XCTUnwrap(model.streamBox(of: zoom))
        XCTAssertGreaterThan(mapped.y + mapped.height, 1, "the map itself leaves the stream at its foot, which is the case that is drawn")
        let drawn = model.drawn(mapped)
        XCTAssertGreaterThanOrEqual(drawn.x, 0)
        XCTAssertGreaterThanOrEqual(drawn.y, 0)
        XCTAssertLessThanOrEqual(drawn.x + drawn.width, 1)
        XCTAssertLessThanOrEqual(drawn.y + drawn.height, 1)
    }

    func testAnEffectIsTakenApartAndUndoPutsItTogether() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        model.set(try XCTUnwrap(model.proposals.first { $0.id == "p5" }), on: true)
        await model.changing?.value
        model.takeApart(try XCTUnwrap(model.clip.value?.proposals.first { $0.id == "p5" }))
        await model.changing?.value
        let parts = model.items(of: try XCTUnwrap(model.clip.value?.proposals.first { $0.id == "p5" }))
        XCTAssertEqual(parts.map(\.kind).sorted(), ["text", "zoom"])
        XCTAssertTrue(parts.allSatisfy { $0.by.who == .you })
        model.undo()
        await model.changing?.value
        try await until("the whole effect") { model.items(of: model.clip.value!.proposals.first { $0.id == "p5" }!).isEmpty }
    }

    func testTheTimelineOpensOnWhatPlaysAndFitShowsAllOfIt() {
        let state = TimelineState()
        state.scale.width = 900
        state.show(duration: 60, gaps: [30...40], played: 20...50)
        XCTAssertEqual(state.scale.start, 19.1, accuracy: 0.05)
        XCTAssertEqual(state.scale.end, 50.9, accuracy: 0.05)
        XCTAssertTrue(state.isFitted)
        state.fit()
        XCTAssertEqual(state.scale.start, 0)
        XCTAssertEqual(state.scale.end, 60, accuracy: 0.01)
        state.zoom(by: 3, around: 25)
        state.fit()
        XCTAssertTrue(state.isFitted)
    }

    /// Music had no block at all, and a voice of 20 s was as wide as one of half a second.
    func testAddedMusicAndAVoiceStandInFullOverTheSongsOfTheStream() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        let clip = try XCTUnwrap(model.clip.value), you = ClipsItem.Maker(who: .you)
        let items = [ClipsItem(id: "music", kind: "music", title: "night chase", fromSec: 0, toSec: 30, box: nil, by: you, depth: 0),
                     ClipsItem(id: "v1", kind: "voiceover", title: "said", fromSec: 8, toSec: 28, box: nil, by: you, depth: 0)]
        var content = TimelineContent(clip: clip, titles: [:], items: items, tool: .sound)
        let bars = content.bars.filter { $0.lane == .music }
        XCTAssertEqual(bars.map(\.id).sorted(), ["music", "v1"])
        XCTAssertEqual(bars.first { $0.id == "v1" }?.to, 28)
        XCTAssertEqual(bars.first { $0.id == "music" }?.moves, false, "it lies under the whole clip")
        XCTAssertEqual(Set(bars.map(\.row)), [0, 1])
        content.music = [3...9]
        let layout = TimelineLayout(size: CGSize(width: 900, height: 420), content: content), scale = ClipWindow(duration: content.duration, width: 900)
        for bar in bars { XCTAssertFalse(layout.barFrame(bar, scale: scale).intersects(layout.musicFrame), bar.id) }
        XCTAssertGreaterThan(layout.musicFrame.height, 10)
    }

    /// With texts, zooms and music in a clip the film strip went away as soon as the tool Picture was open.
    func testACrowdedTimelineKeepsThePicturesAndTheOpenLane() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        var content = try XCTUnwrap(model.content)
        let lanes: [(TimelineLane, Int)] = [(.text, 3), (.zoom, 2), (.effects, 1), (.music, 1)]
        content.bars = lanes.flatMap { lane, rows in (0..<rows).map { TimelineContent.Bar(id: "\(lane)\($0)", title: "One", from: 1, to: 4, state: .accepted, row: $0, lane: lane) } }
        for (window, lane) in [CGFloat(720), 940].flatMap({ window in TimelineLane.allCases.map { (window, $0) } }) {
            content.focus = lane
            let rows = TimelineLayout(size: CGSize(width: 900, height: TimelineLayout.height(window: window)), content: content)
            XCTAssertGreaterThan(rows.pictureFrame.height, 20, "\(lane) in \(window)")
            XCTAssertNotNil(rows.frames[lane], "\(lane) in \(window)")
            XCTAssertTrue(rows.frames.values.allSatisfy { $0.maxY <= rows.size.height }, "\(lane) in \(window)")
        }
    }

    /// The page of the sound adds music and voices, and their row went away first when the clip had something in every lane.
    func testThePageOfTheSoundKeepsTheRowOfWhatWasAdded() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        var content = try XCTUnwrap(model.content)
        for added in 1...3 {
            let lanes: [(TimelineLane, Int)] = [(.text, 3), (.zoom, 2), (.onTop, 1), (.effects, 2), (.music, added)]
            content.bars = lanes.flatMap { lane, rows in (0..<rows).map { TimelineContent.Bar(id: "\(lane)\($0)", title: "One", from: 1, to: 4, state: .accepted, row: $0, lane: lane) } }
            content.focus = TimelineLane.of(tool: .sound)
            for window in [CGFloat(720), 900, 1100] {
                let rows = TimelineLayout(size: CGSize(width: 900, height: TimelineLayout.height(window: window)), content: content)
                XCTAssertNotNil(rows.frames[.sound], "\(added) in \(window)")
                XCTAssertNotNil(rows.frames[.music], "\(added) in \(window)")
                XCTAssertGreaterThan(rows.blockHeight(.music), 11, "\(added) in \(window)")
                XCTAssertGreaterThan(rows.pictureFrame.height, 20, "\(added) in \(window)")
                XCTAssertTrue(rows.frames.values.allSatisfy { $0.maxY <= rows.size.height }, "\(added) in \(window)")
            }
        }
    }

    func testTheClockCountsWhatPlays() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        model.takeOut(10...16)
        await model.changing?.value
        XCTAssertEqual(model.played(20), 14, accuracy: 0.01)
        XCTAssertEqual(model.played(12), 10, accuracy: 0.01)
        model.player.seek(20)
        XCTAssertEqual(model.clock.outUs, 14_000_000, accuracy: 100_000)
    }

    func testLinesThatAreCutOutAreOneRow() {
        func line(_ id: String, _ from: Double) -> ClipsItem { ClipsItem(id: id, kind: "caption", title: id, fromSec: from, toSec: from + 1, box: nil, by: .init(who: .effect), depth: 0) }
        let rows = CaptionLines.stretches([line("a", 1), line("b", 2), line("c", 3), line("d", 4)]) { $0.fromSec > 2 }
        XCTAssertEqual(rows.map(\.lines.count), [2, 2])
        XCTAssertEqual(rows.map(\.isOut), [true, false])
    }

    /// The transcript gives a word other seconds than the clip, up to those of its neighbour: the last word of a line has the
    /// pause after it. A press on it chose nothing, or two words.
    func testAWordChosenInTheTextComesBackAsThatWord() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        let words = try XCTUnwrap(model.clip.value?.words), desk = DeskFake()
        XCTAssertGreaterThan(words.count, 10)
        desk.words = words.indices.map { at in
            let from = words[at].fromSec + 0.14, next = at + 1 < words.count ? words[at + 1].fromSec + 0.14 : from + 4
            return DeskWord(text: words[at].text, seconds: from...max(from, next))
        }
        model.desk = desk
        for at in words.indices {
            model.follow(words: desk.words[at].seconds)
            XCTAssertEqual(model.chosenWords.map(\.index), [words[at].index])
            XCTAssertEqual(model.chosenWordSeconds, desk.words[at].seconds)
        }
        model.follow(words: desk.words[2].seconds.lowerBound...desk.words[5].seconds.upperBound)
        XCTAssertEqual(model.chosenWords.map(\.index), words[2...5].map(\.index))
        desk.words = []
        XCTAssertNil(model.chosenWordSeconds, "the text is read again")
    }

    func testTwoListsOfOneSpeechMeetAlsoAfterACorrection() {
        let heard = ["Tak", "jo,", "je", "to", "tu", "a", "pak", "dál"]
        XCTAssertEqual(SameWords.places(of: heard, in: heard), heard.indices.map { $0...$0 })
        XCTAssertEqual(SameWords.places(of: ["tak", "jo", "jetotu", "a", "pak", "dal"], in: heard), [0...0, 1...1, 2...4, 5...5, 6...6, 7...7], "one word for three")
        XCTAssertEqual(SameWords.places(of: heard, in: ["tak", "jo", "jetotu", "a", "pak", "dal"]), [0...0, 1...1, 2...2, 2...2, 2...2, 3...3, 4...4, 5...5])
        XCTAssertEqual(SameWords.places(of: heard, in: ["Tak", "jo,", "a", "pak", "dál"]), [0...0, 1...1, nil, nil, nil, 2...2, 3...3, 4...4], "words that nobody reads")
    }

    /// The list begins empty and reads the words itself. Beside the text of the clip it never began.
    func testTheDoubtfulWordsAreReadBesideTheText() async throws {
        try XCTSkipUnless(NSSpellChecker.shared.availableLanguages.contains("cs"), "no dictionary for the words of the fixture")
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        XCTAssertEqual(WordDoubts.find(in: model.clip.value?.words ?? [], language: model.clip.value?.clip.language, defaults: defaults)?.isEmpty, false)
        // In a stack, as on the page: as the only view of a window even an empty group runs its task.
        let list = NSHostingView(rootView: VStack(alignment: .leading, spacing: 0) { Text("Words"); WordLists(model: model, isAlone: false) }.environment(\.clipsSkin, .cutouts).frame(width: 320))
        let window = NSWindow(contentRect: CGRect(x: 0, y: 0, width: 320, height: 600), styleMask: .borderless, backing: .buffered, defer: true)
        window.contentView = list
        try await until("the doubtful words") { list.fittingSize.height > 60 }
    }

    func testAWordOfSpeechIsNoMistake() throws {
        XCTAssertTrue(WordDoubts.spoken("vostrej", "cs").contains("ostrý"))
        XCTAssertTrue(WordDoubts.spoken("jinýho", "cs").contains("jiného"))
        let words = ["Tak", "xqzvbn", "bridge", "xqzvbn"].enumerated().map { ClipsSpoken(index: $0.offset, line: 0, fromSec: Double($0.offset), toSec: Double($0.offset) + 1, text: $0.element) }
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "clips.doubts.\(getpid())"))
        XCTAssertEqual(WordDoubts.find(in: Array(words.dropFirst()), language: "en", defaults: defaults)?.map(\.count), [2], "each word is asked for once")
        WordDoubts.isRight("xqzvbn", defaults: defaults)
        XCTAssertEqual(WordDoubts.find(in: Array(words.dropFirst()), language: "en", defaults: defaults), [])
        XCTAssertNil(WordDoubts.find(in: words, language: "tlh", defaults: defaults), "without a dictionary nothing is doubted")
    }

    func testAKeepsTheClipAndDDropsItOrBringsItBack() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        XCTAssertTrue(ClipsKey.yes.run(on: model), "without a window around it the key does nothing and is not passed on")
        let row = try JSONSerialization.data(withJSONObject: ["clipId": "the-bridge", "title": "A clip", "durationSec": 41, "stage": "new", "ready": true, "origin": "app", "why": [], "warnings": []] as [String: Any])
        var card = try JSONDecoder().decode(ClipCard.self, from: row)
        model.around = .init(card: { card }, decide: { card.stage = $0 })
        for (key, stage) in [(ClipsKey.yes, ClipCard.Stage.kept), (.yes, .kept), (.no, .dropped), (.yes, .kept), (.no, .dropped), (.no, .new)] {
            _ = key.run(on: model)
            XCTAssertEqual(card.stage, stage)
        }
        card.stage = .planned
        _ = ClipsKey.no.run(on: model)
        XCTAssertEqual(card.stage, .planned, "only its posts can change that")
    }

    func testAPictureWhoseFileIsGoneIsOneOfTheThingsToLookAt() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge"), desk = DeskFake()
        model.desk = desk
        let check = try XCTUnwrap(model.toolTable.shown(model.context).first { $0.id == .check })
        XCTAssertEqual(check.badge(model.context), "1", "only the warning about the cut")
        desk.lost = [DeskLoss(ref: ItemRef(kind: "layer", id: "l1"), name: "logo.png")]
        XCTAssertEqual(model.toLookAt, 2)
        XCTAssertEqual(check.badge(model.context), "2")
        XCTAssertEqual(check.says(model.context), "2 things to look at")
    }

    func testTheQuestionsAndTheWarningsAreNoBlocksOfTheTimeline() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        let content = try XCTUnwrap(model.content)
        XCTAssertEqual(Set(content.bars.map(\.id)), ["hook-text-0", "p3", "p4", "p5", "note-1", "zoom-1"], "the elements of the person stand beside the effects")
        XCTAssertEqual(model.warned.map(\.effect), ["cut-warning"])
        XCTAssertFalse(content.showsWords, "the clip has no captions yet")
        XCTAssertEqual(content.bars.first { $0.id == "p4" }?.tint, .chat)
        let picture = TimelineContent.Bar(id: "l1", title: "logo.png", from: 0, to: 1, state: .accepted, row: 0, tint: .other, tool: .picture)
        XCTAssertEqual(picture.symbol, ToolNames[.picture].symbol, "a picture once had a black dot for its sign")
        for height in stride(from: 230.0, through: 520, by: 10) {
            let rows = TimelineLayout(size: CGSize(width: 960, height: height), content: content)
            let frames = [rows.barFrame(lane: .text, row: 0, from: 0, to: 1, scale: ClipWindow(duration: 41, width: 800)), rows.barFrame(lane: .effects, row: 0, from: 0, to: 1, scale: ClipWindow(duration: 41, width: 800)), rows.wordsFrame, rows.scenesFrame, rows.pictureFrame, rows.soundFrame].filter { $0.height > 0 }
            for (row, next) in zip(frames, frames.dropFirst()) { XCTAssertLessThanOrEqual(row.maxY, next.minY + 0.5, "\(height)") }
            XCTAssertLessThanOrEqual(frames.last?.maxY ?? 0, height, "\(height)")
        }
    }

    func testAnAccountIsMadeWithItsNameAndTheCheckKnowsIt() async throws {
        XCTAssertEqual(NewAccountForm.handle("@My Clips"), "my-clips")
        XCTAssertEqual(NewAccountForm.page("tiktok", "my-clips"), "https://www.tiktok.com/@my-clips")
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        let id = try await model.addAccount("My Clips", [.init(platform: "tiktok", url: NewAccountForm.page("tiktok", "my-clips"))])
        XCTAssertEqual(model.checkChannel, id)
        XCTAssertEqual(model.overview.value?.channels.last?.accounts.first?.url, "https://www.tiktok.com/@my-clips")
    }

    func testTwoPairedClipsSayWhatIsNewAndWhyNothingCame() async throws {
        let backend = try fixture()
        let model = try await openWindow(backend, clip: "the-bridge")
        model.pairedAs = .earlier
        model.beforePair = Set(model.clip.value?.proposals.map(\.id) ?? [])
        await model.tellPaired("the-bridge")
        XCTAssertTrue(try XCTUnwrap(model.notice?.text).hasPrefix("Paired, but nothing new fits this clip."))
        var clip = try XCTUnwrap(backend.entry("clips", "the-bridge") as? [String: Any])
        let rows = clip["proposals"] as? [[String: Any]] ?? []
        clip["proposals"] = rows + [try XCTUnwrap(rows.first { $0["effect"] as? String == "replay" || $0["state"] as? String == "proposed" }).merging(["id": "ba", "effect": "before-after", "state": "proposed"]) { _, new in new }]
        backend.put(whole: clip, clip: "the-bridge")
        await model.tellPaired("the-bridge")
        XCTAssertEqual(model.selectedProposal, "ba")
        XCTAssertTrue(try XCTUnwrap(model.notice?.text).hasPrefix("Paired. New in this clip: “Before"))
    }

    func testThePicturesOfTheTimelineShowWhatTheClipShows() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        let cuts = model.stripCuts
        XCTAssertEqual(cuts.map(\.from), [0, 11.6, 15.8])
        XCTAssertEqual(cuts[0].parts.map(\.place), [CGRect(x: 0, y: 0, width: 1, height: 1)])
        XCTAssertEqual(cuts[1].parts.count, 2, "the face and the game")
        XCTAssertEqual(cuts[1].parts[0].place.maxY, cuts[1].parts[1].place.minY, accuracy: 0.001)
        let source = StripCut.filled(CGRect(x: 0, y: 0, width: 1, height: 1), aspect: 9.0 / 16, of: CGSize(width: 240, height: 135))
        XCTAssertEqual(source.width / source.height, 9.0 / 16, accuracy: 0.02)
        XCTAssertEqual(source.midX, 120, accuracy: 1)
    }

    /// A new note goes into the video when nobody changes it, so it says what the clip knows and nothing to replace.
    func testANewNoteSaysWhatTheClipKnows() {
        XCTAssertEqual(ClipsDetail.Clip.noteStart(player: "alice", game: "Chess", title: "Night stream"), "alice\nChess")
        XCTAssertEqual(ClipsDetail.Clip.noteStart(player: "alice", game: nil, title: "Night stream"), "alice")
        XCTAssertEqual(ClipsDetail.Clip.noteStart(player: nil, game: nil, title: "Night stream"), "Night stream")
    }
}
