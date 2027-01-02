import SwiftUI

/// What learns and speaks: the models of this Mac with their parts, and the services that a person can turn on.
struct ModelsPage: View {
    let model: VoicesModel
    let state: VoicesState
    @State private var leaving: Leaving?

    private struct Leaving {
        let part: VoicesState.Model.Part
        let owner: VoicesState.Model
    }

    var body: some View {
        let _ = RenderProbe.hit("voices.models")
        Form {
            ForEach(state.models) { one in
                Section { ModelFacts(one: one) } header: { Text(verbatim: one.title) }
                Section {
                    ForEach(one.parts) { part in
                        PartRow(model: model, owner: one, part: part) { leaving = .init(part: part, owner: one) }
                    }
                } header: {
                    Text(verbatim: "Parts of \(one.title)")
                } footer: {
                    Text("A part is loaded when you press its key here, or when you make a voice that needs it.").footerWords()
                }
            }
            Section {
                ForEach(state.services) { service in
                    Toggle(isOn: Binding(get: { service.on }, set: { on in Task { await model.set(service, on: on) } })) {
                        Text(verbatim: "Learn a voice with \(service.title)")
                        Text(verbatim: service.why ?? "The recording is sent to \(service.site). Each voice still waits for your yes.")
                    }
                    .toggleStyle(.switch)
                    .disabled(model.isBusy || (!service.on && service.why != nil))
                }
            } header: {
                Text("Services")
            } footer: {
                Text("Without a service every voice is learned on this Mac, and the recording never leaves it.").footerWords()
            }
        }
        .formStyle(.grouped)
        // The rows are longer than the window, so what went wrong stands where it is seen from each of them.
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let note = model.voiceNote {
                VoiceNoteLine(note: note).footerWords()
                    .padding(.horizontal, 20).padding(.vertical, 10)
                    .background(.bar)
                    .overlay(alignment: .top) { Divider() }
            }
        }
        .navigationTitle("Models and services")
        .navigationSubtitle("")
        .confirmationDialog("Remove “\(leaving?.part.title ?? "")”?", isPresented: Binding(get: { leaving != nil }, set: { if !$0 { leaving = nil } }), presenting: leaving) { going in
            Button("Remove it", role: .destructive) { Task { await model.remove(going.part, of: going.owner) } }
        } message: { going in
            Text(verbatim: "\(going.part.size.size) leave this Mac. The voices that you have stay and speak, and you can load it again.")
        }
    }
}

private struct ModelFacts: View {
    let one: VoicesState.Model

    var body: some View {
        let _ = RenderProbe.hit("voices.facts")
        if let why = one.why { VoiceNoteLine(note: .init(words: why, isProblem: true)) }
        if let build = one.build {
            HStack(spacing: 12) {
                Text(verbatim: build.about).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                Button("Copy the command") { Clipboard.copy(build.command, what: "the command for a terminal") }.buttonStyle(.kit(.soft)).fixedSize()
            }
        }
        Text(verbatim: one.about)
        LabeledContent("Made by") {
            HStack(spacing: 8) {
                Text(verbatim: one.maker)
                if let page = URL(string: one.page) { Link("Its page", destination: page).help(one.page) }
            }
        }
        LabeledContent("Licence") { Text(verbatim: one.licence) }
        LabeledContent("Size of the model") { Text(verbatim: "\(one.parameters) parameters") }
        LabeledContent("Languages") { Text(verbatim: one.languages) }
        LabeledContent("On this Mac") {
            HStack(spacing: 10) {
                Text(verbatim: one.here?.size ?? "Nothing").monospacedDigit()
                if let folder = one.folder { Button("Show in Finder") { PathOpener.finder(folder) }.buttonStyle(.kit(.soft)).help(folder) }
            }
        }
    }
}

private struct PartRow: View {
    let model: VoicesModel
    let owner: VoicesState.Model
    let part: VoicesState.Model.Part
    let remove: () -> Void

    private var loading: VoicesState.Loading? { model.loading.flatMap { $0.model == owner.id && $0.part == part.id ? $0 : nil } }
    /// One thing at a time: a voice is learned with these files, and it speaks with them.
    private var waits: Bool { model.isBusy || model.isSpeaking || model.learning != nil || model.loading != nil }

    var body: some View {
        let _ = RenderProbe.hit("voices.part")
        HStack(spacing: 14) {
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: part.title)
                Text(verbatim: part.about).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                if let loading {
                    ProgressView(value: loading.share) { Text(verbatim: words(of: loading)).font(.callout).monospacedDigit() }
                        .progressViewStyle(.linear).controlSize(.small)
                } else {
                    Label { Text(verbatim: place) } icon: {
                        Image(systemName: part.missing == nil ? "checkmark.circle.fill" : "arrow.down.circle")
                            .foregroundStyle(part.missing == nil ? AnyShapeStyle(KitHue.done.ink) : AnyShapeStyle(.secondary))
                    }
                    .font(.callout)
                }
            }
            Spacer(minLength: 0)
            controls.fixedSize()
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("voices.part.\(part.id)")
    }

    private var place: String {
        guard part.missing == nil else { return "\(part.size.size), not on this Mac" }
        return ["\(part.size.size) on this Mac.", part.stays].compactMap(\.self).joined(separator: " ")
    }

    private func words(of loading: VoicesState.Loading) -> String {
        guard let share = loading.share else { return loading.words }
        return "\(loading.words), \(Int(share * 100)) %"
    }

    @ViewBuilder private var controls: some View {
        if loading != nil {
            // lint-rules-ignore: short list (4 rows)
            Button(model.isStopping ? "Stops…" : "Stop") { Task { await model.stopLoading() } }.buttonStyle(.kit(.soft)).disabled(model.isStopping)
        } else if let missing = part.missing {
            // lint-rules-ignore: short list (4 rows)
            Button("Load \(missing.size)") { Task { await model.load(part, of: owner) } }.buttonStyle(.kit(.soft)).disabled(waits || owner.why != nil)
        } else {
            HStack(spacing: 12) {
                if let inUse = part.inUse {
                    // A form stretches a toggle with a label over the whole row, and the text beside it has no room then.
                    Text("Use it").font(.callout).foregroundStyle(.secondary).accessibilityHidden(true)
                    // lint-rules-ignore: short list (4 rows)
                    Toggle("Use it", isOn: Binding(get: { inUse }, set: { on in Task { await model.choose(part, of: owner, on: on) } }))
                        .labelsHidden().toggleStyle(.switch).disabled(waits)
                }
                if part.stays == nil {
                    // lint-rules-ignore: short list (4 rows)
                    Button("Remove…", action: remove).buttonStyle(.kit(.soft)).disabled(waits)
                }
            }
        }
    }
}
