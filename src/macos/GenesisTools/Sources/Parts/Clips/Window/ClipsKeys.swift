import AppKit

/// Every key of the window with its words. The monitor, the sheet behind "?" and the tests read this one table.
enum ClipsKey: CaseIterable {
    case playPause, slower, pause, faster, back, forward, next, previous, yes, no, put, split, rangeStart, rangeEnd
    case zoomIn, zoomOut, fit, remove, clear, keys, compare
    case clip, cut, layout, frame, zoom, words, captions, text, notes, picture, mark, hide, sound, effects, check

    struct Row { let keys: String; let words: String }

    var row: Row {
        switch self {
        case .playPause: Row(keys: "Space", words: "Play or pause")
        case .slower: Row(keys: "J", words: "Slower, then 10 s back")
        case .pause: Row(keys: "K", words: "Pause")
        case .faster: Row(keys: "L", words: "Play, then faster")
        case .back: Row(keys: "←", words: "5 s back (also ,), with ⇧ 1 s")
        case .forward: Row(keys: "→", words: "5 s forward (also .), with ⇧ 1 s")
        case .next: Row(keys: "↓", words: "The next effect, or the next idea for the hook")
        case .previous: Row(keys: "↑", words: "The one before")
        case .yes: Row(keys: "A", words: "Keep the clip")
        case .no: Row(keys: "D", words: "Drop the clip, or bring a dropped one back")
        case .put: Row(keys: "⏎", words: "Put the chosen idea into the clip. With the hook open: write it")
        case .split: Row(keys: "S", words: "Cut the clip in two at the playhead")
        case .rangeStart: Row(keys: "I", words: "A stretch starts at the playhead")
        case .rangeEnd: Row(keys: "O", words: "The stretch ends at the playhead")
        case .zoomIn: Row(keys: "+", words: "Zoom in at the playhead (also =)")
        case .zoomOut: Row(keys: "−", words: "Zoom out")
        case .fit: Row(keys: "0", words: "Show what plays. Again: the whole recording")
        case .remove: Row(keys: "⌫", words: "Take out what is chosen: a word, a text, a piece, an effect")
        case .clear: Row(keys: "Esc", words: "Let go of what is chosen, then back to the whole clip, then out")
        case .keys: Row(keys: "?", words: "Show these keys")
        case .compare: Row(keys: "B", words: "The chosen idea: with it and without it")
        case .clip: Row(keys: "1", words: "The whole clip")
        case .cut: Row(keys: "X", words: "Cut")
        case .layout: Row(keys: "F", words: "Layout. Again: the next one, with ⇧ the one before")
        case .frame: Row(keys: "R", words: "Frame")
        case .zoom: Row(keys: "Z", words: "Zoom and motion. Again: a zoom at the playhead")
        case .words: Row(keys: "W", words: "Words. Again: correct the word at the playhead")
        case .captions: Row(keys: "C", words: "Captions. Again: the next look, with ⇧ the one before")
        case .text: Row(keys: "T", words: "Text. Again: the hook")
        case .notes: Row(keys: "N", words: "Notes. Again: a note at the playhead")
        case .picture: Row(keys: "P", words: "Picture. Again: choose a file")
        case .mark: Row(keys: "M", words: "Mark. Again: an arrow at the playhead")
        case .hide: Row(keys: "H", words: "Hide. Again: a blurred part")
        case .sound: Row(keys: "V", words: "Sound. Again: choose a file")
        case .effects: Row(keys: "E", words: "Effects")
        case .check: Row(keys: "Q", words: "Check")
        }
    }

    /// The tool that this key opens.
    var tool: EditorToolID? {
        switch self {
        case .clip: .clip
        case .cut: .cut
        case .layout: .layout
        case .frame: .frame
        case .zoom: .zoom
        case .words: .words
        case .captions: .captions
        case .text: .text
        case .notes: .notes
        case .picture: .picture
        case .mark: .mark
        case .hide: .hide
        case .sound: .sound
        case .effects: .effects
        case .check: .check
        default: nil
        }
    }

    static let tools: [ClipsKey] = allCases.filter { $0.tool != nil }

    static let groups: [(title: String, keys: [ClipsKey])] = [
        ("Play", [.playPause, .slower, .pause, .faster, .back, .forward, .compare]),
        ("Decide", [.yes, .no, .next, .previous, .put, .remove]),
        ("Tools", tools),
        ("Timeline", [.split, .rangeStart, .rangeEnd, .clear, .zoomIn, .zoomOut, .fit]),
        ("Window", [.keys]),
    ]

    /// The keys with ⌘, which the menu bar owns.
    static let commands = [Row(keys: "⌘Z", words: "Undo"), Row(keys: "⇧⌘Z", words: "Redo"), Row(keys: "⌘E", words: "Export the clip"),
                           Row(keys: "⌘P", words: "Publish"), Row(keys: "⇧⌘N", words: "Make clips from a stream"), Row(keys: "⌘N", words: "Look at a stream"), Row(keys: "⌘0", words: "Ready"), Row(keys: "⌘,", words: "Effects"), Row(keys: "⌘R", words: "Reload")]

    private static let letters: [String: ClipsKey] = [
        "j": .slower, "k": .pause, "l": .faster, ",": .back, ".": .forward, "a": .yes, "d": .no, "s": .split, "i": .rangeStart, "o": .rangeEnd, "+": .zoomIn, "=": .zoomIn, "-": .zoomOut, "0": .fit,
        "1": .clip, "x": .cut, "f": .layout, "r": .frame, "z": .zoom, "w": .words, "c": .captions, "t": .text, "n": .notes, "p": .picture, "m": .mark, "h": .hide, "v": .sound, "e": .effects, "q": .check, "?": .keys, "b": .compare,
    ]

    /// The key a plain press names; none with ⌘, ⌃ or ⌥ held.
    static func of(keyCode: UInt16, characters: String?, modifiers: NSEvent.ModifierFlags) -> ClipsKey? {
        guard modifiers.intersection([.command, .control, .option]).isEmpty else { return nil }
        switch keyCode {
        case 49: return .playPause
        case 123: return .back
        case 124: return .forward
        case 125: return .next
        case 126: return .previous
        case 53: return .clear
        case 51, 117: return .remove
        case 36, 76: return .put
        // The row of the digits counts by its place: a Czech keyboard types "+ěš" there, and the digits only with ⇧.
        case 18 where !modifiers.contains(.shift): return .clip
        case 29 where !modifiers.contains(.shift): return .fit
        default: return characters.flatMap { letters[$0.lowercased()] }
        }
    }

    /// Does what the key says; false when it has nothing to do here, and the press goes on to the views.
    @MainActor
    func run(on model: ClipsWindowModel, shift: Bool = false) -> Bool {
        let player = model.player, timeline = model.timeline
        guard model.isClip else { return false }
        if let tool { return open(tool, on: model, shift: shift) }
        switch self {
        case .playPause:
            HubMainBusy.measure("clips.editor.play")
            player.toggle()
        case .slower: player.slower()
        case .pause: player.pause()
        case .faster: player.faster()
        case .back: player.skip(shift ? -1 : -5)
        case .forward: player.skip(shift ? 1 : 5)
        case .next: model.step(1)
        case .previous: model.step(-1)
        case .yes: model.decide(clip: .kept)
        case .no: model.decide(clip: .dropped)
        case .put:
            guard model.tool == .text, model.isHookInHand else { return model.putIn() }
            if model.edit.hook != nil { model.saveHook() } else { model.typesHook = true }
        case .split:
            HubMainBusy.measure("clips.editor.split")
            model.split()
        case .rangeStart: timeline.setStart(player.second)
        case .rangeEnd: timeline.setEnd(player.second)
        case .zoomIn: timeline.zoom(by: 1.6, around: player.second)
        case .zoomOut: timeline.zoom(by: 1 / 1.6, around: player.second)
        case .fit: timeline.fit()
        case .compare:
            guard model.preview.canSwitch else { return false }
            model.preview.flip()
        case .remove:
            HubMainBusy.measure("clips.editor.remove")
            return model.removeSelected()
        case .clear: return Self.goBack(model)
        case .keys: model.goToKeys?()
        default: return false
        }
        return true
    }

    /// A tool opens with its key. The same key once more does the most usual thing in it.
    @MainActor
    private func open(_ tool: EditorToolID, on model: ClipsWindowModel, shift: Bool) -> Bool {
        guard let there = model.toolTable[tool], there.isShown(model.context) else { return false }
        guard model.tool == tool else {
            HubMainBusy.measure("clips.editor.tool")
            model.tool = tool
            return true
        }
        switch self {
        case .layout: return model.stepLayout(shift ? -1 : 1)
        case .captions: return model.stepStyle(shift ? -1 : 1)
        case .words: return model.typeWord()
        case .text: model.isHookInHand ? model.leaveHook() : model.openHook()
        case .clip: model.letGo()
        default:
            // Z, Z: a zoom at the playhead.
            if let one = ClipsAddition.allCases.first(where: { $0.tool == tool }), tool != .effects { model.add(one) }
        }
        return true
    }

    /// One thing after the other: the question over the stream, a held handle, a choice, the tool. The window closes the clip last.
    @MainActor
    private static func goBack(_ model: ClipsWindowModel) -> Bool {
        if model.isPointing {
            model.stopPointing()
        } else if model.preview.picture == .source {
            model.preview.picture = .result
        } else if model.layout.hand.layout != nil {
            model.layout.release()
        } else if model.edit.holdsMark {
            model.edit.holdsMark = false
        } else if model.timeline.range != nil || model.timeline.taken != nil {
            (model.timeline.range, model.timeline.taken) = (nil, nil)
        } else if model.wantsHook {
            model.leaveHook()
        } else if model.chosen != nil || model.selectedAbsent != nil {
            model.letGo()
        } else if model.tool != .clip {
            model.tool = .clip
        } else {
            return false
        }
        return true
    }
}

/// The plain keys of the clip editor. The window around it asks here first (ShellKeys).
@MainActor
enum ClipsKeyMonitor {
    /// Whether the press did something here. The question over the picture comes first, then the page in front.
    static func takes(_ event: NSEvent, in window: NSWindow, model: ClipsWindowModel) -> Bool {
        guard !(window.firstResponder is NSText) else { return false }
        let (code, characters, held) = (event.keyCode, event.characters, event.modifierFlags)
        if model.showsWebcam, let key = WebcamKey.of(keyCode: code, modifiers: held) { return key.run(on: model, shift: held.contains(.shift)) }
        // The thing that was taken on the picture has the arrows: a hundredth, and with ⇧ five.
        if model.isClip, model.edit.holdsMark, (123...126).contains(code), held.intersection([.command, .control, .option]).isEmpty {
            let step = held.contains(.shift) ? 0.05 : 0.01
            if model.nudge(code == 123 ? -step : code == 124 ? step : 0, code == 126 ? -step : code == 125 ? step : 0) { return true }
        }
        return ClipsKey.of(keyCode: code, characters: characters, modifiers: held)?.run(on: model, shift: held.contains(.shift)) == true
    }
}
