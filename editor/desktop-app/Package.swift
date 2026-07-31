// swift-tools-version:5.9
// Standalone macOS shell for the Rockin-Robin workflow editor (GH #1). Zero external Swift
// package dependencies -- only AppKit/WebKit, which ship with macOS -- matching this repo's
// existing zero-dependency philosophy for the Node side. This does not replace the browser
// entry point (editor/public + editor/server.ts still work standalone at 127.0.0.1); it's an
// additional, thin native window around the same server, per the "add options, don't replace
// them" rule -- the localhost/browser path keeps working exactly as before.
import PackageDescription

let package = Package(
  name: "RockinRobinEditorApp",
  platforms: [.macOS(.v13)],
  targets: [
    .target(name: "RockinRobinEditorCore", path: "Sources/RockinRobinEditorCore"),
    .executableTarget(
      name: "RockinRobinEditorApp",
      dependencies: ["RockinRobinEditorCore"],
      path: "Sources/RockinRobinEditorApp"
    ),
    .executableTarget(
      name: "RockinRobinEditorCoreSelfTest",
      dependencies: ["RockinRobinEditorCore"],
      path: "Sources/RockinRobinEditorCoreSelfTest"
    ),
  ]
)
