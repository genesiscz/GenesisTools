// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatPanelController.swift at 2027-01-02T03:57:04+01:00 at commit hash 2eeb1d458093db3b4aad15eebb51e6770034df35
//
//  ChatPanelController.swift
//
//  The floating window of the chat. It stays above other windows until it is closed and keeps its size and place. A
//  closed window holds nothing: no view, no timer, no observer.
//

import AppKit
import GenesisKitAIBorder
import SwiftUI

/// What the app gives to the window of the chat. The desk, the title and the lock have no default.
@MainActor
public struct ChatWindowHost {
    public var desk: () -> AssistantDesk
    public var title: () -> String
    /// Runs it when the history may be seen. An app without a lock gives `{ $0() }`.
    public var whenUnlocked: (@escaping @MainActor () -> Void) -> Void
    public var windowCloses: () -> Void = {}
    /// True: another place of the app showed the chat, so no window opens.
    public var showsElsewhere: () -> Bool = { false }
    public var dress: (NSWindow) -> Void = { _ in }
    /// Where the window stands among the others, asked at each open. The app gives `.normal` for a plain window.
    public var level: () -> NSWindow.Level = { .floating }
    /// The screen that a test wants its windows on.
    public var testScreen: () -> NSScreen? = { nil }
    /// Brings the panel up and gives it the keys. A test gives its own, so that no window shows.
    public var show: (NSWindow) -> Void = { $0.makeKeyAndOrderFront(nil) }
    /// What the window holds, with the look of the app.
    public var root: (AssistantDesk) -> AnyView = { AnyView(ChatWindowView(desk: $0)) }

    public init(desk: @escaping () -> AssistantDesk, title: @escaping () -> String,
                whenUnlocked: @escaping (@escaping @MainActor () -> Void) -> Void) {
        self.desk = desk
        self.title = title
        self.whenUnlocked = whenUnlocked
    }
}

@MainActor
public final class ChatPanelController: NSObject, NSWindowDelegate {
    private let host: ChatWindowHost
    private var panel: AssistantPanel?
    /// For the tests.
    package var window: NSPanel? { panel }

    public init(host: ChatWindowHost) {
        self.host = host
    }

    /// The menu, the shortcut and the link.
    public func open() {
        host.whenUnlocked { self.present() }
    }

    public var isShown: Bool { panel?.isVisible == true }

    public func close() { panel?.close() }

    private func present() {
        if host.showsElsewhere() { return }
        let panel = self.panel ?? make()
        self.panel = panel
        panel.level = host.level()
        // The panel takes the keyboard without the app: macOS may refuse to activate an app that is not in front.
        host.show(panel)
        host.desk().focus()
    }

    private func make() -> AssistantPanel {
        let size = NSSize(width: 760, height: 620)
        let panel = AssistantPanel(contentRect: NSRect(origin: .zero, size: size),
                                   styleMask: [.titled, .closable, .resizable, .nonactivatingPanel], backing: .buffered,
                                   defer: false)
        panel.title = host.title()
        host.dress(panel)
        panel.isReleasedWhenClosed = false
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.fullScreenAuxiliary, .moveToActiveSpace]
        // Room for the list of chats and for the tool row of the field beside it.
        panel.contentMinSize = NSSize(width: 560, height: 420)
        panel.delegate = self
        panel.onEscape = { [weak panel, desk = host.desk] in
            if !desk().open.escape() { panel?.performClose(nil) }
        }
        let hosting = NSHostingController(rootView: host.root(host.desk()))
        hosting.sizingOptions = []
        hosting.view.frame = NSRect(origin: .zero, size: size)
        panel.contentViewController = hosting
        panel.setContentSize(size)
        panel.center()
        if let area = host.testScreen()?.visibleFrame {
            panel.setFrameOrigin(NSPoint(x: area.midX - panel.frame.width / 2, y: area.midY - panel.frame.height / 2))
        } else {
            panel.setFrameAutosaveName(host.desk().setup.keys.window)
        }
        return panel
    }

    public func windowWillClose(_ notification: Notification) {
        host.windowCloses()
        host.desk().listCloses()
        host.desk().endHandovers()
        panel?.contentViewController = nil
        panel = nil
    }
}
