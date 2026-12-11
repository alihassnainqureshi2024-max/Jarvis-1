"""
Desktop mode: lets Jarvis control YOUR Windows laptop.

It only switches on when Jarvis runs on your own computer (double-click
"Start Jarvis.bat", or run `py app.py`). On Vercel, and on Mac or Linux,
it stays off.

Safety rules:
  * Jarvis can only open the apps listed in desktop_apps.json (you choose them).
  * It can only do the fixed actions in this file. Nothing the AI writes is
    ever run as a command.
  * Shutting down or restarting needs you to tap "Confirm" on screen, waits
    60 seconds, and can be cancelled ("cancel shutdown").
  * Requests are only accepted from Jarvis itself on this computer (see app.py).
"""
import json
import os
import re
import shutil
import subprocess
import time
from pathlib import Path

APPS_FILE = Path(__file__).with_name("desktop_apps.json")
FOLDERS = ("downloads", "documents", "desktop", "pictures", "music", "videos", "screenshots", "home")
MEDIA_COMMANDS = ("volume_up", "volume_down", "set_volume", "mute", "unmute", "play_pause", "next_track", "previous_track")
BRIGHTNESS_COMMANDS = ("brightness_up", "brightness_down", "set_brightness", "get_brightness")
POWER_DELAY = 60  # seconds before a shutdown/restart happens

# Windows virtual-key codes for the keyboard's media keys
VK_MUTE, VK_VOL_DOWN, VK_VOL_UP = 0xAD, 0xAE, 0xAF
VK_NEXT, VK_PREV, VK_PLAY_PAUSE = 0xB0, 0xB1, 0xB3
VK_LWIN, VK_SNAPSHOT = 0x5B, 0x2C
NO_WINDOW = 0x08000000  # run helper commands without flashing a black window


def expand(target):
    """Fill in Windows variables like %LOCALAPPDATA%. Returns None if one isn't set on this PC."""
    missing = []
    out = re.sub(r"%([A-Za-z0-9_()]+)%", lambda m: os.environ.get(m.group(1)) or missing.append(m.group(1)) or m.group(0), target)
    return None if missing else out


def brightness_script(delta=None, level=None):
    """PowerShell that reads the laptop screen's brightness, optionally changes it, and prints the new value.
    Only whole numbers go into it, so nothing else can be slipped in."""
    read = ("$b = (Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness -ErrorAction Stop "
            "| Select-Object -First 1).CurrentBrightness")
    if level is not None:
        new = f"$n = {int(level)}"
    elif delta is not None:
        new = f"$n = [Math]::Max(0, [Math]::Min(100, [int]$b + ({int(delta)})))"
    else:
        return f"{read}; Write-Output $b"
    write = ("Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods -ErrorAction Stop "
             "| Invoke-CimMethod -MethodName WmiSetBrightness -Arguments @{Timeout=[uint32]1; Brightness=[byte]$n} | Out-Null")
    return f"{read}; {new}; {write}; Write-Output $n"


def normalise(name):
    words = str(name or "").lower().replace("-", " ").replace("_", " ").split()
    while words and words[0] in ("the", "my", "a"):
        words = words[1:]
    if len(words) > 1 and words[-1] in ("app", "application", "program"):
        words = words[:-1]
    return " ".join(words)


def load_apps(path=APPS_FILE):
    """Read desktop_apps.json -> {name: {"open": [targets], "close": "app.exe" or None, "aliases": [...]}}"""
    try:
        raw = json.loads(Path(path).read_text(encoding="utf-8")).get("apps", {})
    except (OSError, ValueError, AttributeError):
        raw = {}
    apps = {}
    for name, spec in raw.items():
        if isinstance(spec, str):
            spec = {"open": spec}
        if not isinstance(spec, dict) or not spec.get("open"):
            continue
        targets = spec["open"] if isinstance(spec["open"], list) else [spec["open"]]
        apps[normalise(name)] = {
            "open": [str(t) for t in targets if t],
            "close": str(spec["close"]) if spec.get("close") else None,
            "aliases": [normalise(a) for a in spec.get("aliases", []) if a],
        }
    return apps


def find_app(apps, name):
    n = normalise(name)
    if n in apps:
        return n
    for key, spec in apps.items():
        if n in spec["aliases"]:
            return key
    return None


class WindowsBackend:
    """The only part that touches Windows. Each method does one small, fixed thing."""

    def __init__(self):
        import ctypes  # Windows-only parts are loaded here, so the file imports fine anywhere
        self.ctypes = ctypes
        self.user32 = ctypes.windll.user32
        self.kernel32 = ctypes.windll.kernel32

    def start(self, target):
        os.startfile(target)  # same as double-clicking it, or typing it in the Run box

    def taskkill(self, exe):
        # No /F: the app is asked to close normally, so it can still offer to save your work
        r = subprocess.run(["taskkill", "/IM", exe], capture_output=True, text=True, creationflags=NO_WINDOW)
        return r.returncode, (r.stdout + r.stderr).strip()

    def tap(self, vk, times=1):
        for _ in range(times):
            self.user32.keybd_event(vk, 0, 1, 0)      # key down (extended key)
            self.user32.keybd_event(vk, 0, 1 | 2, 0)  # key up

    def win_printscreen(self):
        """Windows + Print Screen: Windows saves a full-screen picture to Pictures > Screenshots."""
        u = self.user32
        u.keybd_event(VK_LWIN, 0, 0, 0)
        u.keybd_event(VK_SNAPSHOT, 0, 0, 0)
        u.keybd_event(VK_SNAPSHOT, 0, 2, 0)
        u.keybd_event(VK_LWIN, 0, 2, 0)

    def lock(self):
        return bool(self.user32.LockWorkStation())

    def brightness(self, delta=None, level=None):
        """Laptop screens only (Windows can't set most external monitors this way). Returns the new level or None."""
        r = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", brightness_script(delta, level)],
                           capture_output=True, text=True, timeout=15, creationflags=NO_WINDOW)
        try:
            return int(r.stdout.strip().splitlines()[-1])
        except (ValueError, IndexError):
            return None

    def shutdown(self, args):
        return subprocess.run(["shutdown", *args], capture_output=True, text=True, creationflags=NO_WINDOW).returncode

    def battery(self):
        c = self.ctypes

        class Power(c.Structure):
            _fields_ = [("ac", c.c_ubyte), ("flag", c.c_ubyte), ("percent", c.c_ubyte), ("saver", c.c_ubyte),
                        ("life", c.c_ulong), ("full", c.c_ulong)]
        p = Power()
        if not self.kernel32.GetSystemPowerStatus(c.byref(p)) or p.flag == 128 or p.percent == 255:
            return None  # desktop PC with no battery
        return {"percent": int(p.percent), "charging": p.ac == 1}

    def memory_percent(self):
        c = self.ctypes

        class Mem(c.Structure):
            _fields_ = [("length", c.c_ulong), ("load", c.c_ulong), ("total", c.c_ulonglong), ("avail", c.c_ulonglong),
                        ("tpage", c.c_ulonglong), ("apage", c.c_ulonglong), ("tvirt", c.c_ulonglong),
                        ("avirt", c.c_ulonglong), ("aext", c.c_ulonglong)]
        m = Mem()
        m.length = c.sizeof(Mem)
        self.kernel32.GlobalMemoryStatusEx(c.byref(m))
        return {"used_percent": int(m.load), "total_gb": round(m.total / 1024 ** 3, 1)}

    def uptime_seconds(self):
        self.kernel32.GetTickCount64.restype = self.ctypes.c_ulonglong
        return int(self.kernel32.GetTickCount64() // 1000)

    def disk(self):
        u = shutil.disk_usage(os.environ.get("SystemDrive", "C:") + "\\")
        return {"free_gb": round(u.free / 1024 ** 3, 1), "total_gb": round(u.total / 1024 ** 3, 1)}

    def folder(self, name):
        home = Path.home()
        onedrive = Path(os.environ["OneDrive"]) if os.environ.get("OneDrive") else None
        if name == "home":
            return home
        sub = {"screenshots": Path("Pictures", "Screenshots")}.get(name, Path(name.capitalize()))
        candidates = [home / sub] + ([onedrive / sub] if onedrive else [])
        for c in candidates:  # Documents/Desktop/Pictures are often moved into OneDrive
            if c.exists():
                return c
        return candidates[0]


class Desktop:
    """Checks every request, then asks the backend to do it."""

    def __init__(self, backend, apps_file=APPS_FILE):
        self.backend = backend
        self.apps_file = apps_file

    @property
    def apps(self):
        return load_apps(self.apps_file)  # re-read each time, so edits work without a restart

    def status(self):
        return {
            "enabled": True,
            "apps": [{"name": n, "aliases": s["aliases"], "closable": bool(s["close"])} for n, s in sorted(self.apps.items())],
            "folders": list(FOLDERS),
        }

    def run(self, body):
        """Returns (result, http_status). Problems the AI should hear about come back as {"error": ...} with 200."""
        action = body.get("action")
        handler = {
            "open_app": self._open_app, "close_app": self._close_app, "open_folder": self._open_folder,
            "media": self._media, "brightness": self._brightness, "screenshot": self._screenshot, "lock": self._lock,
            "power": self._power, "status": self._status,
        }.get(action)
        if not handler:
            return {"error": "Unknown desktop action"}, 400
        return handler(body)

    def _app_or_error(self, body):
        apps = self.apps
        key = find_app(apps, body.get("app"))
        if not key:
            return None, None, ({"error": f"\"{body.get('app')}\" is not on your desktop app list. Add it to desktop_apps.json to allow it.",
                                 "allowed_apps": sorted(apps)}, 200)
        return key, apps[key], None

    def _open_app(self, body):
        key, spec, err = self._app_or_error(body)
        if err:
            return err
        for target in spec["open"]:
            target = expand(target)
            if target is None:
                continue
            looks_like_path = ("\\" in target or "/" in target) and ":" in target[:3]
            if looks_like_path and not Path(target).exists():
                continue
            try:
                self.backend.start(target)
                return {"ok": True, "app": key}, 200
            except OSError:
                continue
        return {"error": f"Couldn't find {key} on this computer. Is it installed? You can fix its entry in desktop_apps.json."}, 200

    def _close_app(self, body):
        key, spec, err = self._app_or_error(body)
        if err:
            return err
        if not spec["close"]:
            return {"error": f"Jarvis isn't set up to close {key}. Add a \"close\" entry for it in desktop_apps.json."}, 200
        code, output = self.backend.taskkill(spec["close"])
        if code == 0:
            return {"ok": True, "app": key}, 200
        if code == 128 or "not found" in output.lower():
            return {"error": f"{key} isn't running."}, 200
        return {"error": f"Windows couldn't close {key}: {output[:200]}"}, 200

    def _open_folder(self, body):
        name = normalise(body.get("folder")).replace(" folder", "")
        if name not in FOLDERS:
            return {"error": f"Unknown folder. Choose one of: {', '.join(FOLDERS)}."}, 200
        path = self.backend.folder(name)
        try:
            self.backend.start(str(path))
        except OSError:
            return {"error": f"Couldn't open the {name} folder."}, 200
        return {"ok": True, "folder": name}, 200

    def _media(self, body):
        cmd = body.get("command")
        if cmd not in MEDIA_COMMANDS:
            return {"error": f"Unknown media command. Use one of: {', '.join(MEDIA_COMMANDS)}."}, 200
        tap = self.backend.tap
        if cmd in ("volume_up", "volume_down"):
            amount = min(max(int(body.get("amount") or 10), 2), 100)
            tap(VK_VOL_UP if cmd == "volume_up" else VK_VOL_DOWN, max(1, round(amount / 2)))  # each key press = 2%
            return {"ok": True, "command": cmd, "amount_percent": amount}, 200
        if cmd == "set_volume":
            try:
                level = min(max(int(body.get("level")), 0), 100)
            except (TypeError, ValueError):
                return {"error": "set_volume needs a level from 0 to 100."}, 200
            tap(VK_VOL_DOWN, 50)               # down to 0 first…
            tap(VK_VOL_UP, round(level / 2))   # …then up to the level
            return {"ok": True, "command": cmd, "level_percent": level}, 200
        if cmd == "unmute":
            tap(VK_VOL_UP)    # any volume change unmutes Windows…
            tap(VK_VOL_DOWN)  # …and this puts the level back
            return {"ok": True, "command": cmd}, 200
        tap({"mute": VK_MUTE, "play_pause": VK_PLAY_PAUSE, "next_track": VK_NEXT, "previous_track": VK_PREV}[cmd])
        return {"ok": True, "command": cmd}, 200

    def _brightness(self, body):
        cmd = body.get("command")
        if cmd not in BRIGHTNESS_COMMANDS:
            return {"error": f"Unknown brightness command. Use one of: {', '.join(BRIGHTNESS_COMMANDS)}."}, 200
        if cmd == "set_brightness":
            try:
                level = min(max(int(body.get("level")), 0), 100)
            except (TypeError, ValueError):
                return {"error": "set_brightness needs a level from 0 to 100."}, 200
            new = self.backend.brightness(level=level)
        elif cmd == "get_brightness":
            new = self.backend.brightness()
        else:
            amount = min(max(int(body.get("amount") or 10), 1), 100)
            new = self.backend.brightness(delta=amount if cmd == "brightness_up" else -amount)
        if new is None:
            return {"error": "I can't change the brightness of this screen. It works on laptop screens, but usually not on external monitors."}, 200
        return {"ok": True, "command": cmd, "level_percent": new}, 200

    def _screenshot(self, body):
        folder = self.backend.folder("screenshots")
        started = time.time() - 1
        self.backend.win_printscreen()
        for _ in range(15):  # wait up to 3 s for Windows to save it
            time.sleep(0.2)
            try:
                new = [p for p in Path(folder).glob("*.png") if p.stat().st_mtime >= started]
            except OSError:
                new = []
            if new:
                return {"ok": True, "saved_to": str(max(new, key=lambda p: p.stat().st_mtime))}, 200
        return {"ok": True, "saved_to": str(folder), "note": "Windows saves it in Pictures > Screenshots."}, 200

    def _lock(self, body):
        return ({"ok": True}, 200) if self.backend.lock() else ({"error": "Windows didn't lock."}, 200)

    def _power(self, body):
        mode = body.get("mode")
        if mode == "cancel":
            code = self.backend.shutdown(["/a"])
            return ({"ok": True, "cancelled": True}, 200) if code == 0 else ({"error": "There was no shutdown or restart to cancel."}, 200)
        if mode not in ("shutdown", "restart"):
            return {"error": "mode must be shutdown, restart or cancel"}, 400
        if body.get("confirmed") is not True:
            return {"error": "The user must confirm on screen first."}, 403
        flag = "/s" if mode == "shutdown" else "/r"
        code = self.backend.shutdown([flag, "/t", str(POWER_DELAY), "/c", f"Jarvis: {mode} in {POWER_DELAY} seconds. Say 'cancel shutdown' to stop it."])
        if code != 0:
            return {"error": f"Windows refused the {mode}. One may already be scheduled."}, 200
        return {"ok": True, "mode": mode, "in_seconds": POWER_DELAY}, 200

    def _status(self, body):
        b = self.backend
        up = b.uptime_seconds()
        return {
            "battery": b.battery(),
            "memory": b.memory_percent(),
            "disk": b.disk(),
            "uptime": f"{up // 3600} h {up % 3600 // 60} min",
            "computer": os.environ.get("COMPUTERNAME", "this PC"),
        }, 200


def create():
    """Desktop mode turns on only on Windows, never on Vercel, and can be switched off in .env."""
    if os.getenv("VERCEL") or os.getenv("DESKTOP_MODE", "on").strip().lower() in ("off", "0", "false", "no"):
        return None
    if os.name != "nt":
        return None
    try:
        return Desktop(WindowsBackend())
    except Exception:  # noqa: BLE001 - if Windows APIs aren't available, just stay in website mode
        return None
