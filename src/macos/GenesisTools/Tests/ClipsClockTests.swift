import AppKit
import GenesisKit
import SwiftUI
import XCTest
@testable import GenesisToolsClips

/// The playhead moves thirty times a second. Only what shows the time, or moves with it, may be drawn for it.
@MainActor
final class ClipsClockTests: ClipsWindowCase {
    func testAStepOfTheClockDrawsNoneOfTheViewsThatShowNothingOfIt() async throws {
        let wasEnabled = RenderProbe.enabled
        RenderProbe.enabled = true
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        let page = HStack(alignment: .top, spacing: 0) {
            VStack(spacing: 0) {
                EditorKeys(model: model).frame(height: 52)
                TimelinePane(model: model).frame(height: 240)
                PictureEdit(model: model).frame(height: 300)
            }
            .frame(width: 900)
            WholeClipPage(model: model).frame(width: 380)
            StreamDesk(model: model).frame(width: 380)
        }
        .environment(\.clipsSkin, .cutouts)
        let window = NSWindow(contentRect: CGRect(x: -3000, y: -3000, width: 1660, height: 900), styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.contentView = NSHostingView(rootView: page)
        window.orderBack(nil)
        model.player.seek(12.2)
        try await Task.sleep(nanoseconds: 2_000_000_000)
        _ = RenderProbe.take()
        for step in 1...30 {
            model.player.seek(12.2 + Double(step) * 0.01)
            try await Task.sleep(nanoseconds: 12_000_000)
        }
        let drawn = RenderProbe.take()
        for name in ["clips.editorKeys", "kit.transportZoom", "kit.editorSlider", "clips.livePlot", "clips.timelinePlot", "clips.pictureEdit",
                     "clips.wholeClipPage", "clips.layoutsOfClip", "kit.toolTile", "clips.inThePicture"] {
            XCTAssertEqual(drawn[name, default: 0], 0, "\(name) in \(drawn)")
        }
        XCTAssertLessThanOrEqual(drawn["kit.transportClock", default: 0], 1, "the time shows whole seconds, and one may have begun: \(drawn)")
        model.player.seek(15.5)
        try await Task.sleep(nanoseconds: 300_000_000)
        XCTAssertGreaterThan(RenderProbe.take()["kit.transportClock", default: 0], 0, "and it does follow")
        try await Task.sleep(nanoseconds: 1_000_000_000)
        _ = RenderProbe.take()
        try await Task.sleep(nanoseconds: 1_000_000_000)
        XCTAssertEqual(RenderProbe.take(), [:], "a window at rest draws nothing")
        window.close()
        RenderProbe.enabled = wasEnabled
    }

    /// A choice from one line of the captions to the next draws those two rows, and no sign of the rail.
    func testAChoiceDrawsOnlyWhatItChanges() async throws {
        let wasEnabled = RenderProbe.enabled
        RenderProbe.enabled = true
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        if model.captionItems.count < 3 { model.turnCaptions(on: true) }
        try await until("the lines of the captions") { model.captionItems.count >= 3 }
        let lines = model.captionItems
        try XCTSkipIf(lines.count < 3, "no lines to choose between")
        model.choose(lines[0].ref)
        let page = HStack(alignment: .top, spacing: 0) {
            Rail(model: model)
            ScrollView { CaptionLines(model: model) }.frame(width: 360)
        }
        .environment(\.clipsSkin, .cutouts)
        let window = NSWindow(contentRect: CGRect(x: -3000, y: -3000, width: 440, height: 900), styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.contentView = NSHostingView(rootView: page)
        window.orderBack(nil)
        try await Task.sleep(nanoseconds: 1_500_000_000)
        _ = RenderProbe.take()
        model.choose(lines[1].ref)
        try await Task.sleep(nanoseconds: 700_000_000)
        let drawn = RenderProbe.take()
        XCTAssertGreaterThan(drawn["clips.captionRow", default: 0], 0, "\(drawn)")
        XCTAssertLessThanOrEqual(drawn["clips.captionRow", default: 0], 4, "\(drawn)")
        XCTAssertEqual(drawn["kit.toolSign", default: 0], 0, "\(drawn)")
        window.close()
        RenderProbe.enabled = wasEnabled
    }

    private struct Rail: View {
        let model: ClipsWindowModel

        var body: some View { ToolRail(model.toolTable, open: model.tool, context: model.context).frame(height: 900) }
    }
}
