// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Commands/MacPlaces.swift at 2027-01-02T02:56:57+01:00 at commit hash 45d6f8b1210f89907a29fdd771a34c03596e70bb
import Foundation

// The places of every Mac that a command can name: its folders and the pages of System Settings.

/// A folder that every Mac has.
public enum FolderPlace: String, Sendable, CaseIterable {
    case downloads, documents, desktop, home

    public var url: URL {
        let home = URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true)
        return switch self {
        case .downloads: home.appendingPathComponent("Downloads", isDirectory: true)
        case .documents: home.appendingPathComponent("Documents", isDirectory: true)
        case .desktop: home.appendingPathComponent("Desktop", isDirectory: true)
        case .home: home
        }
    }

    public var name: String {
        switch self {
        case .downloads: String(localized: "Downloads")
        case .documents: String(localized: "Documents")
        case .desktop: String(localized: "Desktop")
        case .home: String(localized: "Home folder")
        }
    }
}

/// The pages of System Settings that a chat can open. The list is closed.
public enum SettingsPane: String, Sendable, CaseIterable {
    case wifi, bluetooth, network, displays, sound, notifications, keyboard, trackpad, battery, appearance, privacy,
         screenRecording, accessibility, storage, mouse, focus, loginItems, softwareUpdate, users, lockScreen, dateTime,
         language, sharing, printers, timeMachine, wallpaper, desktopAndDock, controlCenter, spotlight, fullDiskAccess,
         microphone, camera

    public var title: String {
        switch self {
        case .wifi: String(localized: "Wi-Fi")
        case .bluetooth: String(localized: "Bluetooth")
        case .network: String(localized: "Network")
        case .displays: String(localized: "Displays")
        case .sound: String(localized: "Sound")
        case .notifications: String(localized: "Notifications")
        case .keyboard: String(localized: "Keyboard")
        case .trackpad: String(localized: "Trackpad")
        case .battery: String(localized: "Battery")
        case .appearance: String(localized: "Appearance")
        case .privacy: String(localized: "Privacy and Security")
        case .screenRecording: String(localized: "Screen Recording")
        case .accessibility: String(localized: "Accessibility")
        case .storage: String(localized: "Storage")
        case .mouse: String(localized: "Mouse")
        case .focus: String(localized: "Focus")
        case .loginItems: String(localized: "Login Items")
        case .softwareUpdate: String(localized: "Software Update")
        case .users: String(localized: "Users and Groups")
        case .lockScreen: String(localized: "Lock Screen")
        case .dateTime: String(localized: "Date and Time")
        case .language: String(localized: "Language and Region")
        case .sharing: String(localized: "Sharing")
        case .printers: String(localized: "Printers and Scanners")
        case .timeMachine: String(localized: "Time Machine")
        case .wallpaper: String(localized: "Wallpaper")
        case .desktopAndDock: String(localized: "Desktop and Dock")
        case .controlCenter: String(localized: "Control Center")
        case .spotlight: String(localized: "Spotlight")
        case .fullDiskAccess: String(localized: "Full Disk Access")
        case .microphone: String(localized: "Microphone")
        case .camera: String(localized: "Camera")
        }
    }

    /// The address that System Settings opens.
    public var address: String {
        let pane = switch self {
        case .wifi: "com.apple.wifi-settings-extension"
        case .bluetooth: "com.apple.BluetoothSettings"
        case .network: "com.apple.Network-Settings.extension"
        case .displays: "com.apple.Displays-Settings.extension"
        case .sound: "com.apple.Sound-Settings.extension"
        case .notifications: "com.apple.Notifications-Settings.extension"
        case .keyboard: "com.apple.Keyboard-Settings.extension"
        case .trackpad: "com.apple.Trackpad-Settings.extension"
        case .battery: "com.apple.Battery-Settings.extension"
        case .appearance: "com.apple.Appearance-Settings.extension"
        case .privacy: "com.apple.settings.PrivacySecurity.extension"
        case .screenRecording: "com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture"
        case .accessibility: "com.apple.Accessibility-Settings.extension"
        case .storage: "com.apple.settings.Storage"
        case .mouse: "com.apple.Mouse-Settings.extension"
        case .focus: "com.apple.Focus-Settings.extension"
        case .loginItems: "com.apple.LoginItems-Settings.extension"
        case .softwareUpdate: "com.apple.Software-Update-Settings.extension"
        case .users: "com.apple.Users-Groups-Settings.extension"
        case .lockScreen: "com.apple.Lock-Screen-Settings.extension"
        case .dateTime: "com.apple.Date-Time-Settings.extension"
        case .language: "com.apple.Localization-Settings.extension"
        case .sharing: "com.apple.Sharing-Settings.extension"
        case .printers: "com.apple.Print-Scan-Settings.extension"
        case .timeMachine: "com.apple.Time-Machine-Settings.extension"
        case .wallpaper: "com.apple.Wallpaper-Settings.extension"
        case .desktopAndDock: "com.apple.Desktop-Settings.extension"
        case .controlCenter: "com.apple.ControlCenter-Settings.extension"
        case .spotlight: "com.apple.Spotlight-Settings.extension"
        case .fullDiskAccess: "com.apple.settings.PrivacySecurity.extension?Privacy_AllFiles"
        case .microphone: "com.apple.settings.PrivacySecurity.extension?Privacy_Microphone"
        case .camera: "com.apple.settings.PrivacySecurity.extension?Privacy_Camera"
        }
        return "x-apple.systempreferences:" + pane
    }

    /// What a person calls it, folded. The longest wins, so "screen recording" is not the displays.
    public static let words: [(String, SettingsPane)] = [
        ("screen recording", .screenRecording), ("nahravani obrazovky", .screenRecording), ("wi fi", .wifi),
        ("wifi", .wifi), ("wireless", .wifi), ("bluetooth", .bluetooth), ("network", .network),
        ("internet", .network), ("sit", .network), ("display", .displays), ("displays", .displays),
        ("monitor", .displays), ("screen", .displays), ("sound", .sound), ("audio", .sound), ("zvuk", .sound),
        ("notifications", .notifications), ("notification", .notifications), ("keyboard", .keyboard),
        ("klavesnice", .keyboard), ("trackpad", .trackpad), ("battery", .battery), ("baterie", .battery),
        ("appearance", .appearance), ("privacy", .privacy), ("security", .privacy), ("soukromi", .privacy),
        ("accessibility", .accessibility), ("storage", .storage), ("disk", .storage),
        ("resolution", .displays), ("screen resolution", .displays), ("display resolution", .displays),
        ("brightness", .displays), ("night shift", .displays), ("volume", .sound), ("dark mode", .appearance),
        ("mouse", .mouse), ("focus", .focus), ("do not disturb", .focus), ("login items", .loginItems),
        ("startup items", .loginItems), ("software update", .softwareUpdate), ("updates", .softwareUpdate),
        ("users", .users), ("lock screen", .lockScreen), ("time zone", .dateTime), ("date and time", .dateTime),
        ("language", .language), ("region", .language), ("sharing", .sharing), ("printer", .printers),
        ("scanner", .printers), ("time machine", .timeMachine), ("backup", .timeMachine), ("wallpaper", .wallpaper),
        ("dock", .desktopAndDock), ("control center", .controlCenter), ("menu bar", .controlCenter),
        ("spotlight", .spotlight), ("full disk access", .fullDiskAccess), ("microphone", .microphone),
        ("camera", .camera),
    ]
}
