import SwiftUI

/// The tab of a streamer's page with what his channels hold on the sites: the clips of viewers and the older streams.
struct PersonViewers: View {
    let model: BrowseModel
    let slug: String
    let width: CGFloat
    @Environment(\.clipsSkin) private var skin

    private var channels: [BrowseChannelRef] { model.known.first { $0.slug == slug }?.channels ?? [] }

    var body: some View {
        let _ = RenderProbe.hit("clips.personViewers")
        VStack(alignment: .leading, spacing: 0) {
            if !model.isHere {
                PageFailed(failure: .newerService("The clips of viewers")) { Task { await model.read() } }
            } else if channels.isEmpty {
                PageEmpty(title: "No channel of him is known", fact: "Look him up in Browse, and watch him there; then his channel is on this page.", mood: .looks)
            } else {
                if channels.count > 1 {
                    HStack(spacing: 6) {
                        ForEach(channels, id: \.self) { ref in
                            Button(ref.site.title) { Task { await model.show(ref) } }.buttonStyle(.clipsKey()).opacity(model.open == ref ? 1 : 0.55)
                        }
                    }
                    .padding(.horizontal, ClipsMeasure.edge)
                    .padding(.top, 14)
                }
                BrowseChannel(model: model, width: width, showsHead: false)
                BrowseBar(model: model)
            }
        }
        .frame(width: width, alignment: .topLeading)
        .browseLook(model)
        .task(id: slug) {
            await model.read()
            if let ref = channels.first, model.open.map({ !channels.contains($0) }) ?? true { await model.show(ref) }
        }
    }
}

extension View {
    /// The clip that is looked at large lies over the page.
    func browseLook(_ model: BrowseModel) -> some View {
        overlay {
            if let id = model.looks, let clip = model.shownClips.first(where: { $0.id == id }) { BrowseLook(model: model, clip: clip) }
        }
    }
}
