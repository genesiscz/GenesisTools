import AppKit

/// The menu bar of the Clips window. The plain keys live in ClipsKey; the bar has the ones with ⌘ and the settings.
@MainActor
final class ClipsMenuTarget: NSObject, NSMenuItemValidation {
    static let shared = ClipsMenuTarget()
    weak var model: ClipsWindowModel?
    weak var shell: ShellModel?

    @objc func find(_ sender: Any?) { model?.asksForAddress = true }
    @objc func voices(_ sender: Any?) { shell?.studio.openVoices() }
    @objc func export(_ sender: Any?) { model?.export() }
    @objc func editor(_ sender: Any?) { model?.openInEditor() }
    @objc func cut(_ sender: Any?) { shell?.recording?.cut() }
    @objc func reload(_ sender: Any?) { if let model { Task { await model.reload() } } }
    @objc func keys(_ sender: Any?) { if let shell { ClipsSettings.show(shell, tab: .keys) } }
    /// What a person does with the clip on the stage. The plain keys do the same (ShellKey).
    enum Act: Int, CaseIterable {
        case keep, drop, change, post, next, previous

        var title: String {
            switch self {
            case .keep: "Keep"
            case .drop: "Drop"
            case .change: "Change…"
            case .post: "Text to Post…"
            case .next: "Next Clip"
            case .previous: "Previous Clip"
            }
        }

        var key: ShellKey { [.keep, .drop, .change, .post, .next, .previous][rawValue] }
    }

    @objc func act(_ item: NSMenuItem) { if let shell { _ = Act(rawValue: item.tag)?.key.run(on: shell) } }
    @objc func go(_ item: NSMenuItem) { if ShellModel.Place.fixed.indices.contains(item.tag) { shell?.go(ShellModel.Place.fixed[item.tag]) } }
    @objc func place(_ item: NSMenuItem) { shell?.stepPlace(item.tag) }
    @objc func tab(_ item: NSMenuItem) { shell?.stepTab(item.tag) }
    @objc func speed(_ item: NSMenuItem) { if ClipsPlayer.speeds.indices.contains(item.tag) { model?.player.speed = ClipsPlayer.speeds[item.tag] } }
    @objc func work(_ sender: Any?) { shell?.showsWork.toggle() }
    @objc func list(_ sender: Any?) { shell?.isListHidden.toggle() }
    @objc func settings(_ sender: Any?) { if let shell { ClipsSettings.show(shell) } }
    @objc func prepare(_ sender: Any?) { model?.asksToPrepare = true }
    @objc func publish(_ sender: Any?) { model?.publish() }
    @objc func webcam(_ sender: Any?) { model?.pointAtWebcam() }

    @objc func pair(_ sender: Any?) { model?.asksForPair = true }
    @objc func point(_ sender: Any?) { model?.startPointing() }

    @objc func filter(_ sender: Any?) {
        guard let shell else { return }
        if shell.place != .clips || shell.inner != nil { shell.go(.clips) }
        shell.findRequests += 1
    }

    @objc func quit(_ sender: Any?) { NSApp.terminate(sender) }

    @objc func toggle(_ item: NSMenuItem) {
        guard let model, ClipsPreferences.switches.indices.contains(item.tag) else { return }
        let choice = ClipsPreferences.switches[item.tag]
        model.defaults.set(!choice.value(model.defaults), forKey: choice.key)
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        guard let model else { return false }
        switch item.action {
        case #selector(act(_:)): return shell.map { ($0.inner == nil || $0.recording != nil && !$0.isInsideClip) && ($0.onStage != nil || $0.recording?.isInFront == true) } ?? false
        case #selector(go(_:)): item.state = shell?.inner == nil && shell?.place == ShellModel.Place.fixed[item.tag] ? .on : .off
        case #selector(tab(_:)): return shell?.hasTabs == true
        case #selector(work(_:)): item.state = shell?.showsWork == true ? .on : .off
        case #selector(speed(_:)): item.state = ClipsPlayer.speeds[item.tag] == model.player.speed ? .on : .off
        case #selector(list(_:)): item.title = shell?.isListHidden == true ? "Show the List" : "Hide the List"
            // The editor of a clip has its tools where the list stands.
            return shell?.isInsideClip != true
        case #selector(export(_:)): return model.isClip
        case #selector(editor(_:)): return model.clip.value != nil
        case #selector(cut(_:)): return shell?.recording?.range != nil && shell?.recording?.isCutting == false
        case #selector(publish(_:)): return model.clip.value != nil
        case #selector(point(_:)), #selector(pair(_:)): return model.isClip
        case #selector(webcam(_:)): return model.isClip && model.clip.value?.clip.streamer != nil
        case #selector(toggle(_:)): item.state = ClipsPreferences.switches[item.tag].value(model.defaults) ? .on : .off
        default: break
        }
        return true
    }
}

/// Words that were typed in the last moment are saved before the app goes, whoever ends it: the menu, the Dock or the Mac.
@MainActor
final class ClipsQuit: NSObject, NSApplicationDelegate {
    static let shared = ClipsQuit()
    private var isAnswered = false

    func applicationShouldTerminate(_ app: NSApplication) -> NSApplication.TerminateReply {
        guard let shell = ClipsMenuTarget.shared.shell, shell.hasUnsavedWords else { return .terminateNow }
        isAnswered = false
        Task {
            await shell.saveWords()
            go(app)
        }
        // A service that does not answer never keeps the app open.
        Task {
            try? await Task.sleep(for: .seconds(3))
            go(app)
        }
        return .terminateLater
    }

    private func go(_ app: NSApplication) {
        guard !isAnswered else { return }
        isAnswered = true
        app.reply(toApplicationShouldTerminate: true)
    }
}

@MainActor
enum ClipsMenu {
    static func build(appName: String = "GenesisTools") -> NSMenu {
        let bar = NSMenu()
        let target = ClipsMenuTarget.shared
        func add(_ menu: NSMenu, _ title: String, _ action: Selector, _ key: String = "", tag: Int = 0) {
            let item = menu.addItem(withTitle: title, action: action, keyEquivalent: key)
            item.target = target
            item.tag = tag
        }

        let app = NSMenu(title: appName)
        app.addItem(withTitle: "About \(appName)", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        app.addItem(.separator())
        add(app, "Settings…", #selector(ClipsMenuTarget.settings(_:)), ",")
        add(app, VoicesKey.title, #selector(ClipsMenuTarget.voices(_:)))
        app.addItem(.separator())
        app.addItem(withTitle: "Hide \(appName)", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        add(app, "Quit Clips", #selector(ClipsMenuTarget.quit(_:)), "q")
        bar.addItem(withTitle: appName, action: nil, keyEquivalent: "").submenu = app

        let file = NSMenu(title: "File")
        add(file, "Make Clips from a Stream…", #selector(ClipsMenuTarget.prepare(_:)), "N")
        add(file, "Look at a Stream…", #selector(ClipsMenuTarget.find(_:)), "n")
        file.addItem(.separator())
        add(file, "Cut", #selector(ClipsMenuTarget.cut(_:)))
        add(file, "Open in Editor", #selector(ClipsMenuTarget.editor(_:)))
        add(file, "Pair With Another Clip…", #selector(ClipsMenuTarget.pair(_:)))
        add(file, "Export Clip", #selector(ClipsMenuTarget.export(_:)), "e")
        add(file, "Publish…", #selector(ClipsMenuTarget.publish(_:)), "p")
        file.addItem(.separator())
        file.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        bar.addItem(withTitle: "File", action: nil, keyEquivalent: "").submenu = file

        bar.addItem(StandardEditing.menuItem())

        let clip = NSMenu(title: "Clip")
        for act in ClipsMenuTarget.Act.allCases { add(clip, act.title, #selector(ClipsMenuTarget.act(_:)), tag: act.rawValue) }
        bar.addItem(withTitle: "Clip", action: nil, keyEquivalent: "").submenu = clip

        let view = NSMenu(title: "View")
        for (index, place) in ShellModel.Place.fixed.enumerated() { add(view, place.title, #selector(ClipsMenuTarget.go(_:)), "\(index + 1)", tag: index) }
        add(view, "At Work", #selector(ClipsMenuTarget.work(_:)), "0")
        view.addItem(.separator())
        for (title, key, by) in [("Place Above", NSUpArrowFunctionKey, -1), ("Place Below", NSDownArrowFunctionKey, 1)] {
            add(view, title, #selector(ClipsMenuTarget.place(_:)), UnicodeScalar(key).map(String.init) ?? "", tag: by)
            view.items.last?.keyEquivalentModifierMask = [.command, .option]
        }
        for (title, held, by) in [("Next Tab", NSEvent.ModifierFlags.control, 1), ("Previous Tab", [.control, .shift], -1)] {
            add(view, title, #selector(ClipsMenuTarget.tab(_:)), "\t", tag: by)
            view.items.last?.keyEquivalentModifierMask = held
        }
        view.addItem(.separator())
        add(view, "Hide the List", #selector(ClipsMenuTarget.list(_:)), "s")
        view.items.last?.keyEquivalentModifierMask = [.command, .control]
        add(view, "Find a Clip", #selector(ClipsMenuTarget.filter(_:)), "f")
        view.addItem(.separator())
        for (index, choice) in ClipsPreferences.switches.enumerated() {
            add(view, choice.title, #selector(ClipsMenuTarget.toggle(_:)), tag: index)
        }
        view.addItem(.separator())
        let speed = NSMenu(title: "Speed")
        for (index, value) in ClipsPlayer.speeds.enumerated() { add(speed, ClipsPlayer.words(of: value), #selector(ClipsMenuTarget.speed(_:)), tag: index) }
        view.addItem(withTitle: "Speed", action: nil, keyEquivalent: "").submenu = speed
        add(view, "Webcam Window…", #selector(ClipsMenuTarget.webcam(_:)))
        add(view, "Follow a Thing…", #selector(ClipsMenuTarget.point(_:)))
        view.addItem(.separator())
        add(view, "Reload", #selector(ClipsMenuTarget.reload(_:)), "r")
        add(view, "Show the Keys", #selector(ClipsMenuTarget.keys(_:)))
        bar.addItem(withTitle: "View", action: nil, keyEquivalent: "").submenu = view

        let window = NSMenu(title: "Window")
        window.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        window.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        bar.addItem(withTitle: "Window", action: nil, keyEquivalent: "").submenu = window
        return bar
    }

    static func install() {
        let bar = build()
        NSApp.mainMenu = bar
        NSApp.windowsMenu = bar.item(withTitle: "Window")?.submenu
    }
}

/// ⌘Z takes back the window's last decision; in a text field it stays the field's own undo.
final class ClipsUndoManager: UndoManager {
    weak var window: NSWindow?
    private weak var shell: ShellModel?

    init(shell: ShellModel) {
        self.shell = shell
        super.init()
    }

    private var isTyping: Bool { MainActor.assumeIsolated { window?.firstResponder is NSText } }
    override var canUndo: Bool { isTyping ? super.canUndo : MainActor.assumeIsolated { shell?.undoTitle != nil } }
    override var undoMenuItemTitle: String { isTyping ? super.undoMenuItemTitle : MainActor.assumeIsolated { shell?.undoTitle } ?? "Undo" }

    override var canRedo: Bool { isTyping ? super.canRedo : MainActor.assumeIsolated { shell?.redoTitle != nil } }
    override var redoMenuItemTitle: String { isTyping ? super.redoMenuItemTitle : MainActor.assumeIsolated { shell?.redoTitle } ?? "Redo" }

    override func undo() {
        guard !isTyping else { return super.undo() }
        MainActor.assumeIsolated { shell?.undo() }
    }

    override func redo() {
        guard !isTyping else { return super.redo() }
        MainActor.assumeIsolated { shell?.redo() }
    }
}
