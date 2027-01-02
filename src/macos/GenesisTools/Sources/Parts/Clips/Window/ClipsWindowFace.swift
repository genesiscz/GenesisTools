import AppKit
import SwiftUI

// GenesisTools --clips [--recording <id> | --clip <id> | --streamer <slug> | --channel <id> | --effects | --ready] [--browse <name or address>] [--no-activate]
//   The Clips window: Today, the clips with their editor, the Studio, the posts, the looks and a page for each streamer.
//   One per login session: a later launch hands its request to the running one and exits.
// GenesisTools --clips … --snapshot <png> [--fixture <json> | --empty] [--movie <file>] [--width <pt>] [--height <pt>] [--light]
//                        [--result <file>] [--poster <file>] [--spike <number>] [--proposal <id>] [--tool <id>|all] [--chosen <kind>:<id>] [--hook] [--range <from>,<to>] [--piece <0...>] [--zoom <0...1>] [--at <s>] [--speed <0.5...2>] [--filter <text>] [--sheet prepare|pair|text|work|settings-look|settings-sound|settings-night|settings-keys]
//                        [--voice] [--times] [--press <key,key,=text>] [--idle <seconds> [--hover <clip>]] [--word <index>] [--absent <effect>]
//   Draws the window off screen into a PNG and exits. --fixture answers from a file of invented data instead of the
//   service, --empty shows a first start, --movie plays instead of every recording and clip of the fixture, and --result
//   (an upright movie) instead of every rendered edit.

struct ClipsRequest {
    /// What a launch or a link asks for.
    enum Place: Hashable { case recording(String), clip(String), streamer(String), channel(String), effects, ready }

    var place: Place?
    /// The full video whose shape the clip opens in, and the place of the clip in it: "best-of-the-week:e4c8f4ec2".
    var inVideo: String?
    /// A place of the side list: today, clips, studio, posting, looks.
    var goes: ShellModel.Place?
    var activates = true
    /// Answers of the pages for a picture, from a file beside the fixture.
    var pages: String?
    var choose: String?
    /// The part of a page that stands open: "moments" of a streamer, "accounts" of Posting.
    var face: String?
    /// A method that fails in the picture, for the failed state of its page.
    var fails: String?
    /// A video of the Studio.
    var video: String?
    var look: ClipsSkin.Look?
    var snapshot: String?
    /// What stands in the field of Browse when it opens: a name or addresses.
    var browse: String?
    /// `--bench <out.json>`: a scripted run that measures the window (ClipsBench.swift), and `--only` its scenarios.
    var bench: String?
    var only: String?
    var fixture: String?
    var isEmpty = false
    var movie: String?
    var result: String?
    var poster: String?
    var proposal: String?
    var size = NSSize(width: 1440, height: 900)
    var isLight = false
    var spike: Int?
    /// The open tool of the clip editor: "captions", or "all" for the list of all tools.
    var tool: String?
    /// What is chosen there: "text:<id>", "part:camera", "word:12", "caption:first".
    var chosen: String?
    var hook = false
    var range: ClosedRange<Double>?
    /// The piece of a clip that is chosen, counted from 0.
    var piece: Int?
    var zoom: Double?
    var at: Double?
    var speed: Double?
    /// A picture of that sheet, panel or settings page.
    var sheet: String?
    /// Says which things on the page have no name for VoiceOver.
    var speaks = false
    /// Says after how many milliseconds each part of the editor was there.
    var times = false
    /// Keys that are pressed before the picture, as a person without a mouse presses them: "f,c,2,=Hello,return,cmd-z".
    var presses: [String] = []
    /// Says what the page costs while nobody touches it for so many seconds.
    var idle: Double?
    /// The card under the pointer in that time.
    var hover: String?
    /// The word whose field is open on the timeline.
    var word: Int?
    /// An effect that is not in the clip, with its reason open.
    var absent: String?
    /// The mistake that was corrected last.
    var correction: String?
    /// Text in the filter of the effects page.
    var filter: String?

    init(_ args: [String]) {
        var index = 0
        func value() -> String? {
            index += 1
            return args.indices.contains(index) ? args[index] : nil
        }
        while index < args.count {
            switch args[index] {
            case "--recording": place = value().map { .recording($0) }
            case "--clip": place = value().map { .clip($0) }
            case "--in": inVideo = value()
            case "--streamer": place = value().map { .streamer($0) }
            case "--channel": place = value().map { .channel($0) }
            case "--effects": place = .effects
            case "--ready": place = .ready
            case "--place": goes = value().flatMap { name in ShellModel.Place.fixed.first { $0.title.lowercased() == name } }
            case "--pages": pages = value()
            case "--choose": choose = value()
            case "--face": face = value()
            case "--browse": browse = value()
            case "--video": video = value()
            case "--fails": fails = value()
            case "--look": look = value().flatMap(ClipsSkin.Look.init)
            case "--sheet": sheet = value()
            case "--voice": speaks = true
            case "--times": times = true
            case "--press": presses = value()?.split(separator: ",").map(String.init) ?? []
            case "--idle": idle = value().flatMap(Double.init)
            case "--hover": hover = value()
            case "--filter": filter = value()
            case "--word": word = value().flatMap(Int.init)
            case "--absent": absent = value()
            case "--corrected": correction = value()
            case "--no-activate": activates = false
            case "--snapshot": snapshot = value()
            case "--bench": bench = value()
            case "--only": only = value()
            case "--fixture": fixture = value()
            case "--empty": isEmpty = true
            case "--movie": movie = value()
            case "--result": result = value()
            case "--poster": poster = value()
            case "--width": size.width = value().flatMap(Double.init) ?? size.width
            case "--height": size.height = value().flatMap(Double.init) ?? size.height
            case "--light": isLight = true
            case "--proposal": proposal = value()
            case "--spike": spike = value().flatMap(Int.init)
            case "--tool": tool = value()
            case "--chosen": chosen = value()
            case "--hook": hook = true
            case "--zoom": zoom = value().flatMap(Double.init)
            case "--at": at = value().flatMap(Double.init)
            case "--speed": speed = value().flatMap(Double.init)
            case "--piece": piece = value().flatMap(Int.init)
            case "--range":
                let ends = (value() ?? "").split(separator: ",").compactMap { Double($0) }
                if ends.count == 2, ends[0] < ends[1] { range = ends[0]...ends[1] }
            default: break
            }
            index += 1
        }
    }
}

private let clipsInstance = SingleInstance(
    name: "clips", lockFile: NativePreview.hubFile("clips.lock"), notificationPrefix: NativePreview.requestPrefix("clips"),
    retryHint: "close the Clips window, then try again.", log: { HubPerf.log($0) }
)

package func runClipsWindow(_ args: [String]) -> Never {
    let request = ClipsRequest(args)
    if let path = request.snapshot { runClipsSnapshot(request, to: path) }
    if let path = request.bench { runClipsBench(request, to: path) }
    if !clipsInstance.claim() { exit(clipsInstance.forward(args) ? 0 : 1) }
    MainActor.assumeIsolated {
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)
        let face = ClipsWindow(shell: ShellModel(work: ClipsWindowModel(backend: ClipsService(), player: ClipsPlayer())))
        ClipsMenuTarget.shared.model = face.model
        ClipsMenuTarget.shared.shell = face.shell
        app.delegate = ClipsQuit.shared
        ClipsMenu.install()
        HangWatch.start()
        FrameWatch.start()
        clipsInstance.serve { forwarded in MainActor.assumeIsolated { face.show(ClipsRequest(forwarded)) } }
        face.shell.start()
        face.show(request)
        app.run()
    }
    exit(0)
}

@MainActor
final class ClipsWindow: NSObject, NSWindowDelegate {
    static let minimumSize = ShellLayout.smallest

    let shell: ShellModel
    var model: ClipsWindowModel { shell.work }
    private let window: NSWindow
    private let undo: ClipsUndoManager

    init(shell: ShellModel) {
        self.shell = shell
        window = Self.makeWindow(shell: shell, size: NSSize(width: 1440, height: 900))
        undo = ClipsUndoManager(shell: shell)
        super.init()
        undo.window = window
        window.delegate = self
        window.setFrameAutosaveName("GenesisToolsClips")
        ShellKeyMonitor.install(window: window, shell: shell)
        shell.attention.follow(window)
    }

    func show(_ request: ClipsRequest) {
        shell.show(request)
        guard request.activates else { return window.orderBack(nil) }
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        // SwiftUI gives the keys of a new window to its first list, the sidebar; ↓ is the next clip here.
        DispatchQueue.main.async { [window] in if window.firstResponder is NSTableView { window.makeFirstResponder(nil) } }
    }

    /// The window follows the Mac's light or dark look; only the picture itself stands on black.
    static func makeWindow(shell: ShellModel, size: NSSize) -> NSWindow {
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                              backing: .buffered, defer: false)
        window.title = "Clips"
        window.isReleasedWhenClosed = false
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        // An empty toolbar gives the head of the window the height in which its three buttons stand as in the design.
        window.toolbar = NSToolbar()
        window.toolbarStyle = .unified
        let hosting = NSHostingView(rootView: ShellView(shell: shell))
        // The reader sets the size; with the default options the content's height grew the window.
        hosting.sizingOptions = []
        window.contentView = hosting
        window.minSize = minimumSize
        window.center()
        return window
    }

    func windowWillResize(_ sender: NSWindow, to size: NSSize) -> NSSize {
        NSSize(width: max(size.width, Self.minimumSize.width), height: max(size.height, Self.minimumSize.height))
    }

    func windowWillReturnUndoManager(_ window: NSWindow) -> UndoManager? { undo }

    func windowDidBecomeKey(_ notification: Notification) {
        model.returned()
        shell.studio.cameBack()
    }

    func windowWillClose(_ notification: Notification) {
        model.player.pause()
        ClipsMenuTarget.shared.quit(nil)
    }
}

// MARK: - Pictures

private func runClipsSnapshot(_ request: ClipsRequest, to path: String) -> Never {
    func stop(_ words: String) -> Never {
        FileHandle.standardError.write(Data("clips snapshot failed: \(words)\n".utf8))
        exit(1)
    }
    MainActor.assumeIsolated {
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.prohibited)
        Task {
            let backend: ClipsBackend
            if request.isEmpty {
                let empty = FixtureBackend.empty()
                do { empty.pages = try request.pages.map { try PagesFixture(file: URL(fileURLWithPath: $0)) } } catch { stop(error.localizedDescription) }
                backend = empty
            } else if let file = request.fixture {
                do {
                    let fixture = try FixtureBackend(file: URL(fileURLWithPath: file))
                    fixture.pages = try request.pages.map { try PagesFixture(file: URL(fileURLWithPath: $0)) }
                    if let method = request.fails { fixture.failures[method] = ClipsFailure(sentence: "Clips did not answer. Try it again.", detail: "\(method): no answer within 90 s") }
                    fixture.movie = request.movie
                    fixture.result = request.result
                    fixture.poster = request.poster
                    backend = fixture
                } catch { stop("\(file): \(error.localizedDescription)") }
            } else {
                backend = ClipsService()
            }
            // A picture never changes what the real window opens with.
            // A path as the name: a suite with a new name for each picture would stay in ~/Library/Preferences for ever.
            let suite = FileManager.default.temporaryDirectory.appendingPathComponent("clips-snapshot-\(UUID().uuidString)").path
            let defaults = UserDefaults(suiteName: suite) ?? .standard
            defaults.set(false, forKey: ClipsPreferences.playOnSelect.key)
            let model = ClipsWindowModel(backend: backend, player: ClipsPlayer(defaults: defaults, silent: true), defaults: defaults)
            let shell = ShellModel(work: model)
            if let speed = request.speed { model.player.speed = Float(speed) }
            if let look = request.look { shell.choices.look = look }
            let window = ClipsWindow.makeWindow(shell: shell, size: request.size)
            window.appearance = NSAppearance(named: request.isLight ? .aqua : .darkAqua)
            window.orderInForSnapshot()
            shell.start()
            await wait(20) { model.overview.value != nil || model.overview.failure != nil }
            let isOfShell = switch request.place { case nil, .streamer, .channel, .effects, .ready, .recording: true; case .clip: false }
            if isOfShell {
                await wait(20) { shell.today.value != nil || shell.today.failure != nil }
                shell.show(request)
                await wait(5) { shell.place != .clips || shell.clips.value != nil || shell.clips.failure != nil }
                if case .streamer = shell.place { await wait(5) { shell.person?.page.value != nil && shell.person?.rules.value != nil || shell.person?.rules.failure != nil } }
                if shell.place == .browse {
                    // The question runs in a task of its own, so its start is waited for too.
                    if request.browse != nil { await wait(20) { shell.browse.face != .start && shell.browse.isSettled } }
                    await wait(20) { shell.browse.isSettled }
                    if let name = request.face, let side = BrowseModel.Side.allCases.first(where: { $0.rawValue.lowercased().hasPrefix(name) }) { shell.browse.side = side }
                    try? await Task.sleep(for: .milliseconds(600))
                    await wait(20) { shell.browse.isSettled }
                }
                if let name = request.face { shell.show(face: name) }
                if request.video != nil {
                    await wait(20) { shell.studio.video.value != nil || shell.studio.video.failure != nil }
                    if let id = request.choose { shell.studio.choose(id) }
                    if let name = request.face { shell.studio.show(face: name) }
                    await wait(20) { shell.studio.rows.allSatisfy { shell.studio.stills[$0.id] != nil } && shell.studio.chosen.map { shell.studio.large[$0] != nil } ?? true }
                }
                // The first page of the Studio, with no video open.
                if shell.place == .studio, request.video == nil, let name = request.face {
                    await wait(20) { !shell.studio.kinds.isEmpty }
                    shell.studio.show(face: name)
                }
                if shell.place == .looks {
                    shell.looks.chooseFirst()
                    // The pictures of the styles and of the layouts are drawn by jobs of the service.
                    let start = shell.looks.start
                    if shell.looks.tab == .captions { await wait(10) { start.styles.answer?.styles.isEmpty == false } }
                    if shell.looks.tab == .effects { await wait(20) { if case .shown = shell.looks.seen.picture { true } else { false } } }
                    if shell.looks.tab == .layouts { await wait(40) { start.stills.count + start.refused.count == StartModel.layouts.count } }
                }
                if let recording = shell.recording {
                    await wait(5) { (recording.activity.value != nil || recording.activity.failure != nil) && shell.clips.value != nil }
                    try? await Task.sleep(for: .milliseconds(300))
                    if let item = shell.items.first(where: { $0.id == request.choose }) { shell.choose(item: item, plays: false) }
                    if let range = request.range {
                        shell.mark(range)
                        recording.take()
                    }
                    await wait(20) { shell.player.status == .ready || recording.isInFront && shell.player.status != .loading }
                    try? await Task.sleep(for: .milliseconds(request.movie == nil ? 4000 : 2500))
                    if request.sheet == "measure" { recording.measure.isOpen = true }
                } else if shell.place == .posting, request.choose != nil {
                    await wait(5) { shell.offeredClips != nil }
                    if let clip = shell.offeredClips?.first(where: { $0.id == request.choose }) { shell.pick(clip, plays: false) }
                } else if request.video == nil, let id = request.choose { shell.choose(id, plays: false) }
                if let second = request.at { shell.player.seek(second) }
                if request.sheet == "work" { shell.showsWork = true }
                if let name = request.sheet, name.hasPrefix("settings") {
                    let tab = SettingsView.Tab.allCases.first { name.hasSuffix($0.rawValue.lowercased().split(separator: " ").first.map(String.init) ?? "") || name.hasSuffix($0.rawValue.lowercased().split(separator: " ").last.map(String.init) ?? "") } ?? .look
                    let settings = ClipsSettings.make(shell, tab: tab)
                    settings.appearance = window.appearance
                    settings.orderInForSnapshot()
                    try? await Task.sleep(for: .milliseconds(700))
                    await draw(settings, to: path, stop)
                }
                if let name = request.sheet, name.hasPrefix("studio-"), let sheet = shell.studio.sheet {
                    let hosting = NSHostingView(rootView: StudioSheetView(model: shell.studio, sheet: sheet).environment(\.clipsSkin, shell.choices.skin))
                    let picture = NSWindow(contentRect: NSRect(origin: .zero, size: hosting.fittingSize), styleMask: [.titled, .fullSizeContentView], backing: .buffered, defer: false)
                    picture.appearance = window.appearance
                    picture.contentView = hosting
                    picture.orderInForSnapshot()
                    try? await Task.sleep(for: .seconds(2))
                    await draw(picture, to: path, stop)
                }
                if request.sheet == "said", let page = shell.person?.page.value {
                    let hosting = NSHostingView(rootView: MayIClipHim(page: page).background(shell.choices.skin(.window)).environment(\.clipsSkin, shell.choices.skin))
                    let sheet = NSWindow(contentRect: NSRect(origin: .zero, size: hosting.fittingSize), styleMask: [.titled, .fullSizeContentView], backing: .buffered, defer: false)
                    sheet.appearance = window.appearance
                    sheet.contentView = hosting
                    sheet.orderInForSnapshot()
                    try? await Task.sleep(for: .seconds(4))
                    await draw(sheet, to: path, stop)
                }
                if request.sheet == "text", let id = shell.chosen { shell.open(text: id) }
                try? await Task.sleep(for: .milliseconds(1200))
                if request.speaks { FileHandle.standardError.write(Data((SnapshotVoice.report("clips") + "\n").utf8)) }
                if let seconds = request.idle {
                    // The pictures are taken with quiet clips, and a card plays only when chosen clips may play.
                    if request.hover != nil { shell.work.defaults.set(true, forKey: ClipsPreferences.playOnSelect.key) }
                    shell.pointed = request.hover
                    await measureIdle(shell, seconds)
                }
                await press(request.presses, in: window, shell)
                // Browse takes what the keys chose, so that a picture can show the parts of a take.
                if shell.place == .browse, let want = request.face, want == "clips" || want == "video" {
                    await shell.browse.takeClips(want: want)
                    await wait(150) { shell.browse.openTakes.allSatisfy { take in take.items.allSatisfy { $0.state == "done" || $0.state == "failed" } && (want != "video" || take.video != nil) } }
                    try? await Task.sleep(for: .milliseconds(800))
                }
                await draw(window, to: path, stop)
            }
            if request.times { Task { await tellTimes(model) } }
            shell.show(request)
            await wait(20) { model.content != nil || model.clip.failure != nil }
            if let proposal = request.proposal { model.pick(proposal: proposal) }
            // As with a person: the playhead stands and the elements are there before a tool opens.
            if let second = request.at {
                await wait(10) { !model.items.isEmpty }
                model.player.seek(second)
            }
            if let name = request.tool { model.tool = name == "all" ? nil : EditorToolID(name) }
            if request.tool == "check" {
                await wait(2) { model.checkChannel != nil }
                model.runCheck(caption: nil)
            }
            if let effect = request.absent {
                model.tool = .effects
                model.selectedAbsent = effect
            }
            if model.isClip, model.shape == nil, model.clip.value?.look != nil { await wait(20) { model.edit.tilesSecond.map { abs($0 - model.tileSecond) < 0.3 } ?? model.edit.isWithoutStills } }
            if let zoom = request.zoom { model.timeline.scale.setLevel(zoom, around: model.player.second) }
            model.timeline.range = request.range
            if request.hook { model.openHook() }
            if let parts = request.chosen?.split(separator: ":", maxSplits: 1).map(String.init), parts.count == 2 {
                await wait(10) { !model.items.isEmpty }
                let first = model.items.filter { $0.kind == parts[0] }.map(\.id), id = parts[1] == "first" ? first.first : parts[1] == "now" ? model.items.first { $0.kind == parts[0] && $0.holds(model.player.second) }?.id : parts[1]
                if let id { model.choose(ItemRef(kind: parts[0], id: id)) }
            }
            if model.tool == .layout || model.shape != nil && model.tool == .clip { await wait(20) { model.layout.frame != nil && !model.layout.layouts.isEmpty && model.layout.moments.allSatisfy { $0.image != nil } } }
            if [.captions, .text, .notes].contains(model.tool) {
                let library = model.tool == .captions ? model.captionShelf.library : model.tool == .text ? model.textShelf.library : model.noteShelf.library
                await wait(20) { library.styles.map { styles in styles.prefix(8).allSatisfy { library.picture(of: $0) != nil } } ?? false }
            }
            if let piece = request.piece, model.pieces.indices.contains(piece) { model.timeline.taken = .piece(model.pieces[piece].id) }
            if let word = request.word { model.pick(word: word) }
            if let find = request.correction { model.edit.correction = .init(find: find, replace: "van", more: 3) }
            if request.sheet == "prepare" { model.asksToPrepare = true }
            if request.sheet == "pair" { model.asksForPair = true }
            if model.isClip, !model.showsWebcam { await wait(60) { model.isLive || model.preview.shown != nil || model.preview.failure != nil } }
            await wait(request.movie == nil ? 1 : 8) { model.player.status == .ready }
            // The rows ask for their pictures as they show, and SwiftUI settles the split views after the first layout.
            try? await Task.sleep(for: .milliseconds(request.movie == nil ? 700 : 2500))
            try? await Task.sleep(for: .milliseconds(300))
            if let seconds = request.idle { await measureIdle(shell, seconds) }
            await press(request.presses, in: window, shell)
            if request.speaks { FileHandle.standardError.write(Data((SnapshotVoice.report("clips") + "\n").utf8)) }
            await draw(window, to: path, stop)
        }
        NSApp.run()
    }
    exit(0)
}

/// The share of one core that the open page uses when nothing happens, all threads together.
/// The keys go the way of a real press: first the table of the window, then the field or the button that has the keys.
@MainActor
private func press(_ keys: [String], in window: NSWindow, _ shell: ShellModel) async {
    let codes: [String: (UInt16, String)] = ["return": (36, "\r"), "esc": (53, "\u{1b}"), "space": (49, " "), "tab": (48, "\t"), "delete": (51, "\u{7f}"), "left": (123, "\u{F702}"), "right": (124, "\u{F703}"), "down": (125, "\u{F701}"), "up": (126, "\u{F700}"),
                                            "1": (18, "1"), "2": (19, "2"), "3": (20, "3"), "4": (21, "4")]
    func send(_ code: UInt16, _ text: String, _ flags: NSEvent.ModifierFlags) {
        guard let event = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
                                           characters: text, charactersIgnoringModifiers: text, isARepeat: false, keyCode: code) else { return }
        // The menu bar belongs to a window in front, so its two keys go to what they call.
        if flags.contains(.command), text == "z" { flags.contains(.shift) ? shell.work.redo() : shell.work.undo() } else if !ShellKeyMonitor.takes(event, in: window, shell: shell) { window.sendEvent(event) }
    }
    for key in keys {
        if key.hasPrefix("=") {
            for letter in key.dropFirst() { send(0, String(letter), []) }
        } else {
            let parts = key.split(separator: "-").map(String.init), name = parts.last ?? key
            let (code, text) = codes[name] ?? (0, name)
            send(code, text, parts.contains("cmd") ? parts.contains("shift") ? [.command, .shift] : .command : parts.contains("shift") ? .shift : [])
        }
        try? await Task.sleep(for: .milliseconds(1500))
        await wait(30) { !shell.work.edit.isBusy }
        let responder = window.firstResponder is NSText ? "types" : "keys"
        FileHandle.standardError.write(Data("clips press: \(key) -> \(responder), \(shell.work.notice?.text ?? shell.work.undoTitle ?? "")\n".utf8))
    }
}

/// A clip opens: when a person sees the page, the first picture of the clip, and the rest that comes after it.
@MainActor
private func tellTimes(_ model: ClipsWindowModel) async {
    var parts: [(String, () -> Bool)] = [
        ("page", { model.isClip }), ("choices", { model.clip.value != nil }), ("words", { model.clip.value?.words?.isEmpty == false }), ("picture", { model.edit.picture != nil || model.preview.isResult }),
        ("film strip", { !model.media.strip.tiles.isEmpty }), ("three layouts", { model.edit.tilesSecond != nil }), ("reasons", { model.clip.value?.effects != nil }), ("result", { model.preview.shown != nil }),
    ]
    let began = ContinuousClock.now
    while !parts.isEmpty, began.duration(to: .now) < .seconds(90) {
        for (name, _) in parts.filter({ $0.1() }) {
            FileHandle.standardError.write(Data("clips times: \(name) \(Int(began.duration(to: .now) / .milliseconds(1))) ms\n".utf8))
        }
        parts.removeAll { $0.1() }
        try? await Task.sleep(for: .milliseconds(10))
    }
}

@MainActor
private func measureIdle(_ shell: ShellModel, _ seconds: Double) async {
    func used() -> Double {
        var usage = rusage()
        getrusage(RUSAGE_SELF, &usage)
        return Double(usage.ru_utime.tv_sec + usage.ru_stime.tv_sec) + Double(usage.ru_utime.tv_usec + usage.ru_stime.tv_usec) / 1_000_000
    }
    shell.attention.pretend()
    try? await Task.sleep(for: .seconds(4))
    let before = used()
    try? await Task.sleep(for: .seconds(seconds))
    let share = (used() - before) / seconds * 100
    FileHandle.standardError.write(Data("clips idle: \(String(format: "%.2f", share)) % of one core over \(Int(seconds)) s, \(HoverMovie.running) movies on cards\n".utf8))
}

@MainActor
private func draw(_ window: NSWindow, to path: String, _ stop: (String) -> Never) async -> Never {
    SnapshotViewTree.writeNamed(png: path, face: "clips", window: window.attachedSheet ?? window)
    guard let capture = await WindowSnapshot.capture(window.attachedSheet ?? window),
          let png = capture.image.representation(using: .png, properties: [:]) else { stop("the window could not be drawn") }
    do { try png.write(to: URL(fileURLWithPath: path)) } catch { stop(error.localizedDescription) }
    FileHandle.standardError.write(Data("clips snapshot: \(path) by \(capture.method)\n".utf8))
    exit(0)
}

@MainActor
private func wait(_ seconds: Double, until ready: () -> Bool) async {
    let end = Date(timeIntervalSinceNow: seconds)
    while !ready(), Date() < end { try? await Task.sleep(for: .milliseconds(50)) }
}
