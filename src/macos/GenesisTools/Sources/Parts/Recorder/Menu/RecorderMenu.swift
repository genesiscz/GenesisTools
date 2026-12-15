import AVFoundation
import AppKit

@MainActor private let appSubmenu = RecorderMenu(routesToRecorder: true)

/// The widget calls this in its own process. Windows and capture commands go to the single recorder face.
@MainActor package func makeRecorderAppSubmenu() -> NSMenu { appSubmenu.makeMenu() }

/// The recorder's menu bar item, always there while the face runs: record the screen, open a recording or a movie
/// in the editor, the latest recordings with a thumbnail each, the recordings folder, and quit. The list is read
/// when the menu opens, on a background queue; the menu shows the previous read until the new one lands.
@MainActor
final class RecorderMenu: NSObject, NSMenuDelegate {
    static let shared: RecorderMenu = {
        LiveRecordingBarPresentation.resolve = CapturePicker.presentation
        return RecorderMenu()
    }()

    init(routesToRecorder: Bool = false) {
        self.routesToRecorder = routesToRecorder
        super.init()
    }

    struct Recent: Equatable {
        let folder: URL
        let title: String
        let started: Date
        let thumbnail: URL?
        let hasMovie: Bool
        /// `edit.json` exists beside the recording.
        var edited = false
        /// The movie's length from `recording.json` (video recordings write it when they end).
        var durationMs: Double?
        /// The screen recording of a meeting (`~/.genesis-tools/meetings/<id>/`): the folder is the meeting's, so the
        /// library never moves it to the Trash.
        var isMeeting = false
        /// Review comments not yet resolved (comments.jsonl beside it), and where the first one is, in source µs.
        var openComments = 0
        var firstOpenCommentUs: Int64?
        /// Why the recording made no movie (`recording.json` says `outcome: failed` and no movie is there): its first
        /// warning, so the card says "Failed" with the reason instead of passing for a frames recording.
        var failure: String?
        /// It still records (a live entry in `recordings/live` names this folder): until it ends there is no movie to
        /// open, and its folder must not move.
        var recording = false
    }

    /// The folders of the recordings that run now, as `readRecents` compares them.
    nonisolated static func liveFolders(_ store: LiveRecordingStore = .live) -> Set<String> {
        Set(store.load().compactMap { $0.folder.map { URL(fileURLWithPath: $0).standardizedFileURL.path } })
    }

    private var item: NSStatusItem?
    private weak var displayedMenu: NSMenu?
    private let routesToRecorder: Bool
    private var recents: [Recent] = []
    /// The trashed recording the open menu's Put Back row names; that row puts back only this one.
    private var shownPutBack: RecordingTrash.Entry?
    private var thumbnails: [URL: NSImage] = [:]
    private var reading = false

    static var libraryFolder: URL {
        GenesisToolsHome.url("recordings/library", isDirectory: true)
    }

    /// The meetings, each a folder; one with a screen recording holds the `recording.json` its recorder writes.
    nonisolated static var meetingsFolder: URL {
        GenesisToolsHome.url("meetings", isDirectory: true)
    }

    /// Every folder whose recordings the menu and the library list.
    static var recordingFolders: [URL] { [libraryFolder, meetingsFolder] }

    /// Opens a recording in the editor. A frames-only one (a meeting's screen, say) goes through
    /// `tools recorder open`, which makes its proxy movie first and then opens the editor.
    static func open(_ recent: Recent, atSourceSeconds: Double? = nil) {
        if recent.recording {
            RecorderNotice.outlets.note("“\(recent.title)” is still recording",
                                        "It opens once it stops: the red menu bar item, or tools recorder stop.")
            return
        }
        if let failure = recent.failure {
            RecorderNotice.failure("“\(recent.title)” did not record, so there is nothing to open.", more: failure)
            return
        }
        if recent.hasMovie {
            EditorWindows.shared.open(path: recent.folder.path, atSourceUs: atSourceSeconds.flatMap(RecorderRequest.microseconds))
            return
        }
        HubPerf.log("recorder: open frames-only \(recent.folder.path) through tools recorder edit")
        do {
            // `edit` makes proxy.mp4 for a frames-only recording, then opens the editor (there never was an `open`).
            try ToolsRunner.detached(["recorder", "edit", recent.folder.path]) { status, output in
                RecorderNotice.failure("“\(recent.title)” did not open: making its movie failed (exit \(status))",
                                       output: output, fallback: "tools recorder edit \(recent.folder.path)")
            }
        } catch {
            RecorderNotice.failure("“\(recent.title)” did not open.", more: error.localizedDescription)
        }
    }

    func install() {
        listenForSampleFailures()
        applyVisibility()
    }

    func applyVisibility() {
        guard MenuBarSettings.separateRecorder() else {
            if let item { NSStatusBar.system.removeStatusItem(item) }
            item = nil
            return
        }
        guard item == nil else { return }
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        // Its own visibility key (see LiveRecordingsStatusItem.installItem); the user can still hide it in System
        // Settings → Menu Bar, which sets that key.
        item.autosaveName = "genesistools.recorder"
        item.button?.image = NSImage(systemSymbolName: "record.circle", accessibilityDescription: "GenesisTools recorder")
        item.button?.setAccessibilityIdentifier("recorder-status-item")
        item.menu = makeMenu()
        self.item = item
        refresh()
        // A new item of this bundle can start hidden (macOS carries the bundle's earlier choice over); only a
        // choice saved under this item's own name is the user's, and that one stays.
        let saved = UserDefaults.standard.object(forKey: "NSStatusItem VisibleCC genesistools.recorder") != nil
        if !saved, !item.isVisible {
            item.isVisible = true
        }
        HubPerf.log("recorder: menu bar item installed (saved choice \(saved), visible \(item.isVisible))")
        // The bar lays the item out after this turn; look once it had time to.
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in self?.checkOnScreen() }
    }

    func makeMenu() -> NSMenu {
        let menu = NSMenu(title: "Recorder")
        menu.autoenablesItems = false
        menu.delegate = self
        displayedMenu = menu
        build(menu)
        return menu
    }

    /// A test door to the failure window without recording anything: while the defaults key `recorder.debug.notices`
    /// is on, the distributed notification `<namespace>.recorder.sampleFailure` shows a start failure built from the
    /// log file named in its `log` key (else a short made-up output). Off by default; nothing records.
    static let sampleFailureNotification = Notification.Name(NativePreview.namespace + ".recorder.sampleFailure")

    private func listenForSampleFailures() {
        DistributedNotificationCenter.default().addObserver(forName: Self.sampleFailureNotification, object: nil, queue: .main) { note in
            let log = note.userInfo?["log"] as? String
            MainActor.assumeIsolated {
                guard UserDefaults.standard.bool(forKey: "recorder.debug.notices") else { return }
                let output = log.flatMap { try? String(contentsOfFile: $0, encoding: .utf8) }
                    ?? "error: The sample failure printed one line."
                let failure = ToolsRunner.EarlyFailure(argv: ["recorder", "start", "--window", "1", "--camera"], status: 1,
                                                       output: output, logFile: log ?? "", logLine: log == nil ? nil : 1)
                HubPerf.log("recorder: sample failure from \(log ?? "the built-in text")")
                RecorderNotice.startFailed(failure) {
                    HubPerf.log("recorder: sample failure Try again pressed")
                }
            }
        }
    }

    enum Placement: String, Equatable {
        case shown
        /// The user hid it (System Settings → Menu Bar, or ⌘-drag off the bar): their choice, nothing to say.
        case hiddenByChoice
        /// `isVisible` says yes, but no window of it is on a screen: macOS keeps it off the bar (no room beside the
        /// notch, or the bar's own setting).
        case offScreen
    }

    nonisolated static func placement(itemVisible: Bool, window: CGRect?, windowShown: Bool, screens: [CGRect]) -> Placement {
        guard itemVisible else { return .hiddenByChoice }
        guard let window, windowShown, screens.contains(where: { $0.intersects(window) }) else { return .offScreen }
        return .shown
    }

    /// When macOS keeps this item off the bar, say so once and name the other ways into the capture picker.
    private func checkOnScreen(defaults: UserDefaults = .standard) {
        guard let item else { return }
        let window = item.button?.window
        let placement = Self.placement(itemVisible: item.isVisible, window: window?.frame,
                                       windowShown: window?.isVisible == true && window?.occlusionState.contains(.visible) == true,
                                       screens: NSScreen.screens.map(\.frame))
        HubPerf.log("recorder: menu bar item is \(placement.rawValue) (window \(window.map { "\($0.frame)" } ?? "none"))")
        let key = "recorder.statusItemOffScreenNoted"
        guard placement == .offScreen, !defaults.bool(forKey: key) else { return }
        defaults.set(true, forKey: key)
        let picker = RecorderShortcutBinding.load(.picker, defaults: defaults)
        let way = picker.enabled ? "with \(picker.chord.label) or from the widget" : "from the widget"
        RecorderNotice.outlets.note("The recorder's menu bar item is not on screen",
                                    "macOS keeps it off the bar (no room beside the notch, or System Settings → Menu Bar). "
                                        + "Open the capture picker \(way).")
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        build(menu)
        refresh()
    }

    private func build(_ menu: NSMenu) {
        menu.removeAllItems()
        let picker = row("Capture Picker…", symbol: "rectangle.dashed.badge.record", action: #selector(openPicker), key: "")
        let chord = RecorderShortcutBinding.load(.picker)
        picker.toolTip = chord.enabled ? "Also \(chord.chord.label) from any app" : "Its shortcut is off (Recorder Settings → Shortcuts, or the picker's Shortcuts)"
        menu.addItem(picker)
        // Each preset is named by the sound it records (UX quirk Q10: "with Audio" also turned the microphone on).
        let screen = row("Record Screen", symbol: "record.circle", action: #selector(recordScreen), key: "")
        screen.toolTip = "Records with the sound sources saved in the capture picker"
        menu.addItem(screen)
        let both = row("Record Screen with Microphone and System Audio", symbol: "mic.circle", action: #selector(recordScreenWithAudio), key: "")
        both.toolTip = "Turns both sound sources on for this recording"
        menu.addItem(both)
        let system = row("Record Screen with System Audio Only", symbol: "speaker.wave.2.circle", action: #selector(recordScreenWithSystemAudio), key: "")
        system.toolTip = "Records the Mac's sound and leaves the microphone off for this recording"
        menu.addItem(system)
        let drawn = row("Draw the Cursor in the Editor", symbol: nil, action: #selector(toggleDrawnCursor), key: "")
        drawn.state = Self.drawsCursor ? .on : .off
        drawn.toolTip = "Records without the system cursor; the editor draws it from the cursor track, smoothed and at any size. Off keeps the system cursor in the movie."
        menu.addItem(drawn)
        let keys = row("Record ⌘/⌃ Shortcuts", symbol: nil, action: #selector(toggleShortcuts), key: "")
        keys.state = Self.recordsShortcuts ? .on : .off
        keys.toolTip = "Keeps the shortcuts pressed with ⌘ or ⌃ for the editor's shortcut overlay. Plain typing is never kept."
        menu.addItem(keys)
        menu.addItem(.separator())
        menu.addItem(row("Open Recording…", symbol: "film", action: #selector(openRecording), key: "o"))
        menu.addItem(row("Recordings Library…", symbol: "square.grid.2x2", action: #selector(openLibrary), key: "l"))
        menu.addItem(row("Open Recordings Folder", symbol: "folder", action: #selector(openFolder), key: ""))
        let settings = row("Recorder Settings…", symbol: "gearshape", action: #selector(openSettings), key: ",")
        settings.toolTip = "Every recorder option in one place: recording, camera, shortcuts, the menu bar and the editor"
        menu.addItem(settings)
        menu.addItem(.separator())
        // The open editor windows: the editor face has no Dock tile of its own, so this is the sure way back to one.
        let editors = EditorWindows.shared.windows()
        if !editors.isEmpty {
            let header = NSMenuItem(title: "Editor Windows", action: nil, keyEquivalent: "")
            header.isEnabled = false
            menu.addItem(header)
            for editor in editors {
                let item = row(editor.title, symbol: "macwindow", action: #selector(bringEditor(_:)), key: "")
                item.representedObject = editor.number
                item.state = editor.isKey ? .on : .off
                item.toolTip = "Brings this editor window to the front"
                menu.addItem(item)
            }
            menu.addItem(.separator())
        }
        let recentMenu = NSMenu(title: "Recent")
        recentMenu.autoenablesItems = false
        let recentRow = NSMenuItem(title: "Recent", action: nil, keyEquivalent: "")
        recentRow.submenu = recentMenu
        menu.addItem(recentRow)
        // A recording trashed from a Recent row (or the library) comes back from here, as the library's strip does.
        shownPutBack = RecordingActions.trash.last
        if let trashed = shownPutBack {
            let back = row("Put Back “\(trashed.title)”", symbol: "arrow.uturn.backward", action: #selector(putBackTrashed), key: "")
            back.toolTip = "Moves it from the Trash back to \(trashed.from.deletingLastPathComponent().path)"
            recentMenu.addItem(back)
            recentMenu.addItem(.separator())
        }
        if recents.isEmpty {
            let empty = NSMenuItem(title: "No recent recordings", action: nil, keyEquivalent: "")
            empty.isEnabled = false
            recentMenu.addItem(empty)
        } else {
            for recent in recents.prefix(6) {
                let row = NSMenuItem(title: recent.title, action: #selector(openRecent(_:)), keyEquivalent: "")
                row.target = self
                row.representedObject = recent.folder.path
                if recent.isMeeting { row.title = "\(recent.title) (meeting)" }
                row.image = recent.thumbnail.flatMap { thumbnails[$0] } ?? NSImage(systemSymbolName: "video", accessibilityDescription: nil)
                row.toolTip = "\(recent.folder.lastPathComponent)\(recent.hasMovie ? "" : " (frames only)")"
                row.isEnabled = true
                if recent.recording {
                    row.title = "\(recent.title) (recording)"
                    row.toolTip = "Still recording; stop it from the red menu bar item or with tools recorder stop"
                    row.isEnabled = false
                    recentMenu.addItem(row)
                    continue
                }
                if Self.recentActions {
                    // A row with a submenu opens it on hover; Open in Editor is its first entry.
                    row.submenu = MenuButtonPresenter.menu(RecordingActions.menuItems(for: recent) { [weak self] action in
                        self?.performRecent(action, recent)
                    })
                }
                recentMenu.addItem(row)
            }
        }
        let actions = row("Quick Actions in Recent", symbol: nil, action: #selector(toggleRecentActions), key: "")
        actions.state = Self.recentActions ? .on : .off
        actions.toolTip = "Each recent recording opens a menu: open, copy the movie or a GIF, show in Finder, rename, its meeting, Trash. Off, a click opens the editor."
        menu.addItem(actions)
        menu.addItem(.separator())
        let quit = row("Quit Recorder", symbol: nil, action: #selector(quit), key: "q")
        if AppParts.isLinked("widget"), MenuBarSettings.separateRecorder() {
            quit.toolTip = "While the separate Recorder item is on, the running widget restarts Recorder after it quits."
        }
        menu.addItem(quit)
    }

    private func row(_ title: String, symbol: String?, action: Selector, key: String) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        item.target = self
        item.isEnabled = true
        if let symbol { item.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil) }
        return item
    }

    /// Reads the library on a background queue: the newest folders first, each with its first frame or movie poster.
    private func refresh() {
        guard !reading else { return }
        reading = true
        let folders = Self.recordingFolders
        DispatchQueue.global(qos: .userInitiated).async {
            let list = Self.readRecents(folders)
            var images: [URL: NSImage] = [:]
            for recent in list.prefix(6) {
                if let url = recent.thumbnail, let image = Self.thumbnail(url) { images[url] = image }
            }
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    self.reading = false
                    self.thumbnails.merge(images) { $1 }
                    guard list != self.recents else { return }
                    self.recents = list
                    if let menu = self.displayedMenu { self.build(menu) }
                }
            }
        }
    }

    nonisolated static func readRecents(_ folders: [URL]) -> [Recent] {
        let live = liveFolders()
        return folders.flatMap {
            readRecents($0, isMeeting: $0.standardizedFileURL == meetingsFolder.standardizedFileURL, liveFolders: live)
        }
        .sorted { $0.started > $1.started }
    }

    nonisolated static func readRecents(_ folder: URL, isMeeting: Bool = false, liveFolders: Set<String> = []) -> [Recent] {
        let manager = FileManager.default
        let names = (try? manager.contentsOfDirectory(atPath: folder.path)) ?? []
        var list: [Recent] = []
        for name in names {
            let dir = folder.appendingPathComponent(name, isDirectory: true)
            let manifest = dir.appendingPathComponent("recording.json")
            guard let data = try? Data(contentsOf: manifest),
                  let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { continue }
            let started = (root["startedAt"] as? String).flatMap { ISO8601DateFormatter.withFraction.date(from: $0) }
                ?? ((try? manager.attributesOfItem(atPath: manifest.path)[.modificationDate]) as? Date) ?? .distantPast
            let movie = RecordingMovie.own(in: dir)
            let hasMovie = movie != nil
            let firstFrame = ((root["frames"] as? [[String: Any]])?.first?["file"] as? String).map { dir.appendingPathComponent($0) }
            let settings = root["settings"] as? [String: Any]
            let video = settings?["video"] as? [String: Any]
            let failure = !hasMovie && settings?["outcome"] as? String == "failed"
                ? (root["warnings"] as? [String])?.first ?? "The recording failed before it recorded anything"
                : nil
            // A frames or meeting recording writes no settings.video.durationMs: its movie (the proxy) names the length.
            let durationMs = (video?["durationMs"] as? NSNumber)?.doubleValue ?? movie.flatMap(RecordingMovie.lengthMs)
            let open = ReviewComments.read(dir.appendingPathComponent("comments.jsonl")).filter { !$0.isResolved }
            list.append(Recent(folder: dir, title: (root["title"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? name,
                               started: started, thumbnail: movie ?? firstFrame, hasMovie: hasMovie,
                               edited: manager.fileExists(atPath: dir.appendingPathComponent("edit.json").path),
                               durationMs: durationMs, isMeeting: isMeeting,
                               openComments: open.count, firstOpenCommentUs: open.first?.atUs, failure: failure,
                               recording: liveFolders.contains(dir.standardizedFileURL.path)))
        }
        return list.sorted { $0.started > $1.started }
    }

    /// Frames of a movie at the given seconds, each drawn like `thumbnail` (one generator for all of them).
    nonisolated static func frames(_ url: URL, size: NSSize, radius: CGFloat, at seconds: [Double]) -> [NSImage] {
        let generator = AVAssetImageGenerator(asset: AVURLAsset(url: url))
        let pixels = max(size.width, size.height) * 2
        generator.maximumSize = CGSize(width: pixels, height: pixels)
        generator.appliesPreferredTrackTransform = true
        generator.requestedTimeToleranceBefore = CMTime(seconds: 0.5, preferredTimescale: 600)
        generator.requestedTimeToleranceAfter = CMTime(seconds: 0.5, preferredTimescale: 600)
        return seconds.compactMap { second in
            guard let cg = try? generator.copyCGImage(at: CMTime(seconds: second, preferredTimescale: 600), actualTime: nil) else { return nil }
            let image = NSImage(size: size)
            image.lockFocus()
            NSBezierPath(roundedRect: NSRect(origin: .zero, size: size), xRadius: radius, yRadius: radius).addClip()
            NSImage(cgImage: cg, size: size).draw(in: NSRect(origin: .zero, size: size))
            image.unlockFocus()
            return image
        }
    }

    /// A frame of a movie (`atSeconds`, the first by default), or a frame image, drawn into `size` points with rounded
    /// corners (3× pixels).
    nonisolated static func thumbnail(_ url: URL, size: NSSize = NSSize(width: 44, height: 28), radius: CGFloat = 4,
                                      atSeconds: Double = 0) -> NSImage? {
        var cg: CGImage?
        let pixels = max(size.width, size.height) * 3
        if url.pathExtension == "mp4" || url.pathExtension == "mov" {
            let generator = AVAssetImageGenerator(asset: AVURLAsset(url: url))
            generator.maximumSize = CGSize(width: pixels, height: pixels)
            generator.appliesPreferredTrackTransform = true
            generator.requestedTimeToleranceBefore = CMTime(seconds: 1, preferredTimescale: 600)
            generator.requestedTimeToleranceAfter = CMTime(seconds: 1, preferredTimescale: 600)
            cg = try? generator.copyCGImage(at: CMTime(seconds: atSeconds, preferredTimescale: 600), actualTime: nil)
                ?? generator.copyCGImage(at: .zero, actualTime: nil)
        } else if let source = CGImageSourceCreateWithURL(url as CFURL, nil) {
            cg = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceThumbnailMaxPixelSize: pixels,
            ] as CFDictionary)
        }
        guard let cg else { return nil }
        let image = NSImage(size: size)
        image.lockFocus()
        NSBezierPath(roundedRect: NSRect(origin: .zero, size: size), xRadius: radius, yRadius: radius).addClip()
        NSImage(cgImage: cg, size: size).draw(in: NSRect(origin: .zero, size: size))
        image.unlockFocus()
        return image
    }

    // MARK: - Actions

    /// On (the default): a recording leaves the system cursor out and the editor draws it (`tools recorder start`
    /// without `--system-cursor`).
    static let drawCursorKey = "recorder.record.drawCursor"
    static var drawsCursor: Bool { UserDefaults.standard.object(forKey: drawCursorKey) as? Bool ?? true }

    @objc private func toggleDrawnCursor() {
        UserDefaults.standard.set(!Self.drawsCursor, forKey: Self.drawCursorKey)
    }

    /// On (the default): a recording keeps the ⌘/⌃ shortcuts (`--no-shortcuts` when off).
    static let recordShortcutsKey = "recorder.record.shortcuts"
    static var recordsShortcuts: Bool { UserDefaults.standard.object(forKey: recordShortcutsKey) as? Bool ?? true }

    @objc private func toggleShortcuts() {
        UserDefaults.standard.set(!Self.recordsShortcuts, forKey: Self.recordShortcutsKey)
    }

    /// On (the default): each Recent row opens a submenu of quick actions; off, a click on the row opens the editor.
    static let recentActionsKey = "recorder.menu.recentActions"
    static var recentActions: Bool { UserDefaults.standard.object(forKey: recentActionsKey) as? Bool ?? true }

    @objc private func toggleRecentActions() {
        UserDefaults.standard.set(!Self.recentActions, forKey: Self.recentActionsKey)
    }

    /// A quick action's outcome from the menu: a failure is a note under the item (or an alert, Settings → Recorder),
    /// a GIF in the making shows an hourglass on the item until it is copied, and a change reads the list again.
    private func report(_ outcome: RecordingActions.Outcome) {
        switch outcome {
        case let .working(text):
            item?.button?.image = NSImage(systemSymbolName: "hourglass", accessibilityDescription: text)
            item?.button?.toolTip = text
        case .notice:
            item?.button?.image = NSImage(systemSymbolName: "record.circle", accessibilityDescription: "GenesisTools recorder")
            item?.button?.toolTip = nil
        case let .failed(text):
            item?.button?.image = NSImage(systemSymbolName: "record.circle", accessibilityDescription: "GenesisTools recorder")
            item?.button?.toolTip = nil
            RecorderNotice.failure(text)
        case .trashed, .renamed:
            refresh()
        }
    }

    @objc private func recordScreen() { run(.recordScreen) }
    @objc private func recordScreenWithAudio() { run(.recordScreenWithAudio) }
    @objc private func recordScreenWithSystemAudio() { run(.recordScreenWithSystemAudio) }
    @objc private func openPicker() { run(.picker) }

    enum Command: UInt8, Sendable {
        /// The raw values cross the menu socket between processes, so a new command goes at the end.
        case recordScreen = 1, recordScreenWithAudio, picker, openRecording, library, quit, recordScreenWithSystemAudio
    }

    func run(_ command: Command) {
        if routesToRecorder {
            RecorderMenuIPC.send(command)
            return
        }
        switch command {
        case .recordScreen: startRecording(sound: .saved)
        case .recordScreenWithAudio: startRecording(sound: .microphoneAndSystem)
        case .recordScreenWithSystemAudio: startRecording(sound: .systemOnly)
        case .picker: CapturePicker.shared.show()
        case .openRecording: chooseRecording()
        case .library: LibraryWindow.shared.show(focus: true)
        case .quit:
            RecorderMenuIPC.unlinkOwnSocket()
            FaceLifecycle.recorderExiting(code: 0)
            exit(0)
        }
    }

    /// Open the setup bar with the menu's sources. Record confirms the draft.
    func startRecording(sound: SoundPreset) {
        CapturePicker.shared.show(preset: Self.menuOptions(sound: sound, saved: .load()))
    }

    /// The sound of a Record Screen row: the sources saved in the picker, both sources, or the Mac's sound alone.
    enum SoundPreset: Equatable, Sendable {
        case saved, microphoneAndSystem, systemOnly
    }

    /// The saved options with the row's sound: the other choices (countdown, camera, frame rate) stay as saved.
    nonisolated static func menuOptions(sound: SoundPreset, saved: CaptureOptions) -> CaptureOptions {
        var options = saved
        switch sound {
        case .saved: break
        case .microphoneAndSystem:
            options.systemAudio = true
            options.microphone = true
        case .systemOnly:
            options.systemAudio = true
            options.microphone = false
        }
        return options
    }

    /// Retain this start's stdout: its started line identifies the socket, and its result confirms finalization.
    func startRecording(arguments args: [String], onLines: @escaping @MainActor ([String]) -> Void,
                        onExit: @escaping @MainActor (Int32, String) -> Void) throws -> DetachedToolsJob {
        HubPerf.log("recorder: start \(args.joined(separator: " "))")
        // Files keep the recorder alive if the face exits; a pipe would break on its next elapsed event.
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("recorder-start-" + UUID().uuidString)
        let (record, process) = try DetachedToolsJob.start(bridge: ToolsBridge(binaryPath: ToolsBridge.defaultBinaryPath()),
                                                          subcommand: "recorder", args: Array(args.dropFirst()),
                                                          outputPath: folder.appendingPathComponent("events.jsonl").path,
                                                          errorPath: folder.appendingPathComponent("stderr.log").path)
        do {
            return try DetachedToolsJob(record: record, process: process, onLines: onLines) { exit in
                let status = exit.status ?? -1
                onExit(status, exit.stderr)
                if status != 0, !exit.stopped {
                    let failure = ToolsRunner.EarlyFailure(argv: args, status: status, output: exit.stderr,
                                                           logFile: record.errorPath, logLine: 1)
                    RecorderNotice.startFailed(failure, retry: nil)
                } else {
                    try? FileManager.default.removeItem(at: folder)
                }
            }
        } catch {
            if process.isRunning { process.terminate() }
            throw error
        }
    }

    @objc private func openRecording() { run(.openRecording) }

    private func chooseRecording() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = true
        panel.allowedContentTypes = [.movie, .mpeg4Movie, .quickTimeMovie, .json, .folder]
        panel.directoryURL = Self.libraryFolder
        NSApp.activate(ignoringOtherApps: true)
        guard panel.runModal() == .OK, let url = panel.url else { return }
        EditorWindows.shared.open(path: url.path)
    }

    @objc private func openRecent(_ sender: NSMenuItem) {
        guard let path = sender.representedObject as? String, let recent = recents.first(where: { $0.folder.path == path }) else { return }
        performRecent(.open, recent)
    }

    private func performRecent(_ action: RecordingAction, _ recent: Recent) {
        if routesToRecorder, action == .open || action == .firstComment, recent.hasMovie, !recent.recording {
            var argv = ["--recorder", "--edit", recent.folder.path]
            if action == .firstComment, let at = recent.firstOpenCommentUs {
                argv += ["--at-source-seconds", String(Double(at) / 1_000_000)]
            }
            FaceLaunch.start(argv, activates: false) { error in
                RecorderNotice.failure("The recording did not open.", more: error.localizedDescription)
            }
            return
        }
        RecordingActions.run(action, recent) { [weak self] in self?.report($0) }
    }

    @objc private func openLibrary() { run(.library) }

    @objc private func bringEditor(_ sender: NSMenuItem) {
        guard let number = sender.representedObject as? Int else { return }
        EditorWindows.shared.bringForward(windowNumber: number)
    }

    /// Put Back from the Recent list: the same move the library's strip makes, of the recording the row names. A
    /// recording trashed while the menu stayed open does not take its place.
    @objc private func putBackTrashed() {
        guard let shown = shownPutBack else { return }
        do {
            if try RecordingActions.trash.putBack(shown) == nil, let now = RecordingActions.trash.last {
                HubPerf.log("recorder.menu: put back \(shown.from.path) skipped: \(now.from.path) was trashed after the menu opened")
                RecorderNotice.failure("“\(shown.title)” was not put back: “\(now.title)” went to the Trash after the menu opened. Open the menu again to put it back.")
            }
        } catch {
            HubPerf.log("recorder.menu: put back \(shown.from.path) failed: \(error.localizedDescription)")
            RecorderNotice.failure(RecordingTrash.failureMessage(shown, error))
        }
        refresh()
    }

    @objc private func openSettings() {
        FeatureSettingsLaunch.open(pageID: RecorderSettingsPlugin.recordingPageID)
    }

    /// The item's button on screen, for the failure note under it; nil while the item is hidden.
    var statusItemFrame: CGRect? {
        guard let item, item.isVisible, let window = item.button?.window, window.isVisible else { return nil }
        return window.frame
    }

    @objc private func openFolder() {
        try? FileManager.default.createDirectory(at: Self.libraryFolder, withIntermediateDirectories: true)
        PathOpener.finder(Self.libraryFolder.path)
    }

    @objc private func quit() { run(.quit) }
}

extension ISO8601DateFormatter {
    nonisolated(unsafe) static let withFraction: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
}
