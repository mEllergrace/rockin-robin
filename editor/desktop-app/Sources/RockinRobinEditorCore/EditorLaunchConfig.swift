// Pure, testable logic for locating the repo the desktop shell should launch a server against.
// Kept separate from RockinRobinEditorApp's main.swift, which is top-level executable code and
// cannot be unit tested directly.
import Foundation

public struct EditorLaunchConfig: Equatable {
  public let repoRoot: String
  public let port: String
  public let workflowsDir: String

  public var serverPath: String { "\(repoRoot)/editor/server.ts" }
  public var baseURLString: String { "http://127.0.0.1:\(port)" }

  public init(repoRoot: String, port: String, workflowsDir: String) {
    self.repoRoot = repoRoot
    self.port = port
    self.workflowsDir = workflowsDir
  }
}

public enum EditorLaunchConfigResolver {
  /// Resolves the repo root, port, and workflows directory the launched server should use.
  ///
  /// Priority: explicit environment overrides first (RR_EDITOR_REPO_ROOT / RR_EDITOR_PORT /
  /// RR_WORKFLOW_DIR -- the same names editor/server.ts itself already reads), then the
  /// `swift run`-from-editor/desktop-app default of walking two directories up from cwd
  /// (editor/desktop-app -> editor -> repo root).
  public static func resolve(env: [String: String], cwd: String) -> EditorLaunchConfig {
    let repoRoot = env["RR_EDITOR_REPO_ROOT"] ?? defaultRepoRoot(fromCwd: cwd)
    let port = env["RR_EDITOR_PORT"] ?? "4400"
    let workflowsDir = env["RR_WORKFLOW_DIR"] ?? "\(repoRoot)/workflows"
    return EditorLaunchConfig(repoRoot: repoRoot, port: port, workflowsDir: workflowsDir)
  }

  static func defaultRepoRoot(fromCwd cwd: String) -> String {
    let editorDir = (cwd as NSString).deletingLastPathComponent
    return (editorDir as NSString).deletingLastPathComponent
  }
}
