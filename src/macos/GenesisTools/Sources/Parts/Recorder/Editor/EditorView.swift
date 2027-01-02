import AVFoundation
import AppKit
import SwiftUI

import AVFoundation
import AppKit
import SwiftUI

struct EditorView: View {
    @Bindable var model: EditorModel
    /// A `--snapshot` run draws a still frame instead of the player layer, which an off-screen window never paints.
    var stillPreview: CGImage?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AppStorage(EditorModel.lanesShownKey) private var lanesShown = 4
    @AppStorage(EditorModel.soundLanesShownKey) private var soundsShown = true

    /// Why the Style tab offers no cursor settings, or nil when the editor draws the cursor. A track that names cursor
    /// pictures without them beside it (a copy that left cursor-shapes/ behind) is not a system-cursor movie.
    static func cursorNote(for track: CursorTrack) -> String? {
        if track.drawsCursor { return nil }
        if track.shapeChanges.isEmpty {
            return "This recording has the system cursor in its picture. Record without --system-cursor to draw a smoothed cursor of any size."
        }
        return "This recording's cursor pictures are missing: copy its cursor-shapes folder beside its cursor track to draw the cursor."
    }

    var body: some View {
        let _ = RenderProbe.hit("recorder.editorView")
        GeometryReader { geometry in
            if RecorderSkin.isCutout {
                CutoutEditor(model: model) { EditorPicture(model: model, still: stillPreview) }
            } else {
                let layout = TimelineLayout(model: model, lanesShown: lanesShown, soundsShown: soundsShown)
                classic(min(layout.totalHeight, max(150, geometry.size.height * 0.52)), size: geometry.size)
            }
        }
        .environment(\.editorSkin, RecorderSkin.current)
        .preferredColorScheme(RecorderSkin.isCutout ? nil : .dark)
        .onReceive(NSApplication.shared.publisher(for: \.mainMenu)) { EditorModel.addLayerCommand(to: $0) }
    }

    private func classic(_ timelineHeight: CGFloat, size: CGSize) -> some View {
        VStack(spacing: 0) {
            HStack(spacing: 0) {
                IconRail(model: model)
                Divider().overlay(RecorderPalette.hairline)
                ScrollViewReader { scroll in
                    InspectorView(model: model)
                        .onChange(of: model.selection) { _, selection in
                            if case .layer = selection { scroll.scrollTo("layerInspector", anchor: .top) }
                        }
                }
                .frame(width: InspectorView.width)
                .background(RecorderPalette.panel)
                Divider().overlay(RecorderPalette.hairline)
                VStack(spacing: 0) {
                    EditorPicture(model: model, still: stillPreview)
                    Divider().overlay(RecorderPalette.hairline)
                    TransportBar(model: model)
                }
            }
            Divider().overlay(RecorderPalette.hairline)
            TimelineView(model: model, viewportWidth: size.width)
                .frame(height: timelineHeight)
        }
        // A lane that comes or goes eases the preview to its new size instead of jumping under the pointer.
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: timelineHeight)
        .frame(width: size.width, height: size.height)
        .background(RecorderPalette.window)
    }

}

/// The picture with the handles of the open tool, and what the editor has to say about the last change.
struct EditorPicture: View {
    @Bindable var model: EditorModel
    var still: CGImage?
    /// What a click beside every element does (nil: it plays or pauses).
    var clickNothing: (() -> Void)?

    init(model: EditorModel, still: CGImage? = nil, clickNothing: (() -> Void)? = nil) {
        self.model = model
        self.still = still
        self.clickNothing = clickNothing
    }

    var body: some View {
        let _ = RenderProbe.hit("recorder.editorPicture")
        PreviewView(model: model, still: still, clickNothing: clickNothing)
            .equatable()
            .attentionPulse(trigger: model.previewFlash, style: Self.pulse(cornerRadius: RecorderSkin.isCutout ? 20 : 4))
            .overlay(alignment: .topTrailing) { ChangeBanners(model: model) }
            // A person who was in the Finder can have moved a picture away, or back.
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in model.lookForLayerFiles() }
            // On the preview's bottom edge: over the transport bar it covered the play buttons.
            .overlay(alignment: .bottom) {
                if let notice = model.notice {
                    NoticePill(text: notice, isError: model.noticeIsError,
                               fixes: model.noticeIsError
                                   ? [.details(FailureReport.unexpected(notice, outcome: notice, action: "Edit the recording", area: "recorder", app: .launch))] : [],
                               dismiss: { model.notice = nil })
                        // The pill is clear glass for a panel: over a bright picture its white words could not be read.
                        .background(Color(white: 0.1).opacity(0.92), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                        .environment(\.colorScheme, .dark)
                        .padding(.bottom, 12)
                        .id(notice)
                }
            }
    }

    /// The flash an outside edit plays on what it changed: the border flash, as long as the banner stays.
    static func pulse(cornerRadius: CGFloat) -> AttentionPulseStyle {
        var style = AttentionPulseStyle.borderFlash(color: RecorderPalette.zoom, cornerRadius: cornerRadius)
        style.duration = EditorModel.agentEditSeconds
        return style
    }
}

/// The tab icons of the classic look. In a window too short for all of them the rail scrolls (it never makes the row above the timeline
/// taller than its room), keeps the selected tab in view, and fades at an edge that hides tabs.
struct IconRail: View {
    @Bindable var model: EditorModel
    @State private var cutEdges: Edge.Set = []

    var body: some View {
        let _ = RenderProbe.hit("recorder.iconRail")
        ScrollViewReader { proxy in
            ScrollView(.vertical) {
                tabs
                    .padding(.vertical, 12)
                    .frame(maxWidth: .infinity)
            }
            .scrollIndicators(.never)
            .scrollBounceBehavior(.basedOnSize)
            .modifier(RailCutEdges(edges: $cutEdges))
            .mask(RailFade(edges: cutEdges))
            .onChange(of: model.tab) { _, tab in proxy.scrollTo(tab) }
        }
        .frame(width: 54)
        .background(RecorderPalette.panel)
    }

    private var tabs: some View {
        VStack(spacing: 10) {
            ForEach(ClassicTab.allCases) { tab in
                Button {
                    model.tab = tab
                } label: {
                    Image(systemName: tab.symbol)
                        .font(.system(size: 14, weight: .medium))
                        .frame(width: 34, height: 34)
                        .foregroundStyle(model.tab == tab ? Color.white : RecorderPalette.dim)
                        .background(RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill(model.tab == tab ? RecorderPalette.zoom : Color.clear))
                }
                .buttonStyle(.genHoverPlain())
                .instantTooltip(tab.shortcutIndex.map { "\(tab.title) (⌘\($0))" } ?? tab.title)
                .accessibilityLabel(tab.title)
                .accessibilityAddTraits(model.tab == tab ? .isSelected : [])
                .accessibilityIdentifier("recorder.tab.\(tab.rawValue)")
                .id(tab)
            }
        }
    }
}

/// The rail's edges that hide tabs. macOS 15 reports the scroll geometry; on macOS 14 the rail shows no fade.
struct RailCutEdges: ViewModifier {
    @Binding var edges: Edge.Set

    func body(content: Content) -> some View {
        let _ = RenderProbe.hit("recorder.railCutEdges")
        if #available(macOS 15, *) {
            content.onScrollGeometryChange(for: Edge.Set.self) { geometry in
                var cut: Edge.Set = []
                if geometry.contentOffset.y > 1 { cut.insert(.top) }
                if geometry.contentSize.height - geometry.contentOffset.y - geometry.containerSize.height > 1 {
                    cut.insert(.bottom)
                }
                return cut
            } action: { _, cut in
                edges = cut
            }
        } else {
            content
        }
    }
}

/// A fade at each edge that hides tabs, so the tabs past it read as more to scroll to.
struct RailFade: View {
    let edges: Edge.Set
    private let depth: CGFloat = 24

    var body: some View {
        let _ = RenderProbe.hit("recorder.railFade")
        VStack(spacing: 0) {
            LinearGradient(colors: [.black.opacity(edges.contains(.top) ? 0 : 1), .black], startPoint: .top, endPoint: .bottom)
                .frame(height: depth)
            Rectangle().fill(.black)
            LinearGradient(colors: [.black, .black.opacity(edges.contains(.bottom) ? 0 : 1)], startPoint: .top, endPoint: .bottom)
                .frame(height: depth)
        }
    }
}

/// The controls of the open tab of the classic look.
private struct InspectorView: View {
    @Bindable var model: EditorModel
    static let width: CGFloat = 300
    static let padding: CGFloat = 18

    var body: some View {
        let _ = RenderProbe.hit("recorder.inspectorView")
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                switch model.tab {
                case .zoom: ZoomInspector(model: model)
                case .clip: ClipInspector(model: model)
                case .style:
                    if model.inspectedLayer != nil {
                        LayerInspector(model: model).id("layerInspector")
                        Divider()
                    }
                    StyleInspector(model: model)
                case .cursor: CursorInspector(model: model)
                case .captions: CaptionsInspector(model: model)
                case .audio: AudioInspector(model: model)
                case .export: ExportInspector(model: model)
                case .hide: HideInspector(model: model)
                case .text: TextInspector(model: model)
                case .find: ScreenFindInspector(model: model)
                }
            }
            // A fixed width, so a wide row wraps or truncates instead of moving the column's left edge.
            .frame(width: Self.width - 2 * Self.padding, alignment: .leading)
            .padding(Self.padding)
        }
    }
}
