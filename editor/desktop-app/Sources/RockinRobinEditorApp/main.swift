// Standalone desktop shell for the Rockin-Robin workflow editor.
//
// This does not reimplement the editor. It launches the existing zero-dependency
// `editor/server.ts` (Node runs .ts natively, no build step) as a child process, waits for it
// to answer, then shows the same page in a native WKWebView window instead of a browser tab.
// The browser entry point at 127.0.0.1 keeps working exactly as before -- this is an additional
// way to run it, not a replacement (see the package-level comment in Package.swift).
import AppKit
import WebKit
import RockinRobinEditorCore

let config = EditorLaunchConfigResolver.resolve(
  env: ProcessInfo.processInfo.environment,
  cwd: FileManager.default.currentDirectoryPath
)
let serverPath = config.serverPath
let workflowsDir = config.workflowsDir
let baseURL = URL(string: config.baseURLString)!

guard FileManager.default.fileExists(atPath: serverPath) else {
  fputs("RockinRobinEditorApp: server.ts not found at \(serverPath). Set RR_EDITOR_REPO_ROOT to the rockin-robin checkout.\n", stderr)
  exit(1)
}

let serverProcess = Process()
serverProcess.executableURL = URL(fileURLWithPath: "/usr/bin/env")
serverProcess.arguments = ["node", serverPath, workflowsDir]
var env = ProcessInfo.processInfo.environment
env["RR_EDITOR_PORT"] = config.port
serverProcess.environment = env

func terminateServer() {
  guard serverProcess.isRunning else { return }
  serverProcess.terminate()
  serverProcess.waitUntilExit()
}

do {
  try serverProcess.run()
} catch {
  fputs("RockinRobinEditorApp: failed to launch node server: \(error)\n", stderr)
  exit(1)
}

/// Poll the server until it answers or `deadline` passes -- the child process needs a moment
/// to bind its port, and there's no other signal (stdout isn't a stable "ready" protocol here).
func waitForServer(timeout: TimeInterval, completion: @escaping (Bool) -> Void) {
  let deadline = Date().addingTimeInterval(timeout)
  func attempt() {
    let task = URLSession.shared.dataTask(with: baseURL) { _, response, _ in
      if (response as? HTTPURLResponse) != nil {
        completion(true)
        return
      }
      if Date() >= deadline {
        completion(false)
        return
      }
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { attempt() }
    }
    task.resume()
  }
  attempt()
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
  var window: NSWindow!

  func applicationDidFinishLaunching(_ notification: Notification) {
    NSApp.setActivationPolicy(.regular)

    let webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 1280, height: 820))
    window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 1280, height: 820),
      styleMask: [.titled, .closable, .miniaturizable, .resizable],
      backing: .buffered, defer: false
    )
    window.title = "Rockin-Robin — Workflow Editor"
    window.center()
    window.contentView = webView
    window.delegate = self
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)

    waitForServer(timeout: 10) { ok in
      DispatchQueue.main.async {
        if ok {
          webView.load(URLRequest(url: baseURL))
        } else {
          let alert = NSAlert()
          alert.messageText = "Rockin-Robin editor server did not start"
          alert.informativeText = "Timed out waiting for \(baseURL.absoluteString). Check that node is installed and \(serverPath) exists."
          alert.runModal()
        }
      }
    }
  }

  func applicationWillTerminate(_ notification: Notification) {
    terminateServer()
  }

  func windowWillClose(_ notification: Notification) {
    NSApp.terminate(nil)
  }
}

let delegate = AppDelegate()
let app = NSApplication.shared
app.delegate = delegate
app.run()
