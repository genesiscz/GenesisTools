//
//  GenesisKitTestHome.m
//  GenesisKit
//
//  A Swift test process must never write into the home of the person at this Mac. `swift test` and Xcode have no preload,
//  so the protection starts here, when the test bundle loads and before the first test:
//
//  - GENESIS_TOOLS_HOME names an empty temporary folder. Until 2026-12-29 the tests used the real ~/.genesis-tools: each run
//    of PermissionTests added made-up lines to the security audit log.
//  - A preferences suite lives in that folder. A suite with a plain name is a file in ~/Library/Preferences for ever, also
//    after removePersistentDomain(forName:); the tests had left more than 80,000 of them. CFPreferences takes a path as
//    a suite name, so every plain name becomes a path here.
//  - The general pasteboard is a private one. A test cleared the user's clipboard and put only its plain text back.
//  - A program that a test starts sees the same variables as one of `bun test`: it knows that it belongs to a test.
//

#import <AppKit/AppKit.h>
#import <objc/runtime.h>
#import "GenesisKitTestHooks.h"

static NSString *sandboxHome = nil;

void GenesisKitTestHomeRestore(void) {
    setenv("GENESIS_TOOLS_HOME", sandboxHome.fileSystemRepresentation, 1);
}

static NSString *sandboxedSuite(NSString *name) {
    if (name.length == 0 || name.isAbsolutePath || [name isEqualToString:NSGlobalDomain]) {
        return name;
    }

    return [[sandboxHome stringByAppendingPathComponent:@"Preferences"] stringByAppendingPathComponent:name];
}

/// Replaces an instance method of NSUserDefaults by the block that `make` builds around the original.
static void wrap(SEL selector, id (^make)(IMP original)) {
    Method method = class_getInstanceMethod([NSUserDefaults class], selector);

    if (method) {
        method_setImplementation(method, imp_implementationWithBlock(make(method_getImplementation(method))));
    }
}

static NSPasteboard *sandboxPasteboard(id self, SEL _cmd) {
    return [NSPasteboard pasteboardWithName:sandboxHome.lastPathComponent];
}

static void removeSandboxHome(void) {
    [[NSPasteboard pasteboardWithName:sandboxHome.lastPathComponent] releaseGlobally];
    [NSFileManager.defaultManager removeItemAtPath:sandboxHome error:NULL];
}

__attribute__((constructor)) static void GenesisKitTestHomeInstall(void) {
    @autoreleasepool {
        NSString *name = [NSString stringWithFormat:@"gt-swift-test-home-%d-%.0f", getpid(), NSDate.date.timeIntervalSince1970];
        sandboxHome = [NSTemporaryDirectory() stringByAppendingPathComponent:name];
        [NSFileManager.defaultManager createDirectoryAtPath:[sandboxHome stringByAppendingPathComponent:@"Preferences"]
                                withIntermediateDirectories:YES
                                                 attributes:nil
                                                      error:NULL];
        atexit(removeSandboxHome);

        GenesisKitTestHomeRestore();
        setenv("GENESIS_TOOLS_TEST_RUNTIME", "1", 1);
        setenv("NODE_ENV", "test", 1);

        method_setImplementation(class_getClassMethod([NSPasteboard class], @selector(generalPasteboard)), (IMP)sandboxPasteboard);

        SEL initialize = @selector(initWithSuiteName:);
        wrap(initialize, ^id(IMP original) {
            return ^id(NSUserDefaults *self, NSString *suite) {
                return ((id(*)(id, SEL, NSString *))original)(self, initialize, sandboxedSuite(suite));
            };
        });

        SEL read = @selector(persistentDomainForName:);
        wrap(read, ^id(IMP original) {
            return ^NSDictionary *(NSUserDefaults *self, NSString *domain) {
                return ((NSDictionary *(*)(id, SEL, NSString *))original)(self, read, sandboxedSuite(domain));
            };
        });

        SEL write = @selector(setPersistentDomain:forName:);
        wrap(write, ^id(IMP original) {
            return ^void(NSUserDefaults *self, NSDictionary *values, NSString *domain) {
                ((void (*)(id, SEL, NSDictionary *, NSString *))original)(self, write, values, sandboxedSuite(domain));
            };
        });

        SEL remove = @selector(removePersistentDomainForName:);
        wrap(remove, ^id(IMP original) {
            return ^void(NSUserDefaults *self, NSString *domain) {
                ((void (*)(id, SEL, NSString *))original)(self, remove, sandboxedSuite(domain));
            };
        });
    }
}
