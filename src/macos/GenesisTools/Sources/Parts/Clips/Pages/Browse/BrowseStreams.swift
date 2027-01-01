import SwiftUI

/// The past streams of a channel as evenings. A stream that is closed says why and cannot be chosen.
struct BrowseStreams: View {
    let model: BrowseModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.browseStreams")
        switch model.streams {
        case .idle, .loading: PageWaits(title: "Reading the streams")
        case .failed(let failure): PageFailed(failure: failure) { Task { await model.readStreams() } }
        case .loaded(let all):
            if all.isEmpty {
                PageEmpty(title: "No past streams", fact: "The site keeps no stream of this channel now.", mood: .looks)
            } else {
                ScrollViewReader { reader in
                    ScrollView(.vertical) {
                        LazyVStack(alignment: .leading, spacing: 6) {
                            ForEach(model.shownStreams) { stream in row(stream) }
                        }
                        .padding(.horizontal, ClipsMeasure.edge)
                        .padding(.vertical, 8)
                    }
                    .onChange(of: model.walked) { if let focus = model.choice.focus { reader.scrollTo(focus) } }
                }
            }
        }
    }

    private func row(_ stream: BrowseStream) -> some View {
        let isOn = model.choice.chosen.contains(stream.id)
        return HStack(spacing: 12) {
            Image(systemName: stream.locked != nil ? "lock.fill" : isOn ? "checkmark.circle.fill" : "circle").font(.system(size: 16, weight: .semibold))
                .foregroundStyle(skin(isOn ? .mainKey : .third)).frame(width: 20).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: BrowseWords.day(stream.startedAt)).font(ClipsFont.name(13.5)).foregroundStyle(skin(.text))
                Text(verbatim: stream.title).font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).lineLimit(1)
                if let why = stream.locked { Text(verbatim: why).font(ClipsFont.read(12)).foregroundStyle(skin(.warning)) }
            }
            Spacer(minLength: 8)
            if stream.live { Text("Live now").font(ClipsFont.name(12)).foregroundStyle(skin(.live)) }
            if stream.here { Button("Open") { model.showRecording("\(stream.site.rawValue)-\(stream.id)".lowercased()) }.buttonStyle(.clipsKey()) }
            Text(verbatim: BrowseWords.length(stream.durationSec)).font(ClipsFont.read(12.5)).monospacedDigit().foregroundStyle(skin(.second))
        }
        .padding(10)
        .background(skin(isOn ? .chosenRow : .field), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .opacity(stream.locked == nil ? 1 : 0.65)
        .contentShape(Rectangle())
        .onTapGesture {
            if stream.locked == nil { model.click(stream.id, shift: NSEvent.modifierFlags.contains(.shift), command: NSEvent.modifierFlags.contains(.command)) }
        }
        .id(stream.id)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(isOn ? .isSelected : [])
        .accessibilityAction { if stream.locked == nil { model.click(stream.id, shift: false, command: true) } }
    }
}
