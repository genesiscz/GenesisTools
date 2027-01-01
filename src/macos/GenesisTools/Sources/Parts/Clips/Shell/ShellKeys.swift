import AppKit

/// The plain keys of the places. In the clip editor its own keys count (ClipsKey).
enum ShellKey: CaseIterable {
    case next, previous, up, down, keep, drop, change, post, day, start, end, cut, playPause, slower, pause, faster, back, forward, secondBack, secondForward, level, sound, keys, close

    var row: ClipsKey.Row {
        switch self {
        case .next: .init(keys: "→", words: "Next clip (also N)")
        case .previous: .init(keys: "←", words: "Previous clip")
        case .up: .init(keys: "↑", words: "Up")
        case .down: .init(keys: "↓", words: "Down")
        case .keep: .init(keys: "A", words: "Keep it")
        case .drop: .init(keys: "D", words: "Drop it, or bring a dropped one back")
        case .change: .init(keys: "E", words: "Change it")
        case .post: .init(keys: "P", words: "Text to post")
        case .day: .init(keys: "1 to 7", words: "In a week: put the marked clip on that day")
        case .start: .init(keys: "I", words: "In a recording: the part starts here")
        case .end: .init(keys: "O", words: "In a recording: the part ends here")
        case .cut: .init(keys: "C", words: "In a recording: make the clip")
        case .playPause: .init(keys: "Space", words: "Play or pause")
        case .slower: .init(keys: "J", words: "Slower, then 10 s back")
        case .pause: .init(keys: "K", words: "Pause")
        case .faster: .init(keys: "L", words: "Play, then faster")
        case .back: .init(keys: ",", words: "5 s back")
        case .forward: .init(keys: ".", words: "5 s forward")
        case .secondBack: .init(keys: "⇧←", words: "1 s back")
        case .secondForward: .init(keys: "⇧→", words: "1 s forward")
        case .level: .init(keys: "1 to 4", words: "In a recording: how good the moment is, with ⇧ and on to the next one")
        case .sound: .init(keys: "M", words: "Sound on or off")
        case .keys: .init(keys: "?", words: "Show these keys")
        case .close: .init(keys: "Esc", words: "Back to the place")
        }
    }

    static func of(keyCode: UInt16, characters: String?, modifiers: NSEvent.ModifierFlags) -> ShellKey? {
        guard modifiers.intersection([.command, .control, .option]).isEmpty else { return nil }
        switch keyCode {
        case 49: return .playPause
        case 123: return modifiers.contains(.shift) ? .secondBack : .previous
        case 124: return modifiers.contains(.shift) ? .secondForward : .next
        case 125: return .down
        case 126: return .up
        case 53: return .close
        default: break
        }
        return switch characters?.lowercased() {
        case "n": .next
        case "a": .keep
        case "d": .drop
        case "e": .change
        case "p": .post
        case "i": .start
        case "o": .end
        case "c": .cut
        case "j": .slower
        case "k": .pause
        case "l": .faster
        case ",": .back
        case ".": .forward
        case "m": .sound
        case "?": .keys
        default: nil
        }
    }

    /// False when it has nothing to do here, and the press goes on to the views.
    @MainActor
    func run(on shell: ShellModel) -> Bool {
        if shell.runs(self) { return true }
        let player = shell.player
        switch self {
        // The digits are taken by the week itself.
        // The digits of a level are read by their place, before the letters.
        case .start, .end, .cut, .day, .level: return false
        case .close:
            if shell.showsWork {
                shell.showsWork = false
                return true
            }
            guard shell.inner != nil else { return false }
            shell.close()
        case .sound: player.muted.toggle()
        case .keys: ClipsSettings.show(shell, tab: .keys)
        case .next: shell.step(1)
        case .previous: shell.step(-1)
        case .down: shell.step(shell.rowLength)
        case .up: shell.step(-shell.rowLength)
        case .keep, .drop, .change, .post:
            if self == .post, shell.planPicked() { return true }
            guard let card = shell.onStage else { return false }
            switch self {
            case .keep: shell.decideChosen(.kept)
            case .drop: shell.decideChosen(.dropped)
            case .change: shell.open(clip: card.id)
            default: shell.open(text: card.id)
            }
        case .playPause, .slower, .pause, .faster, .back, .forward, .secondBack, .secondForward:
            // A video of the Studio plays without a card.
            guard shell.onStage != nil || player.status == .ready else { return false }
            play(player)
        }
        return true
    }

    /// The keys of the player, the same for a clip, a recording and a video of the Studio.
    @MainActor
    func play(_ player: ClipsPlayer) {
        switch self {
        case .playPause:
            HubMainBusy.measure("clips.stage.play")
            player.toggle()
        case .slower: player.slower()
        case .pause: player.pause()
        case .faster: player.faster()
        case .back: player.skip(-5)
        case .forward: player.skip(5)
        case .secondBack: player.skip(-1)
        case .secondForward: player.skip(1)
        default: break
        }
    }
}

/// Sends the plain keys to the place in front, and inside a clip to the editor. A text field, a sheet and a popover keep
/// every key.
@MainActor
enum ShellKeyMonitor {
    private static var monitor: Any?

    static func install(window: NSWindow, shell: ShellModel) {
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak window, weak shell] event in
            MainActor.assumeIsolated {
                guard let window, let shell, event.window === window, window.attachedSheet == nil else { return event }
                return takes(event, in: window, shell: shell) ? nil : event
            }
        }
    }

    static func takes(_ event: NSEvent, in window: NSWindow, shell: ShellModel) -> Bool {
        guard !(window.firstResponder is NSText) else { return false }
        let key = ShellKey.of(keyCode: event.keyCode, characters: event.characters, modifiers: event.modifierFlags)
        switch shell.inner {
        case .clip:
            // The editor takes Esc first, for a range or a thing that is held.
            if ClipsKeyMonitor.takes(event, in: window, model: shell.work) { return true }
            return key == .close && ShellKey.close.run(on: shell)
        case .text: return key == .close && ShellKey.close.run(on: shell)
        case nil, .recording:
            if shell.place == .studio, shell.inner == nil, !shell.showsWork, let own = StudioKey.of(event), own.run(on: shell.studio) { return true }
            if shell.place == .compilations, shell.inner == nil, !shell.showsWork, let own = CompilationKey.of(keyCode: event.keyCode, characters: event.charactersIgnoringModifiers, modifiers: event.modifierFlags), own.run(on: shell.compilations) { return true }
            // Browse chooses as the Finder does, so its arrows and ⌘A carry ⇧ and ⌘.
            if let lists = shell.browsing, !shell.showsWork, event.modifierFlags.intersection([.control, .option]).isEmpty,
               lists.takes(keyCode: event.keyCode, characters: event.charactersIgnoringModifiers, command: event.modifierFlags.contains(.command), shift: event.modifierFlags.contains(.shift)) { return true }
            if case .recording = shell.inner, !shell.showsWork, event.modifierFlags.intersection([.command, .control, .option]).isEmpty,
               let level = ClipsLevelName.of(keyCode: event.keyCode), shell.rate(level, goesOn: event.modifierFlags.contains(.shift)) { return true }
            if event.modifierFlags.intersection([.command, .control, .option, .shift]).isEmpty, shell.walksTiles(event.keyCode) { return true }
            return key?.run(on: shell) ?? false
        }
    }
}
