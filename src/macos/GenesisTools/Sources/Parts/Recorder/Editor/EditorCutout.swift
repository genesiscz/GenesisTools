import AppKit
import SwiftUI

/// The editor made of tools (GenesisKitEditing Tools/): all signs or the page of the open tool at the left, the picture under
/// its head, and the keys with the timeline under it.
struct CutoutEditor<Picture: View>: View {
    @Bindable var model: EditorModel
    @ViewBuilder let picture: Picture
    @AppStorage(EditorModel.lanesShownKey) private var lanesShown = 4
    @AppStorage(EditorModel.soundLanesShownKey) private var soundsShown = true
    /// What the frame of the window takes from the edit, kept here and written only when it differs. Read from the model
    /// in this body, each step of a drag drew the whole editor again (every tool sign too).
    @State private var frame: CutoutFrame?

    var body: some View {
        let _ = RenderProbe.hit("recorder.cutoutEditor")
        // The first body knows its state already: nothing is drawn at a wrong size.
        let now = frame ?? CutoutFrame(model, lanesShown: lanesShown, soundsShown: soundsShown)
        ToolShell(ToolTable([RecorderTools.all(model)]), open: model.tool, context: model.toolContext, shape: now.shape,
                  timelineHeight: { now.lanes.height(atMost: max(150, $0 * 0.4)) }) { place in
            CutoutHead(model: model, isWide: place.desk == nil)
        } stage: {
            picture
        } start: {
            EmptyView()
        } keys: {
            CutoutKeys(model: model)
        } timeline: { width in
            TimelineView(model: model, viewportWidth: width)
        }
        .ignoresSafeArea()
        .titlebarZone()
        // Whether Find has something to find decides about its sign.
        .task { await model.learnScreenText() }
        .background { CutoutFrame.Watch(model: model, lanesShown: lanesShown, soundsShown: soundsShown, frame: $frame) }
    }
}

/// The shape of the picture and the lanes that decide the height of the timeline.
struct CutoutFrame: Equatable {
    let shape: CGFloat
    /// Only what the height takes: the blocks on the effect lanes move with a drag and are left out.
    let lanes: TimelineLayout

    @MainActor
    init(_ model: EditorModel, lanesShown: Int, soundsShown: Bool) {
        let canvas = model.layerCanvasSize
        shape = canvas.width / max(1, canvas.height)
        var lanes = TimelineLayout(model: model, lanesShown: lanesShown, soundsShown: soundsShown)
        lanes.lanes = []
        self.lanes = lanes
    }

    /// Reads the edit and draws nothing.
    struct Watch: View {
        let model: EditorModel
        let lanesShown: Int
        let soundsShown: Bool
        @Binding var frame: CutoutFrame?

        var body: some View {
            let now = CutoutFrame(model, lanesShown: lanesShown, soundsShown: soundsShown)
            Color.clear.onChange(of: now, initial: true) { frame = now }.accessibilityHidden(true)
        }
    }
}

/// The title with what the edit is, and at the right the two steps and Export. Beside an upright picture it has two lines.
private struct CutoutHead: View {
    @Bindable var model: EditorModel
    let isWide: Bool
    @State private var asksToExport = false

    var body: some View {
        let _ = RenderProbe.hit("recorder.cutoutHead")
        HStack(alignment: isWide ? .center : .top, spacing: 9) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Text(verbatim: model.title).font(.system(size: isWide ? 21 : 18.5, weight: .heavy, design: .rounded)).tracking(-0.4).foregroundStyle(RecorderPalette.text)
                    .lineLimit(isWide ? 1 : 2).titlebarLabel().accessibilityAddTraits(.isHeader)
                if isWide {
                    Text(verbatim: CutoutKeys.words(model)).font(.system(size: 12.5, weight: .semibold, design: .rounded)).foregroundStyle(RecorderPalette.dim).lineLimit(1).layoutPriority(-1).titlebarLabel()
                }
            }
            Spacer(minLength: 8)
            Button { model.undo() } label: { Image(systemName: "arrow.uturn.backward") }.buttonStyle(EditorKeyStyle(height: 32)).disabled(!model.canUndo)
                .instantTooltip(model.undoName.map { "Undo \($0) (⌘Z)" } ?? "Undo (⌘Z)").accessibilityLabel("Undo")
            Button { model.redo() } label: { Image(systemName: "arrow.uturn.forward") }.buttonStyle(EditorKeyStyle(height: 32)).disabled(!model.canRedo)
                .instantTooltip(model.redoName.map { "Redo \($0) (⇧⌘Z)" } ?? "Redo (⇧⌘Z)").accessibilityLabel("Redo")
            if let progress = model.exportProgress {
                ProgressView(value: progress).frame(width: 90)
            } else {
                Button { asksToExport = true } label: { Text("Export") }
                    .buttonStyle(EditorKeyStyle(.main, height: 32))
                    .instantTooltip("Export (⌘E)")
                    .accessibilityIdentifier("recorder.titlebar.export")
                    .popover(isPresented: $asksToExport, arrowEdge: .bottom) { ExportSummary(model: model) { asksToExport = false } }
            }
        }
        .frame(maxHeight: .infinity, alignment: isWide ? .center : .top)
        .background { DocumentEditedMark(edited: model.edited).allowsHitTesting(false) }
    }
}

/// The keys between the picture and the timeline: what a hand does most at the left, the play keys in the middle, and the
/// scale of the timeline at the right.
private struct CutoutKeys: View {
    @Bindable var model: EditorModel
    @State private var dropSettings = false

    var body: some View {
        let _ = RenderProbe.hit("recorder.cutoutKeys")
        HStack(spacing: 10) {
            HStack(spacing: 8) {
                SplitKey(model: model)
                MenuButton(style: EditorKeyStyle(height: 32), items: {
                    [.action(EditorModel.addLayerTitle, run: { model.chooseLayerFile() }),
                     .action("Layer Drop Settings…", run: { dropSettings = true }), .divider]
                        + EditorModel.laneChoices.map { choice in .action(choice.title, run: { model.addLane(kinds: choice.kinds) }) }
                }) { Label("Lane", systemImage: "plus") }
                    .instantTooltip("Add an image, video, or effect lane")
                    .accessibilityIdentifier("recorder.timeline.addLane")
                    .fixedSize()
                    .popover(isPresented: $dropSettings) { LayerDropSettings() }
                if let part = model.exportPart { PartPill(model: model, part: part) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            HStack(spacing: 14) {
                TransportButtons(isPlaying: model.isPlaying, refusal: model.previewProblem == nil ? nil : "Nothing to play: the preview has no picture",
                                 identifier: "recorder.play", toStart: { model.seek(0) }, toggle: { model.togglePlay() }, toEnd: { model.seek(model.durationUs) })
                CutoutClock(model: model)
            }
            TransportZoom(level: $model.pointsPerSecond, in: 0...400, isFitted: model.pointsPerSecond == 0, identifier: "recorder.timeline.fit",
                          zoom: { model.zoomTimeline(by: $0) }, fit: { model.pointsPerSecond = 0 })
                .frame(maxWidth: .infinity, alignment: .trailing)
        }
        .padding(.horizontal, 16)
    }

    /// "0:16, 7 effects, 2 cuts take 1.1 s away"
    static func words(_ model: EditorModel) -> String {
        let effects = model.effectLanes.reduce(0) { $0 + $1.items.count }, cuts = model.cuts
        return [formatClock(model.durationUs), effects > 0 ? Plural.count(effects, "effect") : nil,
                cuts.count > 0 ? "\(Plural.count(cuts.count, "cut")) \(cuts.count == 1 ? "takes" : "take") \(EditorModel.seconds(cuts.awayUs)) away" : nil].compactMap { $0 }.joined(separator: ", ")
    }
}

/// The clock reads the length of the movie, and the length reads the whole edit: the keys beside it do not.
private struct CutoutClock: View {
    let model: EditorModel

    var body: some View {
        TransportClock(clock: model.clock, durationUs: model.durationUs, identifier: "recorder.clock") { formatClock($0) }.fixedSize()
    }
}

/// The small key over the timeline.
private struct SplitKey: View {
    let model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.splitKey")
        Button { model.splitAtPlayhead() } label: {
            HStack(spacing: 7) {
                Image(systemName: "scissors").foregroundStyle(EditorSkin.pair(0xFF5A36, 0xE0441F))
                Text("Split")
                Text("S").font(.system(size: 11, weight: .bold, design: .rounded)).foregroundStyle(RecorderPalette.dim)
            }
        }
        .buttonStyle(EditorKeyStyle(height: 32))
        .modifier(SplitGate(model: model, tip: "Split the clip at the playhead (S)"))
        .accessibilityIdentifier("recorder.split")
    }
}

/// "Split at the playhead" as a wide key: it is ready only where a split changes something, like the small key over the timeline.
struct WideSplitKey: View {
    let model: EditorModel
    /// What the page calls a part of the movie.
    var noun = "piece"

    var body: some View {
        let _ = RenderProbe.hit("recorder.wideSplitKey")
        WideButton(title: "Split at the playhead", systemImage: "scissors") { model.splitAtPlayhead() }
            .modifier(SplitGate(model: model, tip: "Splits the \(noun) under the playhead in two (S)"))
    }
}

/// Turns a split key off at a clip edge. It is drawn again when the playhead comes to an edge or leaves it, and not for each
/// frame of a playing movie.
private struct SplitGate: ViewModifier {
    let model: EditorModel
    let tip: String
    @State private var canSplit = false

    /// Reads the clock and draws nothing.
    private struct Watch: View {
        let model: EditorModel
        let clock: PlayheadClock
        @Binding var canSplit: Bool

        var body: some View {
            let _ = RenderProbe.hit("recorder.splitKeyWatch")
            let now = TimelineMap.canSplit(model.project, atOutput: clock.outUs)
            Color.clear.onChange(of: now, initial: true) { canSplit = now }.accessibilityHidden(true)
        }
    }

    func body(content: Content) -> some View {
        content
            .background { Watch(model: model, clock: model.clock, canSplit: $canSplit) }
            .disabled(!canSplit)
            .instantTooltip(canSplit ? tip : "No cut here: the playhead is at a clip edge")
    }
}
