import AVFoundation
import AppKit
import SwiftUI

// GenesisTools --recorder [--edit <movie | recording folder | edit.json>] [--background]
//   The recorder part: a menu bar item (record, recent recordings, open an edit), the live recordings' item and
//   floating controls, and the editor windows. One per login session: a later launch hands its request to the
//   running one and exits.
// GenesisTools --recorder --edit <movie> --bench <out.json> [--only tools,scrub,drag,slider,zoom,play,idle]
//   Measures what each act costs in the editor, off screen, on a copy of the movie, and exits.
// GenesisTools --recorder --export <edit.json | movie> [--out <file>] [--json] [--size <w>x<h>] [--fps <most>]
//   Renders an edit headlessly with the editor's own renderer, prints the result, exits.
// GenesisTools --recorder --edit <path> --snapshot <png> [--width <pt>] [--height <pt>] [--at <seconds>] [--light | --dark] [--tab zoom|clip|hide|style|audio|export] [--select-zoom <n>|--select-clip <n>] [--part <from>-<to>] [--range <from>-<to>] [--comment <n>]
//   Draws the editor off screen into a PNG and exits (verification without a screen).

private let recorderLockFile = NativePreview.hubFile("recorder.lock")
let recorderAddressKey = RecorderMenuIPC.addressKey(for: recorderLockFile)
let recorderInstance = SingleInstance(
    name: "recorder",
    lockFile: recorderLockFile,
    notificationPrefix: NativePreview.namespace + ".recorder." + recorderAddressKey,
    retryHint: "quit the recorder from its menu bar item, then try again.",
    log: { HubPerf.log($0) }
)

struct RecorderRequest {
    var edit: String?
    var export: String?
    var out: String?
    var json = false
    /// `--no-focus`: the editor opens behind the front window and the app is not activated (tests, agents); the
    /// library goes behind too, and the picker comes to the front without the keyboard.
    var focus = true
    var snapshot: String?
    /// `--bench <out.json>` with `--edit`: a scripted run that measures the editor (RecorderBench.swift), `--only` its scenarios.
    var bench: String?
    var only: String?
    var width: CGFloat = 1440 { didSet { hasSnapshotDimensions = true } }
    var height: CGFloat = 920 { didSet { hasSnapshotDimensions = true } }
    var atSeconds: Double?
    var atSourceUs: Int64?
    var tool: EditorToolID?
    /// `--light` or `--dark` with `--snapshot`: the face of the Mac in the picture. The classic look is always dark.
    var isLight: Bool?
    var selectZoom: Int?
    var selectClip: Int?
    /// `--select-marker 0`: the edit's first marker set while editing, selected (as a click on its flag does).
    var selectMarker: Int?
    /// `--part 1.5-4`: the export part's marks in output seconds, as I and O would set them.
    var part: (from: Double, to: Double)?
    /// `--range 1.5-4`: a range on the frames lane in output seconds, as a drag there selects it.
    var range: (from: Double, to: Double)?
    /// `--comment 0`: the first review comment's popover open over the timeline.
    var comment: Int?
    /// `--library`: the recordings library window (with `--snapshot`, a picture of it).
    var library = false
    /// `--filter <text>` with `--library --snapshot`: the search field's text, so a snapshot shows its hits.
    var filter: String?
    /// `--still <edit> --at <s> --out <png>`: one frame of the edit, printed as JSON.
    var still: String?
    /// `--looks <file>`: a picture of each look that the file names (TextLookPictures).
    var looks: String?
    /// `--stills`: one picture after the other, asked on stdin (StillServer.swift).
    var stills = false
    /// `--sheet <edit> --times <s,s,…> --out <png>`: those frames of the edit on one picture, each with its time.
    var sheet: String?
    var times: [Double] = []
    /// `--columns <n>` with `--sheet`: the grid's columns (absent: by the frames' shape).
    var columns: Int?
    // R6 10 effects sheet
    /// `--cut-cells 2,5` with `--sheet`: those cells (0-based) show a time the edit cuts, marked as cut.
    var cutCells: Set<Int> = []
    /// `--full` with `--still`: the frame at the export's size (a poster), not the 1080 pixel preview.
    var full = false
    /// `--picker`: the capture picker (with `--snapshot`, a picture of it over made-up targets).
    var picker = false
    /// With --picker --snapshot, draw a reproducible state of either control-bar host.
    var barState: String?
    var barHost: String?
    var hasSnapshotDimensions = false
    var selectLayer: String?
    /// `--choose text:<id>` with `--snapshot`: that element is chosen, as a click on it does.
    var choose: EditorSelection?
    var layerMenu: String?
    /// `--shortcuts` with `--picker --snapshot`: the Shortcuts section open.
    var shortcuts = false
    // R5 3 export size
    /// `--size 1280x720` (or `1280x`, `x720`) with `--export`: the picture's exact pixels.
    var exportSize: EditProject.OutputSize?
    /// `--fps 30` with `--export`: at most this many frames a second, for a quick look at an edit.
    var exportFps: Double?

    static func parse(_ args: [String]) -> RecorderRequest {
        var request = RecorderRequest()
        var index = 0
        func value() -> String? {
            guard index + 1 < args.count else { return nil }
            index += 1
            return args[index]
        }
        while index < args.count {
            switch args[index] {
            case "--edit": request.edit = value().map(absolute)
            case "--export": request.export = value().map(absolute)
            case "--out": request.out = value().map(absolute)
            case "--json": request.json = true
            case "--no-focus", "--no-activate": request.focus = false
            case "--snapshot": request.snapshot = value().map(absolute)
            case "--bench": request.bench = value().map(absolute)
            case "--only": request.only = value()
            case "--width": request.width = value().flatMap(Double.init).map { CGFloat($0) } ?? request.width
            case "--height": request.height = value().flatMap(Double.init).map { CGFloat($0) } ?? request.height
            case "--at": request.atSeconds = value().flatMap(Double.init)
            case "--at-source-seconds": request.atSourceUs = value().flatMap(Double.init).flatMap(microseconds)
            case "--light": request.isLight = true
            case "--dark": request.isLight = false
            case "--tab": request.tool = value().flatMap(RecorderTools.named)
            case "--select-zoom": request.selectZoom = value().flatMap(Int.init)
            case "--select-clip": request.selectClip = value().flatMap(Int.init)
            case "--select-marker": request.selectMarker = value().flatMap(Int.init)
            case "--part":
                let ends = (value() ?? "").split(separator: "-").compactMap { Double($0) }
                if ends.count == 2 { request.part = (ends[0], ends[1]) }
            case "--range":
                let ends = (value() ?? "").split(separator: "-").compactMap { Double($0) }
                if ends.count == 2 { request.range = (ends[0], ends[1]) }
            case "--comment": request.comment = value().flatMap(Int.init)
            case "--library": request.library = true
            case "--filter": request.filter = value()
            case "--still": request.still = value().map(absolute)
            case "--looks": request.looks = value().map(absolute)
            case "--stills": request.stills = true
            case "--sheet": request.sheet = value().map(absolute)
            case "--full": request.full = true
            case "--picker": request.picker = true
            case "--bar-state": request.barState = value() ?? ""
            case "--bar-host": request.barHost = value() ?? ""
            case "--select-layer": request.selectLayer = value() ?? ""
            case "--choose":
                let parts = (value() ?? "").split(separator: ":", maxSplits: 1).map(String.init)
                if parts.count == 2 { request.choose = EditorSelection(ItemRef(kind: parts[0], id: parts[1])) }
            case "--layer-menu": request.layerMenu = value() ?? ""
            case "--shortcuts": request.shortcuts = true
            case "--times": request.times = (value() ?? "").split(separator: ",").compactMap { Double($0) }
            // R5 3 export size: "1280x720", "1280x" or "x720".
            case "--size":
                let sides = (value() ?? "").split(separator: "x", omittingEmptySubsequences: false).map { Int($0) }
                if sides.count == 2 { request.exportSize = EditProject.OutputSize(width: sides[0], height: sides[1]) }
            case "--fps": request.exportFps = value().flatMap(Double.init).flatMap { $0 >= 1 ? $0 : nil }
            case "--columns": request.columns = value().flatMap { Int($0) }
            case "--cut-cells": request.cutCells = Set((value() ?? "").split(separator: ",").compactMap { Int($0) })
            default: break
            }
            index += 1
        }
        return request
    }

    static func microseconds(_ seconds: Double) -> Int64? {
        Int64(exactly: (seconds * 1_000_000).rounded())
    }

    private static func absolute(_ path: String) -> String {
        URL(fileURLWithPath: (path as NSString).expandingTildeInPath).standardizedFileURL.path
    }
}

package func runRecorder(_ args: [String]) -> Never {
    let request = RecorderRequest.parse(args)
    if let export = request.export {
        runHeadlessExport(source: export, out: request.out, size: request.exportSize, fps: request.exportFps, json: request.json)
    }
    if let looks = request.looks {
        runHeadlessJSON { try TextLookPictures.draw(order: looks) }
    }
    // Before the single still, because the first question comes with its arguments too, for an app that has no server.
    if request.stills { runStills() }
    if let still = request.still {
        runHeadlessStill(source: still, atSeconds: request.atSeconds ?? 0, out: request.out, full: request.full)
    }
    if let sheet = request.sheet {
        runHeadlessSheet(source: sheet, times: request.times, out: request.out, columns: request.columns, cut: request.cutCells)
    }
    if let snapshot = request.snapshot {
        runSnapshot(request, to: snapshot)
    }
    if let bench = request.bench {
        runRecorderBench(request, to: bench)
    }
    HubPerf.log("recorder: launch edit=\(request.edit ?? "-")")
    if !recorderInstance.claim() {
        exit(recorderInstance.forward(args) ? 0 : 1)
    }
    FaceLifecycle.logRecorderExits()
    MainActor.assumeIsolated {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        HangWatch.start()
        // The editor and library windows join the GenesisTools window cycle (⌘` / ⌥⇥) and the Cmd+Tab hand-off, as the
        // review and settings windows do: without it no other face knew an editor window had focus, so Cmd+Tab back
        // to GenesisTools showed the hub or the window before it, never the editor.
        WindowCycle.install()
        recorderInstance.serve { forwarded in
            let next = RecorderRequest.parse(forwarded)
            MainActor.assumeIsolated {
                // The recorder service launches the face when a camera or window call finds no host: attach at once
                // rather than after the retry's back-off (up to a minute).
                RecorderServiceHost.shared?.attachNow()
                next.openWindows()
            }
        }
        let menuListener = RecorderMenuIPC.listen { RecorderMenu.shared.run($0) }
        defer { menuListener?.cancel() }
        RecorderMenu.shared.install()
        RecorderShortcutActions.install()
        // The live recordings' item and floating controls; the hub defers to this face while it runs.
        LiveRecordingsStatusItem.shared.start(preferred: true)
        RecorderServiceHost.startForFace()
        request.openWindows()
        withExtendedLifetime(menuListener) { app.run() }
    }
    FaceLifecycle.recorderExiting(code: 0)
    exit(0)
}

// MARK: - Windows

extension RecorderRequest {
    @MainActor fileprivate func openWindows() {
        if let edit {
            EditorWindows.shared.open(path: edit, focus: focus, atSeconds: atSeconds, atSourceUs: atSourceUs, tool: tool)
        }
        if library { LibraryWindow.shared.show(focus: focus) }
        if picker { CapturePicker.shared.show(focus: focus, previewCamera: false) }
    }
}

@MainActor
final class EditorWindows: NSObject, NSWindowDelegate {
    static let shared = EditorWindows()
    private var open: [ObjectIdentifier: (NSWindow, EditorModel, Any?)] = [:]
    private var frontWindow: ObjectIdentifier?
    /// Where a window that is still opening goes once its model exists.
    private var pendingPlacement: [String: (EditorModel) -> Void] = [:]

    /// Opens (or brings back) the editor of `path`; `atSeconds` (output time) and `tool` place it, so an agent can show
    /// a moment (`movie.show({ at, tab })`, `tools recorder edit --at --tab`).
    /// `atSourceUs` is a moment of the recording itself (a search hit), placed where it plays in the edit.
    /// `opened` gets the window once it exists (or the reason it did not open), before any placement or alert.
    func open(path: String, focus wanted: Bool = true, atSeconds: Double? = nil, atSourceUs: Int64? = nil, tool: EditorToolID? = nil,
              opened: ((Result<NSWindow, Error>) -> Void)? = nil) {
        let place = { (model: EditorModel) in
            if let tool { model.tool = tool }
            if let outputUs = atSeconds.flatMap(RecorderRequest.microseconds) { model.seek(outputUs) }
            if let atSourceUs {
                model.seek(TimelineMap.outputTime(ofSource: atSourceUs, in: model.project) ?? 0)
            }
        }
        // The same matcher as `close`: the recording's folder, its edit file or its movie bring the open window back.
        if let existing = open.values.first(where: { Self.names($0.1, path) }) {
            place(existing.1)
            if wanted { focus(existing.0) }
            opened?(.success(existing.0))
            return
        }
        pendingPlacement[path] = place
        Task {
            do {
                let span = HubPerf.begin("recorder.editor.open", path)
                let (store, project) = try await ProjectStore.open(path: path)
                span.end()
                let model = EditorModel(project: project, store: store)
                // Not inside `opened?(…)`: with no `opened` (the library's Open in Editor) Swift skips the arguments,
                // so the window was never made.
                let window = show(model, focus: wanted)
                opened?(.success(window))
                // The player item lands in the background; seek after it, as the snapshot face does.
                if let place = pendingPlacement.removeValue(forKey: path) {
                    try? await Task.sleep(for: .milliseconds(400))
                    place(model)
                }
            } catch {
                HubPerf.log("recorder.editor: \(path) did not open: \(error.localizedDescription)")
                opened?(.failure(error))
                RecorderNotice.failure("The recording did not open: \(URL(fileURLWithPath: path).lastPathComponent).",
                                       more: error.localizedDescription)
            }
        }
    }

    /// The open editor windows, oldest first, for the menu bar item's window list.
    func windows() -> [(number: Int, title: String, isKey: Bool)] {
        open.values.map { ($0.0.windowNumber, $0.0.title.isEmpty ? $0.1.title : $0.0.title, $0.0.isKeyWindow) }
            .sorted { $0.number < $1.number }
    }

    /// Brings the editor window `number` to the front (a miniaturized one comes back first); false when none is open.
    @discardableResult
    func bringForward(windowNumber number: Int) -> Bool {
        guard let window = open.values.first(where: { $0.0.windowNumber == number })?.0 else { return false }
        if window.isMiniaturized { window.deminiaturize(nil) }
        NSApp.setActivationPolicy(DockTile.policy(for: .window))
        focus(window)
        return true
    }

    /// The model of the editor in front (the key window, else the main one), for the menu bar's commands.
    func frontModel() -> EditorModel? {
        for window in [NSApp.keyWindow, NSApp.mainWindow].compactMap({ $0 }) {
            if let entry = open[ObjectIdentifier(window)] { return entry.1 }
        }
        return nil
    }

    @discardableResult
    private func show(_ model: EditorModel, focus wanted: Bool) -> NSWindow {
        EditorMenu.install()
        let window = Self.makeWindow(model: model, size: NSSize(width: 1440, height: 920))
        Self.rememberFrame(window)
        window.delegate = self
        let monitor = EditorKeys.install(model: model, window: window)
        open[ObjectIdentifier(window)] = (window, model, monitor)
        model.onTitleChange = { [weak self, weak window] title in
            guard let self, let window else { return }
            window.title = title
            self.writeOpenState(front: window.isKeyWindow ? window : nil)
        }
        if wanted {
            // One Dock tile for the app (DockTile): .regular only while no hub runs and this face holds the tile.
            NSApp.setActivationPolicy(DockTile.policy(for: .window))
            focus(window)
        } else {
            window.orderBack(nil)
        }
        HubPerf.log("recorder.editor: opened \(model.title) (\(Plural.count(model.project.clips.count, "clip")), \(Plural.count(model.project.zooms.count, "zoom")))")
        writeOpenState(front: wanted ? window : nil)
        return window
    }

    /// Closes the editor `path` names (`names`) or window number `window`, as its close button does, and answers the
    /// window's number; nil when no editor shows it. A window that must not close now (`closeRefusal`) is refused with
    /// `windowBusy`, never closed half-way: no alert, no dropped drag, no stopped export.
    func close(path: String?, window number: Int?) throws -> Int? {
        let entry = open.values.first { entry in
            if let number { return entry.0.windowNumber == number }
            return path.map { Self.names(entry.1, $0) } ?? false
        }
        guard let (window, model, _) = entry else { return nil }
        if let refusal = Self.closeRefusal(of: model) {
            throw LiveRecordingRPCClient.Failure.remote(code: RecorderServiceHost.Code.windowBusy, message: refusal)
        }
        let closed = window.windowNumber
        HubPerf.log("recorder.editor: closing \(model.title) for window.close")
        window.close()
        return closed
    }

    /// Why the editor of `model` must not close now, or nil: a drag whose last step is not saved yet, an export running.
    static func closeRefusal(of model: EditorModel) -> String? {
        if model.gesture != nil {
            return "the editor window of \(model.title) has a drag that is not saved yet; let it finish, then close it"
        }
        if model.canCancelExport {
            return "the editor window of \(model.title) is exporting the movie; closing it would stop the export"
        }
        return nil
    }

    /// Whether `path` names the editor of `model`: its edit file, its movie, or for a recording (edit file `edit.json`)
    /// its folder. A folder of loose movies names none of them, so two plain movies there stay two windows.
    static func names(_ model: EditorModel, _ path: String) -> Bool {
        let given = URL(fileURLWithPath: path).standardizedFileURL.path
        let edit = model.store.url.standardizedFileURL
        return (edit.lastPathComponent == "edit.json" && given == edit.deletingLastPathComponent().path)
            || given == edit.path
            || given == URL(fileURLWithPath: model.project.source.video).standardizedFileURL.path
    }

    /// The path editor-open.json names a window by, the rule TypeScript editorWindowKeyOf (library.ts) keeps: a
    /// recording folder (edit file `edit.json`) by the folder, any other edit by its movie.
    nonisolated static func openPath(store: URL, video: String) -> String {
        let edit = store.standardizedFileURL
        return edit.lastPathComponent == "edit.json"
            ? edit.deletingLastPathComponent().path
            : URL(fileURLWithPath: video).standardizedFileURL.path
    }

    /// `{ front?, open: [{ path, title, window }] }`: the editor's windows, `window` being each one's window number
    /// (what `window.open` answers). The recorder host's `window.list` and `window.changed` carry it as is.
    func openState() -> [String: Any] {
        func row(_ entry: (NSWindow, EditorModel, Any?)) -> [String: Any] {
            ["path": EditorWindows.openPath(store: entry.1.store.url, video: entry.1.project.source.video), "title": entry.1.title,
             "window": entry.0.windowNumber]
        }
        var state: [String: Any] = ["open": open.values.map(row)]
        if let id = frontWindow, let entry = open[id] { state["front"] = row(entry) }
        return state
    }

    /// `recordings/editor-open.json`: which recordings the editor shows and which one is in front, so the CLI and the
    /// REPL can act on "the open one" (`tools recorder … open`, `tools recorder opened --wait`). Rewritten when a
    /// window opens, comes to the front or closes, and sent to the recorder service as `window.changed`; the file
    /// stays the answer while no service runs. `front` keeps the last window that was in front while it is open;
    /// `pid` lets a reader drop the file of a process that is gone (a crash, a rebuild's reap).
    private func writeOpenState(front window: NSWindow?) {
        if let window, open[ObjectIdentifier(window)] != nil { frontWindow = ObjectIdentifier(window) }
        if let id = frontWindow, open[id] == nil { frontWindow = nil }
        let shown = openState()
        RecorderServiceHost.shared?.notify("window.changed", params: shown)
        var state = shown
        state["version"] = 1
        state["pid"] = Int(ProcessInfo.processInfo.processIdentifier)
        state["updatedAt"] = Self.stamp.string(from: Date())
        let url = RecorderMenu.libraryFolder.deletingLastPathComponent().appendingPathComponent("editor-open.json")
        do {
            let data = try JSONSerialization.data(withJSONObject: state, options: [.prettyPrinted, .sortedKeys])
            try data.write(to: url, options: .atomic)
        } catch {
            HubPerf.log("recorder.editor: could not write \(url.path): \(error.localizedDescription)")
        }
    }

    private static let stamp: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    func windowDidBecomeKey(_ notification: Notification) {
        guard let window = notification.object as? NSWindow, open[ObjectIdentifier(window)] != nil else { return }
        writeOpenState(front: window)
    }

    private func focus(_ window: NSWindow) {
        EditorFront.bring(window)
    }

    static func makeWindow(model: EditorModel, size: NSSize) -> NSWindow {
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = model.title
        window.representedURL = URL(fileURLWithPath: model.project.source.video)
        window.minSize = NSSize(width: 980, height: 640)
        window.isReleasedWhenClosed = false
        if RecorderSkin.isCutout {
            // The editor draws its own head, dark or light like the Mac.
            window.styleMask.insert(.fullSizeContentView)
            window.titlebarAppearsTransparent = true
            window.titleVisibility = .hidden
            window.toolbar = NSToolbar()
            window.toolbarStyle = .unified
            let content = NSHostingView(rootView: EditorView(model: model))
            // Its layout knows the title bar. With the safe area a list that starts near the strip reached up into it and took
            // the clicks that move and zoom the window.
            content.safeAreaRegions = []
            window.contentView = content
            window.center()
            return window
        }
        window.appearance = NSAppearance(named: .darkAqua)
        window.backgroundColor = NSColor(white: 0.105, alpha: 1)
        window.contentView = NSHostingView(rootView: EditorView(model: model))
        let accessory = NSTitlebarAccessoryViewController()
        accessory.layoutAttribute = .trailing
        accessory.view = NSHostingView(rootView: TitlebarExport(model: model))
        accessory.view.frame.size = NSSize(width: 190, height: 28)
        window.addTitlebarAccessoryViewController(accessory)
        window.center()
        return window
    }

    /// The live window keeps the size the user left it at; a snapshot keeps the size it asked for.
    static func rememberFrame(_ window: NSWindow) {
        window.setFrameAutosaveName("GenesisToolsRecorderEditor")
    }

    /// Closing during an export asks first; Keep Exporting is the default, Stop and Close cancels it.
    func windowShouldClose(_ window: NSWindow) -> Bool {
        guard let model = open[ObjectIdentifier(window)]?.1, model.canCancelExport else { return true }
        let alert = NSAlert()
        alert.messageText = "Stop the export?"
        alert.informativeText = "The movie is still being exported. If you close the window now, the export stops and no file is written."
        alert.addButton(withTitle: "Keep Exporting")
        alert.addButton(withTitle: "Stop and Close")
        guard alert.runModal() == .alertSecondButtonReturn else { return false }
        model.cancelExport()
        return true
    }

    func windowWillClose(_ notification: Notification) {
        guard let window = notification.object as? NSWindow, let entry = open[ObjectIdentifier(window)] else { return }
        entry.1.close()
        if let monitor = entry.2 { NSEvent.removeMonitor(monitor) }
        open[ObjectIdentifier(window)] = nil
        writeOpenState(front: nil)
        if open.isEmpty { RecorderActivation.windowClosed(window) }
    }
}

/// The title bar's right side: "Edited" while a change is unsaved, and the Export button, which opens a summary of
/// what the export writes (format, size, part, file) with the one Export action, so nothing starts unchecked.
private struct TitlebarExport: View {
    @Bindable var model: EditorModel
    @State private var summary = false

    var body: some View {
        HStack(spacing: 10) {
            if let progress = model.exportProgress {
                ProgressView(value: progress).frame(width: 80)
            } else {
                Button("Export") { summary = true }
                    .buttonStyle(.genPrimary())
                    .instantTooltip("Export (⌘E)")
                    .accessibilityIdentifier("recorder.titlebar.export")
                    .popover(isPresented: $summary, arrowEdge: .bottom) {
                        ExportSummary(model: model) { summary = false }
                    }
            }
        }
        .padding(.trailing, 10)
        .frame(height: 28)
        .background(DocumentEditedMark(edited: model.edited))
    }
}

struct ExportSummary: View {
    @Bindable var model: EditorModel
    let close: () -> Void

    var body: some View {
        let settings = model.project.export
        let format = settings.format ?? .mp4
        let source = CGSize(width: model.project.source.width, height: model.project.source.height)
        let size = EditRenderer.plannedOutput(export: settings, source: source, aspect: model.project.frame?.aspect,
                                              nominalFps: model.sourceNominalFps).canvas
        let part = model.exportPart
        VStack(alignment: .leading, spacing: 8) {
            Text("Export").font(.system(size: 14, weight: .semibold))
            row("Format", format == .mp4 ? "MP4 · \(settings.codec == .h264 ? "H.264" : "HEVC")" : format.title)
            if format != .gif { row("Size", "\(Int(size.width)) × \(Int(size.height))") }
            row("Part", part.map { formatClockRange($0.fromUs, $0.toUs) }
                ?? "Everything (\(formatClock(model.durationUs, tenths: true))\(CardSpans.cardsNote(model.project) == nil ? "" : " + cards"))")
            row("File", EditExporter.outputURL(for: model.project, format: format).lastPathComponent)
            HStack {
                Button("Settings…") { model.tool = .export; close() }
                    .buttonStyle(.genHoverPlain())
                Spacer()
                Button("Export") {
                    close()
                    model.tool = .export
                    model.export()
                }
                .buttonStyle(.genPrimary())
                .keyboardShortcut(.defaultAction)
                .accessibilityIdentifier("recorder.summary.export")
            }
            .padding(.top, 4)
        }
        .padding(14)
        .frame(width: 300)
    }

    private func row(_ title: String, _ value: String) -> some View {
        HStack {
            Text(title).foregroundStyle(.secondary)
            Spacer()
            Text(verbatim: value).monospacedDigit()
        }
        .font(.system(size: 12.5))
    }
}

/// Marks the window as edited while a change is unsaved: the close button gets its dot, as in every Mac document.
struct DocumentEditedMark: NSViewRepresentable {
    let edited: Bool

    func makeNSView(context: Context) -> NSView { NSView() }

    func updateNSView(_ view: NSView, context: Context) {
        DispatchQueue.main.async { view.window?.isDocumentEdited = edited }
    }
}

/// The editor's keys, for the key window only and never while a text field edits. A key runs the command the menu bar
/// lists for it (`EditorMenu`'s tables), so the key does what its menu item says; the monitor runs before the menu.
@MainActor
enum EditorKeys {
    /// Every command with a key, in the menu bar's order.
    static let keyed: [EditorCommand] = (EditorMenu.file + EditorMenu.edit + EditorMenu.timeline + EditorMenu.tabs).filter { !$0.key.isEmpty }

    /// The command a key press runs, or nil to let the key through. `key` is the event's characters without modifiers;
    /// with Single-Key Shortcuts off, a key with no modifier (S, Z, Space) runs nothing.
    static func command(key: String, modifiers: NSEvent.ModifierFlags, singleKeys: Bool) -> EditorCommand? {
        let pressed = modifiers.intersection([.command, .option, .shift, .control])
        // ⌫ types DEL and ⌦ a function key; the menu names both by backspace.
        let typed = key == "\u{7f}" || key == String(UnicodeScalar(NSDeleteFunctionKey)!) ? "\u{8}" : key.lowercased()
        guard let command = keyed.first(where: { $0.key == typed && $0.modifiers == pressed }) else { return nil }
        if !singleKeys, EditorMenuTarget.isSingleKey(command) { return nil }
        return command
    }

    static func install(model: EditorModel, window: NSWindow) -> Any? {
        NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            guard event.window === window, !(window.firstResponder is NSText),
                  let command = command(key: event.charactersIgnoringModifiers ?? "", modifiers: event.modifierFlags,
                                        singleKeys: EditorMenuTarget.singleKeysOn) else { return event }
            command.run(model)
            return nil
        }
    }
}

/// An error with what AVFoundation hides under "The operation could not be completed": the failure reason, the
/// domain and code, and each underlying error, so a log or an agent can tell a codec refusal from a missing file.
func explained(_ error: Error) -> String {
    var parts: [String] = []
    var next: NSError? = error as NSError
    while let current = next, parts.count < 4 {
        var line = current.localizedDescription
        if let reason = current.localizedFailureReason, !line.contains(reason) { line += " (\(reason))" }
        line += " [\(current.domain) \(current.code)]"
        parts.append(line)
        next = current.userInfo[NSUnderlyingErrorKey] as? NSError
    }
    return parts.joined(separator: "; because: ")
}

// MARK: - Headless export and snapshot

/// One JSON object and a newline; a path or a message with quotes in it stays valid JSON.
func jsonLine(_ object: [String: Any]) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes]),
          let text = String(data: data, encoding: .utf8) else { return "{\"ok\":false,\"error\":\"unencodable answer\"}\n" }
    return text + "\n"
}

/// `--still <edit> --at <seconds> --out <png>`: one frame of the edited movie as it exports (zoom, clicks, frame
/// style), for an agent to look at without a window.
private func runHeadlessStill(source: String, atSeconds: Double, out: String?, full: Bool) -> Never {
    runHeadlessJSON { try await RecorderRenders.still(source: source, atSeconds: atSeconds, out: out, full: full) }
}

/// Frames of the edit as it exports, on one grid picture, each labelled with its time: one look at a whole edit for
/// an agent. The movie is built once and every frame comes from the same generator.
private func runHeadlessSheet(source: String, times: [Double], out: String?, columns: Int?, cut: Set<Int>) -> Never {
    runHeadlessJSON { try await RecorderRenders.sheet(source: source, times: times, out: out, columns: columns, cut: cut) }
}

/// Runs one render with no window, prints its answer (or `{ ok: false, error }`) as one JSON line, and exits.
private func runHeadlessJSON(_ render: @escaping () async throws -> [String: Any]) -> Never {
    MainActor.assumeIsolated {
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.prohibited)
        Task {
            do {
                FileHandle.standardOutput.write(Data(jsonLine(try await render()).utf8))
                exit(0)
            } catch {
                FileHandle.standardOutput.write(Data(jsonLine(["ok": false, "error": explained(error)]).utf8))
                exit(1)
            }
        }
        NSApp.run()
    }
    exit(0)
}

/// A grid of frames, each with its time on a dark plate in its corner.
enum ContactSheet {
    /// The widest a tile gets; a sheet of many cells uses smaller tiles so the whole sheet stays readable when scaled.
    static let tileWidth = 640
    /// The narrowest a tile gets, so 48 cells still show their content.
    static let minTileWidth = 240
    /// The sheet's widest side in pixels: a viewer scales a larger picture down until its text is unreadable.
    static let maxSheetWidth = 3840
    static let gap = 8

    /// The columns of a sheet of `count` frames of this shape: `requested`, else as close to a 16:9 sheet as whole
    /// rows allow. Three fixed columns made 12 portrait frames 1952 x 5616 pixels, unreadable once scaled (round 5).
    static func columns(count: Int, frameWidth: Int, frameHeight: Int, requested: Int? = nil) -> Int {
        if let requested { return min(count, max(1, requested)) }
        let aspect = Double(max(1, frameHeight)) / Double(max(1, frameWidth))
        let ideal = (16.0 / 9.0 * Double(count) * aspect).squareRoot()
        return min(count, max(1, Int(ideal.rounded())))
    }

    /// `cut` (R6 10): the cells whose time the edit cuts; each gets a red border and "cut" after its time.
    static func draw(frames: [(seconds: Double, image: CGImage)], columns requested: Int? = nil, cut: Set<Int> = []) -> CGImage {
        let first = frames[0].image
        let columns = Self.columns(count: frames.count, frameWidth: first.width, frameHeight: first.height, requested: requested)
        let tileWidth = max(minTileWidth, min(Self.tileWidth, (maxSheetWidth - (columns + 1) * gap) / columns))
        let tileHeight = max(1, Int((Double(tileWidth) * Double(first.height) / Double(max(1, first.width))).rounded()))
        let rows = (frames.count + columns - 1) / columns
        let width = columns * tileWidth + (columns + 1) * gap
        let height = rows * tileHeight + (rows + 1) * gap
        let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        context.setFillColor(CGColor(red: 0.08, green: 0.08, blue: 0.09, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        context.interpolationQuality = .high
        // Core Text, not AppKit string drawing, so a sheet draws on any thread (the host renders it off the main one).
        let font = NSFont.monospacedDigitSystemFont(ofSize: 15, weight: .semibold) as CTFont
        for (index, frame) in frames.enumerated() {
            let column = index % columns
            let row = index / columns
            // Core Graphics counts y from the bottom; the first row is the top one.
            let rect = CGRect(x: gap + column * (tileWidth + gap), y: height - (row + 1) * (tileHeight + gap),
                              width: tileWidth, height: tileHeight)
            context.draw(frame.image, in: rect)
            let isCut = cut.contains(index)
            if isCut {
                context.setFillColor(CGColor(red: 0, green: 0, blue: 0, alpha: 0.45))
                context.fill(rect)
                context.setStrokeColor(CGColor(red: 1, green: 0.27, blue: 0.27, alpha: 1))
                context.setLineWidth(6)
                context.stroke(rect.insetBy(dx: 3, dy: 3))
            }
            let clock = formatClock(Int64((frame.seconds * 1_000_000).rounded()), tenths: true)
            let text = NSAttributedString(string: isCut ? "\(clock)  cut" : clock, attributes: [
                NSAttributedString.Key(kCTFontAttributeName as String): font,
                NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(gray: 1, alpha: 1),
            ])
            let line = CTLineCreateWithAttributedString(text)
            var ascent: CGFloat = 0, descent: CGFloat = 0, leading: CGFloat = 0
            let width = CGFloat(CTLineGetTypographicBounds(line, &ascent, &descent, &leading))
            let plate = CGRect(x: rect.minX + 8, y: rect.minY + 8, width: width + 14, height: ascent + descent + leading + 6)
            context.setFillColor(isCut ? CGColor(red: 0.75, green: 0.1, blue: 0.1, alpha: 0.9) : CGColor(red: 0, green: 0, blue: 0, alpha: 0.7))
            context.addPath(CGPath(roundedRect: plate, cornerWidth: 5, cornerHeight: 5, transform: nil))
            context.fillPath()
            context.textPosition = CGPoint(x: plate.minX + 7, y: plate.minY + 3 + descent + leading)
            CTLineDraw(line, context)
        }
        return context.makeImage()!
    }
}

private func runHeadlessExport(source: String, out: String?, size: EditProject.OutputSize?, fps: Double?, json: Bool) -> Never {
    MainActor.assumeIsolated {
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.prohibited)
        Task {
            do {
                var lastTenth = -1
                let result = try await RecorderRenders.export(source: source, out: out, size: size, fps: fps) { progress in
                    let tenth = Int(progress * 10)
                    if tenth != lastTenth, !json {
                        lastTenth = tenth
                        FileHandle.standardError.write(Data("export \(tenth * 10)%\n".utf8))
                    }
                }
                let line = json
                    ? jsonLine(RecorderRenders.exportAnswer(result))
                    : "\(result.url.path) (\(ByteFormat.file(result.bytes)), \(String(format: "%.1f", result.seconds)) s)\n"
                FileHandle.standardOutput.write(Data(line.utf8))
                exit(0)
            } catch {
                let message = explained(error)
                HubPerf.log("recorder.export failed: \(message)")
                FileHandle.standardOutput.write(Data((json ? jsonLine(["ok": false, "error": message]) : "error: \(message)\n").utf8))
                exit(1)
            }
        }
        NSApp.run()
    }
    exit(0)
}

private func runSnapshot(_ request: RecorderRequest, to path: String) -> Never {
    MainActor.assumeIsolated {
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.prohibited)
        Task {
            do {
                let method = try await RecorderRenders.snapshot(request, to: path)
                // The picker's own snapshot prints its line.
                if !request.picker { FileHandle.standardError.write(Data("recorder snapshot: \(path) by \(method)\n".utf8)) }
                exit(0)
            } catch {
                FileHandle.standardError.write(Data("recorder snapshot failed: \(error.localizedDescription)\n".utf8))
                exit(1)
            }
        }
        NSApp.run()
    }
    exit(0)
}

/// Several frames of the edit as the export draws them, from one build of the movie. Nonisolated: the build and the
/// decode run off the main actor (`RecorderRenders`).
func stillFrames(project: EditProject, atOutput times: [Int64], zoom: ZoomState, maxHeight: Int = 1080) async throws -> [CGImage] {
    let asset = AVURLAsset(url: URL(fileURLWithPath: project.source.video))
    let rendered = try await EditRenderer.render(project: project, asset: asset, zoom: zoom, maxHeight: maxHeight)
    await EditRenderer.drawSDRIfHDR(rendered.videoComposition, source: asset)
    let generator = AVAssetImageGenerator(asset: rendered.composition)
    generator.videoComposition = rendered.videoComposition
    generator.requestedTimeToleranceBefore = .zero
    generator.requestedTimeToleranceAfter = .zero
    var images: [CGImage] = []
    for outUs in times {
        images.append(try await generator.image(at: EditRenderer.us(min(max(0, outUs), max(0, project.outputDurationUs - 20_000)))).image)
    }
    return images
}

/// One frame of the edit as the export draws it, for the snapshot's preview. Nonisolated, as `stillFrames`. A poster
/// passes the export's `maxHeight` and `size`, so it has the export's size; a size the export refuses fails it too.
/// `asset`: the movie when the caller has it open already.
func stillFrame(project: EditProject, atOutput outUs: Int64, zoom: ZoomState, maxHeight: Int = 1080,
                size: EditProject.OutputSize? = nil, asset opened: AVURLAsset? = nil) async throws -> CGImage {
    let asset = opened ?? AVURLAsset(url: URL(fileURLWithPath: project.source.video))
    let rendered = try await EditRenderer.render(project: project, asset: asset, zoom: zoom, maxHeight: maxHeight, size: size)
    await EditRenderer.drawSDRIfHDR(rendered.videoComposition, source: asset)
    let generator = AVAssetImageGenerator(asset: rendered.composition)
    generator.videoComposition = rendered.videoComposition
    generator.requestedTimeToleranceBefore = .zero
    generator.requestedTimeToleranceAfter = .zero
    return try await generator.image(at: EditRenderer.us(min(outUs, max(0, project.outputDurationUs - 20_000)))).image
}
