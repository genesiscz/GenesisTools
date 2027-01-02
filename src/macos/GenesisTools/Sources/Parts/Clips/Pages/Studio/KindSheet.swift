import GenesisKit
import SwiftUI

/// A new kind of video, or a change of one. Videos that are there hold their own copy and stay as they are.
struct KindSheet: View {
    let model: StudioModel
    @Bindable var draft: KindDraft
    @Environment(\.clipsSkin) private var skin
    @FocusState private var isTyping: Bool

    private static let licences = ["public-domain", "cc0", "cc-by", "own"]

    var body: some View {
        let _ = RenderProbe.hit("clips.kindSheet")
        VStack(alignment: .leading, spacing: 0) {
            PageTitle(draft.isNew ? "New kind of video" : "Change this kind", size: 26)
            Text(verbatim: draft.isNew ? "It begins as a copy of \(draft.base.title)." : "Videos that are there stay as they are.")
                .font(ClipsFont.read(14)).foregroundStyle(skin(.second)).lineLimit(2).padding(.top, 6)
            TextField("Its name", text: $draft.title)
                .textFieldStyle(.plain).font(ClipsFont.read(15)).focused($isTyping).modifier(TypedField(isTyping: isTyping)).padding(.top, 16)
            Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 12, verticalSpacing: 10) {
                GridRow {
                    Text("Language")
                    Picker("Language", selection: $draft.language) {
                        ForEach(StudioVoices.languages, id: \.code) { Text($0.name).tag($0.code) }
                    }
                    .labelsHidden().fixedSize()
                }
                GridRow {
                    Text("Voice")
                    HStack(spacing: 12) {
                        if draft.speaksOnThisMac {
                            Picker("Voice", selection: $draft.voice) {
                                Text(draft.language == draft.base.language ? "\(draft.base.voice.name), as now" : "The first one of this Mac").tag(String?.none)
                                ForEach(draft.voices, id: \.self) { Text($0).tag(Optional($0)) }
                            }
                            .labelsHidden().fixedSize()
                        } else {
                            Text(verbatim: "\(draft.base.voice.name). Each video can take another one.").foregroundStyle(skin(.second))
                        }
                        VoicesKey(model: model)
                    }
                }
            }
            .font(ClipsFont.read(13.5)).padding(.top, 14)
            Text("How made pictures look").font(ClipsFont.strong(13.5)).padding(.top, 16)
            TextField("Colours, style, light", text: $draft.look, axis: .vertical).lineLimit(2...4)
                .textFieldStyle(.plain).font(ClipsFont.read(13.5)).modifier(TypedField(isTyping: false)).padding(.top, 6)
            Text("Pictures it may take").font(ClipsFont.strong(13.5)).padding(.top, 16)
            HStack(spacing: 16) {
                ForEach(Self.licences, id: \.self) { licence in
                    Toggle(PictureFinder.licenceName(licence), isOn: Binding(
                        get: { draft.licences.contains(licence) },
                        set: { if $0 { draft.licences.insert(licence) } else { draft.licences.remove(licence) } }))
                }
            }
            .toggleStyle(.checkbox).font(ClipsFont.read(13.5)).padding(.top, 8)
            Toggle("A service may make pictures for it", isOn: $draft.madePictures).toggleStyle(.checkbox).font(ClipsFont.read(13.5)).padding(.top, 10)
            Group {
                if let failure = draft.failure {
                    FailureInline(failure.report("Save the kind of video"), form: .compact, identifier: "clips-kind-failure") { model.save(draft) }
                } else {
                    Text(verbatim: draft.problem ?? "").font(ClipsFont.read(13)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, minHeight: 34, alignment: .topLeading).padding(.top, 12)
            HStack(spacing: 10) {
                Spacer(minLength: 0)
                Button("Not now") { model.sheet = nil }.buttonStyle(.clipsKey(.plain, .panel)).keyboardShortcut(.cancelAction)
                Button(draft.isSaving ? "Saving" : draft.isNew ? "Make it" : "Save") { model.save(draft) }
                    .buttonStyle(.clipsKey(.main, .panel)).keyboardShortcut(.defaultAction).disabled(draft.problem != nil || draft.isSaving)
            }
            .padding(.top, 8)
        }
        .padding(26)
        .frame(width: 520)
        .background(skin(.window))
        .foregroundStyle(skin(.text))
        .onAppear { isTyping = draft.isNew }
    }
}
