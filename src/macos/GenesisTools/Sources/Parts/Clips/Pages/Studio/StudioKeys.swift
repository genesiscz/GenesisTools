import AppKit
import SwiftUI

/// The keys under the video: take the chosen sentence out, and the one thing that comes next.
struct StudioKeys: View {
    let shell: ShellModel
    @Environment(\.clipsSkin) private var skin

    private var model: StudioModel { shell.studio }

    var body: some View {
        let _ = RenderProbe.hit("clips.studioKeys")
        GeometryReader { place in
            HStack(spacing: 10) {
                if case .working(let words, let share) = model.next {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: words).font(ClipsFont.name(13.5)).foregroundStyle(skin(.text)).lineLimit(1)
                        CutLine(share: share).frame(height: 26)
                    }
                    .padding(.horizontal, 14)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(skin(.roomKey), in: RoundedRectangle(cornerRadius: 15, style: .continuous))
                    .accessibilityElement(children: .combine)
                } else {
                    first.frame(width: ((place.size.width - 10) * 0.4).rounded())
                    if let step = model.nextAct { main(step) }
                }
            }
        }
    }

    /// Beside a price that is over the limit stands the way that costs nothing.
    @ViewBuilder private var first: some View {
        if case .pay(let id, _, let blocked) = model.next, id == model.chosen, blocked != nil, let photo = model.photos.first {
            Button("Use a photo") { model.show(photo: photo.id, in: id) }.buttonStyle(.clipsKey(.room, .large, fills: true)).instantTooltip("\(photo.title). It is free and moves slowly.")
        } else {
            Button { if let id = model.chosen { model.takeOut(id) } } label: { KeyLabel(title: "Take out") }
                .buttonStyle(.clipsKey(.room, .large, fills: true)).disabled(!model.can(ClipsAPI.StudioSet.name)).instantTooltip("Take the chosen sentence out (⌫)")
        }
    }


    /// One key of the page is white. While something is asked over the sentences, that one is the answer to it.
    private var isMain: Bool {
        if model.bill != nil || model.question != nil || model.draft != nil { return false }
        guard model.showsSource, let row = model.row else { return true }
        if case .fix(let id) = model.next { return id != row.id || row.fixes.count == 1 }
        if case .again(let id) = model.next { return id == row.id }
        return row.sign != .read && row.sign != .proved
    }

    private func main(_ step: StudioModel.Act) -> some View {
        Button(action: step.act) { KeyLabel(title: step.title, letter: "C").monospacedDigit().minimumScaleFactor(0.8) }
            .buttonStyle(.clipsKey(isMain ? .main : .room, .large, fills: true))
            .disabled(step.off != nil)
            .modifier(TooltipWhen(text: step.off ?? step.tip))
    }
}

extension StudioModel {
    /// The one thing that comes next, as the large key and the letter C do it.
    struct Act {
        let title: String
        /// Why it cannot be done now.
        var off: String?
        var tip: String?
        var act: () -> Void = {}
    }

    /// A step that is about another sentence names it and goes there. What it changes is said only beside that sentence.
    var nextAct: Act? {
        func number(_ id: String) -> Int { rows.first { $0.id == id }?.number ?? 0 }
        switch next {
        case .fix(let id):
            let fixes = rows.first { $0.id == id }?.fixes ?? []
            if id != chosen || !showsSource { return Act(title: "Fix sentence \(number(id))") { self.choose(id, source: true) } }
            guard let only = fixes.first, fixes.count == 1 else { return Act(title: "Choose a number", off: "The page has several. Choose one under the sentence.") }
            return Act(title: "Put \(StudioNumbers.written(only.right, language)) in") { self.fix(id, only) }
        case .words(let id): return Act(title: id == chosen ? "Write the number out" : "Go to sentence \(number(id))") { self.edit(id) }
        case .read(let id): return Act(title: "Read sentence \(number(id))") { self.choose(id, source: true) }
        case .pay(let id, let usd, let blocked):
            if id != chosen { return Act(title: "Look at sentence \(number(id))") { self.choose(id, source: true) } }
            return Act(title: usd.map { $0 > 0 ? "Make it for \(StudioRow.dollars($0))" : "Make it with my plan" } ?? "No price yet",
                        off: blocked.map { "\($0) Nothing is ordered. A drawing or a photo does it too." }) { self.readBill() }
        case .again(let id):
            if id == chosen, showsSource, row?.trouble?.canRepeat == true { return Act(title: "Try it again, free") { self.again(id) } }
            return Act(title: "Look at sentence \(number(id))") { self.choose(id, source: true) }
        case .make:
            return Act(title: failure != nil ? "Try again, free" : isMadeOnce ? "Make it again, free" : "Make the video, free",
                       off: voiceNeedsLoad ? "Load the voice first. The key is beside its size." : studio?.voiceProblem, tip: failure.map { "\($0.sentence) \($0.detail)" }) { self.make() }
        case .open(let clip): return Act(title: "Open as a clip") { self.showClip(clip) }
        case .working, nil: return nil
        }
    }

    func doNext() -> Bool {
        guard isOpen, let next = nextAct, next.off == nil else { return false }
        next.act()
        return true
    }
}

/// The plain keys of the page. A field that is typed in keeps all of them.
enum StudioKey {
    case up, down, moveUp, moveDown, edit, source, closeSource, play, takeOut, step, close

    /// What each of them does, for the list of all keys.
    static let rows: [ClipsKey.Row] = [
        .init(keys: "↑ ↓", words: "From sentence to sentence, with ⌥ it moves"), .init(keys: "C", words: "What comes next: read, fix, make the video"), .init(keys: "→ ←", words: "Show the source, and close it"),
        .init(keys: "⏎", words: "Change the sentence"), .init(keys: "Space", words: "Hear it"), .init(keys: "⌫", words: "Take it out"),
    ]

    static func of(_ event: NSEvent) -> StudioKey? {
        let held = event.modifierFlags.intersection([.command, .control, .option])
        switch event.keyCode {
        case 126 where held == .option: return .moveUp
        case 125 where held == .option: return .moveDown
        default: break
        }
        // With ⇧ the arrows belong to the player.
        guard held.isEmpty, !(event.modifierFlags.contains(.shift) && [123, 124].contains(event.keyCode)) else { return nil }
        switch event.keyCode {
        case 126: return .up
        case 125: return .down
        case 124: return .source
        case 123: return .closeSource
        case 36, 76: return .edit
        case 49: return .play
        case 51: return .takeOut
        case 53: return .close
        default: return event.charactersIgnoringModifiers?.lowercased() == "c" && held.isEmpty ? .step : nil
        }
    }

    /// False when it has nothing to do here, and the press goes on to the views.
    @MainActor
    func run(on model: StudioModel) -> Bool {
        switch self {
        case .up: model.step(-1)
        case .down: model.step(1)
        case .close: return model.goBack()
        case .step: return model.doNext()
        case .edit:
            if model.isOpen { model.edit(model.chosen) } else if let id = model.chosenVideo { model.open(id) } else { return false }
        case .source where !model.isOpen: model.walk(across: 1)
        case .closeSource where !model.isOpen: model.walk(across: -1)
        case .play, .source, .closeSource, .takeOut, .moveUp, .moveDown:
            guard let id = model.chosen, model.isOpen else { return false }
            switch self {
            case .play: model.play()
            case .source: model.choose(id, source: true)
            case .closeSource: model.choose(id, source: false)
            case .takeOut: model.takeOut(id)
            case .moveUp: model.move(id, by: -1)
            default: model.move(id, by: 1)
            }
        }
        return true
    }
}
