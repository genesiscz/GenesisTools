import AppKit
import XCTest
@testable import GenesisToolsClips

/// The layout chooser on invented data: a clip whose camera stands in a corner for four seconds and fills the picture else.
@MainActor
final class ClipsLayoutTests: ClipsWindowCase {
    private func openLayouts(at second: Double = 13) async throws -> ClipsWindowModel {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        model.openLayouts(at: second)
        try await until("the layouts") { !model.layout.layouts.isEmpty }
        return model
    }

    private func layout(_ id: String, _ model: ClipsWindowModel) throws -> ClipsLayout {
        try XCTUnwrap(model.layout.layouts.first { $0.id == id })
    }

    func testALayoutIsOneChangeOfItsScene() async throws {
        let model = try await openLayouts()
        XCTAssertEqual(model.scene?.id, "s116")
        model.choose(layout: try layout("round-camera", model))
        XCTAssertEqual(model.scene?.layout, "round-camera", "the tile answers in the same frame")
        await model.changing?.value
        XCTAssertEqual(model.scenes.map(\.layout), ["camera-full", "round-camera", "camera-full"])
        XCTAssertEqual(model.undoTitle, "Undo Layout: Round camera")
        model.undo()
        try await until("the old layout") { model.scene?.layout == "split" }
    }

    /// The control "Place of the face" said "Or drag it on the picture", and nothing could be dragged there.
    func testTheSmallFaceGoesWithTheHandAndKeepsItsPlaceWhenItGrows() async throws {
        let backend = try fixture()
        let model = try await openWindow(backend, clip: "the-bridge")
        model.openLayouts(at: 13)
        try await until("the layouts") { !model.layout.layouts.isEmpty && model.player.second > 12 }
        XCTAssertFalse(model.hasCard, "two halves are no card")
        model.choose(layout: try layout("round-camera", model))
        await model.changing?.value
        XCTAssertTrue(model.hasCard)
        let size = CGSize(width: 360, height: 640), card = try XCTUnwrap(model.layoutShown?.card)

        let (moved, _) = card.moved(CGSize(width: 0, height: 64), in: size, isFree: true)
        model.settle(card.name(of: moved), values: moved)
        let there = try XCTUnwrap(model.layoutShown?.card)
        XCTAssertEqual(there.box.middle.y - card.box.middle.y, 0.1, accuracy: 1e-9, "a tenth of the picture is a tenth of the picture")
        XCTAssertEqual(there.box.middle.x, card.box.middle.x, accuracy: 1e-9)
        await model.changing?.value
        XCTAssertEqual(model.undoTitle, "Undo Move the Face")
        XCTAssertEqual((((backend.asked["layout.set"]?["values"] as? [String: Any])?["place"]) as? [String: Any])?["y"] as? Double ?? 0, there.box.middle.y, accuracy: 1e-9)

        let larger = there.pulled(.bottomRight, CGSize(width: 18, height: 18), in: size)
        XCTAssertEqual(try XCTUnwrap(larger["width"]?.number), there.box.width + 0.1, accuracy: 0.011, "both sides of the card grow")
        XCTAssertEqual(larger["place"]?.place, there.box.middle, "a card that grows stays where it is")
        XCTAssertEqual(there.name(of: larger), "Face Larger")

        let (far, _) = there.moved(CGSize(width: 900, height: 900), in: size, isFree: true)
        let edge = try XCTUnwrap(far["place"]?.place)
        XCTAssertEqual(edge.x, 1 - there.box.width / 2, accuracy: 1e-9, "no part of it leaves the picture")
    }

    /// A scene with a layout of its own has its own height. The line wrote the height of the whole clip once, and jumped back.
    func testTheLineOnThePictureWritesTheHeightOfItsScene() async throws {
        let backend = try fixture()
        let model = try await openWindow(backend, clip: "the-bridge")
        model.openLayouts(at: 13)
        try await until("the layouts") { !model.layout.layouts.isEmpty && model.player.second > 12 }
        let layout = try XCTUnwrap(model.layoutInHand), parts = try XCTUnwrap(model.partsInHand(of: layout))
        let camera = try XCTUnwrap(model.layoutShown?.parts.first { $0.id == "camera" && !$0.soft })
        XCTAssertEqual(parts.seam, camera.canvas.height, accuracy: 1e-9, "the line stands where the scene has it")
        model.settle(parts.seam(at: 0.5, webcam: nil, source: 16.0 / 9), of: layout, name: "Face Larger")
        XCTAssertEqual(try XCTUnwrap(model.partsInHand(of: layout)).seam, 0.5, accuracy: 1e-9, "and stays where the hand left it")
        await model.changing?.value
        XCTAssertEqual(backend.asked["layout.set"]?["span"] as? String, "s116")
        XCTAssertEqual((backend.asked["layout.set"]?["values"] as? [String: Any])?["height"] as? Double ?? 0, 0.5, accuracy: 1e-9)
        XCTAssertFalse(backend.calls.contains("proposal.tune"), "the clip has no new height")
        XCTAssertEqual(model.undoTitle, "Undo Face Larger")
    }

    /// "Face below" chosen for a scene: the value of the clip still says that the face stands above, and the frame said "Game"
    /// over the face.
    func testTheHandsFollowAFaceBelowThatOnlyItsSceneHas() async throws {
        let model = try await openLayouts()
        // This clip has no movie on the disk. The playhead once went back to 0 when the player found that out.
        try await until("the answer of the player") { if case .unavailable = model.player.status { true } else { false } }
        XCTAssertEqual(model.player.second, 13)
        model.choose(layout: try layout("camera-below", model))
        await model.changing?.value
        let layout = try XCTUnwrap(model.layoutInHand), parts = try XCTUnwrap(model.partsInHand(of: layout))
        let game = try XCTUnwrap(model.layoutShown?.parts.first { $0.id == "game" && !$0.soft })
        XCTAssertTrue(model.isSwapped(layout), "the game stands above")
        XCTAssertEqual(model.title(of: .init(id: "steady", title: "Face on top")), "Face below", "the page of the clip names it so, too")
        XCTAssertEqual(parts.seam, game.canvas.height, accuracy: 1e-9)
        XCTAssertEqual(parts.above, game.source)
    }

    func testADragInTheGameGoesToTheFrameThatAPersonDrewThere() async throws {
        let backend = try fixture()
        let model = try await openWindow(backend, clip: "the-bridge")
        model.openLayouts(at: 13)
        try await until("the layouts") { !model.layout.layouts.isEmpty && model.player.second > 12 }
        model.layout.hold("game", ClipsBox(x: 0.2, y: 0.1, width: 0.4, height: 0.8))
        model.settle(box: "game")
        await model.changing?.value
        XCTAssertEqual(model.scene?.byHand.contains("game"), true)
        let layout = try XCTUnwrap(model.layoutInHand), parts = try XCTUnwrap(model.partsInHand(of: layout))
        model.settle(parts.dragged(.below, 0.1, 0), of: layout, name: "Game Left")
        await model.changing?.value
        XCTAssertNotNil((backend.asked["layout.set"]?["boxes"] as? [String: Any])?["game"])
        XCTAssertFalse(backend.calls.contains("proposal.tune"))
    }

    /// A fresh clip has a layout that is only proposed. Its tile looked chosen, and a press on it did nothing.
    func testAProposedLayoutIsAnIdeaUntilAPersonTakesIt() async throws {
        let backend = try fixture()
        var clip = try XCTUnwrap(backend.entry("clips", "the-bridge") as? [String: Any])
        let rows = try XCTUnwrap(clip["proposals"] as? [[String: Any]])
        clip["proposals"] = rows.map { ClipsWindowModel.layoutEffects.contains($0["effect"] as? String ?? "") ? $0.merging(["state": "proposed"]) { _, new in new } : $0 }
        backend.put(whole: clip, clip: "the-bridge")
        let model = try await openWindow(backend, clip: "the-bridge")
        model.openLayouts(at: 13)
        try await until("the layouts") { !model.layout.layouts.isEmpty }
        let detail = try XCTUnwrap(model.clip.value), own = try XCTUnwrap(model.scene?.layout)
        XCTAssertTrue(detail.isLayoutIdea)
        model.choose(layout: try layout(own, model))
        await model.changing?.value
        XCTAssertEqual(backend.asked["layout.set"]?["layout"] as? String, own, "the press puts the proposed layout in")
        let ready = try await openWindow(try fixture(), clip: "the-bridge")
        XCTAssertEqual(ready.clip.value?.isLayoutIdea, false)
    }

    func testAPersonSaysYesToThePlaceOfTheCamera() async throws {
        let model = try await openLayouts()
        let unsure = try XCTUnwrap(model.scenes.first(where: \.isUnsure))
        XCTAssertEqual(unsure.box("camera")?.words, "middle, 100 % wide, 100 % high")
        XCTAssertEqual(model.scene?.box("camera")?.words.contains("right"), true)
        model.confirm(unsure)
        await model.changing?.value
        XCTAssertFalse(model.scenes.contains(where: \.isUnsure), "nobody is asked again")
        XCTAssertEqual(model.scenes.first { $0.id == unsure.id }?.box("camera"), unsure.box("camera"))
        XCTAssertEqual(model.undoTitle, "Undo The Camera Stands Here")
    }

    func testUseForAllRemembersEveryStretchAndGoesBackToTheClip() async throws {
        let backend = try fixture()
        let model = try await openWindow(backend, clip: "the-bridge")
        model.openLayouts(at: 13)
        try await until("the layouts") { !model.layout.layouts.isEmpty }
        model.useLayoutForAll(true)
        try await until("the answer") { model.notice != nil }
        XCTAssertEqual(backend.calls.count { $0 == "layout.set" }, model.scenes.count)
        XCTAssertTrue(try XCTUnwrap(model.notice?.text).hasPrefix("New clips of Alice Live start like this"))
    }

    func testALayoutForTheWholeClip() async throws {
        let model = try await openLayouts()
        model.layout.takesAll = true
        model.choose(layout: try layout("whole", model))
        await model.changing?.value
        XCTAssertEqual(Set(model.scenes.map(\.layout)), ["whole"])
    }

    func testTheResultFollowsAFrameBeforeTheServiceAnswers() async throws {
        let model = try await openLayouts()
        let before = try XCTUnwrap(model.layoutShown?.parts.first { $0.id == "camera" })
        let from = try XCTUnwrap(model.box("camera"))
        model.layout.hold("camera", from.pulled(HandleGrip(across: -1, down: 1), 0.06, -0.08))
        let held = try XCTUnwrap(model.layoutShown?.parts.first { $0.id == "camera" })
        XCTAssertLessThan(held.source.width, before.source.width)
        XCTAssertEqual(held.canvas, before.canvas)
        XCTAssertEqual(held.source.width / held.source.height, before.source.width / before.source.height, accuracy: 0.01, "nothing is stretched")
        XCTAssertNil(model.changing)
        model.settle(box: "camera")
        await model.changing?.value
        XCTAssertEqual(model.undoTitle, "Undo Camera Closer")
        XCTAssertEqual(model.scene?.byHand, ["camera"])
        XCTAssertTrue(model.layout.hand.isEmpty)
    }

    func testAMissingFrameIsDrawnAndTheLayoutComesWithIt() async throws {
        let model = try await openLayouts()
        model.choose(layout: try layout("detail", model))
        XCTAssertEqual(model.layout.hand.layout, "detail")
        XCTAssertNotNil(model.box("detail"))
        XCTAssertEqual(model.scene?.layout, "split", "nothing is changed yet")
        model.layout.hold("detail", ClipsBox(x: 0.8, y: 0.7, width: 0.2, height: 0.3))
        model.settle(box: "detail")
        await model.changing?.value
        XCTAssertEqual(model.scene?.layout, "detail")
        XCTAssertEqual(model.scene?.box("detail"), ClipsBox(x: 0.8, y: 0.7, width: 0.2, height: 0.3))
    }

    func testTheLineBetweenTheRowsMovesBothOfThem() async throws {
        let model = try await openLayouts()
        let split = try layout("split", model).following(boxes: [:], values: ["height": .number(0.5)], in: model.scene?.boxes ?? [:], source: 16.0 / 9)
        let rows = split.parts.sorted { $0.canvas.y < $1.canvas.y }.map(\.canvas)
        XCTAssertEqual(rows.map(\.y), [0, 0.5])
        XCTAssertEqual(rows.map(\.height), [0.5, 0.5])
        for part in split.parts {
            XCTAssertEqual(part.source.width * 16 / (part.source.height * 9), part.canvas.width * 9 / (part.canvas.height * 16), accuracy: 0.01, part.id)
        }
        let below = try layout("camera-below", model).following(boxes: [:], values: ["height": .number(0.3)], in: [:], source: 16.0 / 9)
        XCTAssertEqual(below.parts.first { $0.id == "camera" }?.canvas.y ?? 0, 0.7, accuracy: 0.001)
    }

    func testAFrameHoldsOnToTheBorderThatWasFound() async throws {
        let model = try await openLayouts()
        let found = try XCTUnwrap(model.scene?.found("camera")), snap = BoxSnap(part: "camera", scene: model.scene, others: [])
        let picture = CGSize(width: 600, height: 600)
        let off = ClipsBox(x: found.x + 0.006, y: 0, width: found.width - 0.006, height: found.height)
        XCTAssertEqual(snap.snapped(off, HandleGrip(across: -1, down: 0), in: picture).0.x, found.x, accuracy: 0.0001)
        let far = ClipsBox(x: found.x + 0.03, y: 0, width: found.width - 0.03, height: found.height)
        XCTAssertEqual(snap.snapped(far, HandleGrip(across: -1, down: 0), in: picture).0, far)
        let (middle, guides) = snap.snapped(ClipsBox(x: 0.395, y: 0.4, width: 0.2, height: 0.3), nil, in: picture)
        XCTAssertEqual(middle.x, 0.4, accuracy: 0.0001)
        XCTAssertEqual(guides.x, 300)
    }

    func testTheChangeOfTheSceneIsMovedAddedAndTakenAway() async throws {
        let model = try await openLayouts()
        model.move(border: "s116", to: 12.4)
        await model.changing?.value
        XCTAssertEqual(model.scenes.map(\.fromSec), [0, 12.4, 15.8])
        model.setBorder(at: 25, there: true)
        await model.changing?.value
        XCTAssertEqual(model.scenes.count, 4)
        model.setBorder(at: 25, there: false)
        await model.changing?.value
        XCTAssertEqual(model.scenes.count, 3)
        XCTAssertEqual(model.content?.scenes.count, 3)
    }

    /// The stream stands beside the clip with every tool, and only its own page reads all layouts.
    func testTheStreamFollowsThePlayheadAndEscGoesBackToTheClip() async throws {
        let model = try await openLayouts(at: 1)
        XCTAssertEqual(Set(model.layout.moments.map(\.scene)), Set(model.scenes.map(\.id)), "every scene has a moment")
        let scene = try XCTUnwrap(model.scene)
        model.choose(ItemRef(kind: ClipsKind.scene, id: try XCTUnwrap(model.scenes.last).id))
        model.followStream(model.player.second)
        XCTAssertNotEqual(model.scene?.id, scene.id)
        XCTAssertFalse(model.removeSelected(), "a scene is no thing that goes out")
        XCTAssertNil(model.changing)
        while model.tool != .clip { XCTAssertTrue(ClipsKey.clear.run(on: model)) }
        XCTAssertTrue(model.layout.isOpen, "the stream stays")
        var other = model.scenes
        other[0].layout = "whole"
        model.layout.forget(unless: other)
        XCTAssertTrue(model.layout.layouts.isEmpty, "frames of an older clip never stand on the stream")
    }

    func testAClipOfAnOlderServiceHasNoChooser() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        var detail = try XCTUnwrap(model.clip.value)
        detail.spans = nil
        model.clip = .loaded(detail)
        XCTAssertFalse(model.canChooseLayouts)
        model.openLayouts()
        XCTAssertNotEqual(model.tool, .layout)
    }
}
