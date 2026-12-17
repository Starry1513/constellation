// 群星 · Mac 菜单栏 App（对应 Windows 的 app/starry.ps1）
//  - 后台拉起中台（node hub.js），挂了自动重启；退出时一起关掉
//  - 点菜单栏星座图标：在图标下方弹出磨砂透明面板（WKWebView 加载 http://127.0.0.1:8787/?app=1）
//  - 右键：打开面板 / 群星音乐 / 本机终端 / 投屏平板 / 在浏览器里打开 / 重启中台 / 开机自启 / 退出
//  - 和网页共用 data/settings.json（大小、自动收起、置顶）；data/panel.cmd 写 show/hide 可叫出/收起面板
import Cocoa
import UserNotifications
import WebKit

let kPort = 8787
let kBase = "http://127.0.0.1:\(kPort)"

func logLine(_ s: String) {
    let line = "\(ISO8601DateFormatter().string(from: Date())) [app] \(s)\n"
    let path = Paths.root + "/data/app.log"
    if let h = FileHandle(forWritingAtPath: path) { h.seekToEndOfFile(); h.write(line.data(using: .utf8)!); h.closeFile() }
    else { try? line.write(toFile: path, atomically: true, encoding: .utf8) }
}

enum Paths {
    static let root: String = {
        if let u = Bundle.main.url(forResource: "root", withExtension: "txt"),
           let s = try? String(contentsOf: u, encoding: .utf8) {
            let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
            if !t.isEmpty { return t }
        }
        return NSHomeDirectory() + "/coding/constellation"
    }()
    static var data: String { root + "/data" }
    static var settings: String { data + "/settings.json" }
    static var panelCmd: String { data + "/panel.cmd" }
    static var appCmd: String { data + "/app.cmd" }
    static var appPid: String { data + "/app.pid" }
    static var notifyCmd: String { data + "/notify.jsonl" }
    static var hubLog: String { root + "/hub.log" }
}

struct Settings {
    var size = "normal"
    var autoHide = true
    var topmost = true
    static func load() -> Settings {
        var s = Settings()
        guard let d = FileManager.default.contents(atPath: Paths.settings),
              let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any] else { return s }
        if let v = o["size"] as? String { s.size = v }
        if let v = o["autoHide"] as? Bool { s.autoHide = v }
        if let v = o["topmost"] as? Bool { s.topmost = v }
        return s
    }
}

// ---------- 中台（node hub.js）托管 ----------
final class Hub {
    var proc: Process?
    var starts: [Date] = []
    var quitting = false
    lazy var node: String? = Hub.findNode()

    static func findNode() -> String? {
        let fm = FileManager.default
        var cands: [String] = []
        let nvm = NSHomeDirectory() + "/.nvm/versions/node"
        if let vs = try? fm.contentsOfDirectory(atPath: nvm) {
            let sorted = vs.sorted { $0.compare($1, options: .numeric) == .orderedDescending }
            cands += sorted.map { nvm + "/" + $0 + "/bin/node" }
        }
        cands += ["/opt/homebrew/bin/node", "/usr/local/bin/node"]
        for c in cands where fm.isExecutableFile(atPath: c) { return c }
        // 最后问一下登录 shell（fnm / volta / asdf 之类）
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/zsh")
        p.arguments = ["-lc", "command -v node"]
        let pipe = Pipe()
        p.standardOutput = pipe
        p.standardError = FileHandle.nullDevice
        do { try p.run() } catch { return nil }
        let out = pipe.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        let s = String(data: out, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return s.isEmpty ? nil : s
    }

    static func alive(_ done: @escaping (Bool) -> Void) {
        var r = URLRequest(url: URL(string: kBase + "/api/settings")!)
        r.timeoutInterval = 1.5
        URLSession.shared.dataTask(with: r) { _, resp, _ in
            let ok = (resp as? HTTPURLResponse)?.statusCode == 200
            DispatchQueue.main.async { done(ok) }
        }.resume()
    }

    func start() {
        guard proc == nil, !quitting else { return }
        guard let node = node else { logLine("找不到 node（装一下 Node.js：brew install node）"); return }
        starts = starts.filter { $0.timeIntervalSinceNow > -60 }
        if starts.count >= 5 { logLine("中台 1 分钟内崩了 5 次，先不拉了，看 hub.log"); return }
        starts.append(Date())
        try? FileManager.default.createDirectory(atPath: Paths.data, withIntermediateDirectories: true)
        // 日志太大就清掉重来
        if let a = try? FileManager.default.attributesOfItem(atPath: Paths.hubLog), let n = a[.size] as? Int, n > 5_000_000 {
            try? FileManager.default.removeItem(atPath: Paths.hubLog)
        }
        if !FileManager.default.fileExists(atPath: Paths.hubLog) { FileManager.default.createFile(atPath: Paths.hubLog, contents: nil) }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: node)
        p.arguments = ["hub.js"]
        p.currentDirectoryURL = URL(fileURLWithPath: Paths.root)
        var env = ProcessInfo.processInfo.environment
        let extra = [(node as NSString).deletingLastPathComponent, "/opt/homebrew/bin", "/usr/local/bin",
                     NSHomeDirectory() + "/Library/Android/sdk/platform-tools", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
        env["PATH"] = (extra + [env["PATH"] ?? ""]).joined(separator: ":")
        env["LANG"] = "en_US.UTF-8"
        p.environment = env
        if let h = FileHandle(forWritingAtPath: Paths.hubLog) {
            h.seekToEndOfFile()
            p.standardOutput = h
            p.standardError = h
        }
        p.terminationHandler = { [weak self] pr in
            DispatchQueue.main.async {
                guard let self = self, self.proc === pr else { return }
                self.proc = nil
                logLine("中台退出（code \(pr.terminationStatus)）")
            }
        }
        do { try p.run(); proc = p; logLine("中台已启动 pid=\(p.processIdentifier) node=\(node)") }
        catch { logLine("中台启动失败：\(error)") }
    }

    func stop() {
        guard let p = proc else { return }
        proc = nil
        p.terminate()
    }
}

// ---------- 面板窗口 ----------
final class Panel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate, NSMenuDelegate, UNUserNotificationCenterDelegate {
    let hub = Hub()
    var statusItem: NSStatusItem!
    var panel: Panel!
    var webView: WKWebView!
    var timer: Timer?
    var tick = 0
    var loaded = false
    var hiddenAt = Date.distantPast
    var suppressAutoHideUntil = Date.distantPast
    var pendingNotifyUrl: String?
    var settingsStamp: Date?
    var firstShow = true
    var hubOnline = false
    var autostartItem: NSMenuItem!

    // MARK: 启动
    func applicationDidFinishLaunching(_ n: Notification) {
        // 单实例：已经在跑就只叫出面板
        let mine = NSRunningApplication.runningApplications(withBundleIdentifier: Bundle.main.bundleIdentifier ?? "com.starry.constellation")
        if mine.count > 1 {
            try? FileManager.default.createDirectory(atPath: Paths.data, withIntermediateDirectories: true)
            try? "show".write(toFile: Paths.panelCmd, atomically: true, encoding: .utf8)
            NSApp.terminate(nil)
            return
        }
        try? FileManager.default.createDirectory(atPath: Paths.data, withIntermediateDirectories: true)
        writePid()
        logLine("群星启动，目录 \(Paths.root)")
        setupNotifications()
        buildMainMenu()
        buildStatusItem()
        buildPanel()
        Hub.alive { ok in if !ok { self.hub.start() } }
        timer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in self?.onTick() }
    }

    func applicationWillTerminate(_ n: Notification) {
        clearPid()
        hub.quitting = true
        hub.stop()
    }

    func writePid() {
        try? "\(ProcessInfo.processInfo.processIdentifier)".write(toFile: Paths.appPid, atomically: true, encoding: .utf8)
    }

    func clearPid() {
        let me = "\(ProcessInfo.processInfo.processIdentifier)"
        if let cur = try? String(contentsOfFile: Paths.appPid, encoding: .utf8),
           cur.trimmingCharacters(in: .whitespacesAndNewlines) == me {
            try? FileManager.default.removeItem(atPath: Paths.appPid)
        }
    }

    // MARK: 原生通知（点通知或点「查看」直接弹出右上角群星面板）
    func setupNotifications() {
        let unc = UNUserNotificationCenter.current()
        unc.delegate = self
        let openAct = UNNotificationAction(identifier: "open", title: "查看", options: [.foreground])
        let cat = UNNotificationCategory(identifier: "starry.open", actions: [openAct], intentIdentifiers: [], options: [.customDismissAction])
        unc.setNotificationCategories([cat])
        unc.requestAuthorization(options: [.alert, .sound]) { granted, err in
            if let err = err { logLine("通知权限请求失败：\(err.localizedDescription)") }
            else { logLine("通知权限：\(granted ? "已允许" : "未允许")") }
        }
    }

    func postNotification(title: String, body: String, url: String) {
        let unc = UNUserNotificationCenter.current()
        let content = UNMutableNotificationContent()
        content.title = title.isEmpty ? "群星" : title
        content.body = body
        content.sound = .default
        content.categoryIdentifier = "starry.open"
        if !url.isEmpty { content.userInfo = ["url": url] }
        let req = UNNotificationRequest(identifier: "starry-\(UUID().uuidString)", content: content, trigger: nil)
        unc.getNotificationSettings { settings in
            switch settings.authorizationStatus {
            case .denied:
                logLine("通知未发送：系统未开启「群星」通知权限（系统设置 → 通知 → 群星）")
            case .notDetermined:
                unc.requestAuthorization(options: [.alert, .sound]) { granted, _ in
                    if granted { unc.add(req) { if let e = $0 { logLine("发通知失败：\(e.localizedDescription)") } } }
                }
            default:
                unc.add(req) { if let e = $0 { logLine("发通知失败：\(e.localizedDescription)") } }
            }
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .list, .sound])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        if response.actionIdentifier != UNNotificationDismissActionIdentifier {
            let url = response.notification.request.content.userInfo["url"] as? String ?? ""
            DispatchQueue.main.async { self.openFromNotification(url: url) }
        }
        completionHandler()
    }

    func openFromNotification(url: String) {
        if let u = URL(string: url), let host = u.host, host != "127.0.0.1" && host != "localhost" {
            NSWorkspace.shared.open(u)
            return
        }
        suppressAutoHideUntil = Date().addingTimeInterval(0.6)
        showPanel()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) {
            NSApp.activate(ignoringOtherApps: true)
            self.panel.makeKeyAndOrderFront(nil)
        }
        if !url.isEmpty {
            if loaded { dispatchNotifyUrl(url) }
            else { pendingNotifyUrl = url }
        }
    }

    func dispatchNotifyUrl(_ url: String) {
        guard let data = try? JSONSerialization.data(withJSONObject: ["type": "notify", "url": url]),
              let json = String(data: data, encoding: .utf8) else { return }
        webView.evaluateJavaScript("window.__starryEmit&&window.__starryEmit(\(json))", completionHandler: nil)
    }

    func drainNotifications() {
        let fm = FileManager.default
        guard fm.fileExists(atPath: Paths.notifyCmd) else { return }
        let tmp = Paths.notifyCmd + ".tmp"
        try? fm.removeItem(atPath: tmp)
        do { try fm.moveItem(atPath: Paths.notifyCmd, toPath: tmp) } catch { return }
        let raw = (try? String(contentsOfFile: tmp, encoding: .utf8)) ?? ""
        try? fm.removeItem(atPath: tmp)
        let nowMs = Date().timeIntervalSince1970 * 1000
        for line in raw.split(separator: "\n") {
            guard let d = String(line).data(using: .utf8),
                  let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any] else { continue }
            if let at = o["at"] as? Double, nowMs - at > 300_000 { continue }
            let title = o["title"] as? String ?? "群星"
            let body = o["body"] as? String ?? ""
            let url = o["url"] as? String ?? ""
            postNotification(title: title, body: body, url: url)
        }
    }

    // 没有可见主菜单也要有「编辑」菜单，网页里的 ⌘C / ⌘V / ⌘A 才能用
    func buildMainMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "退出群星", action: #selector(quit), keyEquivalent: "q")
        appItem.submenu = appMenu
        main.addItem(appItem)
        let editItem = NSMenuItem()
        let edit = NSMenu(title: "编辑")
        edit.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = edit.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        edit.addItem(.separator())
        edit.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit
        main.addItem(editItem)
        let winItem = NSMenuItem()
        let win = NSMenu(title: "窗口")
        win.addItem(withTitle: "收起面板", action: #selector(hidePanelAction), keyEquivalent: "w")
        win.addItem(withTitle: "刷新", action: #selector(reloadPage), keyEquivalent: "r")
        winItem.submenu = win
        main.addItem(winItem)
        NSApp.mainMenu = main
    }

    // MARK: 菜单栏图标
    func buildStatusItem() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let b = statusItem.button {
            if let img = NSImage(named: "menubar") {
                img.isTemplate = true
                img.size = NSSize(width: 18, height: 18)
                b.image = img
            } else {
                b.title = "✦"
            }
            b.toolTip = "群星"
            b.target = self
            b.action = #selector(statusClicked(_:))
            b.sendAction(on: [.leftMouseUp, .rightMouseUp])
            b.appearsDisabled = true
        }
    }

    func buildMenu() -> NSMenu {
        let m = NSMenu()
        m.delegate = self
        func add(_ t: String, _ s: Selector) -> NSMenuItem { let i = m.addItem(withTitle: t, action: s, keyEquivalent: ""); i.target = self; return i }
        _ = add("打开面板", #selector(showPanelAction))
        _ = add("群星音乐", #selector(openMusic))
        m.addItem(.separator())
        _ = add("本机终端", #selector(openTerminal))
        _ = add("投屏平板", #selector(mirrorPad))
        _ = add("在浏览器里打开", #selector(openBrowser))
        _ = add("打开项目文件夹", #selector(openFolder))
        m.addItem(.separator())
        _ = add("重启中台", #selector(restartHub))
        autostartItem = add("开机自动启动", #selector(toggleAutostart))
        autostartItem.state = FileManager.default.fileExists(atPath: NSHomeDirectory() + "/Library/LaunchAgents/com.starry.constellation.login.plist") ? .on : .off
        m.addItem(.separator())
        _ = add("退出群星", #selector(quit))
        return m
    }

    @objc func statusClicked(_ sender: Any?) {
        let e = NSApp.currentEvent
        if e?.type == .rightMouseUp || (e?.modifierFlags.contains(.control) ?? false) {
            statusItem.menu = buildMenu()
            statusItem.button?.performClick(nil)
            return
        }
        togglePanel()
    }

    func menuDidClose(_ menu: NSMenu) { statusItem.menu = nil }

    // MARK: 面板
    func buildPanel() {
        panel = Panel(contentRect: NSRect(x: 0, y: 0, width: 430, height: 760),
                      styleMask: [.borderless, .resizable], backing: .buffered, defer: false)
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
        panel.delegate = self
        panel.minSize = NSSize(width: 360, height: 480)

        let blur = NSVisualEffectView(frame: panel.contentView!.bounds)
        blur.autoresizingMask = [.width, .height]
        blur.material = .hudWindow
        blur.blendingMode = .behindWindow
        blur.state = .active
        blur.wantsLayer = true
        blur.layer?.cornerRadius = 14
        blur.layer?.masksToBounds = true
        panel.contentView = blur

        let uc = WKUserContentController()
        // 网页里用的是 WebView2 的 window.chrome.webview；在这里补一个同样的接口
        let shim = """
        (function(){var ls=[];window.chrome=window.chrome||{};
        window.chrome.webview={postMessage:function(m){try{window.webkit.messageHandlers.starry.postMessage(String(m))}catch(e){}},
        addEventListener:function(t,f){if(t==='message')ls.push(f)},removeEventListener:function(t,f){ls=ls.filter(function(x){return x!==f})}};
        window.__starryEmit=function(d){ls.forEach(function(f){try{f({data:d})}catch(e){}})};
        document.documentElement&&document.documentElement.classList.add('is-mac');})();
        """
        uc.addUserScript(WKUserScript(source: shim, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        uc.add(self, name: "starry")
        let cfg = WKWebViewConfiguration()
        cfg.userContentController = uc
        cfg.preferences.setValue(true, forKey: "developerExtrasEnabled")
        webView = WKWebView(frame: blur.bounds, configuration: cfg)
        webView.autoresizingMask = [.width, .height]
        webView.setValue(false, forKey: "drawsBackground")
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.wantsLayer = true
        webView.layer?.cornerRadius = 14
        webView.layer?.masksToBounds = true
        blur.addSubview(webView)
    }

    func placePanel() {
        let s = Settings.load()
        var w: CGFloat = 430, h: CGFloat = 760
        if s.size == "large" { w = 560; h = 880 }
        let screen = statusItem.button?.window?.screen ?? NSScreen.main ?? NSScreen.screens[0]
        let vf = screen.visibleFrame
        h = min(h, vf.height - 16)
        var x = vf.maxX - w - 10
        if let bw = statusItem.button?.window { x = min(max(bw.frame.midX - w / 2, vf.minX + 8), vf.maxX - w - 8) }
        let y = vf.maxY - h - 6
        panel.setFrame(NSRect(x: x, y: y, width: w, height: h), display: true)
        panel.level = s.topmost ? .floating : .normal
    }

    func showPanel() {
        placePanel()
        NSApp.activate(ignoringOtherApps: true)
        panel.makeKeyAndOrderFront(nil)
        webView.evaluateJavaScript("window.__starryEmit&&window.__starryEmit('shown')", completionHandler: nil)
    }
    func hidePanel() { hiddenAt = Date(); panel.orderOut(nil) }
    func togglePanel() {
        if panel.isVisible { hidePanel() }
        else if Date().timeIntervalSince(hiddenAt) > 0.35 { showPanel() }   // 刚因为点图标失焦收起的，这次不再弹
    }
    func windowDidResignKey(_ n: Notification) {
        if Date() < suppressAutoHideUntil { return }
        if panel.isVisible && Settings.load().autoHide { hidePanel() }
    }

    func loadPage() {
        let u = URL(string: "\(kBase)/?app=1&t=\(Int(Date().timeIntervalSince1970 * 1000))")!
        webView.load(URLRequest(url: u))
        loaded = true
    }

    // 网页 → App：hide / settings / browser
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
        switch m.body as? String ?? "" {
        case "hide": hidePanel()
        case "settings": settingsStamp = nil
        case "browser": openBrowser()
        default: break
        }
    }

    // 外部链接用系统浏览器开；面板自己的页面留在面板里
    func webView(_ w: WKWebView, decidePolicyFor a: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if let u = a.request.url, a.navigationType == .linkActivated, !(u.host == "127.0.0.1" || u.host == "localhost") || a.modifierFlags.contains(.command) {
            NSWorkspace.shared.open(u)
            decisionHandler(.cancel)
            return
        }
        if let u = a.request.url, let sch = u.scheme, !["http", "https", "about", "data", "blob"].contains(sch) {
            NSWorkspace.shared.open(u)   // file:// bilibili:// 之类交给系统
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }
    func webView(_ w: WKWebView, createWebViewWith c: WKWebViewConfiguration, for a: WKNavigationAction, windowFeatures f: WKWindowFeatures) -> WKWebView? {
        if let u = a.request.url { NSWorkspace.shared.open(u) }   // target=_blank / window.open
        return nil
    }
    func webView(_ w: WKWebView, didFailProvisionalNavigation n: WKNavigation!, withError e: Error) { loaded = false }
    func webView(_ w: WKWebView, didFinish n: WKNavigation!) {
        if firstShow { firstShow = false; showPanel() }   // 第一次启动直接把面板弹出来
        if let u = pendingNotifyUrl {
            pendingNotifyUrl = nil
            dispatchNotifyUrl(u)
        }
    }
    func webView(_ w: WKWebView, runJavaScriptAlertPanelWithMessage msg: String, initiatedByFrame f: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let a = NSAlert(); a.messageText = "群星"; a.informativeText = msg; a.runModal(); completionHandler()
    }
    func webView(_ w: WKWebView, runJavaScriptConfirmPanelWithMessage msg: String, initiatedByFrame f: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let a = NSAlert(); a.messageText = "群星"; a.informativeText = msg
        a.addButton(withTitle: "确定"); a.addButton(withTitle: "取消")
        completionHandler(a.runModal() == .alertFirstButtonReturn)
    }
    func webView(_ w: WKWebView, runJavaScriptTextInputPanelWithPrompt p: String, defaultText d: String?, initiatedByFrame f: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        let a = NSAlert(); a.messageText = "群星"; a.informativeText = p
        let tf = NSTextField(frame: NSRect(x: 0, y: 0, width: 280, height: 24)); tf.stringValue = d ?? ""
        a.accessoryView = tf; a.addButton(withTitle: "确定"); a.addButton(withTitle: "取消")
        completionHandler(a.runModal() == .alertFirstButtonReturn ? tf.stringValue : nil)
    }
    // <input type=file>（上传自定义壁纸、发文件）
    func webView(_ w: WKWebView, runOpenPanelWith p: WKOpenPanelParameters, initiatedByFrame f: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let op = NSOpenPanel()
        op.allowsMultipleSelection = p.allowsMultipleSelection
        op.canChooseDirectories = p.allowsDirectories
        op.begin { r in completionHandler(r == .OK ? op.urls : nil) }
    }

    // MARK: 定时：中台守护、设置变化、菜单栏提示、外部「叫出面板」
    func onTick() {
        tick += 1
        let fm = FileManager.default
        if let c = try? String(contentsOfFile: Paths.panelCmd, encoding: .utf8) {
            try? fm.removeItem(atPath: Paths.panelCmd)
            let v = c.trimmingCharacters(in: .whitespacesAndNewlines)
            if v == "show" { showPanel() } else if v == "hide" { hidePanel() }
        }
        if let c = try? String(contentsOfFile: Paths.appCmd, encoding: .utf8) {
            try? fm.removeItem(atPath: Paths.appCmd)
            if c.trimmingCharacters(in: .whitespacesAndNewlines) == "restart" { relaunch() }
        }
        drainNotifications()
        if tick % 20 == 1 && !fm.fileExists(atPath: Paths.appPid) { writePid() }
        let st = (try? fm.attributesOfItem(atPath: Paths.settings))?[.modificationDate] as? Date
        if st != settingsStamp { settingsStamp = st; if panel.isVisible { placePanel() } }
        // 中台守护：每 5 秒
        if tick % 10 == 1 && hub.proc == nil && !hub.quitting {
            Hub.alive { ok in
                self.setOnline(ok)
                if !ok { self.hub.start(); self.loaded = false }
            }
        }
        if !loaded && tick % 4 == 0 { Hub.alive { ok in if ok && !self.loaded { self.loadPage() } } }
        if tick % 20 == 2 { refreshTip() }
    }

    func setOnline(_ ok: Bool) {
        hubOnline = ok
        statusItem.button?.appearsDisabled = !ok
    }

    // 菜单栏提示：每台设备在不在线
    func refreshTip() {
        var r = URLRequest(url: URL(string: kBase + "/api/state")!)
        r.timeoutInterval = 3
        URLSession.shared.dataTask(with: r) { data, _, _ in
            var tip = "群星 · 中台未连接"
            var ok = false
            if let d = data, let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
               let devs = o["devices"] as? [String: Any] {
                ok = true
                var parts: [String] = []
                for (_, v) in devs {
                    guard let dv = v as? [String: Any] else { continue }
                    if (dv["self"] as? Bool) == true || (dv["discovered"] as? Bool) == true { continue }
                    let name = dv["name"] as? String ?? "?"
                    var txt = "离线"
                    if let t = dv["tailscale"] as? [String: Any], (t["online"] as? Bool) == true {
                        txt = (t["path"] as? String) == "relay" ? "中继" : "直连"
                        if let ms = t["latencyMs"] as? Int { txt += " \(ms)ms" }
                    }
                    parts.append("\(name) \(txt)")
                }
                tip = parts.isEmpty ? "群星" : "群星 · " + parts.sorted().joined(separator: " · ")
            }
            DispatchQueue.main.async { self.statusItem.button?.toolTip = tip; self.setOnline(ok) }
        }.resume()
    }

    // MARK: 动作
    func act(_ adapter: String, _ action: String, _ args: [String: Any] = [:]) {
        var r = URLRequest(url: URL(string: kBase + "/api/action")!)
        r.httpMethod = "POST"
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = try? JSONSerialization.data(withJSONObject: ["adapter": adapter, "action": action, "args": args])
        r.timeoutInterval = 30
        URLSession.shared.dataTask(with: r) { data, resp, _ in
            if let code = (resp as? HTTPURLResponse)?.statusCode, code >= 400 {
                let msg = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                logLine("\(adapter).\(action) 失败：\(msg)")
                DispatchQueue.main.async {
                    let a = NSAlert(); a.messageText = "群星"; a.informativeText = String(msg.prefix(300)); a.runModal()
                }
            }
        }.resume()
    }

    @objc func showPanelAction() { showPanel() }
    @objc func hidePanelAction() { hidePanel() }
    @objc func reloadPage() { loadPage() }
    @objc func openMusic() { NSWorkspace.shared.open(URL(string: kBase + "/music")!) }
    @objc func openBrowser() { NSWorkspace.shared.open(URL(string: kBase + "/")!) }
    @objc func openFolder() { NSWorkspace.shared.open(URL(fileURLWithPath: Paths.root)) }
    @objc func openTerminal() { act("system", "terminal", ["kind": "pc"]) }
    @objc func mirrorPad() { act("adb", "mirror", ["device": "pad"]) }
    @objc func toggleAutostart() { act("system", "autostart", ["on": autostartItem.state != .on]) }
    @objc func restartHub() {
        hub.stop()
        hub.starts = []
        loaded = false
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { self.hub.start() }
    }
    func relaunch() {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/sh")
        p.arguments = ["-c", "sleep 1.5; /usr/bin/open -n \"$0\"", Bundle.main.bundlePath]
        try? p.run()
        quit()
    }
    @objc func quit() {
        timer?.invalidate()
        hub.quitting = true
        hub.stop()
        NSApp.terminate(nil)
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
