import XCTest
@testable import GenesisToolsRecorder

/// A text added at the playhead starts its fade earlier but never inside a cut, and a text added from a dragged range
/// covers that range, as every other kind the range popover adds.
final class RecorderHuntAddtextRangeLeadTests: XCTestCase {
    private func cutProject() -> EditProject {
        var project = EditProject.whole(video: "/tmp/none.mp4", durationUs: 10_000_000, width: 1920, height: 1080, cursor: nil, recording: nil)
        project.clips = [EditProject.Clip(id: "a", fromUs: 0, toUs: 2_000_000), EditProject.Clip(id: "b", fromUs: 6_000_000, toUs: 10_000_000)]
        return project
    }

    func testAtThePlayheadAfterACutTheLeadStaysInTheClip() {
        let project = cutProject()
        XCTAssertEqual(EditorModel.textSpan(project: project, atOutput: 2_000_000, lengthUs: 3_000_000, lead: true).startUs, 6_000_000,
                       "the first frame of clip b, not a time in the cut")
        let fade = ZoomState.textFadeUs(lengthUs: 3_000_000)
        XCTAssertEqual(EditorModel.textSpan(project: project, atOutput: 3_000_000, lengthUs: 3_000_000, lead: true).startUs,
                       7_000_000 - fade, "inside a clip the lead stays")
    }

    func testANewItemPlaysAlsoAtTheEndAndRightBeforeACut() {
        var project = cutProject()
        let inside = TimelineMap.newSpan(atOutput: 500_000, lengthUs: 1_000_000, in: project)
        XCTAssertEqual([inside.startUs, inside.endUs], [500_000, 1_500_000])
        let cut = TimelineMap.newSpan(atOutput: 1_900_000, lengthUs: 2_000_000, in: project)
        XCTAssertEqual([cut.startUs, cut.endUs], [1_900_000, 7_900_000], "two seconds as the movie plays, on both sides of the cut")
        let end = TimelineMap.newSpan(atOutput: 6_000_000, lengthUs: 2_000_000, in: project)
        XCTAssertEqual([end.startUs, end.endUs], [8_000_000, 10_000_000], "it ends with the movie")
        project.clips[1].toUs = 8_000_000
        let text = EditorModel.textSpan(project: project, atOutput: 4_000_000, lengthUs: 1_000_000, lead: true)
        XCTAssertEqual([text.startUs, text.endUs], [7_000_000, 8_000_000], "the recording goes on after the last clip, and nobody sees it there")
        project.clips = [EditProject.Clip(id: "b", fromUs: 6_000_000, toUs: 8_000_000), EditProject.Clip(id: "a", fromUs: 0, toUs: 2_000_000)]
        let back = TimelineMap.newSpan(atOutput: 1_900_000, lengthUs: 1_000_000, in: project)
        XCTAssertEqual([back.startUs, back.endUs], [7_900_000, 8_900_000], "a later clip shows an earlier part, and a range cannot go back")
    }

    func testFromARangeTheTextStartsWhereTheRangeDoes() {
        let project = cutProject()
        XCTAssertEqual(EditorModel.textSpan(project: project, atOutput: 3_000_000, lengthUs: 1_000_000, lead: false).startUs, 7_000_000)
    }

    // Regression test: a new arrow began to draw itself on at the playhead, so the paused picture showed only its tip.
    func testAMarkAddedAtThePlayheadIsDrawnInFullThere() throws {
        var project = cutProject()
        let span = EditorModel.shapeSpan(project: project, atOutput: 3_000_000, lengthUs: 3_000_000, lead: true)
        XCTAssertEqual([span.startUs, span.endUs], [6_700_000, 9_700_000])
        project.shapes = [EditProject.Shape(id: "s", startUs: span.startUs, endUs: span.endUs, kind: .arrow, x1: 0.2, y1: 0.2, x2: 0.5, y2: 0.5)]
        XCTAssertEqual(try XCTUnwrap(ZoomState.shapes(atSourceUs: 7_000_000, project: project).first).drawn, 1, accuracy: 0.001)
        XCTAssertEqual(EditorModel.shapeSpan(project: project, atOutput: 3_000_000, lengthUs: 3_000_000, lead: false).startUs, 7_000_000)
        XCTAssertNil(EditorModel.look(into: span, from: 3_000_000, comesInUs: 300_000, in: project), "the playhead stays, the arrow is whole there")
    }

    // Regression test: a new note was seen half drawn, because its plate takes longer to open than a plain text to fade in.
    func testANoteWithAPlateIsWholeAfterItsPlateAndEachOfItsLines() {
        var look = TextLook()
        XCTAssertEqual(TextCardMotion.comesInUs(look, text: "Title"), 140_000)
        look.box = TextLook.Box(come: TextLook.PlateCome())
        XCTAssertEqual(TextCardMotion.comesInUs(look, text: "Name\nWho it is"), 420_000, "the plate is the last that stands")
        look.come = TextLook.Come(how: .rise, by: .line, ms: 300, gapMs: 90)
        XCTAssertEqual(TextCardMotion.comesInUs(look, text: "Name\nWho it is"), 570_000, "the lead, the letters, and one line more")
    }

    // Regression test: at the first picture of a clip there is no time before the playhead, so a new arrow showed only its tip
    // and a new text nothing at all.
    func testAtTheFirstPictureThePlayheadGoesToWhereAMarkIsWhole() throws {
        let project = cutProject()
        let first = EditorModel.shapeSpan(project: project, atOutput: 0, lengthUs: 3_000_000, lead: true)
        XCTAssertEqual(first.startUs, TimelineMap.sourceTime(atOutput: 0, in: project))
        XCTAssertEqual(EditorModel.look(into: first, from: 0, comesInUs: 300_000, in: project), 300_000)
        XCTAssertNil(EditorModel.look(into: first, from: 0, comesInUs: 0, in: project))
    }
}
