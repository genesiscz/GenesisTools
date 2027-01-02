import AppKit
import SwiftUI

/// The settings of the Clips window (⌘,): how loud it may look, its keys, and the limits of the night.
@MainActor
enum ClipsSettings {
    private static var window: NSWindow?

    static func show(_ shell: ShellModel, tab: SettingsView.Tab? = nil) {
        // A page that is asked for by name is shown also when the window stands on another one.
        if window == nil || tab != nil {
            let next = make(shell, tab: tab ?? .look)
            if let old = window {
                next.setFrameTopLeftPoint(NSPoint(x: old.frame.minX, y: old.frame.maxY))
                old.orderOut(nil)
            }
            window = next
        }
        window?.makeKeyAndOrderFront(nil)
    }

    static func make(_ shell: ShellModel, tab: SettingsView.Tab = .look) -> NSWindow {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1000, height: 760), styleMask: [.titled, .closable, .fullSizeContentView], backing: .buffered, defer: false)
        window.title = "Settings"
        window.isReleasedWhenClosed = false
        window.titlebarAppearsTransparent = true
        let hosting = NSHostingView(rootView: SettingsView(shell: shell, tab: tab))
        hosting.sizingOptions = []
        window.contentView = hosting
        window.center()
        return window
    }
}

struct SettingsView: View {
    enum Tab: String, CaseIterable {
        case who = "Who does what", look = "Look", sound = "Sound", night = "At night", disk = "Disk", keys = "Keys"
        var symbol: String {
            switch self {
            case .who: "person.2.fill"
            case .disk: "internaldrive.fill"
            case .look: "paintpalette.fill"
            case .sound: "speaker.wave.2.fill"
            case .night: "moon.zzz.fill"
            case .keys: "keyboard"
            }
        }
    }

    let shell: ShellModel
    @State var tab = Tab.look
    private var skin: ClipsSkin { shell.choices.skin }

    var body: some View {
        let _ = RenderProbe.hit("clips.settingsView")
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                ForEach(Tab.allCases, id: \.self) { item in
                    Button { tab = item } label: {
                        VStack(spacing: 5) {
                            Image(systemName: item.symbol).font(.system(size: 17, weight: .semibold)).frame(height: 20)
                            Text(verbatim: item.rawValue).font(ClipsFont.name(12.5))
                        }
                        .foregroundStyle(tab == item ? skin(.text) : skin(.second)).frame(width: 116, height: 58)
                        .background(tab == item ? skin(.chosenRow) : .clear, in: RoundedRectangle(cornerRadius: 15, style: .continuous)).contentShape(Rectangle())
                    }
                    .buttonStyle(CardPress())
                    .accessibilityAddTraits(tab == item ? .isSelected : [])
                }
            }
            .padding(.top, 46)
            ScrollView(.vertical) {
                Group {
                    switch tab {
                    case .look: LookSettings(choices: shell.choices, defaults: shell.work.defaults)
                    case .who: WhoSettings(shell: shell)
                    case .disk: DiskSettings(shell: shell)
                    case .sound: SoundSettings(shell: shell)
                    case .night: NightSettings(shell: shell)
                    case .keys: KeySettings()
                    }
                }
                .padding(.horizontal, 26)
                .padding(.vertical, 20)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            // This is a window of its own: what was refused here would stand in the window behind it.
            if shell.work.notice?.isError == true { ShellNotice(shell: shell) }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(skin(.window))
        .ignoresSafeArea()
        .titlebarZone()
        .environment(\.clipsSkin, skin)
        .environment(\.clipsMotion, shell.choices.motion)
    }
}

private struct LookSettings: View {
    @Bindable var choices: ShellChoices
    let defaults: UserDefaults
    @Environment(\.clipsSkin) private var skin

    private func choice(_ name: String, _ isOn: Bool, _ set: @escaping (Bool) -> Void) -> some View {
        Toggle(name, isOn: Binding(get: { isOn }, set: set)).toggleStyle(ClipsSwitch()).labelsHidden()
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.lookSettings")
        VStack(alignment: .leading, spacing: 0) {
            PageTitle("How loud may it be?", size: 27)
            HStack(alignment: .top, spacing: 21) {
                look(.stickers, "Stickers", "Calm. Pictures as they are.")
                look(.cutouts, "Cut-outs", "He steps out of his card.")
            }
            .padding(.top, 20)
            VStack(spacing: 0) {
                SettingRow("Movement", "The Mac setting \u{201C}Reduce motion\u{201D} always wins") {
                    ChoiceBar(name: "Movement", choices: [.init(ClipsMotion.Amount.full, "Full"), .init(.little, "A little"), .init(.none, "None")], chosen: choices.motion) { choices.motion = $0 }
                }
                SettingRow("Snip", "The scissors at the foot of the list and on empty pages") {
                    ChoiceBar(name: "Snip", choices: [.init(ShellChoices.SnipShows.everywhere, "Everywhere"), .init(.working, "When he works"), .init(.never, "Never")], chosen: choices.snip) { choices.snip = $0 }
                }
                SettingRow("Cards play under the pointer", "Two seconds, without sound") { choice("Cards play under the pointer", choices.hoverMovies == .all) { choices.hoverMovies = $0 ? .all : .stage } }
                SettingRow("Paper when a clip is out", "Once, when the site has made it public") { choice("Paper when a clip is out", choices.celebrates == .posted) { choices.celebrates = $0 ? .posted : .never } }
                ForEach([ClipsPreferences.playOnSelect, ClipsPreferences.nextAfterDecision], id: \.key) { SavedSwitch(choice: $0, defaults: defaults) }
            }
            .padding(.top, 24)
        }
    }

    private func look(_ look: ClipsSkin.Look, _ title: String, _ words: String) -> some View {
        let isOn = choices.look == look
        return Button { choices.look = look } label: {
            VStack(alignment: .leading, spacing: 0) {
                LookSample(look: look).frame(width: 302, height: 189)
                    .overlay(RoundedRectangle(cornerRadius: isOn ? 24 : 18, style: .continuous).inset(by: isOn ? -6 : 0).strokeBorder(isOn ? skin(.text) : skin(.hairline), lineWidth: isOn ? 3 : 1))
                HStack(spacing: 8) {
                    Text(verbatim: title).font(ClipsFont.part(16)).foregroundStyle(skin(.text))
                    if isOn { Image(systemName: "checkmark.circle.fill").font(.system(size: 14)).foregroundStyle(skin(.sound, .sign)) }
                }
                .padding(.top, 14)
                Text(verbatim: words).font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).padding(.top, 3)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .accessibilityLabel("\(title). \(words)")
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

/// A small window in that look, drawn with its own signs and with nobody's face.
private struct LookSample: View {
    let look: ClipsSkin.Look
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.lookSample")
        HStack(spacing: 0) {
            skin(.side).frame(width: 44)
            VStack(alignment: .leading, spacing: 12) {
                Text("8 new clips").font(.system(size: 13, weight: .black, design: .rounded)).foregroundStyle(skin(.text))
                HStack(spacing: 7) {
                    ForEach([ClipsReason.laugh, .viewers, .shout, .chat], id: \.self) { reason in
                        RoundedRectangle(cornerRadius: 6, style: .continuous).fill(look == .cutouts ? skin(reason) : skin(.key)).frame(width: 30, height: 42)
                            .overlay(alignment: .bottom) { if look == .stickers { skin(reason).frame(height: 3) } }
                            .overlay(alignment: look == .cutouts ? .top : .bottomLeading) { ReasonSign(reason: reason, size: look == .cutouts ? 28 : 15).offset(x: look == .cutouts ? 0 : -4, y: look == .cutouts ? -8 : 4) }
                    }
                }
                .padding(.top, 4)
                Hill(values: [0.2, 0.5, 0.3, 0.9, 0.4, 0.3, 0.7, 0.5, 0.2, 0.6, 0.8]).fill(look == .cutouts ? skin(.hill) : skin(.third)).frame(height: 48).background(look == .cutouts ? skin(.sky) : skin(.field)).clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
            }
            .padding(12)
            (look == .cutouts ? skin(.laugh, .room) : skin(.field)).frame(width: 84).overlay { RoundedRectangle(cornerRadius: 7, style: .continuous).fill(.black.opacity(0.75)).frame(width: 58, height: 104) }
        }
        .background(skin(.window))
        .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        .accessibilityHidden(true)
    }
}

private struct SettingRow<Control: View>: View {
    let title: String
    let words: String
    let control: Control
    @Environment(\.clipsSkin) private var skin

    init(_ title: String, _ words: String, @ViewBuilder control: () -> Control) {
        self.title = title
        self.words = words
        self.control = control()
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.settingRow")
        HStack(spacing: 16) {
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: title).font(ClipsFont.name(15)).foregroundStyle(skin(.text))
                Text(verbatim: words).font(ClipsFont.read(12.5)).foregroundStyle(skin(.second))
            }
            Spacer(minLength: 0)
            control
        }
        .frame(minHeight: 62)
        .overlay(alignment: .top) { skin(.hairline).frame(height: 1) }
    }
}

private struct SavedSwitch: View {
    let choice: ClipsPreferences.Switch
    let defaults: UserDefaults
    @State private var isOn: Bool

    init(choice: ClipsPreferences.Switch, defaults: UserDefaults) {
        self.choice = choice
        self.defaults = defaults
        _isOn = State(initialValue: choice.value(defaults))
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.savedSwitch")
        SettingRow(choice.key == ClipsPreferences.playOnSelect.key ? "A clip plays when you choose it" : "The next clip comes after Keep and Drop", choice.key == ClipsPreferences.playOnSelect.key ? "Off: Space starts it" : "0.3 s after the stamp") {
            Toggle(choice.title, isOn: Binding(get: { isOn }, set: {
                isOn = $0
                defaults.set($0, forKey: choice.key)
            })).toggleStyle(ClipsSwitch()).labelsHidden()
        }
    }
}

/// What a person hears here, and how loud a finished clip is.
private struct SoundSettings: View {
    let shell: ShellModel
    @State private var saved: ClipsLoad<ClipsExportSettings> = .idle
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.soundSettings")
        VStack(alignment: .leading, spacing: 0) {
            PageTitle("What do you hear?", size: 27)
            VStack(spacing: 0) {
                SettingRow("Make clips as loud as the apps play them", loudness) {
                    if let now = saved.value {
                        Toggle("Make clips as loud as the apps play them", isOn: Binding(get: { now.isEven }, set: { set($0) })).toggleStyle(ClipsSwitch()).labelsHidden()
                    }
                }
                SettingRow("Clips play with sound", "The speaker beside the clip and the key M do the same") {
                    Toggle("Clips play with sound", isOn: Binding(get: { !shell.player.muted }, set: { shell.player.muted = !$0 })).toggleStyle(ClipsSwitch()).labelsHidden()
                }
                SettingRow("Sounds of the window", "Never while a clip plays with sound") {
                    HStack(spacing: 8) {
                        ForEach([("Stamp", ClipsSounds.Sound.stamp), ("Snip", .snip), ("Whoosh", .whoosh)], id: \.0) { name, sound in
                            Button { shell.sounds.play(sound) } label: { KeyLabel(title: name, symbol: "play.fill") }.buttonStyle(.clipsKey()).instantTooltip("Hear it once").accessibilityLabel("Hear the \(name.lowercased())")
                        }
                    }
                    Toggle("Sounds of the window", isOn: Binding(get: { shell.choices.sounds == .on }, set: { isOn in
                        shell.choices.sounds = isOn ? .on : .off
                        if isOn { shell.sounds.play(.stamp) }
                    })).toggleStyle(ClipsSwitch()).labelsHidden()
                }
            }
            .padding(.top, 20)
        }
        .task { await read() }
    }

    private var loudness: String {
        switch saved {
        case .loaded(let now): now.isEven ? "A quiet stream gets louder in the export, and a loud one quieter" : "The export keeps the loudness of the stream"
        case .failed(let failure): failure.sentence
        case .idle, .loading: "Reading it"
        }
    }

    private func read() async {
        guard shell.can(ClipsAPI.ExportSettings.name) else { return saved = .failed(.newerService("This")) }
        do { saved = .loaded(try await shell.backend.call(ClipsAPI.ExportSettings.self, .init())) } catch { saved = .failed(ClipsService.failure(error, of: ClipsAPI.ExportSettings.name)) }
    }

    private func set(_ isEven: Bool) {
        let before = saved
        saved = .loaded(.init(loudness: isEven ? "apps" : "as-is"))
        Task {
            do { saved = .loaded(try await shell.backend.call(ClipsAPI.SetExportSettings.self, .init(loudness: isEven ? "apps" : "as-is"))) } catch {
                saved = before
                shell.work.notice = .init(ClipsService.failure(error, of: ClipsAPI.SetExportSettings.name))
            }
        }
    }
}

/// When the app may work by itself. The limits come from the service, which also keeps them.
private struct NightSettings: View {
    let shell: ShellModel
    @State private var model: NightModel
    @Environment(\.clipsSkin) private var skin

    init(shell: ShellModel) {
        self.shell = shell
        _model = State(initialValue: NightModel(backend: shell.backend))
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.nightSettings")
        VStack(alignment: .leading, spacing: 0) {
            PageTitle("When may it work alone?", size: 27)
            Text(verbatim: lead).font(ClipsFont.read(14)).lineSpacing(4).foregroundStyle(skin(.second)).frame(maxWidth: 620, alignment: .leading).padding(.top, 10)
            if let night = model.night.value { VStack(spacing: 0) { limits(night) }.padding(.top, 20) }
            SettingRow("All work of the app", !shell.activity.paused ? "It goes on by itself" : shell.activity.stopping == true ? "Stopping…" : "All of it is stopped, also after a restart") {
                Button(shell.activity.paused ? "Go on" : "Stop all") { shell.panel.pause(!shell.activity.paused) }.buttonStyle(.clipsKey(shell.activity.paused ? .main : .plain)).disabled(!shell.can(ClipsAPI.PauseQueue.name))
            }
            .padding(.top, model.night.value == nil ? 20 : 0)
            if let problem = model.problem { Text(verbatim: problem).font(ClipsFont.read(13)).foregroundStyle(skin(.text)).padding(.top, 12) }
        }
        .task { await model.read() }
    }

    private var lead: String {
        switch model.night {
        case .loaded(let night): night.say + " What it makes by itself is never more than a draft."
        case .failed(let failure): failure.sentence
        case .idle, .loading: "Reading the hours"
        }
    }

    @ViewBuilder private func limits(_ night: ClipsNight) -> some View {
        SettingRow("At any time", "Off: only at the hours below, or when you are away") {
            Toggle("At any time", isOn: Binding(get: { night.hours == nil }, set: { model.set(.init(hours: $0 ? .any : .between(.init(from: "23:00", to: "08:00")))) })).toggleStyle(ClipsSwitch()).labelsHidden()
        }
        if let hours = night.hours {
            SettingRow("Its hours", "In half hours") {
                HStack(spacing: 10) {
                    stepper("From", hours.from) { model.set(.init(hours: .between(.init(from: NightModel.moved(hours.from, by: $0), to: hours.to)))) }
                    Text("to").font(ClipsFont.read(13.5)).foregroundStyle(skin(.second))
                    stepper("To", hours.to) { model.set(.init(hours: .between(.init(from: hours.from, to: NightModel.moved(hours.to, by: $0))))) }
                }
            }
            SettingRow("When you are away for", "It also works by day while nobody touches the Mac") {
                stepper("Minutes away", "\(night.awayMin) min") { model.set(.init(awayMin: min(240, max(5, night.awayMin + $0 * 5)))) }
            }
        }
        if night.knowsPower {
            SettingRow("On battery", night.batteryAbove == nil ? "It works on any power" : "At this or less it waits until the Mac is plugged in") {
                HStack(spacing: 14) {
                    if let above = night.batteryAbove {
                        stepper("Battery above", "\(above) %") { model.set(.init(batteryAbove: .at(min(95, max(5, above + $0 * 5))))) }
                    }
                    Toggle("Only with enough power", isOn: Binding(get: { night.batteryAbove != nil }, set: { model.set(.init(batteryAbove: $0 ? .at(50) : .off)) })).toggleStyle(ClipsSwitch()).labelsHidden()
                }
            }
            SettingRow("When the Mac is busy or hot", night.mostLoad == nil ? "It works all the same" : "It waits until other programs are done") {
                Toggle("Wait while the Mac is busy", isOn: Binding(get: { night.mostLoad != nil }, set: { model.set(.init(mostLoad: $0 ? .at(200) : .off)) })).toggleStyle(ClipsSwitch()).labelsHidden()
            }
        }
        SettingRow("Free space that stays", "It stops before the disk gets fuller than that") {
            stepper("Free space", "\(night.keepFreeGb) GB") { model.set(.init(keepFreeGb: min(2000, max(5, night.keepFreeGb + $0 * 5)))) }
        }
        SettingRow("Clips that wait for you", "With so many undecided ones of a streamer it finds his moments and makes no more clips") {
            stepper("Clips that wait", "\(night.waiting)") { model.set(.init(waiting: min(200, max(1, night.waiting + $0)))) }
        }
    }

    /// Less, the value and more. The arrow keys do the same when VoiceOver is on it.
    private func stepper(_ name: String, _ value: String, _ move: @escaping (Int) -> Void) -> some View {
        HStack(spacing: 6) {
            Button { move(-1) } label: { Image(systemName: "minus").font(.system(size: 11, weight: .bold)).frame(width: 10, height: 14) }.buttonStyle(.clipsKey())
            Text(verbatim: value).font(ClipsFont.part(15)).monospacedDigit().foregroundStyle(skin(.text)).frame(minWidth: 62)
            Button { move(1) } label: { Image(systemName: "plus").font(.system(size: 11, weight: .bold)).frame(width: 10, height: 14) }.buttonStyle(.clipsKey())
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(name)
        .accessibilityValue(value)
        .accessibilityAdjustableAction { move($0 == .increment ? 1 : -1) }
    }
}

private struct KeySettings: View {
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.keySettings")
        VStack(alignment: .leading, spacing: 0) {
            PageTitle("Every key", size: 27)
            HStack(alignment: .top, spacing: 30) {
                column("On every page", 58, ShellKey.allCases.map(\.row))
                // The keys of the player are the same everywhere, so they stand in the first list only.
                let known = Set(ShellKey.allCases.map(\.row.words))
                column("In the editor of a clip", 58, ClipsKey.groups.flatMap(\.keys).map(\.row).filter { !known.contains($0.words) })
                VStack(alignment: .leading, spacing: 26) {
                    column("In the menu", 100, [.init(keys: "⌘1 to ⌘\(ShellModel.Place.fixed.count)", words: ShellModel.Place.fixed.map(\.title).joined(separator: ", ")), .init(keys: "⌥⌘↑ ↓", words: "From place to place, also to the streamers"), .init(keys: "⌃⇥", words: "Next tab of the page, back with ⇧"), .init(keys: "↑ ↓ ← → ⏎", words: "On Looks: from tile to tile, and take it"), .init(keys: "⌘F", words: "Find a clip"), .init(keys: "⌘N", words: "Look at a stream"), .init(keys: "⌘Z", words: "Take back"),
                                       .init(keys: "⇧⌘Z", words: "Do it again"), .init(keys: "⌃⌘S", words: "Show or hide the list"), .init(keys: "⌘,", words: "Settings")])
                    column("In \(CompilationModel.place)", 100, CompilationKey.rows)
                    column("In the Studio", 100, StudioKey.rows)
                }
            }
            .padding(.top, 20)
        }
    }

    private func column(_ title: String, _ keys: CGFloat, _ rows: [ClipsKey.Row]) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            PartTitle(title, size: 16).padding(.bottom, 8)
            ForEach(rows, id: \.words) { row in
                HStack(spacing: 14) {
                    Text(verbatim: row.keys).font(ClipsFont.name(13)).foregroundStyle(skin(.keyText)).padding(.horizontal, 9).frame(minWidth: 34).frame(height: 24).background(skin(.key), in: RoundedRectangle(cornerRadius: 8, style: .continuous)).frame(width: keys, alignment: .leading)
                    Text(verbatim: row.words).font(ClipsFont.read(13)).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
                }
                .padding(.vertical, 4)
                .frame(minHeight: 32)
                .accessibilityElement(children: .combine)
            }
        }
    }
}
