import SwiftUI

/// Which other clips belong beside this one: the same moment from other streamers, or an earlier try of the same thing.
struct PairSheet: View {
    let model: ClipsWindowModel
    let close: () -> Void
    @State private var kind = ClipsAPI.Pair.Kind.moment
    @State private var chosen: [String] = []
    @Environment(\.clipsSkin) private var skin
    private static let most = 4

    var body: some View {
        let _ = RenderProbe.hit("clips.pairSheet")
        ClipsSheet(title: "Which clip belongs to it?",
                   about: kind == .moment ? "The app lines them up by their sound. Then it can cut between them, or show who says what."
                       : "The earlier try plays above this one for six seconds, with Before and After.") {
            ChoiceBar(name: "The other clip is", choices: [.init(.moment, "The same moment"), .init(.earlier, "An earlier try")], chosen: kind) { next in
                kind = next
                if next == .earlier { chosen = Array(chosen.prefix(1)) }
            }
            if model.pairable.isEmpty {
                Text("There is no other clip yet.").font(ClipsFont.read(14)).foregroundStyle(skin(.second)).frame(maxWidth: .infinity, minHeight: 120)
            } else {
                ScrollView {
                    LazyVStack(spacing: 4) { ForEach(model.pairable) { clip in row(clip) } }.padding(2).scrollOverflowContent()
                }
                .scrollOverflowHints()
                .frame(height: 236)
            }
        } keys: {
            Button("Cancel", action: close).keyboardShortcut(.cancelAction)
            Button(chosen.count > 1 ? "Put \(chosen.count) beside it" : "Put it beside") {
                HubMainBusy.measure("clips.pair.put")
                model.pair(with: chosen, as: kind)
            }.buttonStyle(.clipsKey(.main, .panel)).keyboardShortcut(.defaultAction).disabled(chosen.isEmpty)
        }
    }

    private func row(_ clip: ClipsOverview.ClipRow) -> some View {
        let isOn = chosen.contains(clip.id)
        return Button { choose(clip.id, !isOn) } label: {
            HStack(spacing: 12) {
                ClipsPicture(filling: clip.movie, pixels: 120).frame(width: 60, height: 34).background(skin(.key)).clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: clip.title).font(ClipsFont.name(13.5)).foregroundStyle(skin(.text)).lineLimit(1)
                    Text(verbatim: [clip.streamer.map(model.streamerName), ClipsTime.length(clip.durationSec)].compactMap { $0 }.joined(separator: ", ")).font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).lineLimit(1)
                }
                Spacer(minLength: 0)
                Image(systemName: isOn ? "checkmark.circle.fill" : "circle").font(.system(size: 17, weight: .semibold)).foregroundStyle(isOn ? skin(.text) : skin(.third))
            }
            .padding(.horizontal, 10)
            .frame(height: 50)
            .background(isOn ? skin(.chosenRow) : .clear, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .accessibilityLabel(clip.title)
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }

    /// An earlier try is one clip; the same moment can have several.
    private func choose(_ id: String, _ isOn: Bool) {
        chosen.removeAll { $0 == id }
        guard isOn else { return }
        chosen = kind == .earlier ? [id] : Array((chosen + [id]).suffix(Self.most))
    }
}
