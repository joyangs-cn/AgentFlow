import Cocoa
import Darwin
import Foundation
import UserNotifications
import WebKit

private func isRunningInsideAppBundle() -> Bool {
    let url = Bundle.main.bundleURL
    let bundleID = (Bundle.main.bundleIdentifier ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    return url.pathExtension.caseInsensitiveCompare("app") == .orderedSame && !bundleID.isEmpty
}

struct LocalGUIConfig: Decodable {
    let url: String?
    let local_url: String?
    let token: String?
    let local_token: String?

    var resolvedURL: String? {
        let u = (url ?? local_url ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return u.isEmpty ? nil : u.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    }

    var resolvedToken: String? {
        let t = (token ?? local_token ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? nil : t
    }
}

struct TrayStatusState {
    var connected: Bool = false
    var serverOnline: Bool = false
    var pendingCount: Int = 0
    var queueCount: Int = 0
    var installedHooksCount: Int = 0
    var uploadMode: String = "ask"
    var paused: Bool = false
    var autoStart: Bool = false
    var resolvedLanguage: String = ""
}

enum TrayI18n {
    static func normalize(_ raw: String?) -> String? {
        guard let raw = raw else { return nil }
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.isEmpty { return nil }
        if let dotIdx = s.firstIndex(where: { $0 == "." || $0 == "@" }) {
            s = String(s[..<dotIdx])
        }
        let lower = s.replacingOccurrences(of: "_", with: "-").lowercased()
        switch lower {
        case "", "auto", "c", "posix":
            return nil
        default:
            if lower == "zh" || lower.hasPrefix("zh-") || lower.hasPrefix("chinese") {
                return "zh-CN"
            }
            if lower == "en" || lower.hasPrefix("en-") || lower.hasPrefix("english") {
                return "en"
            }
            return nil
        }
    }

    static func detectSystemLanguage() -> String {
        let env = ProcessInfo.processInfo.environment
        if let v = normalize(env["MODEL_REPORTER_LANG"]) { return v }
        if let v = normalize(env["LC_ALL"]) { return v }
        if let v = normalize(env["LC_MESSAGES"]) { return v }
        if let langList = env["LANGUAGE"] {
            for part in langList.split(separator: ":") {
                if let v = normalize(String(part)) { return v }
            }
        }
        if let v = normalize(env["LANG"]) { return v }
        if let primary = Locale.preferredLanguages.first, let v = normalize(primary) {
            return v
        }
        return "zh-CN"
    }
}

final class SSEClient: NSObject, URLSessionDataDelegate {
    private var session: URLSession?
    private var task: URLSessionDataTask?
    private var buffer = Data()
    private var currentEvent = "message"
    private var dataLines: [String] = []
    private var stopped = false
    private let baseURL: String
    private let token: String
    private let onEvent: (String, String) -> Void

    init(baseURL: String, token: String, onEvent: @escaping (String, String) -> Void) {
        self.baseURL = baseURL
        self.token = token
        self.onEvent = onEvent
        super.init()
    }

    func start() {
        stopped = false
        connect()
    }

    func stop() {
        stopped = true
        task?.cancel()
        task = nil
        session?.invalidateAndCancel()
        session = nil
    }

    private func connect() {
        guard !stopped else { return }
        var components = URLComponents(string: baseURL + "/api/local/events")
        var qItems: [URLQueryItem] = []
        if isRunningInsideAppBundle() {
            qItems.append(URLQueryItem(name: "native_notify", value: "1"))
        }
        if !token.isEmpty {
            qItems.append(URLQueryItem(name: "token", value: token))
        }
        components?.queryItems = qItems
        guard let url = components?.url else { return }

        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = TimeInterval(INT_MAX)
        config.timeoutIntervalForResource = TimeInterval(INT_MAX)
        config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData

        let sess = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        self.session = sess

        var req = URLRequest(url: url)
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        if !token.isEmpty {
            req.setValue(token, forHTTPHeaderField: "X-Local-Token")
        }

        buffer.removeAll()
        currentEvent = "message"
        dataLines.removeAll()

        let dataTask = sess.dataTask(with: req)
        self.task = dataTask
        dataTask.resume()
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        buffer.append(data)
        while let newlineRange = buffer.firstRange(of: Data([0x0A])) {
            let lineData = buffer.subdata(in: buffer.startIndex..<newlineRange.lowerBound)
            buffer.removeSubrange(buffer.startIndex..<newlineRange.upperBound)
            var line = String(data: lineData, encoding: .utf8) ?? ""
            if line.hasSuffix("\r") {
                line.removeLast()
            }
            processLine(line)
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard !stopped else { return }
        self.task = nil
        self.session?.invalidateAndCancel()
        self.session = nil
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 2.0) { [weak self] in
            self?.connect()
        }
    }

    private func processLine(_ line: String) {
        if line.isEmpty {
            if !dataLines.isEmpty {
                let eventName = currentEvent
                let payload = dataLines.joined(separator: "\n")
                currentEvent = "message"
                dataLines.removeAll()
                DispatchQueue.main.async { [onEvent] in
                    onEvent(eventName, payload)
                }
            } else {
                currentEvent = "message"
            }
            return
        }
        if line.hasPrefix(":") {
            return
        }
        if line.hasPrefix("event:") {
            let value = String(line.dropFirst(6)).trimmingCharacters(in: .whitespaces)
            currentEvent = value.isEmpty ? "message" : value
            return
        }
        if line.hasPrefix("data:") {
            var value = String(line.dropFirst(5))
            if value.hasPrefix(" ") {
                value.removeFirst()
            }
            dataLines.append(value)
        }
    }
}

final class TrayAppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, UNUserNotificationCenterDelegate {
    private var localURL: String = ""
    private var localToken: String = ""
    private var backendProcess: Process?
    private var sseClient: SSEClient?

    private var statusItem: NSStatusItem!
    private var openConsoleMenuItem: NSMenuItem?
    private var quitMenuItem: NSMenuItem?
    private var hideWindowMenuItem: NSMenuItem?
    private var appQuitMenuItem: NSMenuItem?
    private var editSubmenu: NSMenu?
    private var undoMenuItem: NSMenuItem?
    private var redoMenuItem: NSMenuItem?
    private var cutMenuItem: NSMenuItem?
    private var copyMenuItem: NSMenuItem?
    private var pasteMenuItem: NSMenuItem?
    private var selectAllMenuItem: NSMenuItem?

    private var mainWindow: NSWindow?
    private var mainWebView: WKWebView?
    private var mainLoadedBase = false

    private var consentPanel: NSPanel?
    private var consentWebView: WKWebView?
    private var activeConsentSessionKey: String = ""

    private var state = TrayStatusState()
    private var pollTimer: Timer?
    private let stagingLock = NSLock()
    private var pendingDeepLinkURLs: [URL] = []
    private var launchSilent: Bool = false
    private var launchTab: String = ""
    private var didHandleInitialLaunch: Bool = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        if let icns = Bundle.main.image(forResource: "AppIcon") {
            NSApp.applicationIconImage = icns
        }
        setupHiddenMainMenu()
        setupStatusBar()
        setupNotifications()
        parseArguments()

        DispatchQueue.global(qos: .utility).async { [weak self] in
            guard let self = self, let binPath = self.findSiblingAgentFlowBinary() else { return }
            _ = self.stageBundledBinaryToStablePath(binPath)
        }

        ensureBackendAndConnect()
    }

    func applicationWillTerminate(_ notification: Notification) {
        pollTimer?.invalidate()
        pollTimer = nil
        sseClient?.stop()
        sseClient = nil
        terminateOwnedBackend()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return false
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        openMainWindow(tab: "")
        return true
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        for url in urls {
            handleDeepLinkURL(url)
        }
    }

    private func handleDeepLinkURL(_ url: URL) {
        guard url.scheme?.caseInsensitiveCompare("agentflow") == .orderedSame else {
            return
        }
        if state.connected && !localURL.isEmpty {
            openMainWindow(tab: "")
            forwardDeepLinkToBackend(url.absoluteString)
        } else {
            pendingDeepLinkURLs.append(url)
        }
    }

    private func forwardDeepLinkToBackend(_ urlString: String) {
        apiRequest(method: "POST", path: "/api/local/deeplink", body: ["url": urlString]) { [weak self] data, _ in
            var navTab = ""
            if let data = data,
               let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
               let tab = obj["tab"] as? String {
                navTab = tab
            }
            DispatchQueue.main.async {
                self?.refreshStatus()
                self?.openMainWindow(tab: navTab)
            }
        }
    }

    private var isEnglish: Bool {
        let effective = TrayI18n.normalize(state.resolvedLanguage) ?? TrayI18n.detectSystemLanguage()
        return effective == "en"
    }

    private func l(_ zh: String, _ en: String) -> String {
        return isEnglish ? en : zh
    }

    // MARK: - Hidden Main Menu (enables Cmd+C/V/X/A/Z in WKWebView)

    private func setupHiddenMainMenu() {
        let mainMenu = NSMenu()

        let appMenuItem = NSMenuItem()
        mainMenu.addItem(appMenuItem)
        let appMenu = NSMenu()
        let hideItem = appMenu.addItem(withTitle: l("隐藏窗口", "Close Window"), action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        hideWindowMenuItem = hideItem
        appMenu.addItem(NSMenuItem.separator())
        let appQuitItem = appMenu.addItem(withTitle: l("退出 AgentFlow", "Quit AgentFlow"), action: #selector(quitApp), keyEquivalent: "q")
        appQuitMenuItem = appQuitItem
        appMenuItem.submenu = appMenu

        let editMenuItem = NSMenuItem()
        mainMenu.addItem(editMenuItem)
        let editMenu = NSMenu(title: l("编辑", "Edit"))
        editSubmenu = editMenu
        undoMenuItem = editMenu.addItem(withTitle: l("撤销", "Undo"), action: Selector(("undo:")), keyEquivalent: "z")
        let redoItem = NSMenuItem(title: l("重做", "Redo"), action: Selector(("redo:")), keyEquivalent: "Z")
        redoItem.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(redoItem)
        redoMenuItem = redoItem
        editMenu.addItem(NSMenuItem.separator())
        cutMenuItem = editMenu.addItem(withTitle: l("剪切", "Cut"), action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        copyMenuItem = editMenu.addItem(withTitle: l("拷贝", "Copy"), action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        pasteMenuItem = editMenu.addItem(withTitle: l("粘贴", "Paste"), action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        selectAllMenuItem = editMenu.addItem(withTitle: l("全选", "Select All"), action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu

        NSApp.mainMenu = mainMenu
    }

    // MARK: - NSStatusBar Item

    private func setupStatusBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusItem.autosaveName = "cn.modelpk.agent-flow.status-item"
        statusItem.isVisible = true
        if let button = statusItem.button {
            button.image = makeTemplateTrayIcon()
            button.imagePosition = .imageLeft
            button.toolTip = "AgentFlow"
        }

        let menu = NSMenu()
        let openItem = NSMenuItem(title: l("打开控制台", "Open Control Center"), action: #selector(openConsoleFromMenu), keyEquivalent: "")
        openItem.target = self
        menu.addItem(openItem)
        openConsoleMenuItem = openItem

        let quitItem = NSMenuItem(title: l("退出", "Quit"), action: #selector(quitApp), keyEquivalent: "")
        quitItem.target = self
        menu.addItem(quitItem)
        quitMenuItem = quitItem

        statusItem.menu = menu
        refreshMenuUI()
    }

    @objc private func openConsoleFromMenu() {
        openMainWindow(tab: "")
    }

    private func makeTemplateTrayIcon() -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let image = NSImage(size: size, flipped: false) { _ in
            NSColor.black.setStroke()
            NSColor.black.setFill()

            // Orbital sync arc opening toward top-right node.
            let center = NSPoint(x: 9.0, y: 9.0)
            let radius: CGFloat = 7.1
            let arc = NSBezierPath()
            arc.appendArc(withCenter: center, radius: radius, startAngle: 68, endAngle: 378, clockwise: false)
            arc.lineWidth = 1.4
            arc.lineCapStyle = .round
            arc.stroke()

            // Top-right orbital sync node.
            let nodeRad = 44.0 * CGFloat.pi / 180.0
            let nodeX = center.x + radius * cos(nodeRad)
            let nodeY = center.y + radius * sin(nodeRad)
            let node = NSBezierPath(ovalIn: NSRect(x: nodeX - 1.65, y: nodeY - 1.65, width: 3.3, height: 3.3))
            node.fill()

            // 3 ascending rounded telemetry pulse bars.
            let bar1 = NSBezierPath(roundedRect: NSRect(x: 4.8, y: 4.8, width: 2.0, height: 4.4), xRadius: 1.0, yRadius: 1.0)
            bar1.fill()

            let bar2 = NSBezierPath(roundedRect: NSRect(x: 7.9, y: 4.8, width: 2.0, height: 6.8), xRadius: 1.0, yRadius: 1.0)
            bar2.fill()

            let bar3 = NSBezierPath(roundedRect: NSRect(x: 11.0, y: 4.8, width: 2.0, height: 9.0), xRadius: 1.0, yRadius: 1.0)
            bar3.fill()

            return true
        }
        image.isTemplate = true
        return image
    }

    private func refreshMenuUI() {
        if let button = statusItem.button {
            button.title = state.pendingCount > 0 ? " \(state.pendingCount)" : ""
            if isEnglish {
                let onlineLabel = state.paused ? "Paused" : (state.serverOnline ? "Online" : "Offline")
                button.toolTip = "AgentFlow (\(onlineLabel)) · Pending \(state.pendingCount) · Queue \(state.queueCount)"
            } else {
                let onlineLabel = state.paused ? "已暂停" : (state.serverOnline ? "在线" : "离线")
                button.toolTip = "AgentFlow (\(onlineLabel)) · 待确认 \(state.pendingCount) · 队列 \(state.queueCount)"
            }
        }
        openConsoleMenuItem?.title = l("打开控制台", "Open Control Center")
        quitMenuItem?.title = l("退出", "Quit")
        hideWindowMenuItem?.title = l("隐藏窗口", "Close Window")
        appQuitMenuItem?.title = l("退出 AgentFlow", "Quit AgentFlow")
        editSubmenu?.title = l("编辑", "Edit")
        undoMenuItem?.title = l("撤销", "Undo")
        redoMenuItem?.title = l("重做", "Redo")
        cutMenuItem?.title = l("剪切", "Cut")
        copyMenuItem?.title = l("拷贝", "Copy")
        pasteMenuItem?.title = l("粘贴", "Paste")
        selectAllMenuItem?.title = l("全选", "Select All")
        mainWindow?.title = l("AgentFlow 控制中心", "AgentFlow Control Center")
        consentPanel?.title = l("AgentFlow · 会话同步确认", "AgentFlow · Session Sync Consent")
    }

    // MARK: - Config & Backend Lifecycle

    private func parseArguments() {
        let args = CommandLine.arguments
        var i = 1
        while i < args.count {
            switch args[i] {
            case "--url":
                if i + 1 < args.count {
                    localURL = args[i + 1].trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                    i += 1
                }
            case "--token":
                if i + 1 < args.count {
                    localToken = args[i + 1].trimmingCharacters(in: .whitespacesAndNewlines)
                    i += 1
                }
            case "--silent":
                launchSilent = true
            case "--open":
                launchSilent = false
            case "--tab":
                if i + 1 < args.count {
                    launchTab = args[i + 1].trimmingCharacters(in: .whitespacesAndNewlines)
                    i += 1
                }
            default:
                break
            }
            i += 1
        }
        if localURL.isEmpty || localToken.isEmpty {
            loadGUIConfigFromDisk()
        }
    }

    private func guiConfigURL() -> URL {
        let envHome = ProcessInfo.processInfo.environment["MODEL_REPORTER_HOME"]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let baseDir: URL
        if !envHome.isEmpty {
            baseDir = URL(fileURLWithPath: envHome, isDirectory: true)
        } else {
            baseDir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".model-reporter", isDirectory: true)
        }
        return baseDir.appendingPathComponent("gui.json")
    }

    private func loadGUIConfigFromDisk() {
        let fileURL = guiConfigURL()
        guard let data = try? Data(contentsOf: fileURL),
              let cfg = try? JSONDecoder().decode(LocalGUIConfig.self, from: data) else {
            return
        }
        if localURL.isEmpty, let u = cfg.resolvedURL {
            localURL = u
        }
        if localToken.isEmpty, let t = cfg.resolvedToken {
            localToken = t
        }
    }

    private func currentAppVersion() -> String {
        return (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    private func ensureBackendAndConnect() {
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            let expectedVersion = self.currentAppVersion()

            if !self.localURL.isEmpty {
                let probe = self.probeBackendPing(url: self.localURL, token: self.localToken)
                if probe.alive {
                    if expectedVersion.isEmpty || probe.version == expectedVersion {
                        DispatchQueue.main.async {
                            self.startConnectedServices()
                        }
                        return
                    }
                    self.terminateStaleBackend(url: self.localURL, token: self.localToken)
                }
            }

            // Reload gui.json in case it was just updated, then verify health & version match.
            self.localURL = ""
            self.localToken = ""
            self.loadGUIConfigFromDisk()
            if !self.localURL.isEmpty {
                let probe = self.probeBackendPing(url: self.localURL, token: self.localToken)
                if probe.alive {
                    if expectedVersion.isEmpty || probe.version == expectedVersion {
                        DispatchQueue.main.async {
                            self.startConnectedServices()
                        }
                        return
                    }
                    self.terminateStaleBackend(url: self.localURL, token: self.localToken)
                    self.localURL = ""
                    self.localToken = ""
                }
            }

            // Spawn sibling agent-flow gui --headless
            if self.spawnSiblingBackend() {
                for _ in 0..<50 {
                    Thread.sleep(forTimeInterval: 0.15)
                    self.localURL = ""
                    self.localToken = ""
                    self.loadGUIConfigFromDisk()
                    if !self.localURL.isEmpty && self.isBackendAlive(url: self.localURL, token: self.localToken) {
                        DispatchQueue.main.async {
                            self.startConnectedServices()
                        }
                        return
                    }
                }
            }

            DispatchQueue.main.async {
                if !self.localURL.isEmpty {
                    self.startConnectedServices()
                } else {
                    self.statusItem.button?.toolTip = self.l("未找到 agent-flow 本地服务", "Local agent-flow service not found")
                }
            }
        }
    }

    private func terminateStaleBackend(url: String, token: String) {
        _ = requestBackendQuit(url: url, token: token)
        let deadline = Date().addingTimeInterval(2.5)
        while Date() < deadline {
            if !isBackendAlive(url: url, token: token) {
                break
            }
            Thread.sleep(forTimeInterval: 0.1)
        }
    }

    private func requestBackendQuit(url: String, token: String) -> Bool {
        guard let target = URL(string: url + "/api/local/quit") else { return false }
        var req = URLRequest(url: target)
        req.httpMethod = "POST"
        req.timeoutInterval = 1.0
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if !token.isEmpty {
            req.setValue(token, forHTTPHeaderField: "X-Local-Token")
        }
        req.httpBody = Data("{}".utf8)
        let sem = DispatchSemaphore(value: 0)
        var ok = false
        let task = URLSession.shared.dataTask(with: req) { _, resp, _ in
            if let http = resp as? HTTPURLResponse, (200...299).contains(http.statusCode) {
                ok = true
            }
            sem.signal()
        }
        task.resume()
        _ = sem.wait(timeout: .now() + 1.2)
        return ok
    }

    private func probeBackendPing(url: String, token: String) -> (alive: Bool, version: String) {
        if let res = probeLocalEndpoint(url: url, path: "/api/local/ping", token: token),
           let code = res.statusCode {
            if (200...299).contains(code) {
                var ver = ""
                if let data = res.data,
                   let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                   let v = obj["version"] as? String {
                    ver = v.trimmingCharacters(in: .whitespacesAndNewlines)
                }
                return (true, ver)
            }
            if code == 404, let statusRes = probeLocalEndpoint(url: url, path: "/api/local/status", token: token),
               let sc = statusRes.statusCode, (200...299).contains(sc) {
                return (true, "")
            }
        }
        return (false, "")
    }

    private func isBackendAlive(url: String, token: String) -> Bool {
        return probeBackendPing(url: url, token: token).alive
    }

    private func probeLocalEndpoint(url: String, path: String, token: String) -> (statusCode: Int?, data: Data?)? {
        guard let target = URL(string: url + path) else { return nil }
        var req = URLRequest(url: target)
        req.timeoutInterval = 1.0
        if !token.isEmpty {
            req.setValue(token, forHTTPHeaderField: "X-Local-Token")
        }
        let sem = DispatchSemaphore(value: 0)
        var statusCode: Int?
        var bodyData: Data?
        let task = URLSession.shared.dataTask(with: req) { data, resp, _ in
            if let http = resp as? HTTPURLResponse {
                statusCode = http.statusCode
            }
            bodyData = data
            sem.signal()
        }
        task.resume()
        _ = sem.wait(timeout: .now() + 1.5)
        return (statusCode, bodyData)
    }

    private func findSiblingAgentFlowBinary() -> String? {
        let fm = FileManager.default
        var candidates: [String] = []
        if let execURL = Bundle.main.executableURL {
            candidates.append(execURL.deletingLastPathComponent().appendingPathComponent("agent-flow").path)
        }
        let arg0Dir = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent()
        candidates.append(arg0Dir.appendingPathComponent("agent-flow").path)
        candidates.append(Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/agent-flow").path)

        for path in candidates {
            if fm.isExecutableFile(atPath: path) {
                return path
            }
        }
        return nil
    }

    private func stageBundledBinaryToStablePath(_ bundledPath: String) -> String {
        stagingLock.lock()
        defer { stagingLock.unlock() }

        guard let bundledData = try? Data(contentsOf: URL(fileURLWithPath: bundledPath)),
              !bundledData.isEmpty else {
            return bundledPath
        }

        let fm = FileManager.default
        let candidateDirs: [URL] = [
            fm.homeDirectoryForCurrentUser.appendingPathComponent(".local/bin", isDirectory: true),
            guiConfigURL().deletingLastPathComponent().appendingPathComponent("bin", isDirectory: true),
        ]

        for dirURL in candidateDirs {
            do {
                try fm.createDirectory(at: dirURL, withIntermediateDirectories: true)
                let targetURL = dirURL.appendingPathComponent("agent-flow")
                let hasQuarantine = getxattr(targetURL.path, "com.apple.quarantine", nil, 0, 0, 0) >= 0
                if fm.isExecutableFile(atPath: targetURL.path),
                   !hasQuarantine,
                   let existing = try? Data(contentsOf: targetURL),
                   existing == bundledData {
                    return targetURL.path
                }

                let tmpURL = dirURL.appendingPathComponent(".agent-flow-\(UUID().uuidString).tmp")
                try bundledData.write(to: tmpURL)
                try fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: tmpURL.path)
                if Darwin.rename(tmpURL.path, targetURL.path) == 0 {
                    return targetURL.path
                }
                try? fm.removeItem(at: tmpURL)
            } catch {
                continue
            }
        }
        return bundledPath
    }

    private func spawnSiblingBackend() -> Bool {
        guard let binPath = findSiblingAgentFlowBinary() else {
            return false
        }
        let stagedPath = stageBundledBinaryToStablePath(binPath)
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: stagedPath)
        proc.arguments = ["gui", "--headless"]
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = FileHandle.nullDevice
        do {
            try proc.run()
            backendProcess = proc
            return true
        } catch {
            return false
        }
    }

    private func terminateOwnedBackend() {
        guard let proc = backendProcess else { return }
        if proc.isRunning {
            proc.terminate()
            let deadline = Date().addingTimeInterval(1.5)
            while proc.isRunning && Date() < deadline {
                Thread.sleep(forTimeInterval: 0.05)
            }
            if proc.isRunning {
                kill(proc.processIdentifier, SIGKILL)
            }
        }
        backendProcess = nil
    }

    private func startConnectedServices() {
        state.connected = true
        if !launchSilent && !didHandleInitialLaunch {
            didHandleInitialLaunch = true
            openMainWindow(tab: launchTab)
        }
        refreshStatus()

        if !pendingDeepLinkURLs.isEmpty {
            let queued = pendingDeepLinkURLs
            pendingDeepLinkURLs.removeAll()
            openMainWindow(tab: "")
            for url in queued {
                forwardDeepLinkToBackend(url.absoluteString)
            }
        }

        sseClient?.stop()
        let client = SSEClient(baseURL: localURL, token: localToken) { [weak self] eventName, payload in
            self?.handleSSEEvent(eventName: eventName, payload: payload)
        }
        sseClient = client
        client.start()

        pollTimer?.invalidate()
        pollTimer = Timer.scheduledTimer(withTimeInterval: 20.0, repeats: true) { [weak self] _ in
            self?.refreshStatus()
        }
    }

    // MARK: - SSE & API Client

    private func handleSSEEvent(eventName: String, payload: String) {
        let jsonObj = (payload.data(using: .utf8).flatMap { try? JSONSerialization.jsonObject(with: $0) }) as? [String: Any]

        switch eventName {
        case "state_changed":
            refreshStatus()

        case "auth_login_done":
            refreshStatus()
            if (jsonObj?["success"] as? Bool) != false {
                openMainWindow(tab: "")
            }

        case "consent_requested":
            let sessionKey = (jsonObj?["session_key"] as? String) ?? ""
            if !sessionKey.isEmpty {
                showConsentPanel(sessionKey: sessionKey)
            }
            refreshStatus()

        case "consent_resolved", "consent_dismissed":
            let resolvedKey = (jsonObj?["session_key"] as? String) ?? ""
            if resolvedKey.isEmpty || resolvedKey == activeConsentSessionKey {
                hideConsentPanel()
            }
            refreshStatus()

        case "open_window":
            let tab = (jsonObj?["tab"] as? String) ?? ""
            openMainWindow(tab: tab)

        case "desktop_notification":
            let title = (jsonObj?["title"] as? String) ?? "AgentFlow"
            let subtitle = (jsonObj?["subtitle"] as? String) ?? ""
            let body = (jsonObj?["body"] as? String) ?? ""
            let tab = (jsonObj?["tab"] as? String) ?? ""
            let subtab = (jsonObj?["subtab"] as? String) ?? ""
            let chatId = (jsonObj?["chat_id"] as? String) ?? ""
            let reportId = (jsonObj?["report_id"] as? String) ?? ""
            let status = (jsonObj?["status"] as? String) ?? ""
            postNativeNotification(
                title: title,
                subtitle: subtitle,
                body: body,
                tab: tab,
                subtab: subtab,
                chatId: chatId,
                reportId: reportId,
                status: status
            )

        default:
            break
        }
    }

    private func refreshStatus() {
        guard !localURL.isEmpty else { return }
        apiRequest(method: "GET", path: "/api/local/status", body: nil) { [weak self] data, _ in
            guard let self = self,
                  let data = data,
                  let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                DispatchQueue.main.async {
                    self?.state.serverOnline = false
                    self?.refreshMenuUI()
                }
                return
            }

            let connected = (obj["connected"] as? Bool) ?? false
            let queueCount = (obj["queue_count"] as? Int) ?? 0
            let pendingCount = (obj["pending_count"] as? Int) ?? 0
            let autoStart = (obj["autostart"] as? Bool) ?? false
            let resolvedLang = (obj["resolved_language"] as? String) ?? ""
            let hookTargets = (obj["hook_targets"] as? [[String: Any]]) ?? []
            let installedHooksCount = hookTargets.reduce(0) { count, item in
                count + (((item["installed"] as? Bool) == true) ? 1 : 0)
            }

            var uploadMode = "ask"
            var paused = false
            if let policy = obj["policy"] as? [String: Any] {
                if let m = policy["upload_mode"] as? String, !m.isEmpty {
                    uploadMode = m
                }
                if let p = policy["paused"] as? Bool {
                    paused = p
                } else if let pausedUntil = policy["paused_until"] as? String, !pausedUntil.isEmpty {
                    paused = Self.isISO8601Future(pausedUntil)
                }
            }

            DispatchQueue.main.async {
                self.state.connected = true
                self.state.serverOnline = connected
                self.state.queueCount = queueCount
                self.state.pendingCount = pendingCount
                self.state.installedHooksCount = installedHooksCount
                self.state.uploadMode = uploadMode
                self.state.paused = paused
                self.state.autoStart = autoStart
                if !resolvedLang.isEmpty {
                    self.state.resolvedLanguage = resolvedLang
                }
                self.refreshMenuUI()
                if self.launchSilent && !self.didHandleInitialLaunch {
                    self.didHandleInitialLaunch = true
                    if !connected || installedHooksCount == 0 {
                        self.openMainWindow(tab: "")
                    }
                }
            }
        }
    }

    private static func isISO8601Future(_ raw: String) -> Bool {
        let fmt = ISO8601DateFormatter()
        fmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = fmt.date(from: raw) {
            return d > Date()
        }
        fmt.formatOptions = [.withInternetDateTime]
        if let d = fmt.date(from: raw) {
            return d > Date()
        }
        return false
    }

    private func apiRequest(
        method: String,
        path: String,
        body: [String: Any]?,
        completion: ((Data?, URLResponse?) -> Void)? = nil
    ) {
        guard let url = URL(string: localURL + path) else {
            completion?(nil, nil)
            return
        }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.timeoutInterval = 5.0
        if !localToken.isEmpty {
            req.setValue(localToken, forHTTPHeaderField: "X-Local-Token")
        }
        if let body = body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        }
        URLSession.shared.dataTask(with: req) { data, resp, _ in
            completion?(data, resp)
        }.resume()
    }

    // MARK: - Windows & WebViews

    private func buildAppURL(
        tab: String = "",
        view: String = "",
        sessionKey: String = "",
        subtab: String = "",
        chatId: String = "",
        reportId: String = "",
        status: String = "",
        cacheBust: Bool = false
    ) -> URL? {
        guard !localURL.isEmpty, var components = URLComponents(string: localURL + "/") else {
            return nil
        }
        var items: [URLQueryItem] = []
        if !localToken.isEmpty {
            items.append(URLQueryItem(name: "token", value: localToken))
        }
        if !view.isEmpty {
            items.append(URLQueryItem(name: "view", value: view))
        }
        if !sessionKey.isEmpty {
            items.append(URLQueryItem(name: "session_key", value: sessionKey))
        }
        if !subtab.isEmpty {
            items.append(URLQueryItem(name: "subtab", value: subtab))
        }
        if !chatId.isEmpty {
            items.append(URLQueryItem(name: "chat_id", value: chatId))
        }
        if !reportId.isEmpty {
            items.append(URLQueryItem(name: "report_id", value: reportId))
        }
        if !status.isEmpty {
            items.append(URLQueryItem(name: "status", value: status))
        }
        if cacheBust {
            items.append(URLQueryItem(name: "t", value: "\(Int(Date().timeIntervalSince1970 * 1000))"))
        }
        components.queryItems = items.isEmpty ? nil : items
        if !tab.isEmpty {
            components.fragment = tab.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
        }
        return components.url
    }

    private func ensureMainWindow() -> NSWindow {
        if let win = mainWindow {
            return win
        }
        let rect = NSRect(x: 0, y: 0, width: 1120, height: 760)
        let win = NSWindow(
            contentRect: rect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        win.title = l("AgentFlow 控制中心", "AgentFlow Control Center")
        win.minSize = NSSize(width: 560, height: 460)
        win.isReleasedWhenClosed = false
        win.delegate = self
        if !win.setFrameUsingName("AgentFlowMainWindow") {
            win.center()
        }
        win.setFrameAutosaveName("AgentFlowMainWindow")

        let config = WKWebViewConfiguration()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.userContentController.add(self, name: "agentFlow")
        let webView = WKWebView(frame: rect, configuration: config)
        webView.autoresizingMask = [.width, .height]
        webView.navigationDelegate = self
        webView.uiDelegate = self
        win.contentView = webView

        mainWindow = win
        mainWebView = webView
        return win
    }

    private func setupNotifications() {
        guard isRunningInsideAppBundle() else { return }
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
    }

    private func postNativeNotification(
        title: String,
        subtitle: String,
        body: String,
        tab: String,
        subtab: String,
        chatId: String,
        reportId: String,
        status: String
    ) {
        guard isRunningInsideAppBundle() else { return }
        let content = UNMutableNotificationContent()
        content.title = title.isEmpty ? "AgentFlow" : title
        if !subtitle.isEmpty {
            content.subtitle = subtitle
        }
        content.body = body
        content.sound = .default
        content.userInfo = [
            "tab": tab,
            "subtab": subtab,
            "chat_id": chatId,
            "report_id": reportId,
            "status": status,
        ]
        let req = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(req, withCompletionHandler: nil)
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound, .list])
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let info = response.notification.request.content.userInfo
        let tab = (info["tab"] as? String) ?? ""
        let subtab = (info["subtab"] as? String) ?? ""
        let chatId = (info["chat_id"] as? String) ?? ""
        let reportId = (info["report_id"] as? String) ?? ""
        let status = (info["status"] as? String) ?? ""
        DispatchQueue.main.async { [weak self] in
            self?.openMainWindow(tab: tab, subtab: subtab, chatId: chatId, reportId: reportId, status: status)
        }
        completionHandler()
    }

    private func openMainWindow(
        tab: String,
        subtab: String = "",
        chatId: String = "",
        reportId: String = "",
        status: String = ""
    ) {
        let win = ensureMainWindow()
        let cleanTab = tab.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
        if !mainLoadedBase {
            if let url = buildAppURL(
                tab: cleanTab,
                subtab: subtab,
                chatId: chatId,
                reportId: reportId,
                status: status
            ) {
                mainWebView?.load(URLRequest(url: url))
                mainLoadedBase = true
            }
        } else if !cleanTab.isEmpty || !subtab.isEmpty || !chatId.isEmpty || !reportId.isEmpty || !status.isEmpty {
            let navObj: [String: String] = [
                "tab": cleanTab,
                "subtab": subtab,
                "chat_id": chatId,
                "report_id": reportId,
                "status": status,
            ]
            if let jsonData = try? JSONSerialization.data(withJSONObject: navObj),
               let jsonStr = String(data: jsonData, encoding: .utf8) {
                let escapedTab = cleanTab.replacingOccurrences(of: "'", with: "\\'")
                let js = "if (window.__agentFlowNavigate) { window.__agentFlowNavigate(\(jsonStr)); } else if ('\(escapedTab)') { window.location.hash = '#\(escapedTab)'; }"
                mainWebView?.evaluateJavaScript(js, completionHandler: nil)
            }
        }
        NSRunningApplication.current.activate(options: [.activateIgnoringOtherApps])
        NSApp.activate(ignoringOtherApps: true)
        win.makeKeyAndOrderFront(nil)
        win.orderFrontRegardless()
    }

    private func ensureConsentPanel() -> NSPanel {
        if let panel = consentPanel {
            return panel
        }
        let rect = NSRect(x: 0, y: 0, width: 368, height: 210)
        let panel = NSPanel(
            contentRect: rect,
            styleMask: [.titled, .closable, .utilityWindow, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.title = l("AgentFlow · 会话同步确认", "AgentFlow · Session Sync Consent")
        panel.isFloatingPanel = true
        panel.becomesKeyOnlyIfNeeded = true
        panel.level = .statusBar
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.delegate = self

        let config = WKWebViewConfiguration()
        config.userContentController.add(self, name: "agentFlow")
        let webView = WKWebView(frame: rect, configuration: config)
        webView.autoresizingMask = [.width, .height]
        webView.navigationDelegate = self
        webView.uiDelegate = self
        panel.contentView = webView

        consentPanel = panel
        consentWebView = webView
        return panel
    }

    private func positionConsentPanelTopRight(_ panel: NSPanel) {
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) }) ?? NSScreen.main ?? NSScreen.screens.first
        guard let visible = screen?.visibleFrame else { return }
        let frameSize = panel.frameRect(forContentRect: NSRect(x: 0, y: 0, width: 368, height: 210)).size
        let x = visible.maxX - frameSize.width - 14
        let y = visible.maxY - frameSize.height - 12
        panel.setFrame(NSRect(x: x, y: y, width: frameSize.width, height: frameSize.height), display: true)
    }

    private func showConsentPanel(sessionKey: String) {
        activeConsentSessionKey = sessionKey
        let panel = ensureConsentPanel()
        positionConsentPanelTopRight(panel)
        if let url = buildAppURL(view: "consent", sessionKey: sessionKey, cacheBust: true) {
            consentWebView?.load(URLRequest(url: url))
        }
        panel.orderFrontRegardless()
    }

    private func hideConsentPanel() {
        activeConsentSessionKey = ""
        consentPanel?.orderOut(nil)
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "agentFlow",
              let dict = message.body as? [String: Any],
              let action = dict["action"] as? String else {
            return
        }
        switch action {
        case "closeConsent":
            hideConsentPanel()
        case "openMain":
            hideConsentPanel()
            let tab = (dict["tab"] as? String) ?? "overview"
            openMainWindow(tab: tab)
        case "quitApp":
            DispatchQueue.main.async {
                self.quitApp()
            }
        default:
            break
        }
    }

    // MARK: - NSWindowDelegate & WK Delegates

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        sender.orderOut(nil)
        return false
    }

    func webViewDidClose(_ webView: WKWebView) {
        if webView === consentWebView {
            hideConsentPanel()
        } else if webView === mainWebView {
            mainWindow?.orderOut(nil)
        }
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        let openPanel = NSOpenPanel()
        openPanel.canChooseFiles = true
        openPanel.canChooseDirectories = false
        openPanel.allowsMultipleSelection = parameters.allowsMultipleSelection
        if let window = webView.window ?? mainWindow, window.isVisible {
            openPanel.beginSheetModal(for: window) { response in
                completionHandler(response == .OK ? openPanel.urls : nil)
            }
        } else {
            let response = openPanel.runModal()
            completionHandler(response == .OK ? openPanel.urls : nil)
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        if navigationAction.navigationType == .linkActivated,
           let url = navigationAction.request.url,
           let localHost = URL(string: localURL)?.host,
           let targetHost = url.host,
           targetHost != localHost {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    // MARK: - App Lifecycle Actions

    @objc private func quitApp() {
        terminateOwnedBackend()
        NSApp.terminate(nil)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = TrayAppDelegate()
app.delegate = delegate
app.run()
