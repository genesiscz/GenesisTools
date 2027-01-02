import GenesisKitEditing
import SwiftUI
import XCTest
@testable import GenesisToolsRecorder

/// The Transitions tool: which joins there are, what its numbers do to a look, and the ops that a change sends.
@MainActor
final class RecorderTransitionsPageTests: XCTestCase {
    private typealias Shape = EditProject.TransitionShape

    private let whip = EditProject.TransitionShape(ms: 420, ease: "snap", out: .init(blur: [0, 0.07, 0], shiftX: [0, -1]), in: .init(blur: [0, 0.07, 0], shiftX: [1, 0]))
    private let slide = EditProject.TransitionShape(ms: 550, out: .init(opacity: [1, 0.5], shiftX: [0, -0.28]), in: .init(shiftX: [1, 0]))

    /// Four pieces: a cut, a split, and a part of a joined movie that starts where the one before it ends.
    private func project(_ transitions: EditProject.Transitions? = nil) -> EditProject {
        var project = EditProject.whole(video: "/none.mp4", durationUs: 20_000_000, width: 1920, height: 1080, cursor: nil, recording: nil)
        project.clips = [.init(id: "a", fromUs: 0, toUs: 4_000_000), .init(id: "b", fromUs: 5_000_000, toUs: 9_000_000), .init(id: "c", fromUs: 9_000_000, toUs: 12_000_000),
                         .init(id: "d", fromUs: 12_000_000, toUs: 20_000_000)]
        project.transitions = transitions ?? .init(default: .init(kind: .crossfade, look: "crossfade", ms: 300), joins: ["d": .init(kind: .crossfade, look: "whip", ms: 420)],
                                                   looks: ["crossfade": Shape.legacy["crossfade"]!, "whip": whip])
        return project
    }

    private func model(_ project: EditProject) -> (EditorModel, FakeServiceLink) {
        let link = FakeServiceLink(project: project)
        return (EditorModel.on(link, store: ProjectStore(url: FileManager.default.temporaryDirectory.appendingPathComponent("transitions-\(UUID().uuidString).json"))), link)
    }

    // MARK: The joins

    func testAJoinIsWhereTheMovieJumpsOrWhereSomebodyAskedForATransition() {
        let joins = EditJoin.all(project())
        XCTAssertEqual(joins.map(\.id), ["b", "c", "d"])
        XCTAssertEqual(joins.map(\.isSplit), [false, true, false])
        XCTAssertEqual(joins.map(\.isOwn), [false, false, true])
        XCTAssertEqual(joins.map(\.transition.lookID), ["crossfade", EditProject.Transition.cut, "whip"], "a split plays nothing, so its page shows a cut")
        XCTAssertEqual(joins.map(\.atUs), [4_000_000, 8_000_000, 11_000_000])
        XCTAssertEqual(TransitionLook.joins(in: project()).map(\.atUs), joins.filter { !$0.isSplit }.map(\.atUs), "the renderer has the same joins")
        XCTAssertEqual(joins[2].roomMs, 3000, "half of each neighbour: the shorter one decides")
    }

    func testTheToolComesWithTheSecondPiece() {
        var one = project()
        one.clips = [one.clips[0]]
        for (edit, isShown) in [(project(), true), (one, false)] {
            let model = model(edit).0, table = ToolTable([RecorderTools.all(model)])
            XCTAssertEqual(table.problems, [])
            XCTAssertEqual(table.shown(model.toolContext).contains { $0.id == .transitions }, isShown)
        }
        XCTAssertNil(RecorderTools.key(.transitions))
        XCTAssertEqual(RecorderTools.key(.frame), "⌘2", "the number of a tool stays when Transitions comes")
    }

    func testAChosenJoinOpensTheToolAndGoesThere() {
        let (model, link) = model(project())
        model.choose(ItemRef(kind: "join", id: "d"))
        XCTAssertEqual(model.tool, .transitions)
        XCTAssertEqual(model.clock.outUs, 11_000_000)
        model.selectAdjacentItem(forward: false)
        XCTAssertEqual(model.selection, .join("b"), "the split between them is no join that a person sees")
        model.deleteSelection()
        XCTAssertEqual(model.selection, .join("b"), "the join stays, its transition goes")
        XCTAssertEqual(link.sentOps.count, 1)
        XCTAssertEqual(link.sentOps[0]["look"] as? String, "cut")
        XCTAssertEqual(link.sentOps[0]["clip"] as? String, "b")
    }

    // MARK: The numbers

    func testEachNumberIsWhereTheClipGoesToOrComesFrom() {
        var shape = whip
        XCTAssertEqual(shape.way, .left)
        XCTAssertEqual(shape[.moves, .leaves], -1)
        XCTAssertEqual(shape[.moves, .comes], 1)
        XCTAssertEqual(shape[.blur, .leaves], 0.07, "a blur is most in the middle")
        XCTAssertEqual(shape[.size, .comes], 1)
        shape[.blur, .comes] = 0.02
        XCTAssertEqual(shape.in.blur, [0, 0.02, 0])
        shape[.blur, .comes] = 0
        XCTAssertNil(shape.in.blur, "a number at rest is not written")
        shape[.size, .leaves] = 1.4
        XCTAssertEqual(shape.out.scale, [1, 1.4])
        shape[.fade, .comes] = 0
        XCTAssertEqual(shape.in.opacity, [0, 1])
        shape[.turn, .leaves] = 900
        XCTAssertEqual(shape.out.turn, [0, 180], "held inside what the engine takes")
    }

    func testAWayKeepsHowFarEachClipGoes() {
        var shape = slide
        shape.turn(to: .up)
        XCTAssertEqual(shape.way, .up)
        XCTAssertNil(shape.out.shiftX)
        XCTAssertEqual(shape.out.shiftY ?? [], [0, -0.28])
        XCTAssertEqual(shape.in.shiftY ?? [], [1, 0])
        shape.turn(to: .right)
        XCTAssertEqual(shape.out.shiftX ?? [], [0, 0.28])
        XCTAssertEqual(shape.in.shiftX ?? [], [-1, 0])
        shape.turn(to: .left)
        XCTAssertEqual(shape, slide, "there and back changes nothing")
        shape.turn(to: .none)
        XCTAssertEqual(shape.in.opacity, [0, 1], "a push that stops becomes a fade, or nobody would see it")
        var fade = Shape.legacy["crossfade"]!
        fade.turn(to: .down)
        XCTAssertEqual(fade.in.shiftY, [-1, 0])
        XCTAssertEqual(fade.out.shiftY, [0, 1])
        var wipe = Shape.legacy["blur"]!
        XCTAssertEqual(wipe.way, .right)
        wipe.turn(to: .up)
        XCTAssertEqual(wipe.in.wipe?.edge, "bottom", "a wipe turns its edge and does not start to move")
        XCTAssertEqual(wipe.way, .up)
    }

    func testAColourAndAnEdgeAreSeenAtOnce() {
        var shape = Shape.legacy["crossfade"]!
        shape.color = "#FFFFFF"
        XCTAssertEqual(shape.out.opacity, [1, 0], "without it the colour would be behind the clip")
        XCTAssertEqual(shape.through?.holdMs, 80)
        shape.color = nil
        XCTAssertEqual(shape, Shape.legacy["crossfade"])
        shape.softness = 0.3
        XCTAssertEqual(shape.in.wipe, .init(edge: "left", soft: 0.3))
        XCTAssertNil(shape.in.opacity)
        shape.softness = nil
        XCTAssertEqual(shape, Shape.legacy["crossfade"])
    }

    // MARK: What is sent

    func testANumberOfOneJoinLeavesTheOthersAlone() throws {
        let (model, link) = model(project())
        model.changeTransition(.one("b")) { _, shape in shape[.size, .leaves] = 1.5 }
        XCTAssertEqual(model.project.transitions?.default.lookID, "crossfade")
        XCTAssertEqual(model.project.transitions?.looks?["crossfade"], Shape.legacy["crossfade"])
        XCTAssertEqual(model.project.transitions?.joins?["b"]?.lookID, "crossfade-2")
        model.finishGesture()
        let op = try XCTUnwrap(link.sentOps.first)
        XCTAssertEqual(link.sentOps.count, 1)
        XCTAssertEqual(op["clip"] as? String, "b")
        let look = try XCTUnwrap(op["look"] as? [String: Any], "the numbers travel, not a name that the service does not know")
        XCTAssertEqual((look["out"] as? [String: Any])?["scale"] as? [Double], [1, 1.5])
        XCTAssertEqual((look["from"] as? [String: Any])?["style"] as? String, "crossfade")
    }

    func testALengthSendsNoNumbersOfTheLook() {
        let (model, link) = model(project())
        model.changeTransition(.one("d")) { transition, _ in transition.ms = 900 }
        model.finishGesture()
        XCTAssertEqual(link.sentOps.count, 1)
        XCTAssertEqual(link.sentOps[0]["look"] as? String, "whip")
        XCTAssertEqual(link.sentOps[0]["ms"] as? Int, 900)
    }

    func testANumberForAllChangesEveryLook() {
        let (model, link) = model(project())
        model.changeTransition(.all) { transition, _ in transition.ms = 1000 }
        XCTAssertEqual(model.seenJoins.map(\.transition.ms), [1000, 1000], "the split between them plays nothing")
        XCTAssertEqual(model.seenJoins.map(\.transition.lookID), ["crossfade", "whip"])
        model.finishGesture()
        XCTAssertEqual(link.sentTags, ["transition", "transition"])
    }

    func testOneTransitionForAllJoinsLeavesNothingOfItsOwnBehind() {
        var settings = project().transitions!
        settings.joins?["b"] = .init(kind: .zoom, look: "zoom", ms: 200)
        let joins = EditJoin.all(project(settings)), ops = EditorModel.transitionOps(.id("slide"), ms: 550, for: .all, joins: joins)
        XCTAssertEqual(ops, [.init(look: .id("slide"), ms: 550), .init(kind: .default, clip: "b"), .init(look: .id("slide"), ms: 550, clip: "d")],
                       "a part of a joined movie keeps an own one, or it would play nothing")
        XCTAssertEqual(EditorModel.transitionOps(.id("zoom"), ms: nil, for: .one("c"), joins: joins), [.init(look: .id("zoom"), clip: "c")])
    }

    func testAMixHasEveryLookAndNoTwoNeighboursAlike() {
        for seed in 0..<40 as Range<UInt64> {
            let mix = EditorModel.mixed(7, over: 59, seed: seed)
            XCTAssertEqual(mix.count, 59)
            XCTAssertEqual(Set(mix), Set(0..<7))
            XCTAssertFalse(zip(mix, mix.dropFirst()).contains { $0 == $1 }, "seed \(seed)")
        }
        XCTAssertEqual(EditorModel.mixed(7, over: 20, seed: 3), EditorModel.mixed(7, over: 20, seed: 3))
        XCTAssertEqual(EditorModel.mixed(1, over: 3, seed: 1), [0, 0, 0])
        XCTAssertEqual(EditorModel.mixed(0, over: 3, seed: 1), [])
    }

    func testALookOfTheLibraryComesBackWithItsOwnNumbers() throws {
        let row = try JSONDecoder().decode(TransitionLibrary.Row.self, from: Data(#"{"id":"whip","title":"Whip","about":"A fast pan","owner":"built-in","revision":1,"basedOn":null,"updatedAt":null,"kind":"transition","transition":{"ms":420,"ease":"snap","out":{"shiftX":[0,-1],"blur":[0,0.07,0]},"in":{"shiftX":[1,0],"blur":[0,0.07,0]}}}"#.utf8))
        XCTAssertTrue(row.has(whip))
        XCTAssertEqual(row.choice(in: project()), .id("whip"))
        var changed = project()
        changed.transitions?.looks?["whip"]?[.blur, .leaves] = 0.2
        XCTAssertEqual(row.choice(in: changed), .own(row.copy), "the name alone would bring the changed numbers of this edit")
    }

    func testHisOwnTransitionsStandFirstAndTheRowHoldsTheChosenOne() throws {
        let decode = { (id: String, owner: String) in
            try JSONDecoder().decode(TransitionLibrary.Row.self, from: Data(#"{"id":"\#(id)","title":"\#(id)","owner":"\#(owner)","revision":1,"transition":{"ms":300,"ease":"smooth","out":{},"in":{}}}"#.utf8))
        }
        let rows = try [("a", "built-in"), ("b", "built-in"), ("c", "built-in"), ("d", "built-in"), ("e", "built-in"), ("my-own", "own")].map(decode)
        let ordered = rows.filter(\.isOwn) + rows.filter { !$0.isOwn }
        XCTAssertEqual(TransitionTiles.shown(ordered, chosen: nil, all: false).map(\.id), ["my-own", "a", "b", "c"])
        XCTAssertEqual(TransitionTiles.shown(ordered, chosen: "e", all: false).map(\.id), ["my-own", "a", "b", "e"])
    }

    // MARK: The timeline

    func testASignIsSmallerWhereThePiecesAreShort() {
        let joins = EditJoin.all(project()), sizes = { (pointsPerSecond: Double, chosen: String?) in JoinChips.sizes(joins, selection: chosen.map { .join($0) } ?? .none, scale: TimelineScale(pointsPerSecond: pointsPerSecond)) }
        XCTAssertEqual(sizes(40, nil), ["b": .sign, "c": .dot, "d": .sign])
        XCTAssertEqual(sizes(6, nil), ["b": .dot, "c": .dot, "d": .dot])
        XCTAssertEqual(sizes(2, "c"), ["c": .sign], "no room, and only the chosen one is seen")
    }

    // Regression test: the sign lay over the grip of a chosen piece, so a hand that wanted to trim opened the transitions.
    func testAtTheEdgesOfTheChosenPieceASignLeavesTheGripFree() {
        let joins = EditJoin.all(project())
        XCTAssertEqual(JoinChips.sizes(joins, selection: .clip("b"), scale: TimelineScale(pointsPerSecond: 40)), ["b": .dot, "c": .dot, "d": .sign], "the join before a piece has the id of the piece")
        XCTAssertEqual(JoinChips.sizes(joins, selection: .clip("c"), scale: TimelineScale(pointsPerSecond: 40)), ["b": .sign, "c": .dot, "d": .dot])
        XCTAssertEqual(joins.filter { $0.isEdge(of: "c") }.map(\.id), ["c", "d"])
        XCTAssertEqual(joins.filter { $0.isEdge(of: nil) }, [])
    }

    func testTheFilmOfATileRestsBetweenTwoRounds() {
        let frames = stride(from: 0.0, to: 1.42, by: 0.02).map { TransitionPicture.frame(at: Date(timeIntervalSinceReferenceDate: 1.42 * 100 + $0), of: 14, ms: 420) }
        XCTAssertEqual(frames.first, 0)
        XCTAssertEqual(frames.last, 13)
        XCTAssertEqual(frames, frames.sorted())
        XCTAssertEqual(Set(frames).count, 14, "every step is shown at its real speed")
    }

    // MARK: A way that was changed by hand

    func testASoftEdgeOnAMovingClipTurnsWithIt() {
        var shape = whip
        shape.softness = 0.2
        XCTAssertEqual(shape.in.wipe?.edge, "right")
        shape.turn(to: .down)
        XCTAssertEqual(shape.way, .down)
        XCTAssertEqual(shape.in.wipe?.edge, "top", "the edge runs the way the clips go")
    }

    func testTwoClipsThatGoAgainstEachOtherStillSayTheirWayAndTheirNumbers() {
        var shape = whip
        shape.turn(to: .up)
        shape[.moves, .leaves] = 1
        XCTAssertEqual(shape.way, .up, "the clip that comes still goes up")
        XCTAssertEqual(shape[.moves, .leaves], 1)
        XCTAssertEqual(shape[.moves, .comes], 1)
        shape[.moves, .leaves] = 0.5
        XCTAssertEqual(shape.out.shiftY, [0, 0.5], "the next number goes to the same axis")
        XCTAssertNil(shape.out.shiftX)
    }

    // MARK: The library and the pictures

    private func row(_ id: String, title: String = "Whip", ms: Int = 420) throws -> TransitionLibrary.Row {
        try JSONDecoder().decode(TransitionLibrary.Row.self, from: Data(#"{"id":"\#(id)","title":"\#(title)","owner":"own","revision":1,"transition":{"ms":\#(ms),"ease":"smooth","out":{},"in":{}}}"#.utf8))
    }

    private static func style(_ id: String) -> [String: Any] {
        ["id": id, "title": "Mine", "owner": "own", "revision": 1, "transition": ["ms": 300, "ease": "smooth", "out": [String: Any](), "in": [String: Any]()]]
    }

    private func styleService() -> FakeServiceLink {
        let link = FakeServiceLink(project: project())
        link.serviceMethods += ["styles.save"]
        link.movieAnswer = { name, _ in name == "styles.save" ? ["style": Self.style("mine")] : nil }
        return link
    }

    func testAListThatWasAskedForBeforeASaveDoesNotTakeTheSavedRowAway() async throws {
        var old: [@MainActor (Int32, String, String) -> Void] = []
        var service: FakeServiceLink?
        let commands = RecorderCommands()
        commands.link = { service }
        commands.runTools = { _, done in old.append(done) }
        let library = TransitionLibrary(commands: commands)
        library.load()
        XCTAssertEqual(old.count, 1)
        service = styleService()
        let saved = await library.save(whip, ms: 420, as: "Mine")
        XCTAssertEqual(saved?.id, "mine")
        old[0](0, #"{"styles":[]}"#, "")
        XCTAssertEqual(library.rows.map(\.id), ["mine"])
        XCTAssertEqual(old.count, 2, "the list is asked again")
    }

    func testASavedTransitionDoesNotCoverWhatTheJoinGotMeanwhile() async throws {
        let (model, link) = model(project())
        link.serviceMethods += ["styles.save"]
        link.movieAnswer = { name, _ in name == "styles.save" ? ["style": Self.style("mine")] : nil }
        link.rules = { project, op in
            var next = project
            guard let clip = op["clip"] as? String, let ms = op["ms"] as? Int else { return next }
            var joins = next.transitions?.joins ?? [:]
            joins[clip] = .init(kind: .crossfade, look: "crossfade", ms: ms)
            next.transitions?.joins = joins
            return next
        }
        let commands = RecorderCommands()
        commands.link = { link }
        let library = TransitionLibrary(commands: commands)
        let shown = try XCTUnwrap(model.joins.first { $0.id == "b" })
        let keys = TransitionStyleKeys(model: model, library: library, scope: .one("b"), transition: shown.transition, shape: model.shape(of: shown))
        link.holdAnswers = true
        let saving = Task { await keys.keep(as: "Mine", over: nil) }
        try await until("the save is asked for") { link.count("styles.save") == 1 }
        link.holdAnswers = false
        model.changeTransition(.one("b")) { transition, _ in transition.ms = 900 }
        model.finishGesture()
        link.deliver()
        await saving.value
        XCTAssertEqual(model.project.transitions?.joins?["b"]?.ms, 900)
        XCTAssertEqual(link.sentOps.count, 1, "only what the hand did")
    }

    private final class Asked: @unchecked Sendable { var times: [[Int64]] = [] }

    private func pictures(_ asked: Asked) -> TransitionPictures {
        TransitionPictures { _, times, _ in
            asked.times.append(times)
            let context = CGContext(data: nil, width: 8, height: 8, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
            return [context.makeImage()!, context.makeImage()!]
        }
    }

    func testARowWithOtherNumbersIsDrawnAgainAndOneWithAnotherNameIsNot() async throws {
        let edit = project(), pictures = pictures(Asked()), join = EditJoin.all(edit)[0]
        await pictures.show(join, project: edit, cursor: nil, rows: [try row("mine")])
        let first = try XCTUnwrap(pictures.stills["mine"])
        await pictures.show(join, project: edit, cursor: nil, rows: [try row("mine", title: "Other name")])
        XCTAssertTrue(pictures.stills["mine"] === first)
        await pictures.film("mine", try row("mine").transition)
        XCTAssertNotNil(pictures.films["mine"])
        await pictures.show(join, project: edit, cursor: nil, rows: [try row("mine", ms: 900)])
        XCTAssertFalse(pictures.stills["mine"] === first)
        let film = try XCTUnwrap(pictures.films["mine"])
        await pictures.film("mine", try row("mine", ms: 900).transition)
        XCTAssertFalse(pictures.films["mine"]?.first === film.first, "the film of the old numbers is not played")
    }

    func testThePictureOfAVeryShortPieceThatLeavesIsOneOfItsOwn() async throws {
        var edit = project()
        edit.clips = [.init(id: "a", fromUs: 0, toUs: 1_000_000), .init(id: "b", fromUs: 2_000_000, toUs: 2_020_000), .init(id: "c", fromUs: 3_000_000, toUs: 4_000_000)]
        let joins = EditJoin.all(edit)
        XCTAssertEqual(TransitionPictures.leavingMoment(joins[0]), 960_000)
        let asked = Asked()
        await pictures(asked).show(joins[1], project: edit, cursor: nil, rows: [])
        XCTAssertEqual(asked.times, [[1_000_000, 1_021_000]])
    }

}
