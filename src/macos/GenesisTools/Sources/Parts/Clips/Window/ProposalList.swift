import SwiftUI

/// Transcribing heats the Mac, so a person says yes each time, after reading how much sound it is.
struct WordsBanner: View {
    let question: ClipsWindowModel.WordsQuestion
    let confirm: () -> Void

    var body: some View {
        let _ = RenderProbe.hit("clips.wordsBanner")
        VStack(alignment: .leading, spacing: 8) {
            Text("This clip has no words").font(ClipsFont.name(15))
            Text(verbatim: "\(question.reason) Captions and effects with text need them.").font(ClipsFont.read()).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            Button("Get them", action: confirm).buttonStyle(.clipsKey(.main))
            Text(verbatim: "\(ClipsTime.length(question.seconds)) of sound, on this Mac, free").font(ClipsFont.read(12)).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 6)
    }
}

/// The versions of one proposal as a short list of choices; a click shows it in the picture.
struct VersionPicker: View {
    let versions: [ClipsProposal.Variant]
    let chosen: String?
    /// The version that is in the clip.
    let taken: String?
    let pick: (String) -> Void

    var body: some View {
        let _ = RenderProbe.hit("clips.versionPicker")
        VStack(alignment: .leading, spacing: 2) {
            ForEach(versions) { version in
                Button { pick(version.id) } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 7) {
                        Image(systemName: version.id == chosen ? "largecircle.fill.circle" : "circle")
                            .foregroundStyle(version.id == chosen ? AnyShapeStyle(.tint) : AnyShapeStyle(.tertiary))
                        Text(verbatim: version.title).fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 4)
                        if version.id == taken { Image(systemName: "checkmark").foregroundStyle(Color(nsColor: TimelineInk.keptWord)).accessibilityLabel("In the clip") }
                    }
                    .padding(.vertical, 3)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(version.id == chosen ? .isSelected : [])
            }
        }
    }
}
