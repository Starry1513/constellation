"""
群星闪耀 · 电脑端（Windows 主要；Mac / Linux 只扫描不广播）

- 广播：用 Windows 自带的 BLE 广播（WinRT BluetoothLEAdvertisementPublisher），让手机 / 平板发现电脑
- 扫描：用 bleak，发现别的群星设备就弹 Windows 通知「群星闪耀 ✨」
- 发现记录追加到 shine_events.jsonl（以后群星 hub 可以直接读）

依赖：
    pip install bleak winotify
（bleak 在 Windows 上会顺带装好 winrt-* 包；广播要用的两个包如果缺：
    pip install winrt-Windows.Devices.Bluetooth.Advertisement winrt-Windows.Storage.Streams）

运行：
    python starry_shine.py                # 默认名字 = 电脑名
    python starry_shine.py --name 书房电脑 --rssi -85
    pythonw starry_shine.py               # 后台无窗口
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import hmac
import json
import os
import platform
import secrets
import socket
import struct
import subprocess
import sys
import time
import uuid
from pathlib import Path

COMPANY_ID = 0xFFFF
MAGIC = b"STAR"
MAGIC_V2 = b"S2"
VERSION = 1
PACKET_V2_LEN = 24
ROTATE_SEC = 60
MAX_NAME_BYTES = 12
GONE_SEC = 15 * 60
TYPE_LABEL = {0: "设备", 1: "手机", 2: "平板", 3: "电脑", 4: "Mac", 5: "手表", 6: "车机"}

HERE = Path(__file__).resolve().parent
EVENTS = HERE / "shine_events.jsonl"


# ---------- 协议（和安卓 ShineProtocol.java 一致） ----------

def truncate_utf8(s: str, limit: int) -> bytes:
    b = s.encode("utf-8")
    if len(b) <= limit:
        return b
    end = limit
    while end > 0 and (b[end] & 0xC0) == 0x80:
        end -= 1
    return b[:end]


def make_id(seed: str) -> bytes:
    return hashlib.sha256(("starry:" + seed).encode("utf-8")).digest()[:4]


def encode(dev_type: int, id4: bytes, name: str) -> bytes:
    return MAGIC + bytes([VERSION, dev_type]) + id4 + truncate_utf8(name, MAX_NAME_BYTES)


def decode(data: bytes):
    if not data or len(data) < 10 or data[:4] != MAGIC or data[4] < 1:
        return None
    pid = data[6:10].hex()
    name = data[10:].decode("utf-8", "replace").strip() or f"星 {pid[:4]}"
    return {"type": data[5], "id": pid, "name": name}


# ---------- v2 加密协议（与 lib/ble-crypto.js / Shine.java / main.swift 字节级一致） ----------

def derive_keys_v2(secret: str):
    if not secret:
        return None
    psk = hashlib.sha256(("starry-ble-v2:" + secret).encode("utf-8")).digest()
    enc_key = hmac.new(psk, b"enc", hashlib.sha256).digest()
    mac_key = hmac.new(psk, b"mac", hashlib.sha256).digest()
    return enc_key, mac_key


def encode_v2(secret: str, ip: str, port: int, id2: bytes, nonce: bytes | None = None) -> bytes:
    keys = derive_keys_v2(secret)
    if not keys:
        raise ValueError("missing secret")
    enc_key, mac_key = keys
    ip_bytes = socket.inet_aton(ip)
    if ip_bytes == b"\x00\x00\x00\x00":
        raise ValueError("invalid ip")
    if port <= 0 or port > 65535:
        raise ValueError("invalid port")
    if len(id2) < 2:
        raise ValueError("id2 must be >= 2 bytes")
    n = nonce if nonce is not None else secrets.token_bytes(8)
    if len(n) != 8:
        raise ValueError("nonce must be 8 bytes")
    plain = ip_bytes + struct.pack("!H", port) + id2[:2]
    ks = hmac.new(enc_key, n, hashlib.sha256).digest()[:8]
    ct = bytes(a ^ b for a, b in zip(plain, ks))
    body = MAGIC_V2 + n + ct
    tag = hmac.new(mac_key, body, hashlib.sha256).digest()[:6]
    return body + tag


def decode_v2(secret: str, data: bytes):
    keys = derive_keys_v2(secret)
    if not keys or not data or len(data) != PACKET_V2_LEN or data[:2] != MAGIC_V2:
        return None
    enc_key, mac_key = keys
    body = data[:18]
    tag = data[18:24]
    expected = hmac.new(mac_key, body, hashlib.sha256).digest()[:6]
    if not hmac.compare_digest(tag, expected):
        return None
    nonce = data[2:10]
    ct = data[10:18]
    ks = hmac.new(enc_key, nonce, hashlib.sha256).digest()[:8]
    plain = bytes(a ^ b for a, b in zip(ct, ks))
    ip = socket.inet_ntoa(plain[:4])
    port = struct.unpack("!H", plain[4:6])[0]
    sid = plain[6:8].hex()
    if port == 0 or ip == "0.0.0.0":
        return None
    return {"version": 2, "ip": ip, "port": port, "id": sid}


def pick_lan_ip() -> str | None:
    """获取本机优先用于局域网直连的 IPv4（跳过回环、169.254 与 Tailscale 100.64-127）"""
    cands: list[str] = []
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.connect(("8.8.8.8", 80))
            cands.append(s.getsockname()[0])
        finally:
            s.close()
    except Exception:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if ip not in cands:
                cands.append(ip)
    except Exception:
        pass

    def is_private(ip: str) -> bool:
        p = [int(x) for x in ip.split(".")]
        return p[0] == 10 or (p[0] == 192 and p[1] == 168) or (p[0] == 172 and 16 <= p[1] <= 31)

    def is_skip(ip: str) -> bool:
        p = [int(x) for x in ip.split(".")]
        return p[0] == 127 or (p[0] == 169 and p[1] == 254) or (p[0] == 100 and 64 <= p[1] <= 127)

    for ip in cands:
        if is_private(ip):
            return ip
    for ip in cands:
        if not is_skip(ip):
            return ip
    return cands[0] if cands else None


# ---------- 通知 ----------

def notify(title: str, body: str) -> None:
    system = platform.system()
    try:
        if system == "Windows":
            try:
                from winotify import Notification  # type: ignore
                Notification(app_id="群星", title=title, msg=body).show()
                return
            except ImportError:
                pass
            ps = (
                "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null;"
                "$t=[Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02);"
                f"$x=$t.GetElementsByTagName('text');$x.Item(0).AppendChild($t.CreateTextNode('{title}'))|Out-Null;"
                f"$x.Item(1).AppendChild($t.CreateTextNode('{body}'))|Out-Null;"
                "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('群星').Show([Windows.UI.Notifications.ToastNotification]::new($t))"
            )
            subprocess.Popen(["powershell", "-NoProfile", "-Command", ps],
                             creationflags=0x08000000)  # 不弹黑框
        elif system == "Darwin":
            subprocess.Popen(["osascript", "-e", f'display notification "{body}" with title "{title}"'])
        else:
            subprocess.Popen(["notify-send", title, body])
    except Exception as e:  # 通知失败不影响扫描
        print("通知失败:", e)


# ---------- 广播（只有 Windows） ----------

class WinAdvertiser:
    def __init__(self, payload: bytes):
        self.payload = payload
        self.publisher = None

    def start(self) -> str:
        try:
            from winrt.windows.devices.bluetooth.advertisement import (  # type: ignore
                BluetoothLEAdvertisementPublisher, BluetoothLEManufacturerData)
            from winrt.windows.storage.streams import DataWriter  # type: ignore
        except ImportError as e:
            return f"缺 winrt 包，只扫描不广播（{e}）"
        w = DataWriter()
        w.write_bytes(bytes(self.payload))  # pywinrt 只收 bytes / Array，不收 list
        md = BluetoothLEManufacturerData()
        md.company_id = COMPANY_ID
        md.data = w.detach_buffer()
        try:
            pub = BluetoothLEAdvertisementPublisher()
            pub.advertisement.manufacturer_data.append(md)
            pub.start()
        except Exception as e:
            return f"广播失败，只扫描（{e}）"
        self.publisher = pub
        return "广播中"

    def status(self) -> str:
        if not self.publisher:
            return "未广播"
        # 0 Created 1 Waiting 2 Started 3 Stopping 4 Stopped 5 Aborted
        return {0: "准备", 1: "等待蓝牙", 2: "广播中", 3: "停止中", 4: "已停止", 5: "被系统中止"}.get(
            int(self.publisher.status), str(self.publisher.status))

    def update(self, payload: bytes) -> str:
        self.stop()
        self.payload = payload
        return self.start()

    def stop(self) -> None:
        if self.publisher:
            try:
                self.publisher.stop()
            except Exception:
                pass
            self.publisher = None


# ---------- 主循环 ----------

def default_type() -> int:
    return 4 if platform.system() == "Darwin" else 3


def log_event(ev: dict) -> None:
    try:
        with EVENTS.open("a", encoding="utf-8") as f:
            f.write(json.dumps(ev, ensure_ascii=False) + "\n")
    except Exception:
        pass


async def run(name: str, rssi_min: int, quiet: bool, secret: str = "", tcp_port: int = 1716) -> None:
    from bleak import BleakScanner

    id4 = make_id(f"{socket.gethostname()}-{uuid.getnode():012x}")
    self_id = id4.hex()
    self_id2 = id4[:2].hex()

    def build_payload() -> tuple[bytes, str]:
        if secret and tcp_port > 0:
            ip = pick_lan_ip()
            if ip:
                return encode_v2(secret, ip, tcp_port, id4[:2]), f"v2 加密 ({ip}:{tcp_port})"
        return encode(default_type(), id4, name), "v1 明文"

    payload, mode_desc = build_payload()

    adv = None
    if platform.system() == "Windows":
        adv = WinAdvertiser(payload)
        print(f"广播: {adv.start()} [{mode_desc}]")
    else:
        print("广播: 这个系统暂不支持（Mac 的 CoreBluetooth 不允许自定义厂商数据），只扫描")

    peers: dict[str, dict] = {}
    v2_seen: dict[str, float] = {}

    def on_adv(device, ad) -> None:
        data = (ad.manufacturer_data or {}).get(COMPANY_ID)
        if not data:
            return
        raw = bytes(data)
        rssi = ad.rssi if ad.rssi is not None else -127
        if rssi < rssi_min:
            return
        now = time.time()

        # 优先解 v2 加密广播包
        if secret:
            v2 = decode_v2(secret, raw)
            if v2 and v2["id"] != self_id2:
                key = f"{v2['id']}:{v2['ip']}:{v2['port']}"
                if now - v2_seen.get(key, 0) >= 15:
                    v2_seen[key] = now
                    ev = {"ip": v2["ip"], "port": v2["port"], "id": v2["id"], "rssi": rssi}
                    print("BLE_V2 " + json.dumps(ev, ensure_ascii=False))
                    log_event({"ts": int(now), "event": "ble_v2", **ev})
                return

        p = decode(raw)
        if not p or p["id"] == self_id:
            return
        old = peers.get(p["id"])
        fresh = old is None or now - old["last"] > GONE_SEC
        p.update(rssi=rssi, last=now, first=now if fresh else old["first"], addr=device.address)
        peers[p["id"]] = p
        if fresh:
            label = TYPE_LABEL.get(p["type"], "设备")
            print(time.strftime("%H:%M:%S"), f"✨ 发现 {p['name']}（{label}） {rssi} dBm")
            log_event({"ts": int(now), "event": "shine", "id": p["id"], "name": p["name"],
                       "type": label, "rssi": rssi, "addr": device.address})
            if not quiet:
                notify("群星闪耀 ✨", f"{p['name']}（{label}）就在附近")

    scanner = BleakScanner(detection_callback=on_adv)
    await scanner.start()
    print(f"扫描中… 名字={name} id={self_id} 加密={'开' if secret else '关'} 门槛={rssi_min} dBm，Ctrl+C 退出")
    last_adv = None
    last_rotate = time.time()
    try:
        while True:
            if adv and adv.status() != last_adv:
                last_adv = adv.status()
                print("广播状态:", last_adv)
            await asyncio.sleep(10 if last_adv in (None, "准备", "等待蓝牙") else 20)
            now = time.time()
            for pid in [k for k, v in peers.items() if now - v["last"] > GONE_SEC]:
                log_event({"ts": int(now), "event": "gone", "id": pid, "name": peers[pid]["name"]})
                del peers[pid]
            # 防追踪：每 60 秒轮换一次动态 Nonce（同时自动刷新变化的局域网 IP）
            if adv and secret and now - last_rotate >= ROTATE_SEC:
                last_rotate = now
                new_payload, _ = build_payload()
                adv.update(new_payload)
            elif adv and adv.status() in ("已停止", "被系统中止"):
                new_payload, _ = build_payload()
                print("广播被中止，重启:", adv.update(new_payload))
    finally:
        await scanner.stop()
        if adv:
            adv.stop()


def watch_parent() -> None:
    """被群星 hub 拉起时：hub 退出 → stdin 断开 → 跟着退出，避免留下孤儿进程重复广播"""
    if os.environ.get("STARRY_PARENT_PIPE") != "1":
        return
    import threading

    def _w():
        try:
            while sys.stdin.read(1024):
                pass
        except Exception:
            pass
        os._exit(0)
    threading.Thread(target=_w, daemon=True).start()


def main() -> None:
    watch_parent()
    ap = argparse.ArgumentParser(description="群星闪耀 · 电脑端")
    ap.add_argument("--name", default=os.environ.get("STARRY_NAME") or socket.gethostname(),
                    help="这颗星的名字（最多 12 字节，约 4 个汉字）")
    ap.add_argument("--rssi", type=int, default=-85, help="信号门槛 dBm，默认 -85")
    ap.add_argument("--tcp-port", type=int, default=int(os.environ.get("STARRY_TCP_PORT") or "1716"),
                    help="本机星链 TCP 端口（用于 v2 加密广播）")
    ap.add_argument("--secret", default=os.environ.get("STARRY_BLE_SECRET") or "",
                    help="共享密钥（建议通过 STARRY_BLE_SECRET 环境变量传入）")
    ap.add_argument("--quiet", action="store_true", help="不弹通知，只记录")
    a = ap.parse_args()
    if sys.platform == "win32":
        try:
            sys.stdout.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
        except Exception:
            pass
    try:
        asyncio.run(run(a.name, a.rssi, a.quiet, secret=a.secret, tcp_port=a.tcp_port))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
