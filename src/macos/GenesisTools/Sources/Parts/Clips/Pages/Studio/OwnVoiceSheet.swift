import SwiftUI

/// A voice is made from a recording: the file, its name, the way, and whose voice it is.
struct OwnVoiceSheet: View {
    let model: StudioModel
    @State private var isOver = false
    @Environment(\.clipsSkin) private var skin

    private var draft: StudioModel.OwnVoiceDraft { model.ownDraft ?? .init() }
    private var isWorking: Bool { model.learningName != nil }

    var body: some View {
        let _ = RenderProbe.hit("clips.ownVoiceSheet")
        ClipsSheet(title: "Make a voice from a recording", width: 520) {
            file
            ClipsField(title: "Name", prompt: "Name of the voice", text: name, isDisabled: isWorking) { model.makeVoice() }
            VStack(spacing: 4) {
                ForEach(draft.ways) { way in
                    OwnVoiceRow(title: way.title, note: way.note, trailing: way.missing?.size, isOn: draft.way == way.id) { model.ownDraft?.way = way.id }
                }
            }
            // The rows come with the answer of the service, so the place of the two of this Mac is kept before it.
            .frame(height: 100 + CGFloat(max(0, draft.ways.count - 2)) * 52, alignment: .top)
            .disabled(isWorking)
            VStack(spacing: 4) {
                OwnVoiceRow(title: "This is my own voice.", isOn: draft.consent == "own-voice") { model.ownDraft?.consent = "own-voice" }
                OwnVoiceRow(title: "Somebody else speaks, and I have the written consent.", isOn: draft.consent == "written-consent") { model.ownDraft?.consent = "written-consent" }
            }
            .disabled(isWorking)
            HStack(alignment: .top, spacing: 12) {
                Text(verbatim: line).font(ClipsFont.read(12.5)).monospacedDigit().foregroundStyle(skin(problem == nil ? .second : .text)).lineLimit(2)
                Spacer(minLength: 0)
                if let detail = draft.failure?.detail, !detail.isEmpty, !isWorking { DetailKey(text: detail) }
            }
            .frame(height: 34, alignment: .top)
        } keys: {
            if isWorking {
                Button("Stop") { model.stopOwnVoice() }.disabled(model.ownRunning == nil)
                Button("Close") { model.ownDraft = nil }.keyboardShortcut(.cancelAction)
            } else {
                Button("Cancel") { model.ownDraft = nil }.keyboardShortcut(.cancelAction)
                Button(model.makeVoiceTitle) { model.makeVoice() }.buttonStyle(.clipsKey(.main, .panel)).keyboardShortcut(.defaultAction).disabled(!model.canMakeVoice)
            }
        }
    }

    private var name: Binding<String> { Binding(get: { draft.name }, set: { model.ownDraft?.name = $0 }) }

    private var problem: String? { draft.failure?.sentence ?? draft.chosen?.why }

    private var line: String {
        if let making = model.learningName { return ["Making the voice \(making).", model.ownRunning?.message].compactMap { $0 }.joined(separator: " ") }
        return problem ?? draft.chosen?.hint ?? ""
    }

    private var file: some View {
        HStack(spacing: 12) {
            if let file = draft.file {
                Image(systemName: "waveform").font(.system(size: 17, weight: .semibold)).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: file.lastPathComponent).font(ClipsFont.name(14)).lineLimit(1).truncationMode(.middle)
                    Text(verbatim: draft.seconds.map(ClipsTime.length) ?? "Recording").font(ClipsFont.read(12.5)).monospacedDigit().foregroundStyle(skin(.second))
                }
                Spacer(minLength: 0)
                Button("Choose another", action: choose).buttonStyle(.clipsKey(.plain, .panel)).fixedSize()
            } else {
                Spacer(minLength: 0)
                Button("Choose a recording", action: choose).buttonStyle(.clipsKey(.plain, .panel)).fixedSize()
                Text("or drop it here").font(ClipsFont.read(13.5)).foregroundStyle(skin(.second))
                Spacer(minLength: 0)
            }
        }
        .padding(.horizontal, 14)
        .frame(height: 76)
        .background(skin(isOver ? .chosenRow : .field), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(MovieDrop(take: { urls in if let first = urls.first { model.takeRecording(first) } }, isOver: { isOver = $0 }))
        .disabled(isWorking)
    }

    private func choose() {
        ClipsFilePanel.choose(["wav", "m4a", "mp3", "aac", "flac", "aiff", "ogg", "mov", "mp4"], "A recording of one voice", prompt: "Choose") {
            model.takeRecording(URL(fileURLWithPath: $0))
        }
    }
}

/// One choice of two: the sign at the left, the words, and what it costs at the right.
private struct OwnVoiceRow: View {
    let title: String
    var note: String?
    var trailing: String?
    let isOn: Bool
    let choose: () -> Void
    @State private var isPointed = false
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.ownVoiceRow")
        // lint-rules-ignore: short list (4 rows)
        Button(action: choose) {
            HStack(spacing: 12) {
                Image(systemName: isOn ? "checkmark.circle.fill" : "circle").font(.system(size: 16, weight: .semibold)).foregroundStyle(skin(isOn ? .text : .third))
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: title).font(ClipsFont.name(13.5)).foregroundStyle(skin(.text)).lineLimit(1)
                    if let note { Text(verbatim: note).font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).lineLimit(1) }
                }
                Spacer(minLength: 0)
                if let trailing { Text(verbatim: trailing).font(ClipsFont.read(12.5)).monospacedDigit().foregroundStyle(skin(.second)) }
            }
            .padding(.horizontal, 10)
            .frame(height: note == nil ? 38 : 48)
            .background(isOn ? skin(.chosenRow) : isPointed && isEnabled ? skin(.field) : .clear, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .onHover { isPointed = $0 }
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}
