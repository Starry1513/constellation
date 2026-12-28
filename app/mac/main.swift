// 群星 · Mac 菜单栏 App（对应 Windows 的 app/starry.ps1）
//  - 后台拉起中台（node hub.js），挂了自动重启；退出时一起关掉
//  - 点菜单栏星座图标：在图标下方弹出磨砂透明面板（WKWebView 加载 http://127.0.0.1:8787/?app=1）
//  - 右键：打开面板 / 群星音乐 / 本机终端 / 投屏平板 / 在浏览器里打开 / 重启中台 / 开机自启 / 退出
//  - 和网页共用 data/settings.json（大小、自动收起、置顶）；data/panel.cmd 写 show/hide 可叫出/收起面板
import Cocoa
import CoreBluetooth
import CryptoKit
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
    var stdinPipe: Pipe?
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
        env["STARRY_NATIVE_FG"] = "1"
        env["STARRY_PARENT_PID"] = "\(ProcessInfo.processInfo.processIdentifier)"
        p.environment = env
        let pipe = Pipe()
        p.standardInput = pipe
        if let h = FileHandle(forWritingAtPath: Paths.hubLog) {
            h.seekToEndOfFile()
            p.standardOutput = h
            p.standardError = h
        }
        p.terminationHandler = { [weak self] pr in
            DispatchQueue.main.async {
                guard let self = self, self.proc === pr else { return }
                self.proc = nil
                self.stdinPipe = nil
                logLine("中台退出（code \(pr.terminationStatus)）")
            }
        }
        do { try p.run(); proc = p; stdinPipe = pipe; logLine("中台已启动 pid=\(p.processIdentifier) node=\(node)") }
        catch { logLine("中台启动失败：\(error)") }
    }

    func stop() {
        stdinPipe?.fileHandleForWriting.closeFile()
        stdinPipe = nil
        guard let p = proc else { return }
        proc = nil
        p.terminate()
    }
}

// ---------- 原生前台 App 监听（事件驱动，零 osascript、零子进程） ----------
final class ForegroundWatcher {
    private var timer: Timer?
    private var lastKey = ""
    private var lastSentAt = Date.distantPast

    func start() {
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector: #selector(onAppActivate(_:)),
            name: NSWorkspace.didActivateApplicationNotification, object: nil
        )
        // 低频心跳只刷新当前窗口标题与空闲秒数（纯内存 CoreGraphics 调用，不拉起任何外部进程）
        timer = Timer.scheduledTimer(withTimeInterval: 15.0, repeats: true) { [weak self] _ in
            self?.report(force: true)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { [weak self] in self?.report(force: true) }
    }

    func stop() {
        NSWorkspace.shared.notificationCenter.removeObserver(self)
        timer?.invalidate()
        timer = nil
    }

    @objc private func onAppActivate(_ n: Notification) {
        report(force: false)
    }

    private func frontTitle(for pid: pid_t) -> String {
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return ""
        }
        for w in list {
            guard (w[kCGWindowOwnerPID as String] as? Int32) == pid,
                  (w[kCGWindowLayer as String] as? Int ?? 0) == 0 else { continue }
            if let name = w[kCGWindowName as String] as? String, !name.isEmpty { return name }
        }
        return ""
    }

    func report(force: Bool) {
        guard let app = NSWorkspace.shared.frontmostApplication else { return }
        let name = app.localizedName ?? ""
        let title = frontTitle(for: app.processIdentifier)
        let anyInput = CGEventType(rawValue: ~0)!
        let idle = Int(max(0, CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: anyInput)))
        let key = "\(name)\u{0}\(title)"
        if !force && key == lastKey && Date().timeIntervalSince(lastSentAt) < 5 { return }
        lastKey = key
        lastSentAt = Date()
        let payload: [String: Any] = ["app": name, "t": title, "i": idle]
        guard let u = URL(string: "\(kBase)/api/internal/fg"),
              let body = try? JSONSerialization.data(withJSONObject: payload) else { return }
        var req = URLRequest(url: u)
        req.httpMethod = "POST"
        req.timeoutInterval = 2
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("1", forHTTPHeaderField: "X-Starry")
        req.httpBody = body
        URLSession.shared.dataTask(with: req) { _, _, _ in }.resume()
    }
}

// ---------- BLE 加密 IP 扫描（收安卓广播的 26B 厂商数据：2B 0xFFFF + 8B Nonce + 8B 密文 + 8B HMAC Tag） ----------
final class BleScanner: NSObject, CBCentralManagerDelegate {
    private var central: CBCentralManager?
    private var psk: Data?
    private var stateName = "unknown"
    private var scanning = false
    private var peers: [String: (ip: String, port: Int, tag: String, at: Double)] = [:]
    private var lastReportAt = Date.distantPast

    func start() {
        psk = loadPsk()
        central = CBCentralManager(delegate: self, queue: .main, options: [CBCentralManagerOptionShowPowerAlertKey: false])
    }

    private func loadPsk() -> Data? {
        guard let d = FileManager.default.contents(atPath: Paths.root + "/config.json"),
              let obj = try? JSONSerialization.jsonObject(with: d) as? [String: Any] else { return nil }
        let sl = obj["starlink"] as? [String: Any]
        let bc = obj["beacon"] as? [String: Any]
        let secret = (sl?["bleKey"] as? String) ?? (bc?["secret"] as? String) ?? ""
        guard !secret.isEmpty else { return nil }
        let hash = SHA256.hash(data: Data(("starry-ble:" + secret).utf8))
        return Data(hash)
    }

    func centralManagerDidUpdateState(_ central: CBCentralManager) {
        switch central.state {
        case .poweredOn: stateName = "poweredOn"
        case .poweredOff: stateName = "poweredOff"
        case .unauthorized: stateName = "unauthorized"
        case .unsupported: stateName = "unsupported"
        case .resetting: stateName = "resetting"
        default: stateName = "unknown"
        }
        if central.state == .poweredOn {
            if !scanning {
                scanning = true
                central.scanForPeripherals(withServices: nil, options: [CBCentralManagerScanOptionAllowDuplicatesKey: true])
                logLine("BLE 开始扫描加密 IP 广播")
            }
        } else {
            scanning = false
        }
        report(force: true)
    }

    func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral, advertisementData: [String: Any], rssi RSSI: NSNumber) {
        guard let key = psk,
              let mfg = advertisementData[CBAdvertisementDataManufacturerDataKey] as? Data,
              mfg.count == 26, mfg[0] == 0xFF, mfg[1] == 0xFF else { return }
        let nonce = mfg.subdata(in: 2..<10)
        let cipher = mfg.subdata(in: 10..<18)
        let tag = mfg.subdata(in: 18..<26)
        let mac = HMAC<SHA256>.authenticationCode(for: nonce + cipher, using: SymmetricKey(data: key))
        guard Data(mac.prefix(8)) == tag else { return }
        let ks = Data(SHA256.hash(data: key + nonce).prefix(8))
        var plain = [UInt8](repeating: 0, count: 8)
        for i in 0..<8 { plain[i] = cipher[i] ^ ks[i] }
        let ip = "\(plain[0]).\(plain[1]).\(plain[2]).\(plain[3])"
        let port = (Int(plain[4]) << 8) | Int(plain[5])
        guard port > 0 && plain[0] != 0 && plain[0] != 127 else { return }
        let devTag = String(format: "%02x%02x", plain[6], plain[7])
        let nowMs = Date().timeIntervalSince1970 * 1000
        let prev = peers[devTag]
        let changed = prev == nil || prev!.ip != ip || prev!.port != port
        peers[devTag] = (ip: ip, port: port, tag: devTag, at: nowMs)
        if changed || Date().timeIntervalSince(lastReportAt) > 10 {
            if changed { logLine("BLE 解密到设备 \(devTag): \(ip):\(port)") }
            report(force: changed)
        }
    }

    func report(force: Bool = false) {
        if !force && Date().timeIntervalSince(lastReportAt) < 5 { return }
        lastReportAt = Date()
        let list = peers.values.map { ["ip": $0.ip, "port": $0.port, "tag": $0.tag, "at": $0.at] }
        let payload: [String: Any] = [
            "adapter": "starlink",
            "action": "bleReport",
            "args": ["state": stateName, "scanning": scanning, "peers": list]
        ]
        guard let u = URL(string: "\(kBase)/api/action"),
              let body = try? JSONSerialization.data(withJSONObject: payload) else { return }
        var req = URLRequest(url: u)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("1", forHTTPHeaderField: "X-Starry")
        req.httpBody = body
        URLSession.shared.dataTask(with: req) { _, _, _ in }.resume()
    }
}

// ---------- 面板窗口 ----------
final class Panel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }
}

// MARK: - 安卓灵动岛（Mac 顶栏贴边隐藏胶囊：媒体控制 + 跨端接力 Handoff + 单应用独立窗口）
final class IslandTrackView: NSView {
    var onHover: ((Bool) -> Void)?
    private var area: NSTrackingArea?
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let a = area { removeTrackingArea(a) }
        area = NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self, userInfo: nil)
        addTrackingArea(area!)
    }
    override func mouseEntered(with event: NSEvent) { onHover?(true) }
    override func mouseExited(with event: NSEvent) { onHover?(false) }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

final class IslandPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

class IslandButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

final class IslandChipButton: IslandButton {
    override func hitTest(_ point: NSPoint) -> NSView? {
        return frame.contains(point) ? self : nil
    }
}

final class IslandHUD: NSObject {
    let win: IslandPanel
    let bg = IslandTrackView(frame: .zero)
    let contentBox = NSView(frame: NSRect(x: 0, y: 0, width: 468, height: 88))
    let peekDot = NSView(frame: NSRect(x: 0, y: 0, width: 6, height: 6))
    let peekBar = NSView(frame: NSRect(x: 0, y: 0, width: 48, height: 3))
    let appIconBox = NSView(frame: NSRect(x: 16, y: 50, width: 28, height: 28))
    let titleLabel = NSTextField(labelWithString: "")
    let subLabel = NSTextField(labelWithString: "")
    let playBtn = IslandButton(frame: NSRect(x: 320, y: 49, width: 30, height: 30))
    var mediaBtns: [NSButton] = []
    var cgIconCache: [String: CGImage] = [:]
    var curDevice = ""
    var curPkg = ""
    var curFgPkg = ""
    var lastTitle = ""
    var normalSub = ""
    var feedbackUntil = Date.distantPast
    var enabled = true
    var expanded = false
    var hovering = false
    var collapseTimer: Timer?
    var onControl: ((String, String, String, String) -> Void)?

    private let expW: CGFloat = 468, expH: CGFloat = 88
    private let colW: CGFloat = 128, colH: CGFloat = 11

    private func sfIcon(_ names: [String], size: CGFloat = 12.5, weight: NSFont.Weight = .semibold) -> NSImage? {
        let cfg = NSImage.SymbolConfiguration(pointSize: size, weight: weight)
        for n in names {
            if let img = NSImage(systemSymbolName: n, accessibilityDescription: nil)?.withSymbolConfiguration(cfg) {
                img.isTemplate = true
                return img
            }
        }
        return nil
    }

    private func loadAppCGImage(_ pkg: String) -> CGImage? {
        let key = pkg.isEmpty ? "_starry" : pkg
        if let hit = cgIconCache[key] { return hit }
        let file = pkg.isEmpty
            ? (Paths.root + "/ui/icons/starry_512.png")
            : (Paths.root + "/ui/icons/apps/\(pkg).png")
        if let img = NSImage(contentsOfFile: file),
           let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) {
            cgIconCache[key] = cg
            return cg
        }
        if !pkg.isEmpty { return loadAppCGImage("") }
        return nil
    }

    private func setLayerIcon(_ view: NSView, pkg: String) {
        view.wantsLayer = true
        view.layer?.contents = loadAppCGImage(pkg)
        view.layer?.contentsGravity = .resizeAspectFill
        view.layer?.contentsScale = NSScreen.main?.backingScaleFactor ?? 2.0
    }

    override init() {
        win = IslandPanel(contentRect: NSRect(x: 0, y: 0, width: colW, height: colH),
                          styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        super.init()
        win.becomesKeyOnlyIfNeeded = true
        win.isOpaque = false
        win.backgroundColor = .clear
        win.hasShadow = true
        win.level = .floating
        win.hidesOnDeactivate = false
        win.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]

        bg.frame = NSRect(x: 0, y: 0, width: colW, height: colH)
        bg.autoresizingMask = [.width, .height]
        bg.wantsLayer = true
        bg.layer?.backgroundColor = NSColor(calibratedRed: 0.05, green: 0.06, blue: 0.10, alpha: 0.94).cgColor
        bg.layer?.cornerRadius = 6
        bg.layer?.borderWidth = 1
        bg.layer?.borderColor = NSColor(calibratedWhite: 1.0, alpha: 0.18).cgColor
        bg.layer?.masksToBounds = true
        bg.onHover = { [weak self] inside in self?.handleHover(inside) }
        win.contentView = bg

        // 收起态：贴在顶部边缘的细长小把手（居中对称：左 34 + 点 6 + 距 6 + 条 48 + 右 34 = 128）
        peekDot.wantsLayer = true
        peekDot.layer?.cornerRadius = 3
        peekDot.layer?.backgroundColor = NSColor(calibratedRed: 0.98, green: 0.45, blue: 0.60, alpha: 1.0).cgColor
        peekDot.frame = NSRect(x: 34, y: 2.5, width: 6, height: 6)
        bg.addSubview(peekDot)

        peekBar.wantsLayer = true
        peekBar.layer?.cornerRadius = 1.5
        peekBar.layer?.backgroundColor = NSColor(calibratedWhite: 1.0, alpha: 0.42).cgColor
        peekBar.frame = NSRect(x: 46, y: 4, width: 48, height: 3)
        bg.addSubview(peekBar)

        // 展开态内容（左右严格 16px 对齐，总宽 468，总高 88）
        contentBox.frame = NSRect(x: 0, y: 0, width: expW, height: expH)
        contentBox.isHidden = true
        bg.addSubview(contentBox)

        appIconBox.wantsLayer = true
        appIconBox.layer?.cornerRadius = 7
        appIconBox.layer?.masksToBounds = true
        appIconBox.layer?.borderWidth = 0.6
        appIconBox.layer?.borderColor = NSColor(calibratedWhite: 1.0, alpha: 0.20).cgColor
        setLayerIcon(appIconBox, pkg: "")
        contentBox.addSubview(appIconBox)

        titleLabel.frame = NSRect(x: 52, y: 64, width: 226, height: 17)
        titleLabel.font = .systemFont(ofSize: 12.5, weight: .semibold)
        titleLabel.textColor = .white
        titleLabel.lineBreakMode = .byTruncatingTail
        contentBox.addSubview(titleLabel)

        subLabel.frame = NSRect(x: 52, y: 48, width: 226, height: 14)
        subLabel.font = .systemFont(ofSize: 10.5, weight: .regular)
        subLabel.textColor = NSColor(calibratedWhite: 0.72, alpha: 1.0)
        subLabel.lineBreakMode = .byTruncatingTail
        contentBox.addSubview(subLabel)

        func mkMediaBtn(_ symbols: [String], _ x: CGFloat, _ sel: Selector, _ tip: String) -> NSButton {
            let b = IslandButton(frame: NSRect(x: x, y: 50, width: 28, height: 28))
            b.title = ""
            b.image = sfIcon(symbols, size: 12, weight: .semibold)
            b.imagePosition = .imageOnly
            b.imageScaling = .scaleProportionallyDown
            b.isBordered = false
            b.wantsLayer = true
            b.layer?.cornerRadius = 14
            b.layer?.masksToBounds = true
            b.layer?.backgroundColor = NSColor(calibratedWhite: 1.0, alpha: 0.10).cgColor
            b.contentTintColor = .white
            b.toolTip = tip
            b.target = self
            b.action = sel
            contentBox.addSubview(b)
            return b
        }

        let prevB = mkMediaBtn(["backward.fill"], 286, #selector(onPrev), "上一首 / 上一个")
        playBtn.title = ""
        playBtn.image = sfIcon(["pause.fill"], size: 13, weight: .bold)
        playBtn.imagePosition = .imageOnly
        playBtn.imageScaling = .scaleProportionallyDown
        playBtn.isBordered = false
        playBtn.wantsLayer = true
        playBtn.layer?.cornerRadius = 15
        playBtn.layer?.masksToBounds = true
        playBtn.layer?.backgroundColor = NSColor(calibratedRed: 0.98, green: 0.45, blue: 0.60, alpha: 0.92).cgColor
        playBtn.contentTintColor = .white
        playBtn.toolTip = "播放 / 暂停"
        playBtn.target = self
        playBtn.action = #selector(onPlayPause)
        contentBox.addSubview(playBtn)
        let nextB = mkMediaBtn(["forward.fill"], 356, #selector(onNext), "下一首 / 下一个")
        let volDB = mkMediaBtn(["speaker.wave.1.fill", "speaker.fill"], 390, #selector(onVolDown), "降低手机音量")
        let volUB = mkMediaBtn(["speaker.wave.3.fill", "speaker.wave.2.fill"], 424, #selector(onVolUp), "提高手机音量")
        mediaBtns = [prevB, playBtn, nextB, volDB, volUB]

        let sep = NSView(frame: NSRect(x: 16, y: 43, width: expW - 32, height: 1))
        sep.wantsLayer = true
        sep.layer?.backgroundColor = NSColor(calibratedWhite: 1.0, alpha: 0.10).cgColor
        contentBox.addSubview(sep)

        func mkChip(_ title: String, _ symbols: [String], _ x: CGFloat, _ w: CGFloat, _ bgCol: NSColor, _ sel: Selector, _ tip: String) -> NSButton {
            let b = IslandChipButton(frame: NSRect(x: x, y: 9, width: w, height: 26))
            b.title = ""
            b.isBordered = false
            b.wantsLayer = true
            b.layer?.cornerRadius = 13
            b.layer?.masksToBounds = true
            b.layer?.backgroundColor = bgCol.cgColor
            b.layer?.borderWidth = 0.8
            b.layer?.borderColor = NSColor(calibratedWhite: 1.0, alpha: 0.15).cgColor
            b.toolTip = tip
            b.target = self
            b.action = sel

            // 用独立居中的图标 + 文字排布，彻底避免 NSButtonCell 在无边框模式下图文偏移或裁边
            let iconW: CGFloat = 13
            let lbl = NSTextField(labelWithString: title)
            lbl.font = .systemFont(ofSize: 11, weight: .medium)
            lbl.textColor = .white
            lbl.sizeToFit()
            let gap: CGFloat = 4
            let totalW = iconW + gap + lbl.frame.width
            let startX = round((w - totalW) / 2)

            let iv = NSImageView(frame: NSRect(x: startX, y: round((26 - iconW) / 2), width: iconW, height: iconW))
            iv.image = sfIcon(symbols, size: 11.5, weight: .semibold)
            iv.contentTintColor = .white
            iv.imageScaling = .scaleProportionallyDown
            b.addSubview(iv)

            lbl.frame = NSRect(x: startX + iconW + gap, y: round((26 - lbl.frame.height) / 2), width: ceil(lbl.frame.width), height: ceil(lbl.frame.height))
            b.addSubview(lbl)

            contentBox.addSubview(b)
            return b
        }

        func mkAppBtn(_ pkg: String, _ x: CGFloat, _ sel: Selector, _ tip: String) -> NSButton {
            let b = IslandButton(frame: NSRect(x: x, y: 8, width: 28, height: 28))
            b.title = ""
            b.image = nil
            b.isBordered = false
            b.wantsLayer = true
            b.layer?.cornerRadius = 7
            b.layer?.masksToBounds = true
            b.layer?.borderWidth = 0.7
            b.layer?.borderColor = NSColor(calibratedWhite: 1.0, alpha: 0.22).cgColor
            setLayerIcon(b, pkg: pkg)
            b.toolTip = tip
            b.target = self
            b.action = sel
            contentBox.addSubview(b)
            return b
        }

        _ = mkChip("推手机", ["iphone.and.arrow.forward", "iphone"], 16, 80, NSColor(calibratedRed: 0.39, green: 0.40, blue: 0.95, alpha: 0.36), #selector(onHandoffToPhone), "Handoff：把 Mac 当前浏览器标签页（B站/YouTube 自动带时间戳）推送到手机打开")
        _ = mkChip("接力来", ["laptopcomputer.and.arrow.down", "laptopcomputer"], 102, 80, NSColor(calibratedRed: 0.06, green: 0.72, blue: 0.51, alpha: 0.32), #selector(onHandoffToPc), "Handoff：把手机正在看的 B站/YouTube（带时间戳）、浏览器页面或复制链接接力到 Mac 打开")
        _ = mkChip("单窗", ["macwindow.on.rectangle", "rectangle.on.rectangle"], 188, 68, NSColor(calibratedWhite: 1.0, alpha: 0.13), #selector(onMirrorCurrent), "单应用独立窗口打开手机当前 App（scrcpy --new-display，不占手机屏幕）")
        _ = mkAppBtn("com.tencent.mm", 280, #selector(onMirrorWechat), "独立窗口打开微信（不抢占手机屏幕）")
        _ = mkAppBtn("com.xingin.xhs", 316, #selector(onMirrorXhs), "独立窗口打开小红书（不抢占手机屏幕）")
        _ = mkAppBtn("tv.danmaku.bili", 352, #selector(onMirrorBili), "独立窗口打开哔哩哔哩（不抢占手机屏幕）")
        _ = mkAppBtn("com.ss.android.ugc.aweme", 388, #selector(onMirrorDouyin), "独立窗口打开抖音（不抢占手机屏幕）")
        _ = mkAppBtn("com.zhihu.android", 424, #selector(onMirrorZhihu), "独立窗口打开知乎（不抢占手机屏幕）")
    }

    private func targetFrame(expand: Bool) -> NSRect {
        let sc = NSScreen.main ?? NSScreen.screens.first
        let vf = sc?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let w = expand ? expW : colW
        let h = expand ? expH : colH
        let x = round(vf.midX - w / 2)
        let y = round(vf.maxY - h - (expand ? 6 : 0))
        return NSRect(x: x, y: y, width: w, height: h)
    }

    func setExpanded(_ expand: Bool, animated: Bool = true) {
        expanded = expand
        let f = targetFrame(expand: expand)
        peekDot.isHidden = expand
        peekBar.isHidden = expand
        contentBox.isHidden = !expand
        bg.layer?.cornerRadius = expand ? 22 : 5.5
        if animated {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.18
                ctx.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                win.animator().setFrame(f, display: true)
            }
        } else {
            win.setFrame(f, display: true)
        }
    }

    private func scheduleCollapse(after sec: TimeInterval) {
        collapseTimer?.invalidate()
        collapseTimer = Timer.scheduledTimer(withTimeInterval: sec, repeats: false) { [weak self] _ in
            guard let self = self, !self.hovering else { return }
            self.setExpanded(false, animated: true)
        }
    }

    private func handleHover(_ inside: Bool) {
        hovering = inside
        collapseTimer?.invalidate()
        if inside {
            if !expanded { setExpanded(true, animated: true) }
        } else {
            scheduleCollapse(after: 0.75)
        }
    }

    func showFeedback(_ msg: String, isError: Bool = false) {
        feedbackUntil = Date().addingTimeInterval(2.8)
        subLabel.textColor = isError
            ? NSColor(calibratedRed: 1.0, green: 0.52, blue: 0.52, alpha: 1.0)
            : NSColor(calibratedRed: 0.45, green: 0.94, blue: 0.72, alpha: 1.0)
        subLabel.stringValue = msg
        if !win.isVisible {
            setExpanded(true, animated: false)
            win.orderFrontRegardless()
        } else if !expanded {
            setExpanded(true, animated: true)
        }
        if !hovering { scheduleCollapse(after: 2.6) }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.9) { [weak self] in
            guard let self = self, Date() >= self.feedbackUntil else { return }
            self.subLabel.textColor = NSColor(calibratedWhite: 0.72, alpha: 1.0)
            self.subLabel.stringValue = self.normalSub
        }
    }

    func update(_ snap: [String: Any]?) {
        let active = snap?["active"] as? [String: Any]
        let pdev = snap?["primaryDevice"] as? [String: Any]
        guard enabled, (active != nil || pdev != nil) else {
            collapseTimer?.invalidate()
            lastTitle = ""
            if win.isVisible { win.orderOut(nil) }
            return
        }
        curFgPkg = (pdev?["fgPkg"] as? String) ?? ""
        if let a = active, let title = a["title"] as? String, !title.isEmpty {
            curDevice = a["device"] as? String ?? (pdev?["id"] as? String ?? "")
            curPkg = a["pkg"] as? String ?? curFgPkg
            let app = a["appName"] as? String ?? "媒体"
            let dev = a["deviceName"] as? String ?? curDevice
            let artist = a["artist"] as? String ?? ""
            let pos = a["positionText"] as? String ?? ""
            let playing = (a["playing"] as? Bool) ?? false
            setLayerIcon(appIconBox, pkg: curPkg)
            titleLabel.stringValue = title
            let parts = [app, pos.isEmpty ? nil : pos, artist.isEmpty ? nil : artist, dev].compactMap { $0 }
            normalSub = parts.joined(separator: " · ")
            playBtn.image = sfIcon([playing ? "pause.fill" : "play.fill"], size: 13, weight: .bold)
            for b in mediaBtns { b.alphaValue = 1.0 }
            peekDot.layer?.backgroundColor = playing
                ? NSColor(calibratedRed: 0.98, green: 0.45, blue: 0.60, alpha: 1.0).cgColor
                : NSColor(calibratedWhite: 0.58, alpha: 0.85).cgColor
            let isNewTrack = (title != lastTitle)
            lastTitle = title
            if Date() >= feedbackUntil {
                subLabel.textColor = NSColor(calibratedWhite: 0.72, alpha: 1.0)
                subLabel.stringValue = normalSub
            }
            if !win.isVisible {
                setExpanded(true, animated: false)
                win.orderFrontRegardless()
                if !hovering { scheduleCollapse(after: 2.5) }
            } else if isNewTrack && !hovering {
                setExpanded(true, animated: true)
                scheduleCollapse(after: 2.5)
            }
        } else if let p = pdev {
            curDevice = p["id"] as? String ?? ""
            curPkg = curFgPkg
            let dev = p["name"] as? String ?? curDevice
            let fgName = p["fgAppName"] as? String ?? ""
            setLayerIcon(appIconBox, pkg: curFgPkg)
            titleLabel.stringValue = "\(dev) · 跨端接力"
            normalSub = fgName.isEmpty ? "悬停即可接力网页/视频或单窗投屏" : "当前前台：\(fgName) · 接力 / 单窗就绪"
            playBtn.image = sfIcon(["play.fill"], size: 13, weight: .bold)
            for b in mediaBtns { b.alphaValue = 0.45 }
            peekDot.layer?.backgroundColor = NSColor(calibratedRed: 0.56, green: 0.83, blue: 1.0, alpha: 0.95).cgColor
            if Date() >= feedbackUntil {
                subLabel.textColor = NSColor(calibratedWhite: 0.72, alpha: 1.0)
                subLabel.stringValue = normalSub
            }
            if !win.isVisible {
                setExpanded(false, animated: false)
                win.orderFrontRegardless()
            }
        }
    }

    @objc func onPrev() { onControl?(curDevice, "prev", curPkg, "") }
    @objc func onPlayPause() { onControl?(curDevice, "play_pause", curPkg, "") }
    @objc func onNext() { onControl?(curDevice, "next", curPkg, "") }
    @objc func onVolDown() { onControl?(curDevice, "vol_down", curPkg, "") }
    @objc func onVolUp() { onControl?(curDevice, "vol_up", curPkg, "") }
    @objc func onHandoffToPhone() { onControl?(curDevice, "handoff_to_phone", "", "") }
    @objc func onHandoffToPc() { onControl?(curDevice, "handoff_to_pc", "", "") }
    @objc func onMirrorCurrent() { onControl?(curDevice, "mirror_app", curPkg.isEmpty ? curFgPkg : curPkg, "") }
    @objc func onMirrorWechat() { onControl?(curDevice, "mirror_app", "com.tencent.mm", "微信") }
    @objc func onMirrorXhs() { onControl?(curDevice, "mirror_app", "com.xingin.xhs", "小红书") }
    @objc func onMirrorBili() { onControl?(curDevice, "mirror_app", "tv.danmaku.bili", "B站") }
    @objc func onMirrorDouyin() { onControl?(curDevice, "mirror_app", "com.ss.android.ugc.aweme", "抖音") }
    @objc func onMirrorZhihu() { onControl?(curDevice, "mirror_app", "com.zhihu.android", "知乎") }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate, NSMenuDelegate, UNUserNotificationCenterDelegate {
    let hub = Hub()
    let ble = BleScanner()
    let fgWatcher = ForegroundWatcher()
    let island = IslandHUD()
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
    var islandItem: NSMenuItem!
    var lastKoofrPullAt = Date.distantPast

    func pullKoofrInBackground(_ reason: String) {
        let now = Date()
        if now.timeIntervalSince(lastKoofrPullAt) < 15 { return }
        lastKoofrPullAt = now
        guard let url = URL(string: "\(kBase)/api/koofr/pull"),
              let body = try? JSONSerialization.data(withJSONObject: ["trigger": "mac_bg:\(reason)"]) else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 10
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("1", forHTTPHeaderField: "X-Starry")
        req.httpBody = body
        URLSession.shared.dataTask(with: req) { _, _, _ in }.resume()
    }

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
        island.onControl = { [weak self] dev, cmd, pkg, name in self?.controlIsland(dev, cmd, pkg, name) }
        Hub.alive { ok in if !ok { self.hub.start() } }
        ble.start()
        fgWatcher.start()
        let wsnc = NSWorkspace.shared.notificationCenter
        wsnc.addObserver(forName: NSWorkspace.screensDidSleepNotification, object: nil, queue: .main) { [weak self] _ in
            self?.pullKoofrInBackground("screen_sleep")
        }
        wsnc.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
            self?.pullKoofrInBackground("wake")
        }
        timer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in self?.onTick() }
    }

    func applicationWillTerminate(_ n: Notification) {
        fgWatcher.stop()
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

    // MARK: 原生通知（点通知或点「查看」直接弹出右上角群星面板；配对/接收通知可直接点「接受」「配对」「接收」）
    func setupNotifications() {
        let unc = UNUserNotificationCenter.current()
        unc.delegate = self
        let openAct = UNNotificationAction(identifier: "open", title: "查看", options: [.foreground])
        let openCat = UNNotificationCategory(identifier: "starry.open", actions: [openAct], intentIdentifiers: [], options: [.customDismissAction])
        let acceptAct = UNNotificationAction(identifier: "accept", title: "接受", options: [])
        let rejectAct = UNNotificationAction(identifier: "reject", title: "拒绝", options: [.destructive])
        let pairCat = UNNotificationCategory(identifier: "starry.pair", actions: [acceptAct, rejectAct], intentIdentifiers: [], options: [.customDismissAction])
        let pairBtn = UNNotificationAction(identifier: "pair", title: "配对", options: [])
        let discoverCat = UNNotificationCategory(identifier: "starry.discover", actions: [pairBtn, openAct], intentIdentifiers: [], options: [.customDismissAction])
        let recvAct = UNNotificationAction(identifier: "once", title: "接收", options: [])
        let denyAct = UNNotificationAction(identifier: "no", title: "拒收", options: [.destructive])
        let localCat = UNNotificationCategory(identifier: "starry.localsend", actions: [recvAct, denyAct], intentIdentifiers: [], options: [.customDismissAction])
        unc.setNotificationCategories([openCat, pairCat, discoverCat, localCat])
        unc.requestAuthorization(options: [.alert, .sound]) { granted, err in
            if let err = err { logLine("通知权限请求失败：\(err.localizedDescription)") }
            else { logLine("通知权限：\(granted ? "已允许" : "未允许")") }
        }
    }

    func postNotification(title: String, body: String, url: String, category: String = "starry.open", actions: [String: Any]? = nil) {
        let unc = UNUserNotificationCenter.current()
        let content = UNMutableNotificationContent()
        content.title = title.isEmpty ? "群星" : title
        content.body = body
        content.sound = .default
        content.categoryIdentifier = category.isEmpty ? "starry.open" : category
        var info: [String: Any] = [:]
        if !url.isEmpty { info["url"] = url }
        if let actions = actions, !actions.isEmpty { info["actions"] = actions }
        if !info.isEmpty { content.userInfo = info }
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
        let actId = response.actionIdentifier
        let info = response.notification.request.content.userInfo
        if let actions = info["actions"] as? [String: Any], let spec = actions[actId] as? [String: Any] {
            triggerNotificationAction(spec) { completionHandler() }
            return
        }
        if actId != UNNotificationDismissActionIdentifier {
            let url = info["url"] as? String ?? ""
            DispatchQueue.main.async { self.openFromNotification(url: url) }
        }
        completionHandler()
    }

    func triggerNotificationAction(_ spec: [String: Any], done: @escaping () -> Void) {
        guard let u = URL(string: "\(kBase)/api/action"),
              let body = try? JSONSerialization.data(withJSONObject: spec) else { done(); return }
        var req = URLRequest(url: u)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("1", forHTTPHeaderField: "X-Starry")
        req.httpBody = body
        URLSession.shared.dataTask(with: req) { data, _, err in
            if let err = err {
                logLine("通知动作失败：\(err.localizedDescription)")
                DispatchQueue.main.async { self.postNotification(title: "操作失败", body: err.localizedDescription, url: "") }
            } else if let data = data, let txt = String(data: data, encoding: .utf8) {
                logLine("通知动作：\(txt)")
                if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   (obj["ok"] as? Bool) == false,
                   let msg = obj["error"] as? String {
                    DispatchQueue.main.async { self.postNotification(title: "操作失败", body: msg, url: "") }
                }
            }
            done()
        }.resume()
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
            let category = o["category"] as? String ?? "starry.open"
            let actions = o["actions"] as? [String: Any]
            postNotification(title: title, body: body, url: url, category: category, actions: actions)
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
        islandItem = add("安卓灵动岛", #selector(toggleIsland))
        islandItem.state = island.enabled ? .on : .off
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
    func hidePanel() {
        let wasVisible = panel.isVisible
        hiddenAt = Date()
        panel.orderOut(nil)
        if wasVisible { pullKoofrInBackground("hide_panel") }
    }
    func applicationDidResignActive(_ n: Notification) {
        pullKoofrInBackground("resign_active")
    }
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
        if hubOnline && island.enabled && tick % 6 == 3 { refreshIsland() }
    }

    func refreshIsland() {
        var r = URLRequest(url: URL(string: kBase + "/api/island")!)
        r.setValue("1", forHTTPHeaderField: "X-Starry")
        r.timeoutInterval = 3
        URLSession.shared.dataTask(with: r) { data, _, _ in
            guard let d = data,
                  let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
                  (o["ok"] as? Bool) == true else { return }
            DispatchQueue.main.async { self.island.update(o) }
        }.resume()
    }

    func controlIsland(_ device: String, _ cmd: String, _ pkg: String, _ name: String) {
        logLine("灵动岛指令：\(cmd) dev=\(device) pkg=\(pkg)")
        var r = URLRequest(url: URL(string: kBase + "/api/island/control")!)
        r.httpMethod = "POST"
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.setValue("1", forHTTPHeaderField: "X-Starry")
        var payload: [String: Any] = ["device": device, "cmd": cmd, "pkg": pkg]
        if !name.isEmpty { payload["name"] = name }
        r.httpBody = try? JSONSerialization.data(withJSONObject: payload)
        r.timeoutInterval = 10
        URLSession.shared.dataTask(with: r) { data, _, err in
            if let err = err {
                DispatchQueue.main.async { self.island.showFeedback(err.localizedDescription, isError: true) }
                return
            }
            if let d = data, let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any] {
                if (o["ok"] as? Bool) == true {
                    let msg = o["toast"] as? String ?? ""
                    DispatchQueue.main.async {
                        self.island.update(o)
                        if !msg.isEmpty { self.island.showFeedback(msg, isError: false) }
                    }
                } else if let errMsg = o["error"] as? String {
                    DispatchQueue.main.async { self.island.showFeedback(errMsg, isError: true) }
                }
            }
        }.resume()
    }

    @objc func toggleIsland() {
        island.enabled.toggle()
        if !island.enabled { island.update(nil) } else { refreshIsland() }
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
