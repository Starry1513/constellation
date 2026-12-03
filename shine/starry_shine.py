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
import json
import os
import platform
import socket
import subprocess
import sys
import time
import uuid
from pathlib import Path

COMPANY_ID = 0xFFFF
MAGIC = b"STAR"
VERSION = 1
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

    def stop(self) -> None:
        if self.publisher:
            try:
                self.publisher.stop()
            except Exception:
                pass


# ---------- 主循环 ----------

def default_type() -> int:
    return 4 if platform.system() == "Darwin" else 3


def log_event(ev: dict) -> None:
    try:
        with EVENTS.open("a", encoding="utf-8") as f:
            f.write(json.dumps(ev, ensure_ascii=False) + "\n")
    except Exception:
        pass


async def run(name: str, rssi_min: int, quiet: bool) -> None:
    from bleak import BleakScanner

    id4 = make_id(f"{socket.gethostname()}-{uuid.getnode():012x}")
    self_id = id4.hex()
    payload = encode(default_type(), id4, name)

    adv = None
    if platform.system() == "Windows":
        adv = WinAdvertiser(payload)
        print("广播:", adv.start())
    else:
        print("广播: 这个系统暂不支持（Mac 的 CoreBluetooth 不允许自定义厂商数据），只扫描")

    peers: dict[str, dict] = {}

    def on_adv(device, ad) -> None:
        data = (ad.manufacturer_data or {}).get(COMPANY_ID)
        p = decode(bytes(data)) if data else None
        if not p or p["id"] == self_id:
            return
        rssi = ad.rssi if ad.rssi is not None else -127
        if rssi < rssi_min:
            return
        now = time.time()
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
    print(f"扫描中… 名字={name} id={self_id} 门槛={rssi_min} dBm，Ctrl+C 退出")
    last_adv = None
    try:
        while True:
            if adv and adv.status() != last_adv:
                last_adv = adv.status()
                print("广播状态:", last_adv)
            await asyncio.sleep(10 if last_adv in (None, "准备", "等待蓝牙") else 60)
            now = time.time()
            for pid in [k for k, v in peers.items() if now - v["last"] > GONE_SEC]:
                log_event({"ts": int(now), "event": "gone", "id": pid, "name": peers[pid]["name"]})
                del peers[pid]
            if adv and adv.status() in ("已停止", "被系统中止"):
                print("广播被中止，重启:", adv.start())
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
    ap.add_argument("--quiet", action="store_true", help="不弹通知，只记录")
    a = ap.parse_args()
    if sys.platform == "win32":
        try:
            sys.stdout.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
        except Exception:
            pass
    try:
        asyncio.run(run(a.name, a.rssi, a.quiet))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
