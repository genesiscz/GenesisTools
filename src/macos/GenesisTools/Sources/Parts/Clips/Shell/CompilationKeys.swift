import AppKit

/// The plain keys of the place "Videos". A field that is typed in keeps all of them.
enum CompilationKey {
    case before, after, up, down, moveBefore, moveAfter, moveUp, moveDown, edit, open, play, takeOut, start, end, post, new, close

    /// What each of them does, for the list of all keys.
    static let rows: [ClipsKey.Row] = [
        .init(keys: "← → ↑ ↓", words: "From clip to clip, with ⌥ it moves"), .init(keys: "I O", words: "The clip starts or ends at the picture"), .init(keys: "⏎", words: "Open the video, or the chosen clip"),
        .init(keys: "E", words: "Open it in the editor"), .init(keys: "⌫", words: "Take the clip out"), .init(keys: "N", words: "A new video"),
    ]

    static func of(keyCode: UInt16, characters: String?, modifiers: NSEvent.ModifierFlags) -> CompilationKey? {
        let held = modifiers.intersection([.command, .control, .option])
        if held == .option { return [123: .moveBefore, 124: .moveAfter, 126: .moveUp, 125: .moveDown][Int(keyCode)] }
        // With ⇧ the arrows belong to the player.
        guard held.isEmpty, !modifiers.contains(.shift) else { return nil }
        switch keyCode {
        case 123: return .before
        case 124: return .after
        case 126: return .up
        case 125: return .down
        case 36, 76: return .open
        case 49: return .play
        case 51: return .takeOut
        case 53: return .close
        default: break
        }
        return ["i": .start, "o": .end, "e": .edit, "p": .post, "n": .new][characters?.lowercased() ?? ""]
    }

    /// False when it has nothing to do here, and the press goes on to the views.
    @MainActor
    func run(on model: CompilationModel) -> Bool {
        if self == .close { return model.goBack() }
        // The page of the title and the picture lies over the board.
        guard model.post == nil else { return false }
        // While a hand holds a clip no key changes the order under it.
        guard !model.hand.isCarrying else { return true }
        switch self {
        case .new:
            guard model.face == .list else { return false }
            model.startNew()
        case .play:
            guard model.shot != nil else { return false }
            model.play()
        case .before, .after:
            guard model.face != .new else { return false }
            model.step(self == .before ? -1 : 1)
        case .up, .down:
            guard model.face != .new else { return false }
            model.stepRow(down: self == .down)
        case .open where model.face == .list, .edit where model.face == .list:
            guard let id = model.chosenVideo else { return false }
            model.open(id)
        case .post:
            guard model.face == .list, let row = model.shownVideo, model.isFinished(row), let clip = row.clipId else { return false }
            model.postClip(clip)
        case .takeOut where model.chosenCard != nil:
            if let card = model.chosenCard { model.change(.card(card.kind, nil)) }
        case .edit where model.entry == nil:
            guard model.open?.clipId != nil else { return false }
            model.editWhole()
        default:
            guard let id = model.chosen, let entries = model.open?.entries, let now = entries.firstIndex(where: { $0.id == id }) else { return false }
            switch self {
            case .moveBefore: model.move(id, to: now - 1)
            case .moveAfter: model.move(id, to: now + 1)
            case .moveUp: model.stepRow(down: false, moves: true)
            case .moveDown: model.stepRow(down: true, moves: true)
            case .takeOut: model.remove(id)
            case .start: model.setEnd(true)
            case .end: model.setEnd(false)
            default: model.edit(id)
            }
        }
        return true
    }
}
