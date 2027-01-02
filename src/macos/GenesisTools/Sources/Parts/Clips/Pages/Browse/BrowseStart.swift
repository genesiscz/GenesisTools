import SwiftUI

/// What stands there from the beginning: the channels of the streamers who are known.
struct BrowseStart: View {
    let shell: ShellModel
    let model: BrowseModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.browseStart")
        if model.known.isEmpty {
            PageEmpty(title: "Look up a channel", fact: "Type a name, and Twitch and Kick say whom they have. An address of a channel, a clip or a stream works too.", mood: .looks)
        } else {
            ScrollView(.vertical) {
                VStack(alignment: .leading, spacing: 14) {
                    Text("Your streamers").font(ClipsFont.part(18)).foregroundStyle(skin(.text))
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 250), spacing: ClipsMeasure.tileGap)], alignment: .leading, spacing: ClipsMeasure.tileGap) {
                        ForEach(model.known) { streamer in card(streamer) }
                    }
                }
                .padding(.horizontal, ClipsMeasure.edge)
                .padding(.vertical, 24)
            }
        }
    }

    private func card(_ streamer: BrowseKnownStreamer) -> some View {
        HStack(spacing: 12) {
            // The same face as in the list at the side. Somebody who is not in it has the picture of his channel.
            if let row = shell.streamers.first(where: { $0.slug == streamer.slug }) {
                StreamerFace(row: row, size: 46, cover: shell.cover(of: row.slug)).padding(2)
            } else {
                BrowsePicture(address: streamer.picture, symbol: "person.fill").frame(width: 46, height: 46).clipShape(Circle())
            }
            VStack(alignment: .leading, spacing: 6) {
                Text(verbatim: streamer.name).font(ClipsFont.name(14)).foregroundStyle(skin(.text)).lineLimit(1)
                HStack(spacing: 6) {
                    ForEach(streamer.channels, id: \.self) { ref in
                        Button(ref.site.title) { Task { await model.show(ref) } }
                            .buttonStyle(.clipsKey())
                            .accessibilityLabel("\(streamer.name) on \(ref.site.title)")
                    }
                }
            }
            Spacer(minLength: 0)
        }
        .padding(12)
        .background(skin(.field), in: RoundedRectangle(cornerRadius: ClipsMeasure.cardCorner, style: .continuous))
    }
}

/// Whom the two sites have of a name, and why a site has nobody.
struct BrowseFoundList: View {
    let model: BrowseModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.browseFoundList")
        let found = model.found
        if found?.found.isEmpty != false {
            PageEmpty(title: "Nobody of this name", fact: found?.missing.map(\.why).joined(separator: " ") ?? "Neither site has a channel of this name.", mood: .oops)
        } else {
            ScrollView(.vertical) {
                VStack(alignment: .leading, spacing: ClipsMeasure.tileGap) {
                    ForEach(found?.found ?? []) { head in row(head) }
                    ForEach(found?.missing ?? [], id: \.site) { missing in
                        Text(verbatim: missing.why).font(ClipsFont.read(13)).foregroundStyle(skin(.second))
                    }
                }
                .padding(.horizontal, ClipsMeasure.edge)
                .padding(.vertical, 24)
            }
        }
    }

    private func row(_ head: BrowseHead) -> some View {
        Button { Task { await model.show(head.ref) } } label: {
            HStack(spacing: 14) {
                BrowsePicture(address: head.picture, symbol: "person.fill").frame(width: 56, height: 56).clipShape(Circle())
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: head.name).font(ClipsFont.part(17)).foregroundStyle(skin(.text))
                    Text(verbatim: BrowseWords.head(head)).font(ClipsFont.read(13)).foregroundStyle(skin(.second))
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.system(size: 13, weight: .bold)).foregroundStyle(skin(.third))
            }
            .padding(12)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .background(skin(.field), in: RoundedRectangle(cornerRadius: ClipsMeasure.cardCorner, style: .continuous))
    }
}

/// The addresses that were pasted: what each is, and which lines could not be read.
struct BrowseAddresses: View {
    let model: BrowseModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.browseAddresses")
        ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(model.found?.addresses ?? []) { address in row(address) }
                ForEach(model.found?.refused ?? [], id: \.line) { refused in
                    HStack(spacing: 10) {
                        Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(skin(.warning)).accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(verbatim: refused.line).font(ClipsFont.name(13)).foregroundStyle(skin(.text)).lineLimit(1).truncationMode(.middle)
                            Text(verbatim: refused.why).font(ClipsFont.read(12.5)).foregroundStyle(skin(.second))
                        }
                    }
                    .padding(10)
                }
            }
            .padding(.horizontal, ClipsMeasure.edge)
            .padding(.vertical, 24)
        }
    }

    private func row(_ address: BrowseAddress) -> some View {
        let isOn = model.choice.chosen.contains(address.url)
        return HStack(spacing: 12) {
            BrowsePicture(address: address.thumbnail, symbol: address.isStream ? "play.rectangle.fill" : "film").frame(width: 96, height: 54).clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: address.title).font(ClipsFont.name(13.5)).foregroundStyle(skin(.text)).lineLimit(1)
                Text(verbatim: address.locked ?? "\(address.isStream ? "Stream" : "Clip")\(address.durationSec.map { ", " + BrowseWords.length($0) } ?? "")").font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).lineLimit(2)
            }
            Spacer(minLength: 0)
            if let clip = address.clipId { Button("Open") { model.showClip(clip) }.buttonStyle(.clipsKey()) }
        }
        .padding(10)
        .background(skin(isOn ? .chosenRow : .field), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .contentShape(Rectangle())
        .onTapGesture { model.click(address.url, shift: NSEvent.modifierFlags.contains(.shift), command: NSEvent.modifierFlags.contains(.command)) }
        .accessibilityElement(children: .contain).accessibilityLabel(address.title)
        .accessibilityAddTraits(isOn ? .isSelected : [])
        .accessibilityAction { model.click(address.url, shift: false, command: true) }
    }
}
