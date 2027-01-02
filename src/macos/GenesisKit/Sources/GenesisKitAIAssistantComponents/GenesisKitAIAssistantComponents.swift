// The building blocks of the assistant's screens: messages, the field, cards, lists. Each one takes values and closures, so
// an app can use one of them without the rest.
//
// They stand on GenesisKitBase and never on GenesisKit or on the engine (AssistantLibraryTests). Each one that draws has an
// entry in the catalog (KitCatalogAssistant.swift) or a line with the reason in KitCatalogTests.
