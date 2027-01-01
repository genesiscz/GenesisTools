import AppKit

/// Opens a web page where every link of the app goes.
public enum ExternalOpener {
    /// A web address opens in Brave when that is installed, else in the default browser. Other schemes go to their own app.
    public static func open(_ url: URL) {
        guard url.scheme == "http" || url.scheme == "https" else {
            NSWorkspace.shared.open(url)
            return
        }

        let brave = URL(fileURLWithPath: "/Applications/Brave Browser.app")
        if FileManager.default.fileExists(atPath: brave.path) {
            NSWorkspace.shared.open([url], withApplicationAt: brave, configuration: NSWorkspace.OpenConfiguration())
        } else {
            NSWorkspace.shared.open(url)
        }
    }
}
