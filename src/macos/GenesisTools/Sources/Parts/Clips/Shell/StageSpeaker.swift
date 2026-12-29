import SwiftUI

/// Sound on or off for everything that the window plays. It stays as a person left it, also after a new start; how loud it is
/// follows the Mac.
struct StageSpeaker: View {
    let player: ClipsPlayer
    @Environment(\.clipsSkin) private var skin
    @State private var isPointed = false

    var body: some View {
        let _ = RenderProbe.hit("clips.stageSpeaker")
        let isOff = player.muted
        Button {
            HubMainBusy.measure("clips.stage.sound")
            player.muted.toggle()
        } label: {
            Image(systemName: isOff ? "speaker.slash.fill" : "speaker.wave.2.fill").font(.system(size: 12, weight: .bold)).foregroundStyle(isOff ? skin(.second) : skin(.text))
                .frame(width: 30, height: 26)
                .background(skin(.roomKey).opacity(isPointed || isOff ? 1 : 0.55), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                .contentShape(Rectangle().inset(by: -4))
        }
        .buttonStyle(CardPress())
        .onHover { isPointed = $0 }
        .instantTooltip(isOff ? "Sound on (M)" : "Sound off (M)")
        .accessibilityLabel("Sound")
        .accessibilityValue(isOff ? "off" : "on")
    }
}

/// How fast it plays. The number stands beside the speaker, and a press opens the choice.
struct StageSpeed: View {
    let player: ClipsPlayer
    @Environment(\.clipsSkin) private var skin
    @State private var isPointed = false

    var body: some View {
        let _ = RenderProbe.hit("clips.stageSpeed")
        let isUsual = player.speed == 1
        SpeedMenu(player: player) {
            Text(verbatim: ClipsPlayer.words(of: player.speed)).font(ClipsFont.name(12)).monospacedDigit().foregroundStyle(isUsual ? skin(.second) : skin(.text)).fixedSize()
                .frame(minWidth: 30).frame(height: 26)
                .background(skin(.roomKey).opacity(isPointed || !isUsual ? 1 : 0.55), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                .contentShape(Rectangle().inset(by: -4))
        }
        .onHover { isPointed = $0 }
    }
}

struct SpeedMenu<Label: View>: View {
    let player: ClipsPlayer
    @ViewBuilder let label: () -> Label

    var body: some View {
        let _ = RenderProbe.hit("clips.speedMenu")
        MenuButton(style: CardPress(), items: {
            ClipsPlayer.speeds.map { speed in MenuButtonItem.action(ClipsPlayer.words(of: speed), checked: speed == player.speed) {
                HubMainBusy.measure("clips.stage.speed")
                player.speed = speed
            } }
        }, label: label)
            .instantTooltip("How fast it plays (J and L)")
            .accessibilityLabel("Speed")
            .accessibilityValue(ClipsPlayer.words(of: player.speed))
    }
}

/// The second on its pin over the hill, and beside it how fast it plays while that is not the usual speed.
struct ClockPin: View {
    let player: ClipsPlayer
    /// How long the clip is, for VoiceOver; nil for a recording.
    var seconds: Double?
    @Environment(\.clipsSkin) private var skin

    /// The room for the pin, whose middle is the playhead.
    static func width(_ usual: CGFloat, _ player: ClipsPlayer) -> CGFloat { player.speed == 1 ? usual : usual + 38 }

    var body: some View {
        let _ = RenderProbe.hit("clips.clockPin")
        VStack(spacing: 0) {
            HStack(spacing: 0) {
                Text(verbatim: ClipsTime.clock(player.second)).font(ClipsFont.part(13)).monospacedDigit().foregroundStyle(skin(.window)).fixedSize().padding(.horizontal, 8)
                    .accessibilityLabel("Second")
                    .accessibilityValue(seconds.map { "\(ClipsTime.clock(player.second)) of \(ClipsTime.clock($0))" } ?? ClipsTime.clock(player.second))
                if player.speed != 1 {
                    SpeedMenu(player: player) {
                        Text(verbatim: ClipsPlayer.words(of: player.speed)).font(ClipsFont.part(13)).monospacedDigit().foregroundStyle(skin(.ink)).fixedSize()
                            .padding(.horizontal, 6).frame(height: 18).background(skin(.laugh), in: RoundedRectangle(cornerRadius: 6, style: .continuous)).padding(.trailing, 4).frame(height: 24)
                    }
                }
            }
            .frame(minWidth: 48).frame(height: 24)
            .background(skin(.text), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            skin(.text).frame(width: 3, height: 58).accessibilityHidden(true)
        }
        // At the usual speed the hill under it takes every press.
        .allowsHitTesting(player.speed != 1)
    }
}
