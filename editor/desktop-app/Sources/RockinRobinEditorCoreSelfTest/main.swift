// Standalone assertion-based test runner for RockinRobinEditorCore.
//
// XCTest and the Testing module both require a full Xcode.app install (SDK support not
// present in Command Line Tools alone, which is all this machine has); adding that is a
// multi-gigabyte toolchain change this repo's "zero dependency, no build step" philosophy
// doesn't call for just to run four assertions. This mirrors how the Node side of this repo
// tests itself (node:test, no external framework) -- plain, no-framework checks, run via
// `swift run RockinRobinEditorCoreSelfTest`.
import Foundation
import RockinRobinEditorCore

var failures = 0

func check(_ name: String, _ condition: @autoclosure () -> Bool) {
  if condition() {
    print("  ok - \(name)")
  } else {
    print("  FAIL - \(name)")
    failures += 1
  }
}

print("RockinRobinEditorCore self-test:")

do {
  let config = EditorLaunchConfigResolver.resolve(
    env: [:],
    cwd: "/Users/isme/Software/rockin-robin/editor/desktop-app"
  )
  check("defaults derive repo root two levels up from cwd", config.repoRoot == "/Users/isme/Software/rockin-robin")
  check("defaults use port 4400", config.port == "4400")
  check("defaults derive workflows dir under repo root", config.workflowsDir == "/Users/isme/Software/rockin-robin/workflows")
}

do {
  let config = EditorLaunchConfigResolver.resolve(
    env: [
      "RR_EDITOR_REPO_ROOT": "/tmp/some-other-checkout",
      "RR_EDITOR_PORT": "5555",
      "RR_WORKFLOW_DIR": "/tmp/custom-workflows",
    ],
    cwd: "/Users/isme/Software/rockin-robin/editor/desktop-app"
  )
  check("env RR_EDITOR_REPO_ROOT overrides cwd derivation", config.repoRoot == "/tmp/some-other-checkout")
  check("env RR_EDITOR_PORT overrides default port", config.port == "5555")
  check("env RR_WORKFLOW_DIR overrides default workflows dir", config.workflowsDir == "/tmp/custom-workflows")
}

do {
  // A real gap this guards: workflowsDir must follow an overridden repoRoot by default, not
  // silently keep pointing at whatever the cwd-derived root would have been.
  let config = EditorLaunchConfigResolver.resolve(
    env: ["RR_EDITOR_REPO_ROOT": "/tmp/some-other-checkout"],
    cwd: "/Users/isme/Software/rockin-robin/editor/desktop-app"
  )
  check("workflowsDir follows an overridden repoRoot by default", config.workflowsDir == "/tmp/some-other-checkout/workflows")
}

do {
  let config = EditorLaunchConfig(repoRoot: "/repo", port: "4400", workflowsDir: "/repo/workflows")
  check("serverPath is derived from repoRoot", config.serverPath == "/repo/editor/server.ts")
  check("baseURLString is derived from port", config.baseURLString == "http://127.0.0.1:4400")
}

if failures > 0 {
  print("\n\(failures) failure(s)")
  exit(1)
}
print("\nall checks passed")
