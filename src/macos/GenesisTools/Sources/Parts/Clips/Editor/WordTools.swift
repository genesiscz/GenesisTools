import SwiftUI

/// Takes the place of the tools over the timeline while a block of words is open, and after a correction whose mistake stands
/// in more places.
struct WordTools: View {
    let model: ClipsWindowModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.wordTools")
        HStack(spacing: 8) {
            if let correction = model.edit.correction, model.edit.word == nil {
                said("“\(correction.find)” stands in \(Plural.count(correction.more, "more place"))")
                always
                Button("Correct it \(Plural.count(correction.more, "More Time"))") { model.correctEverywhere() }
                    .buttonStyle(.clipsKey(.main)).fixedSize().instantTooltip("“\(correction.find)” to “\(correction.replace)” in the whole clip. ⌘Z brings it back")
                IconButton(systemName: "xmark", tooltip: "Leave the others as they are", size: 11, tint: skin(.second)) { model.edit.correction = nil }
            } else {
                said("Return saves, Tab goes on, Esc leaves it")
                always
            }
        }
    }

    @ViewBuilder private var always: some View {
        if let streamer = model.clip.value?.clip.streamer {
            Button { model.edit.keepsWords.toggle() } label: {
                HStack(spacing: 6) {
                    Image(systemName: model.edit.keepsWords ? "checkmark.square.fill" : "square").font(.system(size: 13, weight: .semibold))
                    Text(verbatim: "Always for \(model.streamerName(streamer))").lineLimit(1)
                }
            }
            .buttonStyle(.clipsKey(.quiet)).fixedSize()
            .instantTooltip("Every later clip of \(model.streamerName(streamer)) gets the corrected word too")
            .accessibilityRepresentation { Toggle("Always for \(model.streamerName(streamer))", isOn: Binding(get: { model.edit.keepsWords }, set: { model.edit.keepsWords = $0 })) }
        }
    }

    /// A whole sentence or none.
    private func said(_ words: String) -> some View {
        ViewThatFits(in: .horizontal) {
            Text(verbatim: words).font(ClipsFont.read()).foregroundStyle(skin(.second)).lineLimit(1).fixedSize()
            Color.clear.frame(width: 0, height: 0)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .layoutPriority(1)
    }
}
