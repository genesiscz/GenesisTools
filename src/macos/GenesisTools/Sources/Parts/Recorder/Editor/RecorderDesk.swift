import AVFoundation
import Observation
import SwiftUI

/// The editor's model as a desk for the window of another part. That window runs in a process of its own without the
/// recorder service, so each change is an op of `tools recorder apply` and is in the file when the command ends.
@MainActor
@Observable
final class RecorderDesk: EditorDesk {
    @ObservationIgnored let model: EditorModel
    var rate: Float = 1 { didSet { play(at: rate) } }
    var isMuted = false { didSet { model.player.isMuted = isMuted } }
    @ObservationIgnored var onChange: ((String) -> Void)? { didSet { model.onSaved = onChange } }
    @ObservationIgnored var onWords: ((WordsFix) -> Void)? { didSet { model.writesWords = onWords } }

    var heard: [Int: [String]] {
        get { model.heard }
        set { model.heard = newValue }
    }

    /// The seconds are the ones that `chosenWords` has for a word, to the microsecond.
    var words: [DeskWord] {
        func second(_ value: Double) -> Double { (value * 1_000_000).rounded() / 1_000_000 }
        return (model.lineWords ?? []).flatMap(\.words).map { DeskWord(text: $0.word, seconds: second($0.start)...max(second($0.start), second($0.end))) }
    }

    var chosenWords: ClosedRange<Double>? {
        get { model.pickedSeconds }
        set { if newValue != chosenWords { model.pick(seconds: newValue) } }
    }

    init(_ model: EditorModel) {
        self.model = model
        model.isQuiet = true
    }

    static func open(path: String) async throws -> any EditorDesk {
        // The pages are drawn in the look of the window around them, whatever look the recording editor has.
        RecorderSkin.fixed = .cutout
        let (store, project) = try await ProjectStore.open(path: path)
        return RecorderDesk(EditorModel(project: project, store: store))
    }

    var tools: [EditorTool] { RecorderTools.all(model) }
    var clock: any TimelineClock { model.clock }
    var durationUs: Int64 { model.durationUs }
    var shape: CGFloat { model.layerCanvasSize.width / max(1, model.layerCanvasSize.height) }

    var chosen: ItemRef? {
        get { model.ref(of: model.selection) }
        set { if newValue != model.ref(of: model.selection) { model.choose(newValue) } }
    }

    // MARK: Playing

    var isDrawn: Bool { model.isDrawn }
    var isPlaying: Bool { model.isPlaying }
    func play() { if !model.isPlaying { model.togglePlay() } }
    func pause() { if model.isPlaying { model.togglePlay() } }
    func seek(outUs: Int64) { model.seek(outUs) }
    func sourceUs(atOut us: Int64) -> Int64 { TimelineMap.sourceTime(atOutput: us, in: model.project) }
    func outUs(ofSource us: Int64) -> Int64? { TimelineMap.outputTime(ofSource: us, in: model.project) }

    private func play(at rate: Float) {
        model.player.defaultRate = rate
        if model.player.rate != 0 { model.player.rate = rate }
    }

    // MARK: Files

    var lost: [DeskLoss] {
        model.layersOnTop.filter { model.lostLayers.contains($0.id) }.compactMap { row in EditorSelection.layer(row.id).ref.map { DeskLoss(ref: $0, name: row.name) } }
    }

    func lookForFiles() { model.lookForLayerFiles() }

    // MARK: The picture

    func things(at point: CGPoint) -> [ItemRef] { model.things(at: point, size: model.layerCanvasSize) }
    @ObservationIgnored var onClick: ((CGPoint, CGSize) -> Bool)? { didSet { model.onClick = onClick } }
    @ObservationIgnored var copyPanel: ((ItemRef, @escaping () -> Void) -> CopyLookPanel?)? { didSet { model.copyPanel = copyPanel } }

    // MARK: Changes

    var undoName: String? { model.canUndo ? model.undoName : nil }
    var redoName: String? { model.canRedo ? model.redoName : nil }
    func undo() { model.undo() }
    func redo() { model.redo() }
    func saved() async { await model.saved() }

    func readAgain() async throws {
        try model.store.readAgain()
        // The movie is built again when a clip, a sound or the layout changed.
        try await model.pictureSettled()
    }

    func close() {
        model.flushTyping()
        model.finishGesture()
        model.close()
    }

    // MARK: Views

    func stage(open: EditorToolID?) -> AnyView {
        AnyView(EditorPicture(model: model) { [model] in model.selection = .none }.onChange(of: open, initial: true) { [model] in model.tool = open }
            .environment(\.editorSkin, RecorderSkin.current))
    }

    func timeline(width: CGFloat) -> AnyView { AnyView(TimelineView(model: model, viewportWidth: width).environment(\.editorSkin, RecorderSkin.current)) }

    func timelineHeight(window: CGFloat) -> CGFloat { model.timelineHeight(window: window) }
}

/// The app calls it when it starts (Sources/GenesisTools/Parts.swift).
@MainActor
package func registerRecorderDesk() { EditorParts.openDesk = RecorderDesk.open(path:) }

extension EditorModel {
    /// Returns when no change of this window is on its way to the file any more.
    func saved() async {
        // What was typed a moment ago is a change too.
        flushTyping()
        await withCheckedContinuation { done in afterGesturesSaved { _ in done.resume() } }
        // No deadline: a command has its own, and another writer must not go on while one still writes the file.
        while ownOpsRunning > 0 { try? await Task.sleep(for: .milliseconds(100)) }
        guard session.isOnline else { return }
        let deadline = Date().addingTimeInterval(10)
        // The service answers before it writes: its own revision has to be in the file.
        await withCheckedContinuation { done in session.call("session.open", ["path": session.path, "holder": session.holder]) { _ in done.resume() } }
        while Date() < deadline {
            if let written = try? await ProjectStore.load(path: store.url.path).project.revision, written >= (session.revision ?? 0) { return }
            try? await Task.sleep(for: .milliseconds(100))
        }
    }

    /// As high as its lanes, and at most two fifths of the window: the lanes that have no room are a scroll away.
    func timelineHeight(window: CGFloat, lanesShown: Int = EditorModel.lanesShown, soundsShown: Bool = UserDefaults.standard.flag(EditorModel.soundLanesShownKey, true)) -> CGFloat {
        TimelineLayout(model: self, lanesShown: lanesShown, soundsShown: soundsShown).height(atMost: max(150, window * 0.4))
    }
}
