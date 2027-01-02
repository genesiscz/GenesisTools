import SwiftUI

/// Transcribing heats the Mac, so a person says yes each time, after reading how much sound it is.
struct WordsBanner: View {
    let question: ClipsWindowModel.WordsQuestion
    let confirm: () -> Void
    /// Set where the clip has words and some came through broken: the question can be put away.
    var putAway: (() -> Void)? = nil

    var body: some View {
        let _ = RenderProbe.hit("clips.wordsBanner")
        VStack(alignment: .leading, spacing: 8) {
            Text(putAway == nil ? "This clip has no words" : "Hear it again").font(ClipsFont.name(15))
            Text(verbatim: putAway == nil ? "\(question.reason) Captions and effects with text need them." : question.reason).font(ClipsFont.read()).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                Button(putAway == nil ? "Get them" : "Yes, hear it", action: confirm).buttonStyle(.clipsKey(.main))
                if let putAway { Button("Not now", action: putAway).buttonStyle(.clipsKey()) }
            }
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
