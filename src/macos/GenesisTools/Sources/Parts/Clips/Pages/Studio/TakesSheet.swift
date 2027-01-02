import GenesisKit
import SwiftUI

/// The made takes of one sentence: the voice to hear, the pictures to see, and the one that the video shows.
struct TakesSheet: View {
    let model: StudioModel
    let scene: String
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.takesSheet")
        let parts = model.takes(of: scene)
        VStack(alignment: .leading, spacing: 14) {
            PageTitle("Older takes", size: 26)
            if let say = model.studio?.video.scenes.first(where: { $0.id == scene })?.say {
                Text(verbatim: say).font(ClipsFont.read(14)).foregroundStyle(skin(.second)).lineLimit(2)
            }
            FittedScroll(maxHeight: 400) {
                VStack(alignment: .leading, spacing: 18) {
                    ForEach(parts, id: \.part) { need in part(need) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                // The shadow of the last key needs this much.
                .padding(.bottom, 5)
            }
            HStack {
                Spacer(minLength: 0)
                Button("Done") { model.sheet = nil }.buttonStyle(.clipsKey(.plain, .panel)).keyboardShortcut(.cancelAction)
            }
        }
        .padding(26)
        .frame(width: 520)
        .background(skin(.window))
        .foregroundStyle(skin(.text))
    }

    private func part(_ need: ClipsStudio.Need) -> some View {
        let isVoice = need.part == "voice"
        return VStack(alignment: .leading, spacing: 8) {
            Text(verbatim: isVoice ? "Voice" : need.isMotion ? "Moving picture" : "Picture").font(ClipsFont.strong(13.5))
            ForEach(need.takes ?? []) { take in
                HStack(spacing: 12) {
                    if isVoice {
                        Button { model.playTake(take.path) } label: { Image(systemName: "play.fill") }
                            .buttonStyle(.clipsKey()).fixedSize().instantTooltip("Hear take \(take.take)").accessibilityLabel("Hear take \(take.take)")
                    } else {
                        SmallPicture(address: take.path, isMoving: need.isMotion)
                            .frame(width: 60, height: 96).clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
                    }
                    Text(verbatim: "Take \(take.take)").font(ClipsFont.read(13.5)).monospacedDigit()
                    Spacer(minLength: 0)
                    if take.orderId == need.orderId {
                        Text("In the video").font(ClipsFont.read(12.5)).foregroundStyle(skin(.second))
                    } else {
                        Button("Use this one") { model.choose(take: take.orderId, part: need.part, scene: scene) }.buttonStyle(.clipsKey()).fixedSize()
                    }
                }
            }
        }
    }
}
