import Foundation
import GenesisToolsHost

// One block per optional part. Package.swift links a part's target and sets its `GENESIS_PART_<ID>` define only
// when the build asks for that part (`GENESIS_APP_PARTS`), so a block compiles only in a build that links it.
// A new part adds one block here, one target in Package.swift and one row in src/macos/lib/permissions/parts.ts.
// This file is the only code that knows every part: the parts never import each other.

// The kit finds its host adapter by the Objective-C name `GenesisKitHostAdapter` (GenesisKitBase Style/KitHost.swift):
// the hub's adapter when the hub is linked; the host's, as a full `GenesisKitHost`, when another part links the full
// kit; the host's alone in a host-only build, which links only GenesisKitBase.
#if GENESIS_PART_HUB
import GenesisToolsHub

@objc(GenesisKitHostAdapter)
final class GenesisKitHostAdapter: HubKitAdapter {}
#elseif GENESIS_PART_FEATURES || GENESIS_PART_WIDGET || GENESIS_PART_CLICKY || GENESIS_PART_MARKDOWN || GENESIS_PART_RECORDER || GENESIS_PART_MEETINGS || GENESIS_PART_CLIPS || GENESIS_PART_VOICES || GENESIS_PART_SENSORS || GENESIS_PART_READOUT
import GenesisKit

@objc(GenesisKitHostAdapter)
final class GenesisKitHostAdapter: HostKitAdapter, GenesisKitHost {}
#else
@objc(GenesisKitHostAdapter)
final class GenesisKitHostAdapter: HostKitAdapter {}
#endif

#if GENESIS_PART_FEATURES
import GenesisToolsFeatures
#endif

#if GENESIS_PART_WIDGET
import GenesisToolsWidget
#endif

#if GENESIS_PART_CLICKY
import GenesisToolsClicky
#endif

#if GENESIS_PART_MARKDOWN
import GenesisToolsMarkdown
#endif

#if GENESIS_PART_RECORDER
import GenesisToolsRecorder
#endif

#if GENESIS_PART_MEETINGS
import GenesisToolsMeetings
#endif

#if GENESIS_PART_SENSORS
import GenesisToolsSensors
#endif

#if GENESIS_PART_CLIPS
import GenesisToolsClips
#endif

#if GENESIS_PART_VOICES
import GenesisToolsVoices
#endif

#if GENESIS_PART_READOUT
import GenesisToolsReadout
#endif

func registerLinkedParts() {
    #if GENESIS_PART_HUB || GENESIS_PART_FEATURES || GENESIS_PART_WIDGET || GENESIS_PART_CLICKY || GENESIS_PART_MARKDOWN || GENESIS_PART_RECORDER || GENESIS_PART_MEETINGS || GENESIS_PART_CLIPS || GENESIS_PART_VOICES || GENESIS_PART_SENSORS || GENESIS_PART_READOUT
    FailureCapture.enable()
    #endif
    #if GENESIS_PART_FEATURES
    // `--clicky` is the face's old name (relaunch records, scripts).
    AppParts.register(part: "features", faces: ["--features": { runFeatures($0) }, "--clicky": { runFeatures($0) }])
    #endif
    #if GENESIS_PART_HUB
    AppParts.register(part: "hub", faces: ["--hub": runHub, "--review": runReview])
    #endif
    #if GENESIS_PART_WIDGET
    AppParts.register(part: "widget", faces: ["--widget": runAgentWidget])
    #endif
    #if GENESIS_PART_CLICKY
    AppParts.register(part: "clicky", faces: [:])
    #endif
    #if GENESIS_PART_MARKDOWN
    AppParts.register(part: "markdown", faces: ["--markdown": runMarkdown])
    #endif
    #if GENESIS_PART_RECORDER
    AppParts.register(part: "recorder", faces: ["--recorder": runRecorder])
    MainActor.assumeIsolated { registerRecorderDesk() }
    #if GENESIS_PART_WIDGET
    MainActor.assumeIsolated {
        AppMenuBar.recorderMenu = makeRecorderAppSubmenu
        AppMenuBar.keepRecorder = { RecorderKeeper.shared.setEnabled($0) }
    }
    #endif
    #endif
    #if GENESIS_PART_MEETINGS
    AppParts.register(part: "meetings", faces: ["--meetings": runMeetings])
    #endif
    #if GENESIS_PART_SENSORS
    AppParts.register(part: "sensors", faces: ["--clips-scan": runClipsScan, "--sense": runSense])
    #endif
    #if GENESIS_PART_CLIPS
    AppParts.register(part: "clips", faces: ["--clips": runClipsWindow])
    #endif
    #if GENESIS_PART_VOICES
    AppParts.register(part: "voices", faces: ["--voices": runVoicesWindow, "--speak-file": runSpeakFile])
    #endif
    #if GENESIS_PART_READOUT
    AppParts.register(part: "readout", faces: ["--readout": runReadoutWindow])
    #endif
    registerSettingsPlugins()
}

/// Each linked part's pages in the feature settings window (Parts/Features), in sidebar order by their `order`.
private func registerSettingsPlugins() {
    #if GENESIS_PART_FEATURES
    MainActor.assumeIsolated {
        #if GENESIS_PART_CLICKY
        FeatureSettingsPlugins.add { ClickyPlugin() }
        #endif
        #if GENESIS_PART_WIDGET
        FeatureSettingsPlugins.add { WidgetSettingsPlugin() }
        #endif
        #if GENESIS_PART_HUB
        FeatureSettingsPlugins.add { HubSettingsPlugin() }
        #endif
        #if GENESIS_PART_MEETINGS
        FeatureSettingsPlugins.add { MeetingsSettingsPlugin() }
        #endif
        #if GENESIS_PART_RECORDER
        FeatureSettingsPlugins.add { RecorderSettingsPlugin() }
        #endif
    }
    #endif
}
