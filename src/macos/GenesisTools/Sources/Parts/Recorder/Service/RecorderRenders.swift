import AppKit
import AVFoundation
import SwiftUI

/// The renders the recorder face answers, once for both callers: the headless `--still`, `--sheet`, `--export` and
/// `--snapshot` runs print what these return, and the recorder host answers `render.*` with the same fields. A still,
/// a sheet and an export run off the main actor from start to end: the project is read by `ProjectStore.load`, the
/// sheet's labels are drawn with Core Text, and the exporter only calls its progress on the main actor. A snapshot
/// draws a window, so it is main-actor work throughout; its awaits still give the main thread back between steps.
enum RecorderRenders {
    /// `--still`: one frame of the edit as it exports. `full` renders at the export's size (a poster): its height, its
    /// saved size and its H.264 budget (`EditRenderer.plannedOutput`). A size given to one export is that export's only.
    static func still(source: String, atSeconds: Double, out: String?, full: Bool) async throws -> [String: Any] {
        let project = try await openProject(source)
        let zoom = ZoomState(project: project, cursor: CursorTrack.load(project.source.cursor))
        let at = try microseconds(atSeconds)
        let image = try await stillFrame(project: project, atOutput: at, zoom: zoom, maxHeight: full ? project.export.maxHeight : 1080,
                                         size: full ? project.export.size : nil)
        let url = URL(fileURLWithPath: out ?? NSTemporaryDirectory() + "recorder-still-\(UUID().uuidString.prefix(8)).png")
        try writePicture(image, to: url, what: "the frame")
        return ["ok": true, "path": url.path, "width": image.width, "height": image.height, "atSeconds": atSeconds]
    }

    /// A time that a caller gave; one that no movie can have is an error and not a crash.
    static func microseconds(_ seconds: Double) throws -> Int64 {
        guard let us = RecorderRequest.microseconds(seconds) else {
            throw NSError(domain: "recorder", code: 64, userInfo: [NSLocalizedDescriptionKey: "\(seconds) is no time of a movie"])
        }
        return us
    }

    /// `--sheet`: those frames of the edit on one picture, each with its output time.
    static func sheet(source: String, times: [Double], out: String?, columns: Int? = nil, cut: Set<Int> = []) async throws -> [String: Any] {
        guard !times.isEmpty else {
            throw NSError(domain: "recorder", code: 64, userInfo: [NSLocalizedDescriptionKey: "--sheet needs --times with at least one time"])
        }
        let project = try await openProject(source)
        let zoom = ZoomState(project: project, cursor: CursorTrack.load(project.source.cursor))
        let frames = try await stillFrames(project: project, atOutput: times.map { try microseconds($0) }, zoom: zoom)
        let sheet = ContactSheet.draw(frames: zip(times, frames).map { ($0, $1) }, columns: columns, cut: cut)
        let url = URL(fileURLWithPath: out ?? NSTemporaryDirectory() + "recorder-sheet-\(UUID().uuidString.prefix(8)).png")
        try writePicture(sheet, to: url, what: "the sheet")
        let grid = ContactSheet.columns(count: frames.count, frameWidth: frames[0].width, frameHeight: frames[0].height, requested: columns)
        return ["ok": true, "path": url.path, "width": sheet.width, "height": sheet.height, "times": times, "columns": grid]
    }

    /// `--export`: the movie, written by the editor's exporter. `onProgress` runs on the main actor every 0.25 s;
    /// `isCancelled` true stops the export, removes its partial file and throws a CancellationError.
    static func export(source: String, out: String?, size: EditProject.OutputSize? = nil, fps: Double? = nil,
                       isCancelled: @escaping @MainActor () -> Bool = { false },
                       onProgress: @escaping @MainActor (Double) -> Void) async throws -> EditExporter.Result {
        var project = try await ProjectStore.load(path: source).project
        if let out { project.export.output = out }
        // R5 3 export size: this export's own size, not saved in the edit.
        if let size { project.export.size = size }
        return try await EditExporter.export(project: project, to: EditExporter.outputURL(for: project), maxFps: fps,
                                             isCancelled: isCancelled, onProgress: onProgress)
    }

    /// The fields `--export --json` prints.
    static func exportAnswer(_ result: EditExporter.Result) -> [String: Any] {
        var answer: [String: Any] = [
            "ok": true, "path": result.url.path, "bytes": result.bytes, "seconds": (result.seconds * 100).rounded() / 100,
        ]
        if !result.warnings.isEmpty { answer["warnings"] = result.warnings }
        return answer
    }

    /// `--snapshot`: the editor (`edit`), the library or the capture picker drawn off screen into `path`. Answers how
    /// the window was captured. Every window the snapshot ordered in is closed after it, so a snapshot inside the
    /// running app leaves nothing behind. A window made in code releases itself on close unless told not to, and the
    /// code that made it still holds it, so the close would release it twice: the picker's did, and the face crashed in
    /// the next autorelease pool pop (2026-11-05). Each window is kept alive through its close here.
    @MainActor
    static func snapshot(_ request: RecorderRequest, to path: String, defaults: UserDefaults = .standard) async throws -> String {
        let before = Set(NSApp.windows.map(ObjectIdentifier.init))
        defer {
            for window in NSApp.windows where !before.contains(ObjectIdentifier(window)) && window.alphaValue == 0 && window.ignoresMouseEvents {
                window.isReleasedWhenClosed = false
                window.orderOut(nil)
                window.close()
            }
        }
        if request.library { return try await snapshotLibrary(request, to: path) }
        if request.picker {
            try await CapturePicker.snapshot(to: path, shortcutsOpen: request.shortcuts, request: request)
            return "picker"
        }
        guard let edit = request.edit else { throw NSError(domain: "recorder", code: 64, userInfo: [NSLocalizedDescriptionKey: "--snapshot needs --edit <path> or --library"]) }
        let (store, project) = try await ProjectStore.open(path: edit)
        let model = EditorModel(project: project, store: store)
        defer { model.close() }
        if let tool = request.tool { model.tool = tool }
        if let layer = request.layerMenu ?? request.selectLayer {
            guard model.layerRows.contains(where: { $0.id == layer }) else {
                throw RecordingEngineError.unsupported("No layer named \(layer) in this edit.")
            }
            model.selectLayer(layer)
        }
        if let n = request.selectZoom, project.zooms.indices.contains(n) { model.selection = .zoom(project.zooms[n].id); model.tool = .zoom }
        if let n = request.selectClip, project.clips.indices.contains(n) { model.selection = .clip(project.clips[n].id); model.tool = .cut }
        if let choice = request.choose { model.selection = choice }
        if let n = request.selectMarker, let markers = project.markers, markers.indices.contains(n) {
            model.selection = .marker(id: markers[n].id, atUs: markers[n].atUs)
        }
        if let part = request.part {
            model.partInUs = Int64(part.from * 1_000_000)
            model.partOutUs = Int64(part.to * 1_000_000)
        }
        if let range = request.range {
            model.timelineRange = TimelineRange(fromUs: Int64(range.from * 1_000_000), toUs: Int64(range.to * 1_000_000))
        }
        if let n = request.comment, model.reviewComments.indices.contains(n) { model.openComment = model.reviewComments[n].id }
        let at = try microseconds(request.atSeconds ?? 0)
        // The filmstrip and the waveform load in the background; give them up to 8 s.
        for _ in 0..<80 where model.filmstrip.tiles.isEmpty || model.soundRows.contains(where: { !$0.waveform.loaded }) {
            try await Task.sleep(for: .milliseconds(100))
        }
        try await Task.sleep(for: .milliseconds(300))
        // The Export tab lists what `tools recorder check` finds; wait up to 4 s for its answer.
        if model.tool == .export {
            model.refreshIssues()
            for _ in 0..<40 where model.issuesRevision != model.project.revision {
                try await Task.sleep(for: .milliseconds(100))
            }
        }
        // After the player item landed, which resets the clock to its own start.
        model.seek(at)
        // A movie the preview cannot read draws the editor's own error state in the picture's place.
        let still = try? await stillFrame(project: project, atOutput: at, zoom: model.zoom)
        let window = EditorWindows.makeWindow(model: model, size: NSSize(width: request.width, height: request.height))
        if RecorderSkin.isCutout, let isLight = request.isLight { window.appearance = NSAppearance(named: isLight ? .aqua : .darkAqua) }
        let content = NSHostingView(rootView: EditorView(model: model, stillPreview: still).defaultAppStorage(defaults).snapshotLayerMenu(request.layerMenu))
        // As the window itself has it (EditorWindows.makeWindow).
        if RecorderSkin.isCutout { content.safeAreaRegions = [] }
        window.contentView = content
        window.orderInForSnapshot()
        try await Task.sleep(for: .milliseconds(500))
        SnapshotViewTree.writeNamed(png: path, face: "recorder", window: window)
        guard let capture = await WindowSnapshot.capture(window),
              let png = capture.image.representation(using: .png, properties: [:]) else {
            throw NSError(domain: "recorder", code: 70, userInfo: [NSLocalizedDescriptionKey: "the window could not be drawn"])
        }
        try png.write(to: URL(fileURLWithPath: path))
        return "\(capture.method)"
    }

    @MainActor
    private static func snapshotLibrary(_ request: RecorderRequest, to path: String) async throws -> String {
        let model = LibraryModel()
        model.load()
        for _ in 0..<100 where !model.loaded {
            try await Task.sleep(for: .milliseconds(100))
        }
        if let filter = request.filter {
            model.filter = filter
            // The spoken search waits 300 ms after the last key, then runs `tools recorder search` (about 0.4 s).
            for _ in 0..<40 where model.spoken.isEmpty {
                try await Task.sleep(for: .milliseconds(100))
            }
        }
        let window = LibraryWindow.makeWindow(model: model, size: NSSize(width: request.width, height: request.height))
        window.orderInForSnapshot()
        try await Task.sleep(for: .milliseconds(600))
        guard let capture = await WindowSnapshot.capture(window),
              let png = capture.image.representation(using: .png, properties: [:]) else {
            throw NSError(domain: "recorder", code: 70, userInfo: [NSLocalizedDescriptionKey: "the window could not be drawn"])
        }
        try png.write(to: URL(fileURLWithPath: path))
        return "\(capture.method) (\(model.items.count) recordings)"
    }

    /// Only the project, read off the main actor: these renders need nothing else of the store.
    private static func openProject(_ source: String) async throws -> EditProject {
        try await ProjectStore.load(path: source).project
    }

    /// A PNG, or a JPEG when the file is named so.
    static func writePicture(_ image: CGImage, to url: URL, what: String) throws {
        let isPhoto = ["jpg", "jpeg"].contains(url.pathExtension.lowercased())
        let bitmap = NSBitmapImageRep(cgImage: image)
        let data = isPhoto ? bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.85])
            : bitmap.representation(using: .png, properties: [:])
        guard let data else {
            throw NSError(domain: "recorder", code: 70, userInfo: [NSLocalizedDescriptionKey: "\(what) could not be encoded"])
        }
        try data.write(to: url)
    }
}
