import GenesisKitBase
import SwiftUI

/// One setting of this Mac's machine file (`~/.genesis-tools/work/config.json`) that the Work screen changes through
/// work.machineSet: how often the trigger checks run, and the reminders of a due day and an old wait. Each Mac keeps its
/// own, so a value counts for every project on it.
public enum WorkMachineSetting: String, CaseIterable, Sendable, Hashable {
    case everyMinutes = "triggers.everyMinutes"
    case onBattery = "triggers.onBattery"
    case batteryEveryMinutes = "triggers.batteryEveryMinutes"
    case dueEnabled = "reminders.due.enabled"
    case dueHour = "reminders.due.hour"
    case waitEnabled = "reminders.wait.enabled"
    case waitAfterDays = "reminders.wait.afterDays"
    case callsHold = "reminders.calls.hold"

    /// The web's words for it in an undo line (src/work/ui/lib/hooks.ts, MACHINE_SETTING_WORDS).
    public var words: String {
        switch self {
        case .everyMinutes: return "how often the triggers run"
        case .onBattery: return "the triggers on battery"
        case .batteryEveryMinutes: return "how often the triggers run on battery"
        case .dueEnabled: return "the due-day reminder"
        case .dueHour: return "the hour of the due-day reminder"
        case .waitEnabled: return "the old-wait nudge"
        case .waitAfterDays: return "the days before a wait nudge"
        case .callsHold: return "whether a banner waits for the end of a call"
        }
    }

    /// The numbers the service takes; it refuses one outside and writes nothing.
    public var range: ClosedRange<Int>? {
        switch self {
        case .everyMinutes, .batteryEveryMinutes: return 5...1440
        case .dueHour: return 0...23
        case .waitAfterDays: return 1...365
        case .onBattery, .dueEnabled, .waitEnabled, .callsHold: return nil
        }
    }
}

/// A value of a machine setting. `.reset` writes null, which puts the built-in value back.
public enum WorkMachineValue: Equatable, Sendable {
    case flag(Bool)
    case number(Int)
    case choice(String)
    case reset
}

/// One machine setting as the service saved it, with the value before for Undo.
public struct WorkMachineChange: Equatable, Sendable {
    public var setting: WorkMachineSetting
    public var from: WorkMachineValue
    public var to: WorkMachineValue
    public init(setting: WorkMachineSetting, from: WorkMachineValue, to: WorkMachineValue) {
        self.setting = setting; self.from = from; self.to = to
    }
}

/// What the triggers read says about this Mac: the cadence of the checks, whether a daemon task runs them, and the
/// reminders.
public struct WorkMachineSettings: Equatable, Sendable, Decodable {
    public struct Triggers: Equatable, Sendable, Decodable {
        public var everyMinutes: Int
        /// "normal", "slow" or "skip".
        public var onBattery: String
        public var batteryEveryMinutes: Int
        public init(everyMinutes: Int, onBattery: String, batteryEveryMinutes: Int) {
            self.everyMinutes = everyMinutes; self.onBattery = onBattery; self.batteryEveryMinutes = batteryEveryMinutes
        }
    }
    public struct Due: Equatable, Sendable, Decodable {
        public var enabled: Bool
        public var hour: Int
        public init(enabled: Bool, hour: Int) { self.enabled = enabled; self.hour = hour }
    }
    public struct Wait: Equatable, Sendable, Decodable {
        public var enabled: Bool
        public var afterDays: Int
        public init(enabled: Bool, afterDays: Int) { self.enabled = enabled; self.afterDays = afterDays }
    }
    public struct Calls: Equatable, Sendable, Decodable {
        public var hold: Bool
        public init(hold: Bool) { self.hold = hold }
    }
    public struct Reminders: Equatable, Sendable, Decodable {
        public var due: Due
        public var wait: Wait
        /// Nil from a service that is older than the setting; its row is then not there.
        public var calls: Calls?
        public init(due: Due, wait: Wait, calls: Calls? = nil) { self.due = due; self.wait = wait; self.calls = calls }
    }

    public var settings: Triggers
    public var reminders: Reminders
    /// Whether the daemon task runs the checks; nil when its config cannot be read.
    public var scheduled: Bool?

    public init(settings: Triggers, reminders: Reminders, scheduled: Bool? = nil) {
        self.settings = settings; self.reminders = reminders; self.scheduled = scheduled
    }

    public func value(_ setting: WorkMachineSetting) -> WorkMachineValue {
        switch setting {
        case .everyMinutes: return .number(settings.everyMinutes)
        case .onBattery: return .choice(settings.onBattery)
        case .batteryEveryMinutes: return .number(settings.batteryEveryMinutes)
        case .dueEnabled: return .flag(reminders.due.enabled)
        case .dueHour: return .number(reminders.due.hour)
        case .waitEnabled: return .flag(reminders.wait.enabled)
        case .waitAfterDays: return .number(reminders.wait.afterDays)
        case .callsHold: return .flag(reminders.calls?.hold ?? true)
        }
    }

    /// The settings with one value changed, to show a write before the service answers. A reset or a value of another
    /// shape leaves it; the read after the write shows the built-in value.
    public func setting(_ setting: WorkMachineSetting, to value: WorkMachineValue) -> WorkMachineSettings {
        var next = self
        switch (setting, value) {
        case let (.everyMinutes, .number(minutes)): next.settings.everyMinutes = minutes
        case let (.onBattery, .choice(mode)): next.settings.onBattery = mode
        case let (.batteryEveryMinutes, .number(minutes)): next.settings.batteryEveryMinutes = minutes
        case let (.dueEnabled, .flag(on)): next.reminders.due.enabled = on
        case let (.dueHour, .number(hour)): next.reminders.due.hour = hour
        case let (.waitEnabled, .flag(on)): next.reminders.wait.enabled = on
        case let (.waitAfterDays, .number(days)): next.reminders.wait.afterDays = days
        case let (.callsHold, .flag(on)): next.reminders.calls = Calls(hold: on)
        default: break
        }
        return next
    }
}

/// The machineSet reply's data: the path, and the values before and after (null for a built-in value).
struct WorkMachineReply: Decodable {
    enum Value: Decodable {
        case flag(Bool), number(Double), text(String), none

        init(from decoder: Decoder) throws {
            let box = try decoder.singleValueContainer()
            if box.decodeNil() { self = .none }
            else if let flag = try? box.decode(Bool.self) { self = .flag(flag) }
            else if let number = try? box.decode(Double.self) { self = .number(number) }
            else { self = .text(try box.decode(String.self)) }
        }

        var machine: WorkMachineValue {
            switch self {
            case let .flag(flag): return .flag(flag)
            case let .number(number): return .number(Int(number.rounded()))
            case let .text(text): return .choice(text)
            case .none: return .reset
            }
        }
    }

    var path: String
    var from: Value
    var to: Value
}

/// The triggersInstall reply's data: the daemon task that runs the trigger checks and how often it runs.
public struct WorkTriggersInstalled: Equatable, Sendable, Decodable {
    public var task: String
    public var every: String
    public init(task: String, every: String) { self.task = task; self.every = every }
}

/// The triggersUninstall reply's data: the daemon task, whether it is still registered, and whether this call removed it.
public struct WorkTriggersUninstalled: Equatable, Sendable, Decodable {
    public var task: String
    public var installed: Bool
    public var removed: Bool
    public init(task: String, installed: Bool, removed: Bool) { self.task = task; self.installed = installed; self.removed = removed }
}

/// The Install or the Uninstall button of the machine section: nothing running, the write on its way, or the failure
/// shown in place.
public enum WorkTriggersTaskState: Equatable, Sendable {
    case idle
    case running
    case failed(FailureReport)
}

/// The words of the machine settings, the web settings page's words (src/work/ui/features/settings/SettingsPage.tsx).
enum WorkMachineWords {
    static let batteryModes: [(id: String, label: String)] = [("normal", "As on power"), ("slow", "Slower"),
                                                              ("skip", "Wait for power")]

    static func hour(_ hour: Int) -> String { String(format: "%02d:00", hour) }

    static func due(_ due: WorkMachineSettings.Due) -> String {
        due.enabled
            ? "On the day an open item is due, and once more the day after while it stays open, the inbox gets one notice from \(hour(due.hour)). The Due column above says where it goes."
            : "Off. No notice on the day an item is due."
    }

    static func wait(_ wait: WorkMachineSettings.Wait) -> String {
        wait.enabled
            ? "A wait open for \(Plural.count(wait.afterDays, "day")) gets one notice; a snooze never does. The Old wait column above says where it goes."
            : "Off. No notice for a wait, however old."
    }

    static func calls(_ calls: WorkMachineSettings.Calls) -> String {
        calls.hold
            ? "A banner that comes while you are in a call waits for the end of it; its line is in the inbox at once."
            : "Off. A banner comes during a call too."
    }

    static func battery(_ settings: WorkMachineSettings.Triggers) -> String {
        switch settings.onBattery {
        case "slow": return "On battery a forge check runs every \(Plural.count(settings.batteryEveryMinutes, "minute")); a date is checked as on power."
        case "skip": return "On battery the forge checks wait for power; a date is checked as on power."
        default: return "On battery the checks run as on power."
        }
    }

    static let power = "A forge check runs at most this often; a date is checked on every run."

    static func scheduled(_ scheduled: Bool?) -> String? {
        switch scheduled {
        case true?: return "The daemon task work-triggers checks the due triggers every 5 minutes."
        case false?: return "No daemon task runs the checks yet, so a trigger fires only on a manual run."
        case nil: return "The daemon config cannot be read, so it is not known whether a task runs the checks."
        }
    }

    /// The notice after an install: "The daemon task runs the trigger checks every 5 minutes".
    static func installed(_ task: WorkTriggersInstalled) -> String {
        "The daemon task runs the trigger checks \(task.every)"
    }

    /// The question before an uninstall, and what it stops.
    static let uninstallQuestion = "Uninstall the trigger checks?"
    static let uninstallConsequence = "Trigger checks and reminders stop on this Mac until you install them again."

    /// The notice after an uninstall: what stopped, or that no task was there to remove.
    static func uninstalled(_ result: WorkTriggersUninstalled) -> String {
        result.removed ? "The trigger checks and reminders stopped on this Mac" : "No daemon task ran the trigger checks on this Mac"
    }

    /// The collapsed section's one line: what each reminder and the checks do now.
    static func summary(_ machine: WorkMachineSettings) -> String {
        let due = machine.reminders.due.enabled ? "due-day reminder from \(hour(machine.reminders.due.hour))" : "no due-day reminder"
        let wait = machine.reminders.wait.enabled ? "old-wait nudge after \(Plural.count(machine.reminders.wait.afterDays, "day"))"
            : "no old-wait nudge"
        let checks = "checks every \(Plural.count(machine.settings.everyMinutes, "minute"))"
        return [due, wait, checks].joined(separator: " · ")
    }

    static func value(_ value: WorkMachineValue, of setting: WorkMachineSetting) -> String {
        switch value {
        case let .flag(on): return on ? "on" : "off"
        case let .number(number):
            switch setting {
            case .dueHour: return "from \(hour(number))"
            case .waitAfterDays: return Plural.count(number, "day")
            default: return "every \(Plural.count(number, "minute"))"
            }
        case let .choice(mode): return (batteryModes.first { $0.id == mode }?.label ?? mode).lowercased()
        case .reset: return "the built-in value"
        }
    }

    /// The notice after a write: "The due-day reminder: off".
    static func saved(_ change: WorkMachineChange) -> String {
        let name = change.setting.words.prefix(1).uppercased() + change.setting.words.dropFirst()
        return "\(name): \(value(change.to, of: change.setting))"
    }
}

/// The trigger checks and the reminders of this Mac, below the notify grid that says where their notices go. Folded by
/// default; its title says what they do now.
struct WorkMachineSection: View {
    let machine: WorkMachineSettings
    let enabled: Bool
    let set: (WorkMachineSetting, WorkMachineValue) -> Void
    /// The Install button of a Mac with no daemon task, and what a press of it calls.
    var install: WorkTriggersTaskState = .idle
    var onInstall: () -> Void = {}
    /// The Uninstall button of a Mac with the daemon task, and what its confirmed press calls.
    var uninstall: WorkTriggersTaskState = .idle
    var onUninstall: () -> Void = {}
    @State private var open = false

    var body: some View {
        GenDisclosure(isExpanded: $open, identifier: "work-notify-machine",
                      accessibilityTitle: "Reminders and trigger checks on this Mac") {
            WorkMachineSettingsView(machine: machine, enabled: enabled, set: set, install: install, onInstall: onInstall,
                                    uninstall: uninstall, onUninstall: onUninstall)
        } label: {
            HStack(spacing: 8) {
                Text("Reminders and trigger checks on this Mac").font(.system(size: 12, weight: .medium))
                if !open {
                    Text(verbatim: WorkMachineWords.summary(machine))
                        .font(.system(size: 11)).foregroundStyle(KitPalette.dim)
                        .lineLimit(1).truncationMode(.tail)
                        .accessibilityIdentifier("work-notify-machine.summary")
                }
            }
        }
    }
}

/// One control for each setting, with the web's words under its name. Every write has an Undo in the notice it leaves.
struct WorkMachineSettingsView: View {
    let machine: WorkMachineSettings
    let enabled: Bool
    let set: (WorkMachineSetting, WorkMachineValue) -> Void
    /// The Install button of a Mac with no daemon task, and what a press of it calls.
    var install: WorkTriggersTaskState = .idle
    var onInstall: () -> Void = {}
    /// The Uninstall button of a Mac with the daemon task, and what its confirmed press calls.
    var uninstall: WorkTriggersTaskState = .idle
    var onUninstall: () -> Void = {}
    /// Where a failed install's or uninstall's Details and Report a bug go; a test passes one that reads no environment.
    var failureReporter: FailureReporter = .shared
    @State private var confirmingUninstall = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("This Mac keeps them in its own machine file, so they count for every project on it.")
                .font(.system(size: 11)).foregroundStyle(KitPalette.dim)
                .fixedSize(horizontal: false, vertical: true)
            row("Due day", detail: WorkMachineWords.due(machine.reminders.due), identifier: "work-machine-due") {
                hourMenu
                toggle(.dueEnabled, title: "Due-day reminder", isOn: machine.reminders.due.enabled)
            }
            row("Old wait", detail: WorkMachineWords.wait(machine.reminders.wait), identifier: "work-machine-wait") {
                number(.waitAfterDays, title: "Days before a wait gets its nudge", value: machine.reminders.wait.afterDays,
                       unit: "day")
                toggle(.waitEnabled, title: "Old-wait nudge", isOn: machine.reminders.wait.enabled)
            }
            if let calls = machine.reminders.calls {
                row("During a call", detail: WorkMachineWords.calls(calls), identifier: "work-machine-calls") {
                    toggle(.callsHold, title: "Hold banners during a call", isOn: calls.hold)
                }
            }
            row("How often on power", detail: WorkMachineWords.power, identifier: "work-machine-power") {
                number(.everyMinutes, title: "Minutes between forge checks on power", value: machine.settings.everyMinutes,
                       unit: "minute")
            }
            row("On battery", detail: WorkMachineWords.battery(machine.settings), identifier: "work-machine-battery") {
                GenSegmentedTabs("On battery",
                                 items: WorkMachineWords.batteryModes.map { GenSegmentedTabs<String>.Item($0.id, $0.label) },
                                 selection: Binding(get: { machine.settings.onBattery },
                                                    set: { set(.onBattery, .choice($0)) }),
                                 minSegmentWidth: 64, identifier: "work-machine-battery.mode", size: .small)
                if machine.settings.onBattery == "slow" {
                    number(.batteryEveryMinutes, title: "Minutes between forge checks on battery",
                           value: machine.settings.batteryEveryMinutes, unit: "minute")
                }
            }
            if let words = WorkMachineWords.scheduled(machine.scheduled) {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Text(verbatim: words).font(.system(size: 11)).foregroundStyle(KitPalette.dim)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 0)
                        if machine.scheduled == false {
                            installButton
                            // The quiet second way: the same install from a terminal.
                            CopyChip(label: "tools work triggers-install", value: "tools work triggers-install",
                                     tooltip: "Copy the command, to install the daemon task from a terminal", what: "command")
                                .accessibilityIdentifier("work-machine-install")
                        } else if machine.scheduled == true {
                            uninstallButton
                        }
                    }
                    // No Try again here: the button right above is the retry. Only the shown button's failure shows.
                    if machine.scheduled == false, case let .failed(report) = install {
                        FailureInline(report, form: .compact, identifier: "work-machine-install.failure",
                                      reporter: failureReporter)
                    } else if machine.scheduled == true, case let .failed(report) = uninstall {
                        FailureInline(report, form: .compact, identifier: "work-machine-uninstall.failure",
                                      reporter: failureReporter)
                    }
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("work-machine-scheduled")
            }
        }
        .disabled(!enabled)
        .padding(.bottom, 4)
    }

    /// The install of the daemon task, through the work service. While it runs the spinner stands where the glyph was,
    /// so the button keeps its width, and a second press cannot start it twice.
    private var installButton: some View {
        let running = install == .running
        return Button(action: onInstall) {
            HStack(spacing: 5) {
                ZStack {
                    if running {
                        ProgressView().controlSize(.mini).accessibilityHidden(true)
                    } else {
                        KitButtonGlyph("arrow.down.circle")
                    }
                }
                .frame(width: 12, height: 12)
                Text(verbatim: "Install")
            }
        }
        .buttonStyle(.kit(.tinted, hue: .play, size: .small))
        .disabled(running)
        .instantTooltip(running ? "Installing the daemon task" : "Install the daemon task that runs the checks every 5 minutes")
        .accessibilityLabel(Text(verbatim: "Install the trigger checks"))
        .accessibilityValue(Text(verbatim: running ? "Installing" : ""))
        .accessibilityIdentifier("work-machine-install-button")
    }

    /// The uninstall of the daemon task: quiet, because the trigger checks and the reminders stop on this Mac, and it asks
    /// first in a confirm that says so. While the service works the spinner stands where the glyph was, so the button
    /// keeps its width, and a second press cannot start it twice.
    private var uninstallButton: some View {
        let running = uninstall == .running
        return Button { confirmingUninstall = true } label: {
            HStack(spacing: 5) {
                ZStack {
                    if running {
                        ProgressView().controlSize(.mini).accessibilityHidden(true)
                    } else {
                        KitButtonGlyph("minus.circle")
                    }
                }
                .frame(width: 12, height: 12)
                Text(verbatim: "Uninstall")
            }
        }
        .buttonStyle(.kit(.plain, size: .small))
        .disabled(running)
        .instantTooltip(running ? "Uninstalling the daemon task" : "Remove the daemon task that runs the checks and the reminders")
        .accessibilityLabel(Text(verbatim: "Uninstall the trigger checks"))
        .accessibilityValue(Text(verbatim: running ? "Uninstalling" : ""))
        .accessibilityIdentifier("work-machine-uninstall-button")
        .confirmationDialog(WorkMachineWords.uninstallQuestion, isPresented: $confirmingUninstall, titleVisibility: .visible) {
            Button("Uninstall", role: .destructive, action: onUninstall)
                .accessibilityIdentifier("work-machine-uninstall.confirm")
            Button("Cancel", role: .cancel) {}
        } message: {
            Text(verbatim: WorkMachineWords.uninstallConsequence)
        }
    }

    private func row<Controls: View>(_ title: String, detail: String, identifier: String,
                                     @ViewBuilder controls: () -> Controls) -> some View {
        HStack(alignment: .top, spacing: 16) {
            VStack(alignment: .leading, spacing: 3) {
                Text(title).font(.system(size: 12, weight: .medium))
                Text(verbatim: detail).font(.system(size: 11)).foregroundStyle(KitPalette.dim)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier(identifier + ".detail")
            }
            .frame(maxWidth: 460, alignment: .leading)
            Spacer(minLength: 12)
            HStack(alignment: .center, spacing: 12) { controls() }.fixedSize()
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(identifier)
    }

    private var hourMenu: some View {
        let current = machine.reminders.due.hour
        return MenuButton(items: {
            (0...23).map { hour in
                MenuButtonItem.action(WorkMachineWords.hour(hour), checked: hour == current,
                                      identifier: "work-machine-due-hour.\(hour)") { set(.dueHour, .number(hour)) }
            }
        }) {
            Label("From \(WorkMachineWords.hour(current))", systemImage: "clock")
        }
        .instantTooltip("The hour the due-day notice is sent from")
        .accessibilityLabel("Hour of the due-day reminder")
        .accessibilityValue(WorkMachineWords.hour(current))
        .accessibilityIdentifier("work-machine-due-hour")
    }

    private func toggle(_ setting: WorkMachineSetting, title: String, isOn: Bool) -> some View {
        Toggle(title, isOn: Binding(get: { isOn }, set: { set(setting, .flag($0)) }))
            .toggleStyle(.switch)
            .controlSize(.small)
            .labelsHidden()
            .instantTooltip(isOn ? "Turn \(setting.words) off" : "Turn \(setting.words) on")
            .accessibilityIdentifier("work-machine.\(setting.rawValue)")
    }

    private func number(_ setting: WorkMachineSetting, title: String, value: Int, unit: String) -> some View {
        // The field writes once for each gesture (a held button, a typed value), so one save and one notice.
        KitNumberField(title, value: Binding(get: { value }, set: { set(setting, .number($0)) }),
                       in: setting.range ?? 0...Int.max, suffix: .counted(unit), size: .small,
                       identifier: "work-machine.\(setting.rawValue)", minWidth: 132)
    }
}
