import AppKit
import GenesisKitTestSupport
import SwiftUI
import XCTest
@testable import GenesisToolsClips

private extension ClipCard {
    /// A finished clip with nothing but its name.
    init(draftless id: String) {
        let fields: [String: Any] = ["clipId": id, "title": id, "durationSec": 38, "stage": "kept", "ready": true, "origin": "person", "why": [Any](), "warnings": [Any]()]
        self = try! JSONDecoder().decode(ClipCard.self, from: JSONSerialization.data(withJSONObject: fields))
    }
}

/// The place "Videos": the board says what the plan says, a hand and a key change the order, and nothing is lost on the way.
@MainActor
final class ClipsVideosTests: ClipsWindowCase {
    func testASearchThatIsLeftStopsTurning() async throws {
        let backend = try VideosFake(file: Self.file)
        let browse = BrowseModel(backend: backend)
        browse.field = "alice"
        backend.beforeAnswer["browse.find"] = { browse.home() }
        await browse.submit()
        XCTAssertFalse(browse.isFinding)
    }

    private static let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../..").standardizedFileURL
    private static let file = root.appendingPathComponent("src/clips/lib/service/areas/compilation/fixture.json")
    private var told: [String] = []

    private func openVideo(_ prepare: (VideosFake) -> Void = { _ in }) async throws -> (CompilationModel, VideosFake) {
        let backend = try VideosFake(file: Self.file)
        prepare(backend)
        let model = CompilationModel(backend: backend, player: ClipsPlayer(defaults: defaults, silent: true))
        model.tell = { [weak self] in self?.told.append($0.text) }
        await model.read()
        model.open("best-of-the-week")
        try await until("the video") { model.open?.entries.isEmpty == false && model.waiting == 0 && !backend.named("compilation.get").isEmpty }
        try await Task.sleep(for: .milliseconds(30))
        return (model, backend)
    }

    /// A video that was drawn and then changed is in work again, also when only its row says so yet.
    func testAPlanThatItsRowHasOvertakenDoesNotDecideWhatIsInWork() async throws {
        let backend = try VideosFake(file: Self.file)
        let model = CompilationModel(backend: backend, player: ClipsPlayer(defaults: defaults, silent: true))
        var list = try XCTUnwrap(backend.answers["compilation.list"] as? [String: Any])
        var rows = Array(try XCTUnwrap(list["compilations"] as? [[String: Any]]).prefix(2))
        let finished: [String: Any] = ["kind": "finished", "changed": 0]
        for index in rows.indices {
            rows[index]["made"] = finished
            rows[index]["state"] = "ready"
        }
        let first = try XCTUnwrap(rows[0]["id"] as? String), second = try XCTUnwrap(rows[1]["id"] as? String)
        backend.video["made"] = finished
        backend.others[first] = backend.video
        await model.look(at: second)
        rows[1]["made"] = ["kind": "changed", "changed": 1]
        list["compilations"] = rows
        backend.answers["compilation.list"] = list
        backend.video["made"] = ["kind": "changed", "changed": 1]
        model.chosenVideo = first
        await model.readList()
        XCTAssertEqual(model.inWork?.id, second)
    }

    /// A dial that cannot be read says why; before, it turned for ever.
    func testADialThatCannotBeReadSaysSo() async throws {
        let (model, backend) = try await openVideo()
        backend.failures["audience.video"] = ClipsFailure(sentence: "The disk is full.")
        do {
            _ = try await model.readAudience()
            XCTFail("the failure has to reach the dial")
        } catch {
            XCTAssertEqual(ClipsService.failure(error, of: "audience.video").sentence, "The disk is full.")
        }
    }

    // MARK: What the board says

    func testSixClipsAreSixWagonsWithFiveJoinsAndSixNotes() async throws {
        let (model, _) = try await openVideo()
        let video = try XCTUnwrap(model.open), seconds = video.entries.map(\.playsSec)
        let layout = TrainLayout(seconds, TrainMeasure.of(seconds, width: 741, height: 734))
        XCTAssertEqual(layout.wagons.count, 6)
        XCTAssertEqual(layout.joins.compactMap { $0 }.count, 5)
        XCTAssertNil(layout.joins[0], "nothing couples to the first clip")
        XCTAssertEqual(video.entries.compactMap(\.shows.transition).count, 5)
        XCTAssertEqual(video.entries.filter { $0.shows.note.isShown && !$0.shows.note.filled.isEmpty }.count, 6)
        XCTAssertEqual(video.entries[0].shows.note.filled, ["Streamer A", "The bridge is out"])
        XCTAssertEqual(VideoWork.words(video, job: nil, isAsking: false).first, "Two of the six clips are still to draw.")

        var all = video
        for index in all.entries.indices { all.entries[index].part.draft = .toMake }
        XCTAssertEqual(VideoWork.words(all, job: nil, isAsking: false).first, "All six clips are still to draw.")
        XCTAssertEqual(video.toRender.full.parts, 6)

        // "Finish it" makes no draft, so a finished video has nothing left to draw.
        var finished = all
        finished.state = .ready
        for index in finished.entries.indices { finished.entries[index].part.full = .have }
        XCTAssertEqual(VideoWork.words(finished, job: nil, isAsking: false).first, "Everything is drawn.")

        var twice = video
        for index in twice.entries.indices { twice.entries[index].part.draft = .have }
        twice.entries[0].part.draft = .toMake
        XCTAssertEqual(VideoWork.words(twice, job: nil, isAsking: false).more?.hasPrefix("\u{201C}The bridge is out\u{201D} (1), "), true)
        twice.entries.append(twice.entries[0])
        XCTAssertEqual(VideoWork.words(twice, job: nil, isAsking: false).more?.hasPrefix("\u{201C}The bridge is out\u{201D} (1 and 7), "), true, "one name, and its places")
    }

    func testEveryAnswerOfTheServiceIsRead() throws {
        let methods = try XCTUnwrap((JSONSerialization.jsonObject(with: Data(contentsOf: Self.file)) as? [String: Any])?["methods"] as? [String: [String: Any]])
        func read<M: ClipsMethod>(_ method: M.Type) throws { _ = try JSONDecoder().decode(M.Result.self, from: JSONSerialization.data(withJSONObject: XCTUnwrap(methods[M.name]?["result"], M.name))) }
        try read(ClipsAPI.CompilationList.self)
        try read(ClipsAPI.CompilationNew.self)
        try read(ClipsAPI.CompilationGet.self)
        try read(ClipsAPI.CompilationSet.self)
        try read(ClipsAPI.CompilationReset.self)
        try read(ClipsAPI.CompilationUndo.self)
        try read(ClipsAPI.CompilationRedo.self)
        try read(ClipsAPI.CompilationForget.self)
        try read(ClipsAPI.CompilationBuild.self)
        try read(ClipsAPI.CompilationExport.self)
        try read(ClipsAPI.CompilationFace.self)
        try read(ClipsAPI.CompilationCard.self)
        XCTAssertEqual(ShellModel.Place.compilations.title, "Videos")
    }

    // MARK: How large it is

    func testAClipThatPlaysTwiceAsLongIsTwiceAsLong() {
        let seconds: [Double] = [40, 20, 38, 41, 60], measure = TrainMeasure.of(seconds, width: 741, height: 734), wagons = TrainLayout(seconds, measure).wagons
        XCTAssertEqual(wagons[0].width, wagons[1].width * 2, accuracy: 1.5)
        XCTAssertEqual(wagons[4].width, wagons[0].width * 1.5, accuracy: 1.5)
    }

    func testFromNineClipsThePostersGetSmallerAndALongPageScrolls() {
        let heights = [6, 9, 12, 16, 20].map { TrainMeasure.of(Array(repeating: 40, count: $0), width: 741, height: 734).height }
        XCTAssertEqual(heights.first, 140, "six stand large")
        XCTAssertEqual(heights, heights.sorted(by: >), "\(heights)")
        XCTAssertLessThan(heights[1], 140)
        XCTAssertGreaterThan(heights[1], heights[4])
        for count in [1, 2, 6, 9, 12, 16, 20] {
            let seconds = Array(repeating: 40.0, count: count), measure = TrainMeasure.of(seconds, width: 741, height: 734)
            XCTAssertLessThanOrEqual(TrainLayout(seconds, measure).height, 734, "\(count) clips need no scroll")
        }
        let many = Array(repeating: 40.0, count: 40), measure = TrainMeasure.of(many, width: 741, height: 734)
        XCTAssertEqual(measure.height, TrainMeasure.steps.last)
        XCTAssertGreaterThan(TrainLayout(many, measure).height, 734)
    }

    func testNothingLiesOnAnotherAndNothingLeavesThePage() {
        for seconds: [Double] in [[], [12], [300], [3, 3, 3], [38, 41, 37, 36, 41, 39], (0..<31).map { Double(5 + $0 * 7 % 90) }] {
            for (width, height) in [(741.0, 734.0), (586, 570), (1100, 900)] {
                let measure = TrainMeasure.of(seconds, width: width, height: height), layout = TrainLayout(seconds, measure)
                let all = layout.wagons + [layout.intro, layout.end] + (layout.add.width > 0 ? [layout.add] : [])
                for (index, one) in all.enumerated() {
                    XCTAssertGreaterThanOrEqual(one.minX, 0)
                    XCTAssertLessThanOrEqual(one.maxX, width + 1, "\(seconds.count) clips at \(width)")
                    XCTAssertLessThanOrEqual(one.maxY, layout.height)
                    for other in all[(index + 1)...] { XCTAssertFalse(one.insetBy(dx: 1, dy: 1).intersects(other), "\(seconds.count) clips at \(width): \(one) \(other)") }
                }
                XCTAssertGreaterThan(layout.add.width, 0, "there is always a place for one more")
            }
        }
    }

    func testAnotherOrderNeverChangesTheSizeOfTheWagons() {
        let seconds: [Double] = [38, 41, 37, 36, 41, 39], place = TrainMeasure.Place(seconds, width: 741, height: 734)
        let measure = TrainMeasure.of(seconds, width: 741, height: 734)
        for order in [[41, 38, 37, 36, 41, 39], [36, 37, 38, 39, 41, 41]] as [[Double]] where TrainLayout(order, measure).height <= 734 {
            XCTAssertEqual(TrainMeasure.of(order, width: 741, height: 734, keeping: (measure, place)), measure)
        }
    }

    // MARK: The hand

    func testAHandThatRestsNeverMakesTheOthersJump() {
        let seconds: [Double] = [38, 41, 37, 36, 41, 39], measure = TrainMeasure.of(seconds, width: 741, height: 734), places = TrainLayout.places(for: 3, of: seconds, measure)
        for x in stride(from: 0.0, through: 741, by: 13) {
            for y in stride(from: 0.0, through: 700, by: 17) {
                let at = CGPoint(x: x, y: y), first = TrainHand.place(at, among: places, now: 3)
                XCTAssertEqual(TrainHand.place(at, among: places, now: first), first, "it would move for ever at \(at)")
            }
        }
        for (index, place) in places.enumerated() { XCTAssertEqual(TrainHand.place(CGPoint(x: place.midX, y: place.midY), among: places, now: 3), index) }
    }

    func testTheCardLeansAfterTheHandAndComesToRest() {
        let hand = TrainHand(), frame = CGRect(x: 100, y: 100, width: 200, height: 100)
        hand.lift("a", from: 0, frame: frame, at: CGPoint(x: 150, y: 120), places: [frame])
        hand.move(to: CGPoint(x: 160, y: 130), now: 1)
        XCTAssertEqual(hand.at, CGPoint(x: 210, y: 160), "it hangs where the finger took it")
        for tick in 0..<30 {
            hand.move(to: CGPoint(x: 160 + Double(tick) * 20, y: 130), speed: 2400, now: 1 + Double(tick) / 120)
            hand.swing(1 / 120, now: 1 + Double(tick) / 120)
        }
        XCTAssertGreaterThan(hand.lean, TrainHand.rest + 3)
        for tick in 0..<120 { hand.swing(1 / 120, now: 3 + Double(tick) / 120) }
        XCTAssertEqual(hand.lean, TrainHand.rest, accuracy: 0.2)

        let calm = TrainHand()
        calm.leans = false
        calm.lift("a", from: 0, frame: frame, at: .zero, places: [frame])
        calm.move(to: CGPoint(x: 400, y: 0), speed: 4000, now: 1)
        calm.swing(1 / 60, now: 1)
        XCTAssertEqual(calm.lean, 0, "Reduce motion")
        calm.land(nil)
        XCTAssertNil(calm.carried)
    }

    func testAHandAtAnEdgePullsThePageAndTheMiddleDoesNot() {
        let speed = { (y: CGFloat) in TrainScroller.Pull.speed(y, height: 700) }
        XCTAssertEqual(speed(350), 0)
        XCTAssertEqual(speed(TrainHand.edge + 1), 0)
        XCTAssertLessThan(speed(30), 0)
        XCTAssertLessThan(speed(2), speed(30), "nearer is faster")
        XCTAssertGreaterThan(speed(690), 0)
        XCTAssertGreaterThan(speed(740), speed(690), "also when the finger is outside")
    }

    // MARK: Changes

    func testAMoveShowsAtOnceAndGoesToTheService() async throws {
        let (model, backend) = try await openVideo()
        let before = try XCTUnwrap(model.open?.entries.map(\.id))
        model.move("e-win", to: 0)
        XCTAssertEqual(model.open?.entries.map(\.id), ["e-win"] + before.dropLast(), "before the service answers")
        XCTAssertNil(model.open?.entries[0].shows.transition, "the first one follows nothing")
        XCTAssertNotNil(model.open?.entries[1].shows.transition)
        XCTAssertEqual(model.open?.entries.map(\.startsSec).sorted(), model.open?.entries.map(\.startsSec))
        await model.settled()
        XCTAssertEqual(backend.changes.count, 1)
        XCTAssertEqual(backend.changes[0]["op"] as? String, "move")
        XCTAssertEqual(backend.changes[0]["entry"] as? String, "e-win")
        XCTAssertEqual(backend.changes[0]["to"] as? Int, 0)
        XCTAssertEqual(backend.order.first, "e-win")
        XCTAssertTrue(told.isEmpty)
    }

    /// The window can open on this page before the service has said what it can (seen in the app: "Not here yet", for good).
    func testAPageThatOpensBeforeTheServiceWaitsForIt() async throws {
        let backend = try VideosFake(file: Self.file), all = backend.methods
        let model = CompilationModel(backend: backend, player: ClipsPlayer(defaults: defaults, silent: true))
        backend.methods = []
        await model.read()
        XCTAssertFalse(model.isMissing)
        backend.methods = ["clip.list"]
        await model.read()
        XCTAssertTrue(model.isMissing, "an older service")
        model.lost()
        XCTAssertNotNil(model.list.failure)
        backend.methods = all
        await model.read()
        XCTAssertFalse(model.isMissing)
        XCTAssertEqual(model.list.value?.compilations.count, 3)
        model.lost()
        XCTAssertNotNil(model.list.value, "what was read stays")
    }

    func testThreeFastMovesNeverShowAnOlderOrder() async throws {
        let (model, backend) = try await openVideo()
        var seen: [[String]] = []
        for place in [4, 3, 2] {
            model.move("e-win", to: place)
            seen.append(model.open?.entries.map(\.id) ?? [])
        }
        let last = seen.last
        backend.beforeAnswer["compilation.set"] = { [weak model] in
            // Everything is read again in the middle, as after a notice of the service.
            await model?.readVideo()
            XCTAssertEqual(model?.open?.entries.map(\.id), last, "an old answer put the order back")
        }
        await model.settled()
        XCTAssertEqual(model.open?.entries.map(\.id), last)
        XCTAssertEqual(backend.order, last)
    }

    func testARefusedChangeGoesBackAndSaysWhy() async throws {
        let (model, backend) = try await openVideo()
        let before = model.open?.entries.map(\.id)
        backend.failures["compilation.set"] = ClipsFailure(sentence: "The disk is full.")
        model.move("e-win", to: 0)
        await model.settled()
        XCTAssertEqual(model.open?.entries.map(\.id), before)
        XCTAssertEqual(told, ["The disk is full."])
    }

    func testEachChangeIsWrittenAsTheServiceTakesIt() throws {
        func written(_ change: CompilationChange) throws -> String { try String(decoding: JSONSerialization.data(withJSONObject: JSONSerialization.jsonObject(with: JSONEncoder().encode(change.fields)), options: [.sortedKeys, .withoutEscapingSlashes]), as: UTF8.self) }
        let changes: [(CompilationChange, String)] = [
            (.title("Best"), #"{"op":"title","title":"Best"}"#), (.format("9x16"), #"{"format":"9x16","op":"format"}"#),
            (.add(["a", "b"], at: 2), #"{"at":2,"clipIds":["a","b"],"op":"add"}"#), (.remove("e"), #"{"entry":"e","op":"remove"}"#), (.move("e", to: 3), #"{"entry":"e","op":"move","to":3}"#),
            (.trim("e", .init(fromSec: 1.5, toSec: 9)), #"{"clock":"played","entry":"e","op":"trim","trim":{"fromSec":1.5,"toSec":9}}"#), (.trim("e", nil), #"{"clock":"played","entry":"e","op":"trim","trim":null}"#),
            (.note("e", .init(style: "strip", lines: ["{streamer}"], at: .end, delaySec: 0.5, holdSec: 4)), #"{"entry":"e","note":{"at":"end","delaySec":0.5,"holdSec":4,"lines":["{streamer}"],"style":"strip"},"op":"note"}"#),
            (.note("e", nil), #"{"entry":"e","note":null,"op":"note"}"#), (.join("e", .init(look: "whip", ms: 200)), #"{"entry":"e","op":"transition","transition":{"look":"whip","ms":200}}"#),
            (.join("e", nil), #"{"entry":"e","op":"transition","transition":null}"#), (.allNotes(.init(style: "none")), #"{"note":{"style":"none"},"op":"defaults"}"#),
            (.allJoins(.init(look: "cut", ms: nil)), #"{"op":"defaults","transition":{"look":"cut"}}"#), (.card(.intro, .init(kind: .intro, words: "Hi", seconds: 3)), #"{"intro":{"look":null,"seconds":3,"title":"Hi"},"op":"intro"}"#),
            (.card(.intro, nil), #"{"intro":null,"op":"intro"}"#), (.card(.end, .init(kind: .end, words: "Bye", line: "example.com", seconds: 5, look: .init(color: "#FFC93C", heads: ["a"], picture: nil))), ##"{"end":{"link":"example.com","look":{"color":"#FFC93C","heads":["a"]},"seconds":5,"text":"Bye"},"op":"end"}"##),
            (.captions("e", .init(style: "none")), #"{"captions":{"style":"none"},"entry":"e","op":"captions"}"#), (.captions("e", nil), #"{"captions":null,"entry":"e","op":"captions"}"#), (.allCaptions(.init(style: "own")), #"{"captions":{"style":"own"},"op":"defaults"}"#),
            (.music(.init(file: "/a.mp3", volume: 0.25)), #"{"music":{"file":"/a.mp3","volume":0.25},"op":"music"}"#), (.music(nil), #"{"music":null,"op":"music"}"#), (.loudness(-18), #"{"lufs":-18,"op":"loudness"}"#),
            (.clipMusic(isOut: true), #"{"clipMusic":"out","op":"clip-music"}"#), (.clipMusic(isOut: false), #"{"clipMusic":"keep","op":"clip-music"}"#),
        ]
        for (change, json) in changes { XCTAssertEqual(try written(change), json) }
    }

    func testOnePressTakesTheMusicOutOfEveryClipWhoseVoiceCanStandAlone() async throws {
        let (model, _) = try await openVideo()
        var video = try XCTUnwrap(model.open)
        video.compilation.clipMusic = nil
        XCTAssertTrue(WholeBar.clipMusicItems(video) { _ in }.isEmpty, "a service that cannot do it offers nothing")
        video.compilation.clipMusic = "keep"
        for index in video.entries.indices { video.entries[index].shows.music = ClipsCompilation.Entry.OwnMusic.none }
        video.entries[0].shows.music = .plays
        video.entries[1].shows.music = .stays
        XCTAssertEqual(WholeBar.musicTitle(video), "In \(Plural.count(2, "clip"))")
        var wanted: Bool?
        for case .action(let title, _, _, _, _, _, let run) in WholeBar.clipMusicItems(video, set: { wanted = $0 }) where title.hasPrefix("Take the Music out") { run() }
        XCTAssertEqual(wanted, true)

        let out = video.after(.clipMusic(isOut: true))
        XCTAssertEqual(out.entries.prefix(2).map(\.shows.music), [.out, .stays])
        XCTAssertEqual(out.entries[0].part, .init(draft: .toMake, full: .toMake))
        XCTAssertEqual(out.entries[1].part, video.entries[1].part, "a clip whose voice cannot stand alone is not drawn again")
        XCTAssertTrue(CompilationChange.clipMusic(isOut: true).needsMovie)
    }

    func testATrimKeepsASecondAndKnowsTheWholeClip() async throws {
        let (model, backend) = try await openVideo()
        model.trim("e-boss", from: 30, to: 30.2)
        XCTAssertEqual(model.open?.entries[1].played, .init(fromSec: 30, toSec: 31))
        model.trim("e-boss", from: -3, to: 99)
        await model.settled()
        XCTAssertTrue(backend.changes.last?["trim"] is NSNull, "all of it is no trim")
        XCTAssertEqual(model.open?.entries.first { $0.id == "e-boss" }?.part.draft, .have, "the answer of the service says what is drawn")
    }

    func testANoteOfOneClipLeavesTheOthersAndTheWholeVideoLeavesTheOwn() async throws {
        let (model, _) = try await openVideo()
        var video = try XCTUnwrap(model.open)
        video = video.after(.note("e-bridge", .init(style: "strip")))
        XCTAssertEqual(video.entries.map(\.shows.note.style).filter { $0 == "strip" }.count, 2)
        XCTAssertEqual(video.entries[0].shows.note.lines, ["{streamer}", "{title}"], "only the style changed")
        let all = video.after(.allNotes(.init(style: "plain-line")))
        XCTAssertEqual(all.entries.first { $0.id == "e-bridge" }?.shows.note.style, "strip", "its own choice stays")
        XCTAssertEqual(all.entries.first { $0.id == "e-boss" }?.shows.note.style, "bar-plate", "a note that he changed in the editor stays")
        XCTAssertEqual(all.entries.first { $0.id == "e-cat" }?.shows.note.style, "plain-line")
        XCTAssertEqual(video.after(.note("e-bridge", nil)).entries[0].shows.note.style, "bar-plate")
    }

    func testTheTokensOfANoteComeBackAsTheyWere() {
        for template in ["{streamer}", "clipped by {clipper}", "{game}, clipped by {clipper}", "", "a { b } c", "{streamer}{game}"] {
            XCTAssertEqual(TokenField.template(of: TokenField.shown(template, [.init(id: "clipper", title: "Who clipped it")])), template)
        }
        XCTAssertEqual(TokenField.pieces("by {clipper}!"), [.words("by "), .field("clipper"), .words("!")])
    }

    func testAChosenClipPlaysInTheShapeOfTheVideoOnceItIsDrawn() async throws {
        let (model, backend) = try await openVideo()
        let entry = try XCTUnwrap(model.open?.entries.first { $0.face != "own" })
        model.choose(entry.id)
        try await until("the movie in its shape") { model.shot?.isShaped == true }
        XCTAssertEqual(model.shot?.from, 0, "its seconds are those of the clip as it plays")
        XCTAssertEqual(backend.named("compilation.movie").first?["entry"] as? String, entry.id)
    }

    // MARK: The cards

    func testACardIsChosenAsAClipIsAndAChangeOfItWaitsForTheNextBuild() async throws {
        let (model, backend) = try await openVideo { fake in
            fake.video["state"] = "ready"
            fake.answers["compilation.card"] = ["path": "/invented/intro.jpg"]
        }
        XCTAssertEqual(Set(backend.named("compilation.card").compactMap { $0["card"] as? String }), ["intro", "end"])
        try await until("the picture") { model.cardPictures.paths.count == 2 }
        model.step(1)
        model.step(-1)
        XCTAssertEqual(model.chosenCard?.words, "Best of the week", "the arrows go to the intro too")
        XCTAssertNil(model.entry)
        XCTAssertNil(model.shot, "its page shows the card and no movie")

        var card = try XCTUnwrap(model.chosenCard)
        card.look.color = "#FFC93C"
        model.change(.card(.intro, card))
        XCTAssertEqual(model.open?.state, .stale, "the movie that is there has the old card")
        await model.settled()
        XCTAssertEqual((backend.changes.last?["intro"] as? [String: Any])?["title"] as? String, "Best of the week")

        XCTAssertTrue(CompilationKey.takeOut.run(on: model))
        XCTAssertNil(model.open?.intro)
        XCTAssertNil(model.chosen)
        model.add(.intro)
        XCTAssertEqual(model.chosenCard, .init(kind: .intro, words: "Best of the week", seconds: 4), "a new one has the name of the video")
    }

    func testTheIntroOfAVideoWithoutATitleSaysItsFirstClip() async throws {
        let (model, _) = try await openVideo { $0.video["named"] = false }
        model.add(.intro)
        XCTAssertEqual(model.chosenCard?.words, model.open?.entries.first?.clip.title)
    }

    func testANoteNeedsNoNewMovieAndAClipDoes() async throws {
        let (model, _) = try await openVideo { $0.video["state"] = "ready" }
        let video = try XCTUnwrap(model.open)
        XCTAssertEqual(video.after(.note("e-boss", .init(style: "strip"))).state, .ready)
        XCTAssertEqual(video.after(.allJoins(.init(look: "cut", ms: nil))).state, .ready)
        XCTAssertEqual(video.after(.move("e-boss", to: 0)).state, .stale)
        let styled = video.after(.allCaptions(.init(style: "one-word")))
        XCTAssertEqual(styled.state, .stale)
        XCTAssertEqual(Set(styled.entries.filter { $0.captions == nil }.compactMap(\.shows.captions?.style)), ["one-word"])
        XCTAssertEqual(styled.entries.filter { $0.captions != nil }.map(\.shows.captions?.style), video.entries.filter { $0.captions != nil }.map(\.shows.captions?.style), "its own choice stays")
    }

    func testHeadsComeInTheOrderOfTheClicksAndNeverMoreThanFour() {
        var card = VideoCard.first(.end, title: "")
        for clip in ["a", "b", "c", "d", "e"] { card = card.toggling(head: clip) }
        XCTAssertEqual(card.look.heads, ["a", "b", "c", "d"])
        XCTAssertEqual(card.toggling(head: "b").look.heads, ["a", "c", "d"])
    }

    func testANewVideoIsNamedAfterWhoPlaysAndTheMonth() throws {
        let day = try XCTUnwrap(Calendar.current.date(from: DateComponents(year: 2026, month: 12, day: 28)))
        XCTAssertEqual(CompilationModel.title(of: ["Alice", "Alice"], day), "Alice, December")
        XCTAssertEqual(CompilationModel.title(of: ["Alice", "Bob", "Alice"], day), "Alice and Bob, December")
        XCTAssertEqual(CompilationModel.title(of: ["Alice", "Bob", "Carol"], day), "Three streamers, December")
        XCTAssertEqual(CompilationModel.title(of: [], day), "Video of December")
    }

    // MARK: Drawing

    private func job(_ id: String, _ kind: String, _ state: String, path: String? = nil) throws -> ClipsJob {
        let fields: [String: Any] = ["id": id, "kind": kind, "label": "", "state": state, "message": NSNull(), "progress": 0.5, "target": [String: Any](), "result": path.map { ["path": $0] as Any } ?? NSNull()]
        return try JSONDecoder().decode(ClipsJob.self, from: JSONSerialization.data(withJSONObject: fields))
    }

    func testWorkOfAHandIsAskedAboutBeforeItIsLost() async throws {
        let (model, backend) = try await openVideo { $0.answers["compilation.build"] = ["status": "confirm", "lost": ["a text at 0:50"], "touched": [String](), "question": "One text would go."] }
        model.order(.draft)
        try await until("the question") { model.question != nil }
        XCTAssertEqual(model.question?.lost, ["a text at 0:50"])
        XCTAssertNil(backend.named("compilation.build")[0]["confirmed"])
        backend.answers["compilation.build"] = ["status": "started", "jobId": "job-1"]
        model.order(.draft, confirmed: true)
        try await until("the build") { backend.named("compilation.build").count == 2 && !model.isAsking }
        XCTAssertEqual(backend.named("compilation.build")[1]["confirmed"] as? Bool, true)
        XCTAssertEqual((backend.named("compilation.build")[1]["seen"] as? [String: Any])?["lost"] as? [String], ["a text at 0:50"])
        XCTAssertNil(model.question)
    }

    func testAFinishedFileIsShownAndAFailedOneChangesNothing() async throws {
        let (model, backend) = try await openVideo { $0.answers["compilation.export"] = ["status": "started", "jobId": "job-2"] }
        model.order(.finished)
        try await until("the job") { !backend.named("compilation.export").isEmpty && !model.isAsking }
        model.hear(try job("job-2", "compilation.export", "running"))
        XCTAssertTrue(model.isWorking)
        model.hear(try job("other", "compilation.export", "running"))
        XCTAssertEqual(model.jobs.count, 1, "the work of another video is not this one's")
        model.hear(try job("job-2", "compilation.export", "done", path: "/tmp/video.mp4"))
        XCTAssertEqual(model.finished, "/tmp/video.mp4")
        XCTAssertEqual(told, ["The video is finished."])
        XCTAssertFalse(model.isWorking)
        model.move("e-win", to: 0)
        XCTAssertNil(model.finished, "that file shows the order of before, so it is not offered for a post")

        // Made again: the message about the old file goes at once and not when the new one is there.
        var takenBack: [String] = []
        model.untell = { takenBack.append($0) }
        await model.settled()
        model.order(.finished)
        XCTAssertEqual(takenBack, ["/tmp/video.mp4"])
        XCTAssertFalse(model.isFinished, "the file is there some seconds before its job ends")
    }

    func testTheKeysWalkMoveAndLeave() async throws {
        let (model, backend) = try await openVideo()
        let ids = backend.order
        func press(_ code: UInt16, _ held: NSEvent.ModifierFlags = [], _ letter: String? = nil) -> Bool { CompilationKey.of(keyCode: code, characters: letter, modifiers: held)?.run(on: model) ?? false }
        XCTAssertTrue(press(124))
        XCTAssertEqual(model.chosen, ids[0])
        XCTAssertTrue(press(124))
        XCTAssertTrue(press(124, .option))
        XCTAssertEqual(model.open?.entries.map(\.id).prefix(3), [ids[0], ids[2], ids[1]])
        XCTAssertEqual(model.chosen, ids[1], "the clip that moved stays chosen")
        XCTAssertTrue(press(123, .option))
        await model.settled()
        XCTAssertEqual(backend.order, ids)
        XCTAssertTrue(press(51))
        XCTAssertEqual(model.chosen, ids[2], "the next one")
        XCTAssertEqual(model.open?.entries.count, 5)
        XCTAssertTrue(press(53))
        XCTAssertNil(model.chosen)
        XCTAssertTrue(press(53))
        XCTAssertNil(model.openId)
        XCTAssertFalse(press(53), "in the list Esc belongs to the window")
        XCTAssertNil(CompilationKey.of(keyCode: 124, characters: nil, modifiers: .shift), "with ⇧ the arrows are the player's")
    }

    func testAPreviewOfBrowseHasTheSoundOfTheWindow() throws {
        XCTAssertTrue(BrowseModel(backend: try VideosFake(file: Self.file)).isMuted(), "without a window nothing is heard")
        // Not silent and never played: only the switch of the window counts here.
        let backend = try VideosFake(file: Self.file), player = ClipsPlayer(defaults: defaults)
        let shell = ShellModel(work: ClipsWindowModel(backend: backend, player: player, defaults: defaults))
        for model in [shell.browse, shell.viewers] {
            player.muted = true
            XCTAssertTrue(model.isMuted(), "\"Clips play with sound\" is off")
            player.muted = false
            XCTAssertFalse(model.isMuted())
        }
    }

    func testAVideoWithNewPartsIsDrawnBeforeItOpensInTheEditor() async throws {
        let (model, backend) = try await openVideo {
            $0.video["state"] = "stale"
            $0.answers["compilation.build"] = ["status": "started", "jobId": "job-3"]
        }
        var editor: [String] = []
        model.editMovie = { editor.append($0) }
        model.cards = { [ClipCard(draftless: "compilation-best-of-the-week")] }
        model.movieOf = { _ in "/invented/video/draft.mp4" }
        model.editWhole()
        try await until("the draft") { backend.named("compilation.build").count == 1 && !model.isAsking }
        XCTAssertEqual(editor, [], "the movie of before has other clips")
        model.hear(try job("job-3", "compilation.build", "running"))
        model.hear(try job("job-3", "compilation.build", "done"))
        try await until("the editor") { editor == ["/invented/video/draft.mp4"] }
    }

    func testADrawingThatEndsAfterAnotherVideoWasOpenedDoesNotOpenItsEditor() async throws {
        let (model, backend) = try await openVideo {
            $0.video["state"] = "stale"
            $0.answers["compilation.build"] = ["status": "started", "jobId": "job-3"]
        }
        var editor: [String] = []
        model.editMovie = { editor.append($0) }
        model.cards = { [ClipCard(draftless: "compilation-best-of-the-week")] }
        model.movieOf = { _ in "/invented/video/draft.mp4" }
        model.editWhole()
        // Before the answer to the build is there.
        model.open("another-week")
        try await until("the draft") { backend.named("compilation.build").count == 1 && !model.isAsking }
        model.hear(try job("job-3", "compilation.build", "running"))
        model.hear(try job("job-3", "compilation.build", "done"))
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(editor, [])
    }

    func testTheWholeVideoIsChangedInTheRecordingEditorAndNeverInTheEditorOfAClip() async throws {
        let (model, _) = try await openVideo { $0.video["state"] = "ready" }
        var editor: [String] = [], clipEditor: [String] = []
        model.editMovie = { editor.append($0) }
        model.showClip = { clipEditor.append($0) }
        model.cards = { [ClipCard(draftless: "compilation-best-of-the-week")] }
        model.movieOf = { _ in "/invented/video/draft.mp4" }
        XCTAssertTrue(CompilationKey.edit.run(on: model), "E on the board with no clip chosen")
        XCTAssertEqual(editor, ["/invented/video/draft.mp4"], "the movie with the edit of the whole video")
        XCTAssertEqual(clipEditor, [], "the editor of a clip shows an upright picture with Keep and Drop")

        let shell = ShellModel(work: ClipsWindowModel(backend: try VideosFake(file: Self.file), player: ClipsPlayer(defaults: defaults, silent: true), defaults: defaults))
        shell.open(clip: "compilation-best-of-the-week")
        XCTAssertNil(shell.inner, "the movie of a video in a list of clips opens its video")
        XCTAssertEqual(shell.place, .compilations)
        XCTAssertEqual(shell.compilations.openId, "best-of-the-week")
    }

    func testAFinishedVideoIsNotCalledADraftAndAChangedClipShowsWhatWasDrawn() async throws {
        let (model, _) = try await openVideo()
        var video = try XCTUnwrap(model.open)
        XCTAssertNotEqual(VideoRoom.fact(of: video, hasMovie: true, isWide: true), "Finished")
        video.made = .init(kind: .finished, changed: 0)
        XCTAssertEqual(VideoRoom.fact(of: video, hasMovie: true, isWide: true), "Finished")
        let state = video.state
        video.state = .working
        XCTAssertNotEqual(VideoRoom.fact(of: video, hasMovie: true, isWide: true), "Finished", "its job still reads the loudness")
        video.made = nil
        video.state = .ready
        XCTAssertEqual(VideoRoom.fact(of: video, hasMovie: true, isOld: true, isWide: false), "Made new now", "the draft is the one of the board")
        video.state = .stale
        XCTAssertEqual(VideoRoom.fact(of: video, hasMovie: true, isWide: false), "Older draft")
        video.state = state

        model.cards = { [] }
        var entry = try XCTUnwrap(video.entries.first)
        model.movieOf = { _ in nil }
        var card = ClipCard(draftless: entry.clipId)
        card.movie = "/invented/clips/as-streamed.mp4"
        model.cards = { [card] }
        entry.part = .init(draft: .toMake, full: .toMake)
        XCTAssertEqual(model.face(of: entry).wide, "/invented/clips/as-streamed.mp4", "not drawn yet: the movie of the clip")
        entry.part = .init(draft: .toMake, full: .have)
        XCTAssertEqual(model.face(of: entry).wide, entry.clip.poster, "drawn: what the video shows, also after a change in the clip")
        XCTAssertNil(model.face(of: entry).cover)
    }

    // MARK: The window

    private func openWindow(_ size: NSSize) async throws -> (ShellModel, QuietWindow) {
        let backend = try VideosFake(file: Self.file), shell = ShellModel(work: ClipsWindowModel(backend: backend, player: ClipsPlayer(defaults: defaults, silent: true), defaults: defaults))
        shell.start()
        shell.go(.compilations)
        shell.compilations.open("best-of-the-week")
        try await until("the board") { shell.compilations.open?.entries.count == 6 }
        let window = QuietWindow(AnyView(ShellView(shell: shell)), size: size)
        window.window.setContentSize(size)
        await window.settle(0.4)
        return (shell, window)
    }

    private func send(_ type: NSEvent.EventType, _ x: CGFloat, _ y: CGFloat, _ window: NSWindow) throws {
        let height = window.contentView?.bounds.height ?? 0
        // The board scrolls when the pointer is near its edge, and the real pointer of this Mac can be anywhere.
        scroller(in: window.contentView)?.pretends = NSPoint(x: x, y: height - y)
        window.sendEvent(try XCTUnwrap(NSEvent.mouseEvent(with: type, location: NSPoint(x: x, y: height - y), modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)))
    }

    private func scroller(in view: NSView?) -> TrainScroller.Pull? {
        (view as? TrainScroller.Pull) ?? view?.subviews.lazy.compactMap { self.scroller(in: $0) }.first
    }

    /// The middle of a wagon in the window of 1500 by 940. The numbers are the ones of the page, not of a picture.
    private func middle(_ shell: ShellModel, _ index: Int) throws -> CGPoint {
        let seconds = try XCTUnwrap(shell.compilations.open).entries.map(\.playsSec), board = CGSize(width: 1500 - 208 - 503 - 48, height: 940 - 116 - 90)
        let wagon = TrainLayout(seconds, TrainMeasure.of(seconds, width: board.width, height: board.height)).wagons[index]
        return CGPoint(x: 208 + 24 + wagon.midX, y: 116 + wagon.midY)
    }

    /// Where the clip stands when it has another place.
    private func hole(_ shell: ShellModel, of index: Int, at place: Int) throws -> CGPoint {
        let seconds = try XCTUnwrap(shell.compilations.open).entries.map(\.playsSec), measure = TrainMeasure.of(seconds, width: 741, height: 734)
        let frame = TrainLayout.places(for: index, of: seconds, measure)[place]
        return CGPoint(x: 208 + 24 + frame.midX, y: 116 + frame.midY)
    }

    func testARealDragLiftsAWagonMakesRoomAndPutsItDown() async throws {
        let (shell, window) = try await openWindow(NSSize(width: 1500, height: 940)), model = shell.compilations
        defer { window.close() }
        let ids = model.open?.entries.map(\.id) ?? [], from = try middle(shell, 0), to = try hole(shell, of: 0, at: 3)
        try send(.leftMouseDown, from.x, from.y, window.window)
        try send(.leftMouseDragged, from.x + 2, from.y, window.window)
        await window.settle(0.03)
        XCTAssertNil(model.hand.carried, "a hand that shakes is still a click")
        for step in 1...12 {
            let share = CGFloat(step) / 12
            try send(.leftMouseDragged, from.x + (to.x - from.x) * share, from.y + (to.y - from.y) * share, window.window)
            await window.settle(0.012)
        }
        XCTAssertEqual(model.hand.carried?.id, ids[0])
        XCTAssertEqual(model.hand.to, 3)
        XCTAssertEqual(model.open?.entries.map(\.id), ids, "nothing is sent while the hand holds it")
        try send(.leftMouseUp, to.x, to.y, window.window)
        await window.settle(0.6)
        XCTAssertNil(model.hand.carried)
        XCTAssertEqual(model.open?.entries.map(\.id), [ids[1], ids[2], ids[3], ids[0], ids[4], ids[5]])

        // A click chooses, and Esc in the middle of a drag puts the card back.
        let second = try middle(shell, 1), before = model.open?.entries.map(\.id)
        try send(.leftMouseDown, second.x, second.y, window.window)
        try send(.leftMouseUp, second.x, second.y, window.window)
        await window.settle(0.1)
        XCTAssertEqual(model.chosen, before?[1])
        await window.settle(0.6)
        try send(.leftMouseDown, second.x, second.y, window.window)
        for step in 1...6 {
            try send(.leftMouseDragged, second.x - CGFloat(step) * 30, second.y + CGFloat(step) * 30, window.window)
            await window.settle(0.012)
        }
        XCTAssertNotNil(model.hand.carried)
        XCTAssertTrue(model.goBack())
        try send(.leftMouseDragged, second.x - 300, second.y + 300, window.window)
        await window.settle(0.5)
        XCTAssertNil(model.hand.carried, "the finger that still presses holds nothing")
        try send(.leftMouseUp, second.x - 300, second.y + 300, window.window)
        await window.settle(0.1)
        XCTAssertEqual(model.open?.entries.map(\.id), before)
        XCTAssertFalse(model.hand.isLetGo)
    }

    /// What a video of sixty clips costs the main thread: `CLIPS_SIXTY=1` writes the numbers into the log.
    func testWhatSixtyClipsCost() async throws {
        guard let asked = ProcessInfo.processInfo.environment["CLIPS_SIXTY"] else { throw XCTSkip("a measurement, for CLIPS_SIXTY=60 (or 6, to compare)") }
        let count = Int(asked) ?? 60
        let backend = try VideosFake(file: Self.file, name: "best-of-the-week")
        let six = backend.entries
        backend.entries = (0..<count).map { index in six[index % six.count].merging(["id": "w\(index)"]) { _, new in new } }
        let shell = ShellModel(work: ClipsWindowModel(backend: backend, player: ClipsPlayer(defaults: defaults, silent: true), defaults: defaults)), model = shell.compilations
        shell.start()
        shell.go(.compilations)
        let began = CACurrentMediaTime()
        model.open("best-of-the-week")
        try await until("the board") { model.open?.entries.count == count }
        let window = QuietWindow(AnyView(ShellView(shell: shell)), size: NSSize(width: 1500, height: 940))
        defer { window.close() }
        window.window.setContentSize(NSSize(width: 1500, height: 940))
        func frame(_ act: () -> Void) -> Double {
            let start = CACurrentMediaTime()
            act()
            window.window.layoutIfNeeded()
            window.window.displayIfNeeded()
            return (CACurrentMediaTime() - start) * 1000
        }
        let first = frame {}
        print("sixty: open \(Int((CACurrentMediaTime() - began) * 1000)) ms, first frame \(Int(first)) ms")
        await window.settle(2)
        let view = try XCTUnwrap(window.window.contentView)
        func board(_ under: NSView) -> NSScrollView? {
            if let scroll = under as? NSScrollView, (scroll.documentView?.frame.height ?? 0) > scroll.frame.height + 50, scroll.frame.width > 400 { return scroll }
            return under.subviews.lazy.compactMap(board).first
        }
        let scroll = board(view), end = (scroll?.documentView?.frame.height ?? 0) - (scroll?.frame.height ?? 0)
        func report(_ what: String, _ costs: [Double]) {
            let sorted = costs.sorted()
            print("sixty: \(what) median \(String(format: "%.1f", sorted[sorted.count / 2])) ms, p95 \(String(format: "%.1f", sorted[sorted.count * 95 / 100])) ms, worst \(String(format: "%.1f", sorted[sorted.count - 1])) ms")
        }
        var costs: [Double] = []
        if let scroll {
            for step in 1...120 {
                costs.append(frame {
                    scroll.contentView.scroll(to: NSPoint(x: 0, y: end * CGFloat(step) / 120))
                    scroll.reflectScrolledClipView(scroll.contentView)
                })
                try await Task.sleep(for: .milliseconds(8))
            }
            report("scroll over \(Int(end)) pt", costs)
            costs = []
        }
        for turn in 0..<20 {
            costs.append(frame { model.choose("w\((turn * 3) % count)") })
            try await Task.sleep(for: .milliseconds(30))
        }
        report("choose a clip", costs)
    }

    /// What a drag costs, and what it looks like: `CLIPS_DRAG_FRAMES=<folder>` writes the numbers and pictures of the board.
    func testWhatADragCosts() async throws {
        guard let folder = ProcessInfo.processInfo.environment["CLIPS_DRAG_FRAMES"] else { throw XCTSkip("a measurement, for CLIPS_DRAG_FRAMES=<folder>") }
        let pages = ProcessInfo.processInfo.environment["CLIPS_DRAG_PAGES"], name = ProcessInfo.processInfo.environment["CLIPS_DRAG_VIDEO"] ?? "best-of-the-week"
        let backend = try VideosFake(file: pages.map { URL(fileURLWithPath: $0) } ?? Self.file, name: name)
        let shell = ShellModel(work: ClipsWindowModel(backend: backend, player: ClipsPlayer(defaults: defaults, silent: true), defaults: defaults)), model = shell.compilations
        shell.start()
        shell.go(.compilations)
        model.open(name)
        try await until("the board") { model.open?.entries.isEmpty == false }
        let window = QuietWindow(AnyView(ShellView(shell: shell)), size: NSSize(width: 1500, height: 940))
        defer { window.close() }
        window.window.setContentSize(NSSize(width: 1500, height: 940))
        window.window.appearance = NSAppearance(named: .darkAqua)
        await window.settle(3)
        let view = try XCTUnwrap(window.window.contentView), seconds = model.open?.entries.map(\.playsSec) ?? []
        let from = try middle(shell, 0), last = min(4, seconds.count - 1), to = try hole(shell, of: 0, at: last)
        var costs: [Double] = [], frames = 0
        func picture() {
            guard let bitmap = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return }
            view.cacheDisplay(in: view.bounds, to: bitmap)
            try? bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.7])?.write(to: URL(fileURLWithPath: folder).appendingPathComponent(String(format: "f%03d.jpg", frames)))
            frames += 1
        }
        let takes = ProcessInfo.processInfo.environment["CLIPS_DRAG_PICTURES"] != nil
        try send(.leftMouseDown, from.x + 40, from.y + 10, window.window)
        for step in 1...90 {
            let share = CGFloat(step) / 90, ease = share * share * (3 - 2 * share), began = CACurrentMediaTime()
            try send(.leftMouseDragged, from.x + 40 + (to.x - from.x) * ease, from.y + 10 + (to.y - from.y) * ease - sin(share * .pi) * 30, window.window)
            window.window.layoutIfNeeded()
            window.window.displayIfNeeded()
            costs.append((CACurrentMediaTime() - began) * 1000)
            if takes, step.isMultiple(of: 3) { picture() }
            try await Task.sleep(for: .milliseconds(takes ? 1 : 8))
        }
        try send(.leftMouseUp, to.x + 40, to.y + 10, window.window)
        let released = CACurrentMediaTime()
        var landed = 0.0
        for _ in 0..<60 {
            if takes, frames < 38 { picture() }
            await window.settle(0.008)
            if landed == 0, model.hand.carried == nil { landed = (CACurrentMediaTime() - released) * 1000 }
        }
        costs.sort()
        let words = String(format: "%d clips, 90 steps: median %.2f ms, 95 %% %.2f ms, most %.2f ms; put down at %d, landed after %.0f ms", seconds.count, costs[45], costs[85], costs[89], model.hand.to, landed)
        try words.write(to: URL(fileURLWithPath: folder).appendingPathComponent("costs.txt"), atomically: true, encoding: .utf8)
    }

    func testAGripPullsTheEndOfAClip() async throws {
        let (shell, window) = try await openWindow(NSSize(width: 1500, height: 940)), model = shell.compilations
        defer { window.close() }
        let entry = try XCTUnwrap(model.open?.entries[1]), seconds = model.open?.entries.map(\.playsSec) ?? []
        let measure = TrainMeasure.of(seconds, width: 741, height: 734), wagon = TrainLayout(seconds, measure).wagons[1]
        let x = 208 + 24 + wagon.maxX - 6, y = 116 + wagon.midY
        try send(.leftMouseDown, x, y, window.window)
        for step in 1...10 {
            try send(.leftMouseDragged, x - CGFloat(step) * 5, y, window.window)
            await window.settle(0.012)
        }
        XCTAssertNil(model.hand.carried, "a grip lifts nothing")
        try send(.leftMouseUp, x - 50, y, window.window)
        await window.settle(0.3)
        XCTAssertEqual(try XCTUnwrap(model.open?.entries[1].played.toSec), entry.played.toSec - Double(50 / measure.perSecond), accuracy: 0.35)
        XCTAssertEqual(model.chosen, entry.id, "its page stands at the right")
    }

    /// A notice of the service arrives while a clip of the board is open in its editor.
    func testTheVideoNeverTakesThePlayerOfAnotherPage() async throws {
        let (model, _) = try await openVideo()
        var isInFront = false
        model.isInFront = { isInFront }
        model.movieOf = { _ in "/dev/null/movie.mp4" }
        model.cards = { [ClipCard(draftless: "twitch-1000001-boss")] }
        XCTAssertEqual(model.videoSecond, 0, "without a movie there is no second")
        model.choose("e-boss")
        XCTAssertNotNil(model.shot)
        XCTAssertTrue(RoomPicture.isOther(CGSize(width: 360, height: 640), than: 16 / 9))
        XCTAssertFalse(RoomPicture.isOther(CGSize(width: 960, height: 540), than: 16 / 9))
        XCTAssertFalse(RoomPicture.isOther(.zero, than: 1), "nothing is loaded yet")
        await model.read()
        XCTAssertNil(model.onStage)
        isInFront = true
        model.followStage()
        XCTAssertNotNil(model.onStage)
    }

    func testTheMovieOfAVideoIsDrawnAgainAfterAChangeAndComesInByItself() async throws {
        let (model, _) = try await openVideo { $0.video["state"] = "ready" }
        var card = ClipCard(draftless: "compilation-best-of-the-week"), drawn = 0
        card.movie = "/dev/null/whole.mp4"
        card.previewIsNow = false
        model.cards = { [card] }
        model.drawWhole = { _ in drawn += 1 }
        model.choose(nil)
        model.followStage()
        XCTAssertGreaterThan(drawn, 0)
        XCTAssertTrue(model.stageIsOld)
        let asked = drawn
        card.previewIsNow = true
        model.followStage()
        XCTAssertFalse(model.stageIsOld, "the newer movie has the same path, and the player loaded it")
        XCTAssertEqual(drawn, asked)
    }

    func testTheBoardKeepsItsLayoutAtEachSize() async throws {
        let (shell, window) = try await openWindow(NSSize(width: 1100, height: 720)), model = shell.compilations
        defer { window.close() }
        let ids = model.open?.entries.map(\.id) ?? []
        for round in 0..<40 {
            window.window.setContentSize([NSSize(width: 1100, height: 720), NSSize(width: 1240, height: 800), NSSize(width: 2200, height: 1300)][round % 3])
            switch round % 5 {
            case 0: model.choose(ids[round % 6])
            case 1: model.choose(nil)
            case 2: model.move(ids[round % 6], to: round % 5)
            case 3: shell.isListHidden.toggle()
            default: model.trim(ids[round % 6], from: Double(round % 7), to: 30)
            }
            window.window.layoutIfNeeded()
            if round % 3 == 0 { await window.settle(0.02) }
        }
        XCTAssertEqual(Set(model.open?.entries.map(\.id) ?? []), Set(ids))
        model.leave()
        await window.settle(0.1)
        XCTAssertEqual(model.face, .list)
        model.startNew()
        await window.settle(0.1)
        XCTAssertEqual(model.face, .new)
    }
}
