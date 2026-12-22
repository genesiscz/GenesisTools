import SwiftUI

/// Settings → Meetings → Engine: when the engine guesses by itself, and what it may ask a language model, for every
/// project. A project overrides any row on its own card (`EngineProjectSettings`).
struct MeetingsEnginePage: View {
    @Bindable var model: MeetingsSettingsModel
    @Environment(\.nativeSettingsIndexing) private var indexing

    var body: some View {
        let settings = model.engineSettings(project: nil)
        MeetingsEngineCards(settings: settings)
            .modifier(PageNotices(model: model.notices, shown: !indexing))
            .task { if !indexing { await settings.load() } }
    }
}

/// The page's cards: when the engine runs, and what it may ask.
struct MeetingsEngineCards: View {
    let settings: EngineSettingsModel

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            NativeSettingsCard("What runs by itself",
                               subtitle: "The engine names the voices as guesses, and confirms none of them. A summary is made only when you allow it here or ask for it.") {
                EngineSettingRows(model: settings, source: .jobs)
            }
            .nativeSettingsAnchor("runs")
            NativeSettingsCard("Words and language model",
                               subtitle: "What may help the engine name the voices, and which account and model a summary uses. Every call and its whole text stand in the engine log of the meeting.") {
                EngineSettingRows(model: settings, source: .models)
            }
            .nativeSettingsAnchor("models")
            Text("A project can use its own values: open it under Projects.")
                .font(.system(size: 11.5)).foregroundStyle(.secondary)
        }
    }
}

/// The engine's settings on one project's card: the same rows, each with the value of every project to fall back on.
struct EngineProjectSettings: View {
    let settings: EngineSettingsModel
    @Environment(\.nativeSettingsIndexing) private var indexing

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text("Engine").font(.system(size: 13))
                Text("What runs by itself on this project's meetings, and what a language model may be asked.")
                    .font(.system(size: 11.5)).foregroundStyle(.secondary)
            }
            EngineSettingRows(model: settings, source: .jobs)
            Divider()
            EngineSettingRows(model: settings, source: .models)
        }
        .task { if !indexing { await settings.load() } }
        .onReceive(NotificationCenter.default.publisher(for: EngineSettingsModel.saved)) { note in
            guard !indexing, (note.object as? EngineSettingsModel) !== settings else { return }
            Task { await settings.load() }
        }
    }
}

/// The rows of one report, as the service describes them.
struct EngineSettingRows: View {
    let model: EngineSettingsModel
    let source: EngineSettingsModel.Source

    var body: some View {
        let state = model.reports[source] ?? .idle
        let rows = model.rows(source)
        VStack(alignment: .leading, spacing: 12) {
            if let failure = state.failure {
                NoticePill(text: "These settings did not load: \(failure.sentence)", more: failure.detail, tone: .error,
                           fixes: [.button("Retry", symbol: "arrow.clockwise") { reload() }, failure.detailsFix { reload() }])
            } else if rows.isEmpty {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Reading the settings…").font(.system(size: 12)).foregroundStyle(.secondary)
                }
            }
            ForEach(rows) { row in
                EngineSettingControl(row: row, model: model, source: source)
                if row.id != rows.last?.id { Divider() }
            }
        }
    }

    private func reload() { Task { await model.load() } }
}

/// One setting: a picker when the service names its choices, a field when it names none.
private struct EngineSettingControl: View {
    let row: EngineSettingRow
    let model: EngineSettingsModel
    let source: EngineSettingsModel.Source
    /// The pick that waits for a yes, because its calls cost money.
    @State private var asksCost = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let choices = row.choices {
                NativeSettingsPicker(row.title, detail: row.description, identifier: identifier,
                                     options: options(choices), selection: Binding(get: { model.saved(row) }, set: pick),
                                     width: model.project == nil ? 260 : 320)
            } else {
                NativeSettingsRow(row.title, detail: row.description) {
                    EngineSettingField(title: row.title, saved: model.saved(row), placeholder: model.inheritTitle(row),
                                       identifier: identifier, save: pick)
                }
            }
            HStack(spacing: 6) {
                if row.unknown != nil {
                    Image(systemName: "exclamationmark.triangle").font(.system(size: 11)).foregroundStyle(KitPalette.modified)
                        .accessibilityHidden(true)
                }
                Text(verbatim: model.source(row)).font(.system(size: 11)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                if model.isSaving(row) { ProgressView().controlSize(.mini).accessibilityLabel("Saving") }
            }
            if let failure = model.failures[row.key] {
                NoticePill(text: "Not saved: \(failure.sentence)", more: failure.detail, tone: .error, fixes: [failure.detailsFix()])
            }
        }
        .disabled(model.isSaving(row))
        .alert(EngineSettingsModel.costTitle, isPresented: $asksCost) {
            // lint-rules-ignore: short list (one row per engine setting, eight today, in a settings card)
            Button("Use API Accounts") { save("all") }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text(EngineSettingsModel.costText)
        }
    }

    private var identifier: String { "meetings.engine.\(model.project.map { "\($0)." } ?? "")\(row.key)" }

    /// The first choice saves nothing on this level; a saved value the service no longer offers stays visible.
    private func options(_ choices: [EngineSettingRow.Choice]) -> [NativeSettingsOption<String?>] {
        let inherited = model.inherited(row)
        var options = [NativeSettingsOption<String?>(nil, model.inheritTitle(row),
                                                     detail: choices.first { $0.id == inherited }?.description)]
        options += choices.map { NativeSettingsOption<String?>($0.id, $0.title, detail: $0.description) }
        if let saved = model.saved(row), !choices.contains(where: { $0.id == saved }) {
            options.append(NativeSettingsOption<String?>(saved, saved, detail: "This version does not know this value."))
        }
        return options
    }

    private func pick(_ value: String?) {
        if EngineSettingsModel.costsMoney(row, value) { asksCost = true } else { save(value) }
    }

    private func save(_ value: String?) {
        Task { await model.save(row, value, in: source) }
    }
}

/// A free text of a setting: Return or a click elsewhere saves it, an empty field or Clear puts the level back.
private struct EngineSettingField: View {
    let title: String
    let saved: String?
    let placeholder: String
    let identifier: String
    let save: (String?) -> Void
    @State private var text: String
    @FocusState private var focused: Bool

    init(title: String, saved: String?, placeholder: String, identifier: String, save: @escaping (String?) -> Void) {
        self.title = title
        self.saved = saved
        self.placeholder = placeholder
        self.identifier = identifier
        self.save = save
        _text = State(initialValue: saved ?? "")
    }

    var body: some View {
        HStack(spacing: 6) {
            TextField(placeholder, text: $text)
                .textFieldStyle(.roundedBorder)
                .frame(width: saved == nil ? 260 : 232)
                .focused($focused)
                .onSubmit(commit)
                .onChange(of: focused) { _, now in if !now { commit() } }
                .onChange(of: saved) { _, now in if !focused { text = now ?? "" } }
                .accessibilityLabel(title)
                .accessibilityIdentifier(identifier)
            if saved != nil {
                IconButton(systemName: "xmark.circle", tooltip: "Clear: \(placeholder)") {
                    text = ""
                    save(nil)
                }
                .accessibilityLabel("Clear \(title)")
            }
        }
    }

    private func commit() {
        let typed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        save(typed.isEmpty ? nil : typed)
    }
}
