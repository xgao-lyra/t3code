import AppKit
import WebKit

private let port = 39831
private let zoomKey = "HarborPageZoom"
private let lanKey = "HarborPrivateNetworkAccess"
private let origin = URL(string: "http://127.0.0.1:\(port)")!
private let profile = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Application Support/Harbor Code", isDirectory: true)

private func isLocal(_ url: URL) -> Bool {
    url.scheme == "http" && url.host == "127.0.0.1" && url.port == port &&
        url.user == nil && url.password == nil
}

private struct Startup: Decodable {
    let type: String
    let pairingUrl: URL
}

@MainActor
final class Harbor: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    private let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1210, height: 810),
                                  styleMask: [.titled, .closable, .miniaturizable, .resizable],
                                  backing: .buffered, defer: false)
    private let network = NSMenuItem()
    private var web: WKWebView?
    private var backend: Process?
    private var channel: FileHandle?
    private var received = Data()
    private var lan = UserDefaults.standard.bool(forKey: lanKey)
    private var restart = false
    private var quitting = false
    private var opening = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        umask(0o077)
        configureMenus()
        window.title = "Harbor Code"
        window.minSize = NSSize(width: 640, height: 480)
        window.isReleasedWhenClosed = false
        window.center()
        window.setFrameAutosaveName("HarborMain")
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        start()
    }

    private func configureMenus() {
        let bar = NSMenu()
        func menu(_ name: String) -> NSMenu {
            let submenu = NSMenu(title: name)
            bar.addItem(withTitle: name, action: nil, keyEquivalent: "").submenu = submenu
            return submenu
        }
        let app = menu("Harbor Code")
        app.addItem(withTitle: "About Harbor Code", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(withTitle: "Show Data Folder", action: #selector(showData), keyEquivalent: "").target = self
        network.action = #selector(toggleNetwork)
        network.target = self
        app.addItem(network)
        app.addItem(withTitle: "Restart Harbor Code", action: #selector(restartServer), keyEquivalent: "").target = self
        app.addItem(.separator())
        app.addItem(withTitle: "Hide Harbor Code", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        app.addItem(withTitle: "Quit Harbor Code", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let edit = menu("Edit")
        for (title, action, key) in [
            ("Undo", "undo:", "z"), ("Redo", "redo:", "Z"), ("Cut", "cut:", "x"),
            ("Copy", "copy:", "c"), ("Paste", "paste:", "v"), ("Select All", "selectAll:", "a")
        ] {
            edit.addItem(withTitle: title, action: Selector(action), keyEquivalent: key)
        }
        let view = menu("View")
        view.addItem(withTitle: "Reload", action: #selector(reload), keyEquivalent: "r").target = self
        view.addItem(withTitle: "Larger Text", action: #selector(larger), keyEquivalent: "=").target = self
        view.addItem(withTitle: "Smaller Text", action: #selector(smaller), keyEquivalent: "-").target = self
        view.addItem(withTitle: "Actual Size", action: #selector(normalSize), keyEquivalent: "0").target = self
        let windows = menu("Window")
        windows.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windows.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        windows.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        NSApp.windowsMenu = windows
        NSApp.mainMenu = bar
    }

    private var savedZoom: CGFloat {
        let raw = UserDefaults.standard.double(forKey: zoomKey)
        guard raw >= 0.6 && raw <= 2.0 else { return 1 }
        return CGFloat((raw * 100).rounded() / 100)
    }

    private func applyZoom(_ value: CGFloat) {
        let clamped = (min(2.0, max(0.6, value)) * 100).rounded() / 100
        UserDefaults.standard.set(Double(clamped), forKey: zoomKey)
        web?.pageZoom = clamped
    }

    @objc private func reload() { web?.reload() }
    @objc private func larger() { applyZoom((web?.pageZoom ?? savedZoom) + 0.1) }
    @objc private func smaller() { applyZoom((web?.pageZoom ?? savedZoom) - 0.1) }
    @objc private func normalSize() { applyZoom(1) }
    @objc private func showData() { NSWorkspace.shared.open(profile) }
    @objc private func restartServer() { confirmRestart(allowLAN: lan) }
    @objc private func toggleNetwork() { confirmRestart(allowLAN: !lan) }

    private func confirmRestart(allowLAN: Bool) {
        guard !restart && !quitting && !opening else { return }
        let alert = NSAlert()
        let action: String
        if allowLAN == lan {
            alert.messageText = "Restart Harbor Code?"
            alert.informativeText = lan ? "Private network access will stay on." : "Access will stay limited to this Mac."
            action = "Restart"
        } else if allowLAN {
            alert.messageText = "Allow private network access?"
            alert.informativeText = "Access stays on after you quit and reopen Harbor Code, even on other networks. HTTP is unencrypted. Use only trusted networks. Devices must pair in Settings → Sharing & access to connect on port 39831."
            action = "Restart and Allow"
        } else {
            alert.messageText = "Turn off private network access?"
            alert.informativeText = "Only this Mac will have access until you turn it back on. Existing pairings stay saved."
            action = "Restart and Turn Off"
        }
        alert.informativeText += "\n\nRestarting can interrupt active runs. Finish them first."
        alert.addButton(withTitle: "Cancel")
        alert.addButton(withTitle: action)
        guard alert.runModal() == .alertSecondButtonReturn else { return }
        if allowLAN != lan {
            lan = allowLAN
            UserDefaults.standard.set(lan, forKey: lanKey)
        }
        restart = true
        showProgress()
        stop()
    }

    private func showProgress() {
        web?.stopLoading()
        web = nil
        let view = NSView()
        let spinner = NSProgressIndicator()
        spinner.style = .spinning
        spinner.startAnimation(nil)
        spinner.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(spinner)
        NSLayoutConstraint.activate([
            spinner.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            spinner.centerYAnchor.constraint(equalTo: view.centerYAnchor)
        ])
        window.contentView = view
    }

    private func start() {
        restart = false
        opening = true
        received.removeAll()
        window.title = lan ? "Harbor Code — Private network access on" : "Harbor Code"
        network.title = lan ? "Turn Off Private Network Access…" : "Allow Private Network Access…"
        showProgress()
        do {
            try FileManager.default.createDirectory(at: profile, withIntermediateDirectories: true,
                                                    attributes: [.posixPermissions: 0o700])
            let resources = Bundle.main.resourceURL!
            let node = resources.appendingPathComponent("node/bin/node")
            let server = resources.appendingPathComponent("server/dist/bin.mjs")
            let child = Process()
            child.executableURL = node
            child.currentDirectoryURL = profile
            child.arguments = ["--import", resources.appendingPathComponent("server/parent.mjs").absoluteString,
                               server.path, "--port", String(port), "--base-dir", profile.path,
                               "--no-browser", "--no-auto-bootstrap-project-from-cwd"] +
                (lan ? ["--lan"] : ["--host", "127.0.0.1"])

            // Node's parent channel uses a private socket. The pairing secret is never
            // passed as an argument, displayed in a terminal, or put on the clipboard.
            var sockets: [Int32] = [-1, -1]
            guard socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0 else { throw CocoaError(.fileWriteUnknown) }
            let reader = FileHandle(fileDescriptor: sockets[0], closeOnDealloc: true)
            let writer = FileHandle(fileDescriptor: sockets[1], closeOnDealloc: true)
            defer { try? writer.close() }
            var env = ProcessInfo.processInfo.environment
            for key in ["NODE_OPTIONS", "NODE_PATH", "NODE_DEBUG", "NODE_EXTRA_CA_CERTS"] {
                env.removeValue(forKey: key)
            }
            env["NODE_CHANNEL_FD"] = "0"
            env["NODE_CHANNEL_SERIALIZATION_MODE"] = "json"
            let extra = [node.deletingLastPathComponent().path, "/opt/homebrew/bin", "/usr/local/bin",
                         FileManager.default.homeDirectoryForCurrentUser.path + "/.local/bin"]
            env["PATH"] = (extra + [env["PATH"] ?? "/usr/bin:/bin"]).joined(separator: ":")
            child.environment = env
            child.standardInput = writer
            child.standardOutput = FileHandle.nullDevice
            child.standardError = FileHandle.nullDevice
            child.terminationHandler = { [weak self] task in
                DispatchQueue.main.async { self?.ended(task) }
            }
            try child.run()
            backend = child
            channel = reader
            reader.readabilityHandler = { [weak self] handle in
                let data = handle.availableData
                if data.isEmpty { handle.readabilityHandler = nil }
                DispatchQueue.main.async {
                    guard let self, self.backend === child, self.opening, !self.quitting else { return }
                    self.receive(data)
                }
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 60) { [weak self, weak child] in
                guard let self, let child, self.backend === child, self.opening else { return }
                self.stop()
            }
        } catch {
            failure()
        }
    }

    private func receive(_ data: Data) {
        guard !data.isEmpty else { return }
        received.append(data)
        guard received.count < 8192 else { stop(); return }
        guard let end = received.firstIndex(of: 10) else { return }
        guard let message = try? JSONDecoder().decode(Startup.self, from: received[..<end]),
              message.type == "harbor-open", isLocal(message.pairingUrl),
              message.pairingUrl.path == "/pair", message.pairingUrl.fragment?.hasPrefix("token=") == true
        else { stop(); return }
        received.removeAll()
        opening = false
        let browser = WKWebView()
        browser.pageZoom = savedZoom
        browser.navigationDelegate = self
        browser.uiDelegate = self
        browser.allowsBackForwardNavigationGestures = true
        window.contentView = browser
        window.makeFirstResponder(browser)
        web = browser
        browser.load(URLRequest(url: message.pairingUrl, cachePolicy: .reloadIgnoringLocalCacheData))
    }

    private func failure() {
        guard !quitting else { return }
        let alert = NSAlert()
        alert.messageText = "Harbor Code couldn’t start"
        alert.informativeText = "If the Terminal launcher is running, stop it with Control-C first. Check available disk space and make sure port 39831 is free."
        alert.addButton(withTitle: "Quit")
        alert.runModal()
        NSApp.terminate(nil)
    }

    private func stop() {
        guard let child = backend, child.isRunning else { return }
        child.terminate()
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak child] in
            if let child, child.isRunning { kill(child.processIdentifier, SIGKILL) }
        }
    }

    private func ended(_ task: Process) {
        guard task === backend else { return }
        backend = nil
        channel?.readabilityHandler = nil
        try? channel?.close()
        channel = nil
        if quitting { NSApp.reply(toApplicationShouldTerminate: true) }
        else if restart { start() }
        else { failure() }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        quitting = true
        guard backend != nil else { return .terminateNow }
        stop()
        return .terminateLater
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if isLocal(url) {
            if action.targetFrame == nil {
                decisionHandler(.cancel)
                webView.load(action.request)
            } else { decisionHandler(.allow) }
            return
        }
        if action.targetFrame?.isMainFrame == false && ["about", "blob", "data"].contains(url.scheme) {
            decisionHandler(.allow)
            return
        }
        decisionHandler(.cancel)
        guard action.navigationType == .linkActivated, action.sourceFrame.isMainFrame,
              ["http", "https"].contains(url.scheme), let host = url.host?.lowercased() else { return }
        let name = host.trimmingCharacters(in: CharacterSet(charactersIn: "."))
        let blocked = ["t3.codes", "t3.tools", "t3.chat", "t3.gg", "t3code.com", "ping.gg",
                       "t3coderelay.com", "t3code.cloud", "t3.app"]
        guard !blocked.contains(where: { name == $0 || name.hasSuffix("." + $0) }) else { return }
        NSWorkspace.shared.open(url)
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        guard frame.isMainFrame else { completionHandler(nil); return }
        let picker = NSOpenPanel()
        picker.allowsMultipleSelection = parameters.allowsMultipleSelection
        picker.canChooseDirectories = parameters.allowsDirectories
        picker.beginSheetModal(for: window) { result in
            completionHandler(result == .OK ? picker.urls : nil)
        }
    }
}

MainActor.assumeIsolated {
    let application = NSApplication.shared
    let delegate = Harbor()
    application.delegate = delegate
    application.setActivationPolicy(.regular)
    withExtendedLifetime(delegate) { application.run() }
}
