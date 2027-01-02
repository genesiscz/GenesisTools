import SwiftUI

/// The red mark of a moment or a clip that can get the channel punished.
struct DangerMark: View {
    var size: CGFloat = 12

    var body: some View {
        Image(systemName: "exclamationmark.octagon.fill")
            .font(.system(size: size, weight: .bold))
            .foregroundStyle(.red)
            .accessibilityLabel("Dangerous")
    }
}

/// A way out of a dangerous word, with the tools that the clip has already.
enum DangerWay { case hideWord, musicOut }

/// One line over a picture or a check: the masked word, its second (a press plays it) and where it was heard, and on a
/// clip the ways out. A song whose words nobody checked is a quiet grey line, never a red one.
struct DangerLine: View {
    let danger: ClipsDanger
    let play: (Double) -> Void
    /// Nil where there is no clip yet.
    var take: ((DangerWay, Double) -> Void)?

    var body: some View {
        let _ = RenderProbe.hit("clips.dangerLine")
        if danger.isRed, let mark = danger.marks.first {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 7) {
                    DangerMark(size: 14)
                    Text(verbatim: Self.words(mark, more: danger.marks.count - 1)).font(ClipsFont.strong(12.5)).foregroundStyle(.white).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 4)
                    if let at = mark.playSec {
                        Button(ClipsTime.clock(at)) { play(at) }
                            .buttonStyle(.clipsKey(.paper)).fixedSize().instantTooltip("Play it from here").accessibilityLabel("Play it at \(ClipsTime.clock(at))")
                    }
                }
                // A word on screen has no sound to hide, so only a word that is heard offers the way out.
                if let take {
                    let said = danger.marks.first { $0.`where` != .screen }
                    let song = danger.marks.first { $0.`where` == .song }
                    if said != nil || song != nil {
                        HStack(spacing: 6) {
                            if let said {
                                Button("Hide the word") { take(.hideWord, said.atSec) }.buttonStyle(.clipsKey(.paper)).instantTooltip("It is hidden with its sound")
                            }
                            if let song {
                                Button("Take the music out") { take(.musicOut, song.atSec) }.buttonStyle(.clipsKey(.paper)).instantTooltip("The clip plays without its music")
                            }
                        }
                    }
                }
            }
            .padding(9)
            .background(.black.opacity(0.82), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(.red, lineWidth: 2).allowsHitTesting(false))
            .accessibilityElement(children: .contain)
        } else {
            HStack(spacing: 7) {
                Image(systemName: "questionmark.circle").font(.system(size: 12, weight: .bold)).accessibilityHidden(true)
                Text(verbatim: danger.say).font(ClipsFont.read(12)).lineLimit(2).fixedSize(horizontal: false, vertical: true)
            }
            .foregroundStyle(.white.opacity(0.75))
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(.black.opacity(0.62), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
    }

    static func words(_ mark: ClipsDanger.Mark, more: Int) -> String {
        let also = more > 0 ? ", and \(Plural.count(more, "more place"))" : ""
        return "Says \"\(mark.masked)\" \(mark.`where`.words)\(also)"
    }
}
