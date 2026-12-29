import SwiftUI

/// Before a long look at a recording: what to look for, how long it takes, and the key that starts it.
struct MeasureSheet: View {
    let model: RecordingModel
    @Environment(\.clipsSkin) private var skin

    private var measure: MeasureModel { model.measure }

    var body: some View {
        let _ = RenderProbe.hit("clips.measureSheet")
        VStack(alignment: .leading, spacing: 0) {
            PageTitle("What shall I look for?", size: 26)
            HStack(spacing: 14) {
                // lint-rules-ignore: short list (three groups)
                ForEach(MeasureModel.Group.allCases) { group in GroupTile(group: group, isOn: measure.groups.contains(group)) { measure.toggle(group) } }
            }
            .padding(.top, 22)
            Text(verbatim: words).font(ClipsFont.read(14)).lineSpacing(3).foregroundStyle(skin(measure.failure == nil ? .second : .text)).fixedSize(horizontal: false, vertical: true)
                // The sentence changes with the choice, and the keys under it stay where they are.
                .frame(maxWidth: .infinity, minHeight: 40, alignment: .topLeading)
                .padding(.top, 20)
            HStack(spacing: 10) {
                Spacer(minLength: 0)
                Button("Not now") { measure.isOpen = false }.buttonStyle(.clipsKey(.plain, .panel)).keyboardShortcut(.cancelAction)
                Button("Start") { model.lookAround() }.buttonStyle(.clipsKey(.main, .panel)).keyboardShortcut(.defaultAction).disabled(measure.plan == nil)
            }
            .padding(.top, 14)
        }
        .padding(26)
        .frame(width: 520)
        .background(skin(.window))
    }

    private var words: String {
        if let failure = measure.failure { return failure.sentence }
        if measure.groups.isEmpty { return "Choose at least one of them." }
        return measure.plan.map { "It takes \($0). This Mac does it, and it costs nothing. You can go on working." } ?? "Working out how long it takes"
    }
}

private struct GroupTile: View {
    let group: MeasureModel.Group
    let isOn: Bool
    let toggle: () -> Void
    @Environment(\.clipsSkin) private var skin

    private var known: (title: String, about: String, reason: ClipsReason) {
        switch group {
        case .voice: ("His voice", "Laughs, shouts and silence", .laugh)
        case .faces: ("His face", "A smile, a fright, hands up", .shout)
        case .game: ("The game", "A win, a death, a big number", .game)
        }
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.groupTile")
        Button(action: toggle) {
            VStack(alignment: .leading, spacing: 3) {
                HStack {
                    ReasonSign(reason: known.reason, size: 42, tilt: -6)
                    Spacer(minLength: 0)
                    Image(systemName: isOn ? "checkmark.circle.fill" : "circle").font(.system(size: 18, weight: .semibold)).foregroundStyle(isOn ? skin(.ink) : skin(.third))
                }
                Spacer(minLength: 0)
                Text(verbatim: known.title).font(ClipsFont.part(16)).foregroundStyle(isOn ? skin(.ink) : skin(.text))
                Text(verbatim: known.about).font(ClipsFont.read(12.5)).foregroundStyle(isOn ? skin(.inkSecond) : skin(.second)).multilineTextAlignment(.leading).lineLimit(2).fixedSize(horizontal: false, vertical: true)
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .frame(height: 138)
            .background(isOn ? skin(known.reason) : skin(.field), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .accessibilityLabel("\(known.title). \(known.about)")
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}
