import AppKit
import AVFoundation
import SwiftUI
import UniformTypeIdentifiers

// GenesisTools --readout [--analysis <id>] [--no-activate]
//   The Readout window: what was measured in a video, each value with its rule and its error. One per login session: a
//   later launch hands its request to the running one and exits.
// GenesisTools --readout … --snapshot <png> [--fixture <json>] [--movie <file>]
//                       [--show empty|new|measuring|failed|gone|changed|clues|report] [--light] [--width <pt>] [--height <pt>]
//   Draws the window off screen into a PNG, then exits. The fixture is an answer of the service's `view`, and `--movie` a
//   film for its picture; without a fixture the service answers. Nothing is measured, nothing plays and nothing sounds.

struct ReadoutRequest: Equatable {
    enum Show: String { case empty, new, measuring, failed, gone, changed, clues, report }

    var analysis: String?
    var activates = true
    var snapshot: String?
    var fixture: String?
    var movie: String?
    var show: Show?
    var isLight = false
    var size = NSSize(width: 1240, height: 800)

    init(_ args: [String]) {
        snapshot = NativeStaging.snapshotPath(args)
        func value(_ flag: String) -> String? {
            guard let at = args.firstIndex(of: flag), args.indices.contains(at + 1) else { return nil }
            return args[at + 1]
        }
        analysis = value("--analysis")
        activates = !args.contains("--no-activate")
        fixture = value("--fixture")
        movie = value("--movie")
        show = value("--show").flatMap(Show.init(rawValue:))
        isLight = args.contains("--light")
        size.width = value("--width").flatMap(Double.init).map { CGFloat($0) } ?? size.width
        size.height = value("--height").flatMap(Double.init).map { CGFloat($0) } ?? size.height
    }
}

private let readoutInstance = SingleInstance(
    name: "readout", lockFile: NativePreview.hubFile("readout.lock"), notificationPrefix: NativePreview.requestPrefix("readout"),
    retryHint: "close the Readout window, then try again.", log: { HubPerf.log($0) }
)

package func runReadoutWindow(_ args: [String]) -> Never {
    let request = ReadoutRequest(args)
    if let path = request.snapshot { runReadoutSnapshot(request, to: path) }
    if !readoutInstance.claim() { exit(readoutInstance.forward(args) ? 0 : 1) }
    MainActor.assumeIsolated {
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)
        let face = ReadoutWindow(model: ReadoutModel(backend: LiveReadout()))
        app.delegate = face
        app.mainMenu = face.menu()
        HangWatch.start()
        readoutInstance.serve { forwarded in MainActor.assumeIsolated { face.show(ReadoutRequest(forwarded)) } }
        face.show(request)
        face.model.start()
        app.run()
    }
    exit(0)
}

/// Takes the keys that no control wanted: Space plays, and the arrows go by a second.
private final class ReadoutKeyWindow: NSWindow {
    var model: ReadoutModel?

    override func keyDown(with event: NSEvent) {
        guard let model, model.player.file != nil, event.modifierFlags.isDisjoint(with: [.command, .option, .control]) else { return super.keyDown(with: event) }
        switch event.keyCode {
        case 49: model.player.toggle()
        case 123: model.go(to: model.player.second - 1)
        case 124: model.go(to: model.player.second + 1)
        default: super.keyDown(with: event)
        }
    }
}

@MainActor
final class ReadoutWindow: NSObject, NSWindowDelegate, NSApplicationDelegate, NSMenuItemValidation {
    static let minimumSize = NSSize(width: 920, height: 540)

    let model: ReadoutModel
    private let window: NSWindow

    init(model: ReadoutModel) {
        self.model = model
        window = Self.makeWindow(model: model, size: ReadoutRequest([]).size)
        super.init()
        window.delegate = self
        window.setFrameAutosaveName("GenesisToolsReadout")
    }

    static func makeWindow(model: ReadoutModel, size: NSSize) -> NSWindow {
        let window = ReadoutKeyWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                                      backing: .buffered, defer: false)
        window.model = model
        window.title = "Readout"
        window.isReleasedWhenClosed = false
        window.toolbarStyle = .unified
        let hosting = NSHostingView(rootView: ReadoutWindowView(model: model).titlebarZone())
        // The reader sets the size; with the default options the content's height grew the window.
        hosting.sizingOptions = []
        hosting.sceneBridgingOptions = [.toolbars, .title]
        window.contentView = hosting
        window.minSize = minimumSize
        window.center()
        return window
    }

    func show(_ request: ReadoutRequest) {
        if let analysis = request.analysis { Task { await model.choose(analysis) } }
        guard request.activates else { return window.orderBack(nil) }
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
    }

    func windowWillResize(_ sender: NSWindow, to size: NSSize) -> NSSize {
        NSSize(width: max(size.width, Self.minimumSize.width), height: max(size.height, Self.minimumSize.height))
    }

    /// The service goes on with a measurement, so nothing is lost with the window.
    func windowWillClose(_ notification: Notification) {
        model.player.pause()
        DispatchQueue.main.async { [window] in if !window.isVisible, !window.isMiniaturized { NSApp.terminate(nil) } }
    }

    func applicationShouldHandleReopen(_ app: NSApplication, hasVisibleWindows: Bool) -> Bool {
        if !hasVisibleWindows { window.makeKeyAndOrderFront(nil) }
        return true
    }

    func application(_ application: NSApplication, open urls: [URL]) { Task { await model.add(urls.filter(ReadoutWindowView.isMovie)) } }

    static func chooseMovies(for model: ReadoutModel) {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.movie]
        panel.allowsMultipleSelection = true
        panel.prompt = "Add"
        panel.message = "The video stays where it is. Nothing is measured before you say so."
        let take = { (answer: NSApplication.ModalResponse) in
            guard answer == .OK else { return }
            Task { await model.add(panel.urls) }
        }
        if let window = NSApp.keyWindow { panel.beginSheetModal(for: window, completionHandler: take) } else { take(panel.runModal()) }
    }

    // MARK: - The menu

    @objc private func add(_ sender: Any?) { Self.chooseMovies(for: model) }
    @objc private func toggleDetails(_ sender: Any?) { model.showsInspector.toggle() }
    @objc private func toggleFollow(_ sender: Any?) { model.follows.toggle() }
    @objc private func togglePlayChosen(_ sender: Any?) { model.playsChosen.toggle() }
    @objc private func zoomIn(_ sender: Any?) { model.zoom(by: 1.4) }
    @objc private func zoomOut(_ sender: Any?) { model.zoom(by: 0.7) }
    @objc private func zoomFit(_ sender: Any?) { model.fitTimeline() }
    @objc private func playOrPause(_ sender: Any?) { model.player.toggle() }
    @objc private func momentBefore(_ sender: Any?) { model.step(-1) }
    @objc private func momentAfter(_ sender: Any?) { model.step(1) }
    @objc private func remove(_ sender: Any?) { model.asksToRemove = model.analyses?.first { $0.id == model.chosen } }
    @objc private func measure(_ sender: Any?) { Task { await model.begin(.run) } }
    @objc private func stop(_ sender: Any?) { Task { await model.stop() } }
    @objc private func askModel(_ sender: Any?) {
        (model.tab, model.showsInspector) = (.report, true)
        Task { await model.begin(.conclude) }
    }
    @objc private func makeReport(_ sender: Any?) {
        (model.tab, model.showsInspector) = (.report, true)
        Task { await model.makeReport() }
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        let isMeasured = model.data?.isMeasured == true
        switch item.action {
        case #selector(toggleDetails(_:)):
            item.title = model.showsInspector ? "Hide Details" : "Show Details"
            return true
        case #selector(toggleFollow(_:)):
            item.state = model.follows ? .on : .off
            return true
        case #selector(togglePlayChosen(_:)):
            item.state = model.playsChosen ? .on : .off
            return true
        case #selector(playOrPause(_:)):
            item.title = model.player.isPlaying ? "Pause" : "Play"
            return model.player.file != nil
        case #selector(zoomIn(_:)), #selector(zoomOut(_:)), #selector(zoomFit(_:)): return isMeasured
        case #selector(momentBefore(_:)): return model.canStep(-1)
        case #selector(momentAfter(_:)): return model.canStep(1)
        case #selector(remove(_:)): return model.chosen != nil && !model.isRunning
        case #selector(measure(_:)):
            item.title = isMeasured ? "Measure Again" : "Measure"
            return model.data.map { $0.movie.state != .gone } == true && !model.isRunning
        case #selector(stop(_:)): return model.isRunning
        case #selector(askModel(_:)): return isMeasured && !model.isRunning
        case #selector(makeReport(_:)): return isMeasured && !model.isWriting
        default: return true
        }
    }

    func menu(appName: String = "GenesisTools") -> NSMenu {
        let bar = NSMenu()
        @discardableResult
        func add(_ menu: NSMenu, _ title: String, _ action: Selector, _ key: String, _ target: AnyObject? = nil, _ flags: NSEvent.ModifierFlags = .command) -> NSMenuItem {
            let item = menu.addItem(withTitle: title, action: action, keyEquivalent: key)
            (item.target, item.keyEquivalentModifierMask) = (target, flags)
            return item
        }
        func put(_ menu: NSMenu) { bar.addItem(withTitle: menu.title, action: nil, keyEquivalent: "").submenu = menu }

        let app = NSMenu(title: appName)
        add(app, "About \(appName)", #selector(NSApplication.orderFrontStandardAboutPanel(_:)), "")
        app.addItem(.separator())
        add(app, "Hide \(appName)", #selector(NSApplication.hide(_:)), "h")
        add(app, "Quit Readout", #selector(NSApplication.terminate(_:)), "q")
        put(app)

        let file = NSMenu(title: "File")
        add(file, "Add a Video…", #selector(self.add(_:)), "o", self)
        file.addItem(.separator())
        add(file, "Measure", #selector(measure(_:)), "r", self)
        add(file, "Stop", #selector(stop(_:)), ".", self)
        add(file, "Ask a Model", #selector(askModel(_:)), "", self)
        add(file, "Make the Report", #selector(makeReport(_:)), "r", self, [.command, .shift])
        file.addItem(.separator())
        add(file, "Remove from the List…", #selector(remove(_:)), "", self)
        add(file, "Close Window", #selector(NSWindow.performClose(_:)), "w")
        put(file)

        bar.addItem(StandardEditing.menuItem())

        let view = NSMenu(title: "View")
        add(view, "Hide Details", #selector(toggleDetails(_:)), "i", self, [.command, .option])
        view.addItem(.separator())
        add(view, "Show Less Time", #selector(zoomIn(_:)), "=", self)
        add(view, "Show More Time", #selector(zoomOut(_:)), "-", self)
        add(view, "Show All That Was Measured", #selector(zoomFit(_:)), "0", self)
        put(view)

        let playback = NSMenu(title: "Playback")
        add(playback, "Play", #selector(playOrPause(_:)), "p", self)
        add(playback, "Moment Before", #selector(momentBefore(_:)), "[", self)
        add(playback, "Next Moment", #selector(momentAfter(_:)), "]", self)
        playback.addItem(.separator())
        add(playback, "Details Follow What Plays", #selector(toggleFollow(_:)), "", self)
        add(playback, "Play a Moment When It Is Chosen", #selector(togglePlayChosen(_:)), "", self)
        put(playback)

        let windows = NSMenu(title: "Window")
        add(windows, "Minimize", #selector(NSWindow.performMiniaturize(_:)), "m")
        add(windows, "Zoom", #selector(NSWindow.performZoom(_:)), "")
        put(windows)
        return bar
    }
}

// MARK: - Pictures

private func runReadoutSnapshot(_ request: ReadoutRequest, to path: String) -> Never {
    func stop(_ words: String) -> Never {
        FileHandle.standardError.write(Data("readout snapshot failed: \(words)\n".utf8))
        exit(1)
    }
    MainActor.assumeIsolated {
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.prohibited)
        Task {
            let backend: any ReadoutBackend
            do { backend = try request.fixture.map { try FixtureReadout(file: URL(fileURLWithPath: $0), show: request.show) } ?? LiveReadout() } catch { stop("\(error)") }
            // A picture never changes what the real window opens with. A path as the name, so no file stays in Preferences.
            let suite = FileManager.default.temporaryDirectory.appendingPathComponent("readout-snapshot-\(UUID().uuidString)").path
            let model = ReadoutModel(backend: backend, defaults: UserDefaults(suiteName: suite) ?? .standard)
            if request.fixture != nil { model.movieFile = { movie in movie.state == .gone ? nil : request.movie.map { URL(fileURLWithPath: $0) } } }
            model.player.av.isMuted = true
            let window = ReadoutWindow.makeWindow(model: model, size: request.size)
            window.appearance = NSAppearance(named: request.isLight ? .aqua : .darkAqua)
            window.orderInForSnapshot()
            await model.readAll()
            if let analysis = request.analysis { await model.choose(analysis) }
            model.pretend(request.show)
            try? await Task.sleep(for: .milliseconds(1500))
            guard let capture = await WindowSnapshot.capture(window), let png = capture.image.representation(using: .png, properties: [:]) else { stop("the window could not be drawn") }
            do { try png.write(to: URL(fileURLWithPath: path)) } catch { stop(error.localizedDescription) }
            let failure = [model.viewFailure, model.listFailure, model.problem].compactMap { $0 }.first.map { "\nit shows a failure: \($0.headline) \($0.log)" } ?? ""
            FileHandle.standardError.write(Data("readout snapshot: \(path) by \(capture.method)\(failure)\n".utf8))
            exit(0)
        }
        NSApp.run()
    }
    exit(0)
}

extension ReadoutModel {
    /// The states that a click, a run or a failure makes.
    func pretend(_ show: ReadoutRequest.Show?) {
        if data?.isMeasured == true, moments.count > 2 { choose(moment: moments[2].id) }
        switch show {
        case .measuring: pretend(run: .init(analysis: chosen ?? "", kind: .run, state: .running, message: "Reading the voice", share: 0.4))
        case .failed: pretend(problem: .unexpected("The sensors of the app did not start", outcome: "The video could not be measured", action: "measuring a video", area: "readout", app: .launch))
        case .clues: self.show(clue: "pitch")
        case .report: tab = .report
        case .empty, .new, .gone, .changed, nil: break
        }
    }
}
