import Foundation

/// The window's choices that a person could want another way. Each stands in the View menu and in the list's menu.
enum ClipsPreferences {
    struct Switch {
        let key: String
        let standard: Bool
        let title: String

        func value(_ defaults: UserDefaults) -> Bool { defaults.object(forKey: key) as? Bool ?? standard }
    }

    static let playOnSelect = Switch(key: "clips.spikes.playOnSelect", standard: true, title: "Play a Row When It Is Selected")
    static let nextAfterDecision = Switch(key: "clips.list.nextAfterDecision", standard: true, title: "Go to the Next One After a Decision")
    static let repeatEffect = Switch(key: "clips.preview.repeatEffect", standard: true, title: "Repeat the Preview of an Effect")
    static let askForWebcam = Switch(key: "clips.webcam.ask", standard: false, title: "Ask About a New Webcam at Once")
    static let showsApp = Switch(key: "clips.layout.showsApp", standard: true, title: "Show TikTok Over the Result of a Layout")
    static let switches = [playOnSelect, nextAfterDecision, repeatEffect, askForWebcam, showsApp]
}
