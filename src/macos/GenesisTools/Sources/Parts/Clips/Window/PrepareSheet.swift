import AppKit
import SwiftUI

/// Which recording to prepare: the newest one of a streamer, or one address.
struct PrepareSheet: View {
    private enum Source { case streamer, address, folder }

    let model: ClipsWindowModel
    let close: () -> Void
    @State private var source = Source.streamer
    @State private var streamer = ""
    @State private var address = ""
    @State private var folder: URL?
    /// What the service makes when nobody says a number.
    @State private var count = 5

    @Environment(\.clipsSkin) private var skin

    private var streamers: [ClipsOverview.Streamer] { model.overview.value?.streamers ?? [] }
    private var url: URL? { AddressSheet.address(in: address) }

    var body: some View {
        let _ = RenderProbe.hit("clips.prepareSheet")
        ClipsSheet(title: "Make clips from what?", about: "The app finds the best moments, cuts them to whole sentences and edits them. Each clip shows as soon as it is ready. Nothing is posted.") {
            ChoiceBar(name: "From", choices: [.init(Source.streamer, "His newest stream", blocked: streamers.isEmpty ? "You have no streamer yet" : nil), .init(.address, "One stream"), .init(.folder, "A folder of clips")], chosen: source) { source = $0 }
            Group {
                switch source {
                case .streamer:
                    MenuButton(style: .clipsKey(.plain, .panel), items: { streamers.map { one in .action(one.name, checked: one.slug == streamer) { streamer = one.slug } } }) {
                        KeyLabel(title: streamers.first { $0.slug == streamer }?.name ?? "Choose a streamer", symbol: "chevron.down")
                    }
                    .accessibilityLabel("Streamer")
                case .address: ClipsField(title: "Address", prompt: "https://www.twitch.tv/videos/…", text: $address, submit: submit)
                case .folder:
                    HStack(spacing: 12) {
                        Button("Choose a folder", action: chooseFolder).buttonStyle(.clipsKey(.plain, .panel))
                        if let folder {
                            PathLabel(path: folder.path, font: ClipsFont.read(13.5), showIcons: false, title: folder.lastPathComponent, color: skin(.second))
                        } else {
                            Text("None yet").font(ClipsFont.read(13.5)).foregroundStyle(skin(.second))
                        }
                    }
                }
            }
            // The kinds of a source have one height, so the rest of the sheet stands still.
            .frame(height: 44)
            HStack(spacing: 10) {
                Text("At most").font(ClipsFont.name(14))
                Button { count = max(1, count - 1) } label: { Image(systemName: "minus").font(.system(size: 11, weight: .bold)).frame(width: 10, height: 14) }.buttonStyle(.clipsKey()).accessibilityLabel("Fewer").disabled(count == 1)
                Text(verbatim: Plural.count(count, "clip")).font(ClipsFont.part(15)).monospacedDigit().frame(minWidth: 62)
                Button { count = min(20, count + 1) } label: { Image(systemName: "plus").font(.system(size: 11, weight: .bold)).frame(width: 10, height: 14) }.buttonStyle(.clipsKey()).accessibilityLabel("More").disabled(count == 20)
                Text("Fewer when the other moments are weak").font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).lineLimit(1)
            }
        } keys: {
            Button("Cancel", action: close).keyboardShortcut(.cancelAction)
            Button("Make them", action: submit).buttonStyle(.clipsKey(.main, .panel)).keyboardShortcut(.defaultAction).disabled(!canStart)
        }
        .onAppear {
            streamer = (streamers.first { $0.recordings + $0.clips > 0 } ?? streamers.first)?.slug ?? ""
            address = AddressSheet.copied() ?? ""
            if streamers.isEmpty { source = .address }
        }
    }

    /// What the service is asked for: a streamer's slug, an address or a path.
    private var asked: String? {
        switch source {
        case .streamer: streamer.isEmpty ? nil : streamer
        case .address: url?.absoluteString
        case .folder: folder?.path
        }
    }

    private var canStart: Bool { asked != nil }

    private func submit() {
        if let asked {
            HubMainBusy.measure("clips.prepare.start")
            model.prepare(asked, count: count)
        }
    }

    private func chooseFolder() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.prompt = "Choose"
        if panel.runModal() == .OK { folder = panel.url }
    }
}
