import SwiftUI

/// The engine mode of a project or a meeting as one labelled line of its pane: a menu with "save none" and each mode
/// the service lists, the mode that runs and why under it, and what a pick does. The project summary and the meeting's
/// Context tab use it, so both read the same. A failed read or save shows its sentence here, its detail behind the pill's
/// disclosure, and the menu stays on the saved value.
struct EngineModePicker: View {
    @Bindable var model: EngineModeModel
    /// The line's label, which the menu's accessibility label repeats ("Engine mode", "Mode for this meeting").
    let title: String
    /// The width of the label column, matching the lines around it.
    var titleWidth: CGFloat = 92
    let identifier: String
    let retry: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(title).font(.system(size: 11.5)).foregroundStyle(.secondary).frame(width: titleWidth, alignment: .leading)
                if let state = model.state.value {
                    menu(state)
                    if model.isSaving || model.state.isLoading {
                        ProgressView().controlSize(.mini).accessibilityLabel("Saving the mode")
                    }
                } else if model.state.isLoading {
                    Text("Reading…").font(.system(size: 12)).foregroundStyle(.secondary)
                }
            }
            if let state = model.state.value {
                Text(verbatim: [state.source, state.effectiveDescription].compactMap { $0 }.joined(separator: " "))
                    .font(.system(size: 11)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Text(verbatim: state.help)
                    .font(.system(size: 11)).foregroundStyle(.tertiary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let failure = model.state.failure {
                NoticePill(text: "The mode did not load: \(failure.sentence)", more: failure.detail, tone: .error,
                           fixes: [.button("Retry", symbol: "arrow.clockwise") { retry() }, failure.detailsFix(retry: retry)])
            }
            if let failure = model.saveFailure {
                NoticePill(text: "The mode was not saved: \(failure.sentence)", more: failure.detail, tone: .error,
                           fixes: [failure.detailsFix()])
            }
        }
    }

    private func menu(_ state: EngineModeState) -> some View {
        Picker(title, selection: Binding(get: { model.shown }, set: { mode in Task { await model.pick(mode) } })) {
            Text(verbatim: state.inheritTitle).tag(String?.none)
            Divider()
            ForEach(state.choices) { choice in
                Text(verbatim: choice.title).tag(Optional(choice.id))
            }
        }
        .pickerStyle(.menu)
        .labelsHidden()
        .controlSize(.small)
        .fixedSize()
        .disabled(model.isSaving)
        .instantTooltip(state.help)
        .accessibilityLabel(title)
        .accessibilityValue(model.shownTitle)
        .accessibilityHint(state.help)
        .accessibilityIdentifier(identifier)
    }
}
