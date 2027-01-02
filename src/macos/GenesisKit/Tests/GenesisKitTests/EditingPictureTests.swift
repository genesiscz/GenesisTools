import AppKit
import GenesisKitEditing
import SwiftUI
import XCTest

/// The editing blocks on one picture, to look at. Off unless `EDITING_PICTURE=<png>` names the file.
@MainActor
final class EditingPictureTests: XCTestCase {
    private final class Clock: TimelineClock { var outUs: Int64 = 6_400_000 }

    private var rows: [InspectorRow] {
        var typed = InspectorRow.Number(1.4, in: 0.1...3, step: 0.1, words: { String(format: "%.1f s", $0) }, move: { _ in })
        typed.isTyped = true
        let share = InspectorRow.Number(0.5, in: 0...1, step: 1.0 / 20, words: { "\(Int(($0 * 100).rounded()))%" }, move: { _ in })
        return [
            InspectorRow("a", "How long", .number(typed)),
            InspectorRow("b", "Motion blur", .number(share), help: "Smears the picture"),
            InspectorRow("c", "Shows the name", .toggle(true, { _ in })),
            InspectorRow("d", "Moves", .choice(.init("soft", [.init("soft", "Soft"), .init("snap", "Snap"), .init("slow", "Slow")], pick: { _ in }))),
            InspectorRow("e", "Words", .text("What a moment", move: { _ in }, settle: { _ in })),
            InspectorRow("f", "Colour", .color("#FFD60A", usual: [.init("#FFFFFF", "White"), .init("#FFD60A", "Yellow"), .init("#64D2FF", "Blue")],
                                               move: { _ in }, settle: { _ in })),
            InspectorRow("g", "Off", .number(share), isOff: true),
            InspectorRow("h", "Remove", .button(symbol: "trash", role: .destructive, {})),
            InspectorRow("i", "A sentence that says why something is off.", .note),
        ]
    }

    private var lanes: some View {
        let scale = TimelineScale(pointsPerSecond: 50)
        let kinds: [EditorSkin.BlockKind] = [.zoom, .text, .hide, .spotlight, .shape, .speed, .cameraHide]
        return ZStack(alignment: .topLeading) {
            TimelineRuler(durationUs: 14_000_000, scale: scale, parts: 5).frame(width: 760, height: 26)
            ForEach(Array(kinds.enumerated()), id: \.offset) { index, kind in
                LaneBlock(.init(width: 90, height: index < 4 ? 30 : 18, kind: kind, label: kind.id, isSelected: index == 0, rampIn: 12, rampOut: 12),
                          can: [.move, .stretch], actions: .init(tap: {}))
                    .offset(x: scale.x(Int64(index) * 2_000_000), y: 36)
            }
            WaveformBars([.init(x: 28, width: 300), .init(x: 340, width: 388)], color: .green, mutedColor: .green.opacity(0.25)) { index, from, _ in
                .init(abs(sin(from * 40)), muted: index == 1 && from > 0.5)
            }
            .frame(width: 760, height: 40).offset(y: 76)
            HandleBox(rect: CGRect(x: 60, y: 140, width: 160, height: 90), look: HandleLook(radius: 8), sizeTip: "", move: { _, _ in },
                      resize: { _, _, _ in }, drop: {}) { $0 }
            HandleDot(.move(isSelected: true)).at(CGPoint(x: 280, y: 160))
            HandleDot(.middle).at(CGPoint(x: 320, y: 160))
            HandleDot(.end).at(CGPoint(x: 360, y: 160))
            HandleDot(.hint).at(CGPoint(x: 400, y: 160))
            HandleDot(.square).at(CGPoint(x: 440, y: 160))
            HStack(spacing: 16) {
                TransportClock(clock: Clock(), durationUs: 14_000_000, identifier: "clock")
                TransportButtons(isPlaying: false, identifier: "play", toStart: {}, toggle: {}, toEnd: {})
                TransportZoom(level: .constant(80), in: 0...400, isFitted: false, identifier: "fit", zoom: { _ in }, fit: {})
            }
            .offset(x: 260, y: 200)
            HStack(spacing: 16) {
                TransportClock(clock: Clock(), durationUs: 32_700_000_000, identifier: "hours", label: { us in
                    let second = Int(us / 1_000_000)
                    return String(format: "%d:%02d:%02d", second / 3600, second / 60 % 60, second % 60)
                })
                TransportButtons(isPlaying: true, tips: .init(back: "Previous (P)", on: "Next (N)"), identifier: "spikes", toStart: {}, toggle: {}, toEnd: {})
                TransportZoom(level: .constant(0.4), in: 0...1, isFitted: true,
                              words: .init(out: "Zoom out", into: "Zoom in", level: "Zoom", fit: "Whole recording", steps: (0.5, 2)),
                              identifier: "whole", zoom: { _ in }, fit: {})
            }
            .offset(x: 260, y: 300)
            TransportScrubber(clock: Clock(), durationUs: 14_000_000, seek: { _ in }).frame(width: 320).offset(x: 400, y: 260)
            VStack(alignment: .leading) {
                CaptionLineRow(.init(time: "00:03", words: "a line somebody corrected", heard: "a line", name: "Line"), actions: Self.quiet)
                CaptionLineRow(.init(time: nil, words: "a hidden line that was cut", heard: "x", isHidden: true, name: "Line"), actions: Self.quiet)
                WordChips(["this", "word", "goes", "away", "now"], hint: "", picked: .constant(1...3))
            }
            .frame(width: 320).offset(x: 60, y: 250)
            TimelinePlayhead(clock: Clock(), scale: scale, durationUs: 14_000_000, top: 26, bottom: 116, trailing: 28, identifier: "head", seek: { _ in })
        }
        .frame(width: 760, height: 380, alignment: .topLeading)
    }

    private static let quiet = CaptionLineActions(go: {}, write: { _ in }, restore: {}, hide: { _ in })

    func testTheBlocksOnOnePicture() async throws {
        let path = ProcessInfo.processInfo.environment["EDITING_PICTURE"] ?? ""
        try XCTSkipIf(path.isEmpty, "set EDITING_PICTURE to draw")
        let view = HStack(alignment: .top, spacing: 24) {
            lanes
            VStack(alignment: .leading, spacing: 10) { InspectorRows(rows) }.frame(width: 264)
            VStack(alignment: .leading, spacing: 8) { InspectorRows(rows, labels: .beside(104)) }.frame(width: 300)
        }
        .padding(20).background(EditorSkin.classic.colors.panel).preferredColorScheme(.dark)
        let size = CGSize(width: 1_440, height: 620)
        let window = NSWindow(contentRect: CGRect(origin: .zero, size: size), styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.appearance = NSAppearance(named: .darkAqua)
        let host = NSHostingView(rootView: view)
        window.contentView = host
        window.orderBack(nil)
        defer { window.close() }
        try await Task.sleep(for: .milliseconds(500))
        let picture = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: picture)
        try XCTUnwrap(picture.representation(using: .png, properties: [:])).write(to: URL(fileURLWithPath: path))
    }
}
