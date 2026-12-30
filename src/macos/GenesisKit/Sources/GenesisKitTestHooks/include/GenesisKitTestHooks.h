#import <Foundation/Foundation.h>
#import <Vision/Vision.h>

/// The number of times a test asked for a key window or app activation that the hooks turned down. A test file
/// references it, which also keeps this object file (and its load-time hook) in the test bundle.
NSInteger GenesisKitTestHooksRefusedFocus(void);

/// Points GENESIS_TOOLS_HOME at the test process's own temporary folder again. A test that names another home calls it
/// afterwards; unsetenv would leave every later test on the user's real one. Each test target calls it at least once,
/// which also keeps this object file (and its load-time hook) in the test bundle.
void GenesisKitTestHomeRestore(void);

/// A CPU text request for reading the labels of offscreen test windows on a shared build machine.
VNRecognizeTextRequest * _Nonnull GenesisKitFixtureTextRequest(void);
