import AppKit

/// The keys of the webcam question. Every other key keeps its meaning, so the person can play the moment first.
enum WebcamKey: CaseIterable {
    case left, right, up, down, yes, none, later

    var row: ClipsKey.Row {
        switch self {
        case .left: .init(keys: "←", words: "Move the frame, with ⇧ narrower")
        case .right: .init(keys: "→", words: "Move the frame, with ⇧ wider")
        case .up: .init(keys: "↑", words: "Move the frame, with ⇧ lower")
        case .down: .init(keys: "↓", words: "Move the frame, with ⇧ higher")
        case .yes: .init(keys: "↩", words: "It is the webcam")
        case .none: .init(keys: "⌫", words: "It is no webcam")
        case .later: .init(keys: "Esc", words: "Ask later")
        }
    }

    private static let step = 0.01

    static func of(keyCode: UInt16, modifiers: NSEvent.ModifierFlags) -> WebcamKey? {
        guard modifiers.intersection([.command, .control, .option]).isEmpty else { return nil }
        return switch keyCode {
        case 123: .left
        case 124: .right
        case 126: .up
        case 125: .down
        case 36, 76: .yes
        case 51: WebcamKey.none
        case 53: .later
        default: nil
        }
    }

    @MainActor
    func run(on model: ClipsWindowModel, shift: Bool) -> Bool {
        guard let question = model.webcam else { return false }
        switch self {
        case .left: move(model, question.box, -Self.step, 0, shift)
        case .right: move(model, question.box, Self.step, 0, shift)
        case .up: move(model, question.box, 0, -Self.step, shift)
        case .down: move(model, question.box, 0, Self.step, shift)
        case .yes: model.answerWebcam(question.box)
        case .none:
            guard question.found != nil else { return false }
            model.answerWebcam(nil)
        case .later: model.postponeWebcam()
        }
        return true
    }

    @MainActor
    private func move(_ model: ClipsWindowModel, _ box: ClipsBox, _ right: Double, _ down: Double, _ shift: Bool) {
        model.webcam?.box = shift ? box.pulled(.bottomRight, right, down) : box.moved(right, down)
    }
}
