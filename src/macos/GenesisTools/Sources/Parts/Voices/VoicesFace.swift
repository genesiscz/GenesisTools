import AppKit
import SwiftUI

// GenesisTools --voices [--place new|recordings|settings|voice:<id>] [--no-activate]
//   The Voices window: learn a voice from a recording of a person, hear it, and choose which profiles of `tools say`
//   speak with it. Clips and every other tool take the voices from the same place. One per login session: a later launch
//   hands its request to the running one and exits.
// GenesisTools --voices … --snapshot <png> [--fixture <json>] [--show recording|taken|making|failed|loading|sending|copying] [--light]
//                       [--width <pt>] [--height <pt>]
//   Draws the window off screen into a PNG, then exits. With `--fixture` (an answer of `voices.state`) no service is
//   asked. No microphone opens and nothing sounds. `sending` and `copying` open the two questions before something leaves
//   this Mac, with the words of the `asks.json` beside the fixture.

struct VoicesRequest: Equatable {
    enum Show: String { case recording, taken, making, failed, loading, sending, copying }

    var place: VoicesModel.Place?
    var activates = true
    var snapshot: String?
    var fixture: String?
    var show: Show?
    var isLight = false
    var size = NSSize(width: 860, height: 760)

    init(_ args: [String]) {
        snapshot = NativeStaging.snapshotPath(args)
        func value(_ flag: String) -> String? {
            guard let at = args.firstIndex(of: flag), args.indices.contains(at + 1) else { return nil }
            return args[at + 1]
        }
        switch value("--place") {
        case "new": place = .new
        case "recordings": place = .recordings
        case "settings": place = .settings
        case let word? where word.hasPrefix("voice:"): place = .voice(String(word.dropFirst(6)))
        default: break
        }
        activates = !args.contains("--no-activate")
        fixture = value("--fixture")
        show = value("--show").flatMap(Show.init(rawValue:))
        isLight = args.contains("--light")
        size.width = value("--width").flatMap(Double.init).map { CGFloat($0) } ?? size.width
        size.height = value("--height").flatMap(Double.init).map { CGFloat($0) } ?? size.height
    }
}

private let voicesInstance = SingleInstance(
    name: "voices", lockFile: NativePreview.hubFile("voices.lock"), notificationPrefix: NativePreview.requestPrefix("voices"),
    retryHint: "close the Voices window, then try again.", log: { HubPerf.log($0) }
)

package func runVoicesWindow(_ args: [String]) -> Never {
    let request = VoicesRequest(args)
    if let path = request.snapshot { runVoicesSnapshot(request, to: path) }
    if !voicesInstance.claim() { exit(voicesInstance.forward(args) ? 0 : 1) }
    MainActor.assumeIsolated {
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)
        let face = VoicesWindow(model: VoicesModel(client: LiveVoicesClient()))
        app.delegate = face
        app.mainMenu = face.menu()
        HangWatch.start()
        voicesInstance.serve { forwarded in MainActor.assumeIsolated { face.show(VoicesRequest(forwarded)) } }
        face.model.start()
        face.show(request)
        app.run()
    }
    exit(0)
}

@MainActor
final class VoicesWindow: NSObject, NSWindowDelegate, NSApplicationDelegate {
    static let minimumSize = NSSize(width: 700, height: 480)

    let model: VoicesModel
    private let window: NSWindow

    init(model: VoicesModel) {
        self.model = model
        window = Self.makeWindow(model: model, size: VoicesRequest([]).size)
        super.init()
        window.delegate = self
        window.setFrameAutosaveName("GenesisToolsVoices")
        model.madeOrNot = { [weak self] in self?.endWhenClosed() }
    }

    static func makeWindow(model: VoicesModel, size: NSSize) -> NSWindow {
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                              backing: .buffered, defer: false)
        window.title = "Voices"
        window.isReleasedWhenClosed = false
        window.toolbarStyle = .unified
        let hosting = NSHostingView(rootView: VoicesView(model: model).titlebarZone())
        // The reader sets the size; with the default options the content's height grew the window.
        hosting.sizingOptions = []
        window.contentView = hosting
        window.minSize = minimumSize
        window.center()
        return window
    }

    func show(_ request: VoicesRequest) {
        if let place = request.place { model.go(place) }
        guard request.activates else { return window.orderBack(nil) }
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
    }

    func windowWillResize(_ sender: NSWindow, to size: NSSize) -> NSSize {
        NSSize(width: max(size.width, Self.minimumSize.width), height: max(size.height, Self.minimumSize.height))
    }

    func windowDidBecomeKey(_ notification: Notification) { Task { await model.read() } }

    func windowDidChangeOcclusionState(_ notification: Notification) { model.isSeen = window.occlusionState.contains(.visible) }

    // MARK: - The end

    /// A recording that no voice was made from is in memory only, so it is gone with the window.
    var losesRecording: Bool {
        if model.recorder.isRecording { return true }
        if case .recorded = model.take { return !model.isMaking }
        return false
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard losesRecording else { return true }
        ask("Throw the recording away?", "No voice was made from it, and it is not saved.", "Throw it away") { [window] in window.close() }
        return false
    }

    func windowWillClose(_ notification: Notification) {
        model.dropTake()
        endWhenClosed()
    }

    /// A voice that is being made, or a load, ends when the process ends, so the process stays for it and goes afterwards.
    private func endWhenClosed() {
        // The window still counts as visible while it closes.
        DispatchQueue.main.async { [self] in if !window.isVisible, !window.isMiniaturized, !model.isMaking, !model.isLoading { NSApp.terminate(nil) } }
    }

    func applicationShouldTerminate(_ app: NSApplication) -> NSApplication.TerminateReply {
        guard model.isMaking || model.isLoading else {
            guard window.isVisible, losesRecording else { return .terminateNow }
            window.performClose(nil)
            return .terminateCancel
        }
        window.makeKeyAndOrderFront(nil)
        let (question, words) = model.isMaking
            ? ("Stop making the voice?", "\(model.learning?.name ?? "It") is not ready. What is loaded already stays.")
            : ("Stop the load?", "“\(model.loading?.title ?? "It")” is not on this Mac yet.")
        ask(question, words, "Stop it and quit") { [model] in
            // The recording that was handed over is removed when the making ends, so the app waits for that.
            Task { app.reply(toApplicationShouldTerminate: await model.endMaking()) }
        } otherwise: { app.reply(toApplicationShouldTerminate: false) }
        return .terminateLater
    }

    func applicationShouldHandleReopen(_ app: NSApplication, hasVisibleWindows: Bool) -> Bool {
        if !hasVisibleWindows { window.makeKeyAndOrderFront(nil) }
        return true
    }

    private func ask(_ question: String, _ words: String, _ yes: String, then: @escaping () -> Void, otherwise: @escaping () -> Void = {}) {
        let alert = NSAlert()
        (alert.messageText, alert.informativeText) = (question, words)
        alert.addButton(withTitle: yes).hasDestructiveAction = true
        alert.addButton(withTitle: "Cancel")
        alert.beginSheetModal(for: window) { $0 == .alertFirstButtonReturn ? then() : otherwise() }
    }

    // MARK: - The menu

    @objc private func newVoice(_ sender: Any?) { open(.new) }
    @objc private func settings(_ sender: Any?) { open(.settings) }

    private func open(_ place: VoicesModel.Place) {
        model.go(place)
        window.makeKeyAndOrderFront(nil)
    }

    func menu(appName: String = "GenesisTools") -> NSMenu {
        let bar = NSMenu()
        func add(_ menu: NSMenu, _ title: String, _ action: Selector, _ key: String, _ target: AnyObject? = nil) {
            menu.addItem(withTitle: title, action: action, keyEquivalent: key).target = target
        }
        func put(_ menu: NSMenu) { bar.addItem(withTitle: menu.title, action: nil, keyEquivalent: "").submenu = menu }

        let app = NSMenu(title: appName)
        add(app, "About \(appName)", #selector(NSApplication.orderFrontStandardAboutPanel(_:)), "")
        app.addItem(.separator())
        add(app, "Models and Services…", #selector(settings(_:)), ",", self)
        app.addItem(.separator())
        add(app, "Hide \(appName)", #selector(NSApplication.hide(_:)), "h")
        add(app, "Quit Voices", #selector(NSApplication.terminate(_:)), "q")
        put(app)

        let file = NSMenu(title: "File")
        add(file, "New Voice", #selector(newVoice(_:)), "n", self)
        file.addItem(.separator())
        add(file, "Close Window", #selector(NSWindow.performClose(_:)), "w")
        put(file)

        bar.addItem(StandardEditing.menuItem())

        let windows = NSMenu(title: "Window")
        add(windows, "Minimize", #selector(NSWindow.performMiniaturize(_:)), "m")
        add(windows, "Zoom", #selector(NSWindow.performZoom(_:)), "")
        put(windows)
        return bar
    }
}

// MARK: - Pictures

/// Answers from a file, and from the `cues.json` and `asks.json` beside it. Nothing is learned, spoken or changed.
@MainActor
struct FixtureVoicesClient: VoicesClient {
    let held: VoicesState
    private let file: URL

    init(file: URL) throws {
        held = try JSONDecoder().decode(VoicesState.self, from: Data(contentsOf: file))
        self.file = file
    }

    private var refusal: AreaAnswer.Refusal { .init(message: "This is a picture of the window.") }

    private struct Asks: Decodable { let send: [SendQuestion]; let copy: GpuCopyPlan }

    private func asks() throws -> Asks {
        try JSONDecoder().decode(Asks.self, from: Data(contentsOf: file.deletingLastPathComponent().appendingPathComponent("asks.json")))
    }

    func state(meetings: Bool) async throws -> VoicesState { held }
    func collectFromMeetings(language: VoicesState.Language) async throws -> CollectedRecording { throw refusal }
    func removeRecording(_ id: String) async throws { throw refusal }
    func learn(_ request: LearnRequest) async throws -> LearnedVoices { throw refusal }
    func stop() async throws { throw refusal }
    func sample(id: String, text: String?, language: VoicesState.Language) async throws -> VoiceSample { throw refusal }
    func cues(of voice: VoicesState.Voice) async throws -> [SpeechCue] {
        try JSONDecoder().decode(SpeechCue.Answer.self, from: Data(contentsOf: file.deletingLastPathComponent().appendingPathComponent("cues.json"))).cues
    }
    func use(_ id: String?, for app: String) async throws { throw refusal }
    func forget(_ id: String) async throws { throw refusal }
    func load(_ part: VoicesState.Model.Part, of model: VoicesState.Model) async throws { throw refusal }
    func remove(_ part: VoicesState.Model.Part, of model: VoicesState.Model) async throws { throw refusal }
    func choose(_ part: VoicesState.Model.Part, of model: VoicesState.Model, on: Bool) async throws { throw refusal }
    func set(_ service: VoicesState.Service, on: Bool) async throws { throw refusal }
    func sendQuestions(for request: LearnRequest) async throws -> [SendQuestion] { try asks().send }
    func sendQuestions(voice id: String) async throws -> [SendQuestion] { throw refusal }
    func allowSend(_ question: SendQuestion) async throws { throw refusal }
    func takeBack(_ send: VoicesState.Send, subject: String, id: String) async throws { throw refusal }
    func gpuCopyPlan(_ id: String) async throws -> GpuCopyPlan { try asks().copy }
    func copyToGpu(_ id: String, name: String, sendsTo: String) async throws -> LearnedVoices.Made { throw refusal }
    func playRented(_ id: String, wake: Bool, text: String?, language: VoicesState.Language) async throws -> RentedPlay { throw refusal }
    func stopRented() async throws { throw refusal }
    func listen(_ hears: VoicesNews) async {}
}

/// A sheet in a window of its own: a window that is not on the screen never ends the animation of its sheet.
@MainActor
private func aloneWindow(_ sheet: some View, like window: NSWindow) -> NSWindow {
    let hosting = NSHostingView(rootView: sheet)
    // Without this the title bar that nobody sees leaves an empty strip over the sheet.
    hosting.safeAreaRegions = []
    let alone = NSWindow(contentRect: NSRect(origin: .zero, size: hosting.fittingSize), styleMask: [.titled, .fullSizeContentView], backing: .buffered, defer: false)
    alone.titleVisibility = .hidden
    alone.titlebarAppearsTransparent = true
    alone.appearance = window.appearance
    alone.contentView = hosting
    alone.orderInForSnapshot()
    return alone
}

private func runVoicesSnapshot(_ request: VoicesRequest, to path: String) -> Never {
    func stop(_ words: String) -> Never {
        FileHandle.standardError.write(Data("voices snapshot failed: \(words)\n".utf8))
        exit(1)
    }
    MainActor.assumeIsolated {
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.prohibited)
        Task {
            let client: any VoicesClient
            do { client = try request.fixture.map { try FixtureVoicesClient(file: URL(fileURLWithPath: $0)) } ?? LiveVoicesClient() } catch { stop(error.localizedDescription) }
            // A picture never changes what the real window opens with. A path as the name, so no file stays in Preferences.
            let suite = FileManager.default.temporaryDirectory.appendingPathComponent("voices-snapshot-\(UUID().uuidString)").path
            let model = VoicesModel(client: client, defaults: UserDefaults(suiteName: suite) ?? .standard)
            let window = VoicesWindow.makeWindow(model: model, size: request.size)
            window.appearance = NSAppearance(named: request.isLight ? .aqua : .darkAqua)
            window.orderInForSnapshot()
            await model.read()
            if let place = request.place { model.go(place) }
            model.pretend(request.show)
            await model.openQuestion(request.show)
            try? await Task.sleep(for: .milliseconds(1200))
            let shown = model.copySheet.map { aloneWindow(GpuCopySheet(model: model, sheet: $0), like: window) } ?? window
            try? await Task.sleep(for: .milliseconds(300))
            guard let capture = await WindowSnapshot.capture(shown), let png = capture.image.representation(using: .png, properties: [:]) else { stop("the window could not be drawn") }
            do { try png.write(to: URL(fileURLWithPath: path)) } catch { stop(error.localizedDescription) }
            FileHandle.standardError.write(Data("voices snapshot: \(path) by \(capture.method)\n".utf8))
            exit(0)
        }
        NSApp.run()
    }
    exit(0)
}

extension VoicesModel {
    /// The states of a new voice that a click or a microphone makes.
    func pretend(_ show: VoicesRequest.Show?) {
        let recorded = Take.recorded(wav: Data(), seconds: 27)
        switch show {
        case .recording: recorder.pretend(seconds: 21, level: 0.7)
        case .taken:
            (name, consent) = ("Alice", .own)
            pretend(take: recorded)
        case .making:
            (name, consent) = ("Alice", .own)
            pretend(take: recorded, making: .init(name: "Alice", words: "Loading 5.6 GB", share: 0.38))
        case .failed:
            (name, consent) = ("Alice", .own)
            pretend(take: recorded, note: failed("The recording holds only 3 s of speech. A voice needs at least 5 s.", Self.notMade, Self.making))
        case .loading:
            guard let owner = state?.models.first, let part = owner.parts.first(where: { $0.missing != nil }) else { return }
            pretend(loading: .init(model: owner.id, part: part.id, title: part.title, words: "Loading \(part.size.size)", share: 0.38))
        case .sending, .copying, nil: break
        }
    }

    /// The questions that a press opens before something leaves this Mac. They go the way of the real press.
    func openQuestion(_ show: VoicesRequest.Show?) async {
        switch show {
        case .sending:
            guard let state, let recording = state.recordings.first(where: \.fromMeetings) else { return }
            (name, consent) = ("Alice", .own)
            pretend(take: .library(recording))
            for way in state.ways { choose(way.id, on: way.sendsTo != nil) }
            await make()
        case .copying: if let voice { await askCopy(voice) }
        case .recording, .taken, .making, .failed, .loading, nil: break
        }
    }
}
