# /// script
# requires-python = ">=3.12"
# dependencies = [
#   "mcp>=2.4.1,<3",
#   "uvicorn>=0.30",
# ]
# ///
"""Host-side vanilla CDP Chrome + chrome-devtools-mcp proxy with per-origin click delays.

Launches a visible, un-automated host Chrome instance (no Selenium, no WebDriver
BiDi, no ``--enable-automation``) with a persistent ``--user-data-dir`` and
``--remote-debugging-port``, attaches official ``chrome-devtools-mcp`` over stdio
via ``--browserUrl``, and exposes a Streamable HTTP MCP endpoint at ``/mcp``
(loopback-only, allowing ``host.docker.internal`` for Docker Sandboxes).

Consecutive clicks and navigations targeting the same website origin
(``scheme://host[:port]``, shared across tabs; falling back to ``pageId``) are
paced by a configurable random delay (default 1.0-2.0s).
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import ctypes
import json
import logging
import math
import os
import random
import re
import shutil
import signal
import socket
import subprocess
import sys
import time
import urllib.request
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import mcp.types as types
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.server.lowlevel import Server
from mcp.server.transport_security import TransportSecuritySettings

logger = logging.getLogger("host_browser_proxy")

_LOOPBACK_HOSTS: frozenset[str] = frozenset({"127.0.0.1", "localhost", "::1"})
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8765
DEFAULT_USER_DATA_DIR = Path.home() / ".host-browser-mcp" / "browser"
DEFAULT_CLICK_DELAY_MIN = 1.0
DEFAULT_CLICK_DELAY_MAX = 2.0
MCP_PATH = "/mcp"

_PROFILE_SHUTDOWN_GRACE_SECONDS = 3.0
_PROFILE_KILL_WAIT_SECONDS = 2.0
_PROFILE_POLL_INTERVAL = 0.15
_CDP_STARTUP_TIMEOUT_SECONDS = 20.0

_CHROME_VANILLA_ARGS = (
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-search-engine-choice-screen",
    "--disable-background-mode",
    "--start-maximized",
)
_PROFILE_LOCK_FILES = (
    "DevToolsActivePort",
    "SingletonLock",
    "SingletonCookie",
    "SingletonSocket",
    "lockfile",
)
_ALLOWED_HOST_HEADERS = (
    "127.0.0.1:*",
    "localhost:*",
    "[::1]:*",
    "host.docker.internal:*",
)
_ALLOWED_ORIGINS = (
    "http://127.0.0.1:*",
    "http://localhost:*",
    "http://[::1]:*",
    "http://host.docker.internal:*",
)
_WIN_CHROME_PROCESS_QUERY = (
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; "
    "@(Get-CimInstance Win32_Process -Filter \"Name = 'chrome.exe'\" "
    "| Select-Object ProcessId, ParentProcessId, CommandLine) "
    "| ConvertTo-Json -Compress"
)
_USER_DATA_DIR_PATTERNS = (
    re.compile(r'(?i)(?:^|\s)"--user-data-dir=([^"]+)"'),
    re.compile(r"(?i)(?:^|\s)'--user-data-dir=([^']+)'"),
    re.compile(r"""(?i)(?:^|\s)--user-data-dir(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"']+))"""),
)
_PAGE_LINE_RE = re.compile(r"^\s*(\d+):\s+(\S+?)(\s+\[selected\])?\s*$")

_CLICK_TOOLS: frozenset[str] = frozenset({"click", "click_at"})
_NAVIGATION_TOOLS: frozenset[str] = frozenset({"navigate_page", "new_page"})
_RATE_LIMITED_TOOLS: frozenset[str] = _CLICK_TOOLS | _NAVIGATION_TOOLS

_SERVER_INSTRUCTIONS = (
    "Official Chrome DevTools MCP connected to a visible, vanilla Chrome window on the "
    "host with a persistent profile and automatic per-origin click/navigation pacing. "
    "Use these tools by default for web browsing and web research, especially when direct "
    "HTTP calls fail, are blocked, return JavaScript-only content, or need login/CAPTCHA "
    "help. Never click a CAPTCHA, Cloudflare, DataDome, or bot-verification challenge "
    "yourself: ask the human to complete verification in the visible host Chrome window "
    "and continue other work in separate tabs if needed. Dismiss cookie pop-ups by "
    "rejecting all non-essential cookies."
)


def _env_first(*names: str) -> tuple[str | None, str]:
    for name in names:
        raw = os.environ.get(name)
        if raw is not None and raw.strip():
            return raw.strip(), name
    return None, names[0]


def _parse_port(value: str, *, allow_zero: bool = False) -> int:
    try:
        port = int(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"invalid port: {value!r}") from exc
    low = 0 if allow_zero else 1
    if not low <= port <= 65535:
        raise argparse.ArgumentTypeError(f"port must be between {low} and 65535, got {port}")
    return port


def _parse_host(value: str) -> str:
    host = value.strip()
    if host not in _LOOPBACK_HOSTS:
        raise argparse.ArgumentTypeError(
            f"host must be a loopback address (127.0.0.1, localhost or ::1), got {value!r}"
        )
    return host


def _parse_non_negative_float(value: str) -> float:
    try:
        parsed = float(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"invalid number: {value!r}") from exc
    if not math.isfinite(parsed) or parsed < 0.0:
        raise argparse.ArgumentTypeError(f"value must be a finite number >= 0, got {value!r}")
    return parsed


def _default_port_from_env() -> int:
    raw, name = _env_first("HOST_BROWSER_PORT", "WILHELM_BROWSER_PORT")
    if raw is None:
        return DEFAULT_PORT
    try:
        return _parse_port(raw)
    except argparse.ArgumentTypeError as exc:
        raise ValueError(f"Invalid {name}: {exc}") from exc


def _default_cdp_port_from_env() -> int:
    raw, name = _env_first("HOST_BROWSER_CDP_PORT")
    if raw is None:
        return 0
    try:
        return _parse_port(raw, allow_zero=True)
    except argparse.ArgumentTypeError as exc:
        raise ValueError(f"Invalid {name}: {exc}") from exc


def _default_user_data_dir() -> Path:
    raw, _ = _env_first("HOST_BROWSER_USER_DATA_DIR", "WILHELM_BROWSER_USER_DATA_DIR")
    if raw is not None:
        return Path(raw).expanduser()
    return DEFAULT_USER_DATA_DIR


def _resolve_click_delays(
    min_seconds: float | None, max_seconds: float | None
) -> tuple[float, float]:
    def _from_env(names: tuple[str, ...], fallback: float) -> float:
        raw, name = _env_first(*names)
        if raw is None:
            return fallback
        try:
            return _parse_non_negative_float(raw)
        except argparse.ArgumentTypeError as exc:
            raise ValueError(f"Invalid {name}: {exc}") from exc

    low = (
        _from_env(
            ("HOST_BROWSER_CLICK_DELAY_MIN", "WILHELM_BROWSER_CLICK_DELAY_MIN"),
            DEFAULT_CLICK_DELAY_MIN,
        )
        if min_seconds is None
        else float(min_seconds)
    )
    high = (
        _from_env(
            ("HOST_BROWSER_CLICK_DELAY_MAX", "WILHELM_BROWSER_CLICK_DELAY_MAX"),
            DEFAULT_CLICK_DELAY_MAX,
        )
        if max_seconds is None
        else float(max_seconds)
    )
    if not math.isfinite(low) or low < 0.0:
        raise ValueError(f"click_delay_min must be a finite number >= 0, got {low!r}")
    if not math.isfinite(high) or high < 0.0:
        raise ValueError(f"click_delay_max must be a finite number >= 0, got {high!r}")
    if low > high:
        raise ValueError(f"click_delay_min ({low:g}) must be <= click_delay_max ({high:g})")
    return low, high


def _site_key_from_url(url: str | None, page_id: int | None = None) -> str | None:
    """Return normalized ``scheme://host[:port]`` origin key, or ``page:<id>`` fallback."""
    raw = str(url or "").strip()
    if raw:
        try:
            parsed = urlsplit(raw)
        except ValueError:
            parsed = None
        if parsed is not None:
            scheme = parsed.scheme.lower()
            hostname = parsed.hostname
            if scheme in ("http", "https") and hostname:
                host = hostname.lower()
                if ":" in host:
                    host = f"[{host}]"
                try:
                    port = parsed.port
                except ValueError:
                    port = None
                default_port = 80 if scheme == "http" else 443
                if port is not None and port != default_port:
                    return f"{scheme}://{host}:{port}"
                return f"{scheme}://{host}"
    if page_id is not None:
        return f"page:{page_id}"
    return None


def _pick_free_port(host: str = "127.0.0.1") -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind((host, 0))
        return int(sock.getsockname()[1])


def _port_in_use(host: str, port: int) -> bool:
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    with socket.socket(family, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.25)
        return sock.connect_ex((host, port)) == 0


def _cdp_endpoint_alive(port: int, timeout: float = 0.5) -> bool:
    if port <= 0:
        return False
    try:
        with urllib.request.urlopen(
            f"http://127.0.0.1:{port}/json/version", timeout=timeout
        ) as resp:
            return resp.status == 200
    except Exception:
        return False


def _find_chrome_executable(explicit: str | None = None) -> str:
    if explicit:
        candidate = Path(explicit).expanduser()
        if candidate.is_file():
            return str(candidate)
        raise FileNotFoundError(f"Chrome executable not found at {explicit!r}")

    if sys.platform == "win32":
        import winreg

        for root in (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER):
            try:
                with winreg.OpenKey(
                    root, r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe"
                ) as key:
                    val, _ = winreg.QueryValueEx(key, "")
                    if val and Path(val).is_file():
                        return str(val)
            except OSError:
                pass
        for env_key in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"):
            base = os.environ.get(env_key)
            if base:
                candidate = Path(base) / "Google" / "Chrome" / "Application" / "chrome.exe"
                if candidate.is_file():
                    return str(candidate)
    elif sys.platform == "darwin":
        mac_path = Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
        if mac_path.is_file():
            return str(mac_path)

    for name in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome"):
        found = shutil.which(name)
        if found:
            return found

    raise FileNotFoundError(
        "Could not locate Google Chrome. Install Chrome or pass --chrome-path."
    )


def _find_npx_executable() -> str:
    names = ("npx.cmd", "npx") if sys.platform == "win32" else ("npx",)
    for name in names:
        found = shutil.which(name)
        if found:
            return found
    raise FileNotFoundError(
        "Could not locate npx on PATH. Install Node.js (e.g. winget install OpenJS.NodeJS.LTS)."
    )


def _extract_user_data_dir(cmdline: str) -> str | None:
    if not cmdline:
        return None
    for pattern in _USER_DATA_DIR_PATTERNS:
        match = pattern.search(cmdline)
        if match is not None:
            return next((g.strip() for g in match.groups() if g), None)
    return None


def _normalize_dir_path(path: str | Path) -> str:
    resolved = Path(path).expanduser().resolve(strict=False)
    return os.path.normcase(os.path.normpath(str(resolved)))


def _list_chrome_processes() -> list[tuple[int, int, str]]:
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    if sys.platform == "win32":
        try:
            result = subprocess.run(
                [
                    "powershell.exe",
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    _WIN_CHROME_PROCESS_QUERY,
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=10,
                check=False,
                creationflags=creationflags,
            )
        except Exception:
            return []
        if result.returncode != 0 or not result.stdout.strip():
            return []
        try:
            parsed = json.loads(result.stdout.lstrip("\ufeff"))
        except json.JSONDecodeError:
            return []
        items = [parsed] if isinstance(parsed, dict) else parsed if isinstance(parsed, list) else []
        out: list[tuple[int, int, str]] = []
        for item in items:
            if not isinstance(item, dict):
                continue
            pid = item.get("ProcessId")
            ppid = item.get("ParentProcessId")
            cmdline = item.get("CommandLine")
            if isinstance(pid, int) and not isinstance(pid, bool):
                out.append(
                    (
                        pid,
                        ppid if isinstance(ppid, int) and not isinstance(ppid, bool) else 0,
                        cmdline if isinstance(cmdline, str) else "",
                    )
                )
        return out

    try:
        result = subprocess.run(
            ["ps", "-eo", "pid=,ppid=,args="],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except Exception:
        return []
    if result.returncode != 0:
        return []
    out = []
    for line in result.stdout.splitlines():
        parts = line.strip().split(None, 2)
        if len(parts) < 3:
            continue
        try:
            pid, ppid = int(parts[0]), int(parts[1])
        except ValueError:
            continue
        cmdline = parts[2]
        executable = cmdline.split(None, 1)[0]
        if "chrom" in Path(executable).name.lower():
            out.append((pid, ppid, cmdline))
    return out


def _is_pid_running(pid: int) -> bool:
    if pid <= 0:
        return False
    if sys.platform == "win32":
        try:
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
            kernel32.OpenProcess.restype = ctypes.c_void_p
            kernel32.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
            kernel32.WaitForSingleObject.restype = ctypes.c_uint32
            kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
            kernel32.CloseHandle.restype = ctypes.c_int
            handle = kernel32.OpenProcess(0x00100000, False, pid)
            if not handle:
                return ctypes.get_last_error() == 5
            try:
                return kernel32.WaitForSingleObject(handle, 0) == 0x00000102
            finally:
                kernel32.CloseHandle(handle)
        except Exception:
            return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def _wait_for_pids_exit(pids: list[int], timeout: float) -> list[int]:
    remaining = list(pids)
    deadline = time.monotonic() + max(0.0, float(timeout))
    while remaining:
        remaining = [pid for pid in remaining if _is_pid_running(pid)]
        if not remaining or time.monotonic() >= deadline:
            break
        time.sleep(_PROFILE_POLL_INTERVAL)
    return remaining


def _signal_pids(pids: list[int], *, force: bool) -> None:
    if not pids:
        return
    if sys.platform == "win32":
        cmd = ["taskkill"]
        if force:
            cmd.extend(["/F", "/T"])
        for pid in pids:
            cmd.extend(["/PID", str(pid)])
        try:
            subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except Exception:
            pass
        return
    sig = signal.SIGKILL if force else signal.SIGTERM
    for pid in pids:
        try:
            os.kill(pid, sig)
        except (ProcessLookupError, PermissionError):
            pass


def _find_profile_chrome_pids(user_data_dir: Path) -> tuple[list[int], list[int]]:
    target = _normalize_dir_path(user_data_dir)
    current_pid = os.getpid()
    processes = _list_chrome_processes()
    matched: dict[int, int] = {}
    for pid, ppid, cmdline in processes:
        if pid == current_pid:
            continue
        raw_dir = _extract_user_data_dir(cmdline)
        if raw_dir is not None and _normalize_dir_path(raw_dir) == target:
            matched[pid] = ppid
    changed = True
    while changed and matched:
        changed = False
        for pid, ppid, _cmdline in processes:
            if pid != current_pid and pid not in matched and ppid in matched:
                matched[pid] = ppid
                changed = True
    if not matched:
        return [], []
    all_pids = sorted(matched)
    root_pids = sorted(pid for pid, ppid in matched.items() if ppid not in matched)
    return root_pids or all_pids, all_pids


def _terminate_profile_chrome_processes(user_data_dir: Path) -> list[int]:
    root_pids, all_pids = _find_profile_chrome_pids(user_data_dir)
    if not all_pids:
        return []
    _signal_pids(root_pids, force=False)
    remaining = _wait_for_pids_exit(all_pids, _PROFILE_SHUTDOWN_GRACE_SECONDS)
    if remaining:
        _signal_pids(remaining, force=True)
        _wait_for_pids_exit(remaining, _PROFILE_KILL_WAIT_SECONDS)
    return all_pids


def _cleanup_stale_profile_locks(user_data_dir: Path) -> None:
    for name in _PROFILE_LOCK_FILES:
        candidate = user_data_dir / name
        if candidate.exists() or candidate.is_symlink():
            try:
                candidate.unlink()
            except OSError:
                pass


class ChromeProcessManager:
    """Manages a visible, vanilla host Chrome process with a custom user-data-dir."""

    def __init__(
        self,
        *,
        user_data_dir: Path,
        cdp_port: int = 0,
        chrome_path: str | None = None,
    ) -> None:
        self.user_data_dir = Path(user_data_dir).expanduser().resolve(strict=False)
        self.screenshot_dir = self.user_data_dir / "screenshots"
        self.cdp_port = cdp_port if cdp_port > 0 else _pick_free_port()
        self.chrome_exe = _find_chrome_executable(chrome_path)
        self._proc: subprocess.Popen[bytes] | None = None

    @property
    def browser_url(self) -> str:
        return f"http://127.0.0.1:{self.cdp_port}"

    def is_running(self) -> bool:
        return _cdp_endpoint_alive(self.cdp_port, timeout=0.5)

    def ensure_running(self) -> bool:
        """Ensure vanilla host Chrome is running on ``self.cdp_port``.

        Returns ``True`` if Chrome was newly launched (or relaunched), ``False``
        if it was already alive.
        """
        if self.is_running():
            return False

        self.user_data_dir.mkdir(parents=True, exist_ok=True)
        self.screenshot_dir.mkdir(parents=True, exist_ok=True)

        # Clean up any stale Chrome holding this specific profile directory.
        _terminate_profile_chrome_processes(self.user_data_dir)
        _cleanup_stale_profile_locks(self.user_data_dir)

        cmd = [
            self.chrome_exe,
            f"--user-data-dir={self.user_data_dir}",
            f"--remote-debugging-port={self.cdp_port}",
            *_CHROME_VANILLA_ARGS,
            "about:blank",
        ]
        logger.info("Launching vanilla host Chrome on CDP port %d (%s)", self.cdp_port, self.user_data_dir)
        self._proc = subprocess.Popen(
            cmd,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

        deadline = time.monotonic() + _CDP_STARTUP_TIMEOUT_SECONDS
        while time.monotonic() < deadline:
            if _cdp_endpoint_alive(self.cdp_port, timeout=0.5):
                return True
            if self._proc.poll() is not None:
                # Chrome launcher stub may hand off or exit; give DevTools a moment
                # before failing.
                time.sleep(0.3)
                if _cdp_endpoint_alive(self.cdp_port, timeout=0.5):
                    return True
                raise RuntimeError(
                    f"Chrome exited unexpectedly (code {self._proc.returncode}) "
                    f"before CDP endpoint {self.browser_url} became ready."
                )
            time.sleep(0.2)

        raise RuntimeError(
            f"Timed out waiting for Chrome CDP endpoint at {self.browser_url}."
        )

    def close(self) -> None:
        _terminate_profile_chrome_processes(self.user_data_dir)
        if self._proc is not None:
            try:
                self._proc.wait(timeout=3)
            except Exception:
                pass
            self._proc = None


class HostBrowserProxy:
    """Bridges Streamable HTTP MCP clients to ``chrome-devtools-mcp`` with click pacing."""

    def __init__(
        self,
        *,
        chrome: ChromeProcessManager,
        click_delay_min: float,
        click_delay_max: float,
        package_spec: str = "chrome-devtools-mcp@latest",
        extra_mcp_args: tuple[str, ...] = (
            "--no-usage-statistics",
            "--no-performance-crux",
            "--no-category-performance",
            "--no-category-memory",
            "--no-devtools-comments",
        ),
    ) -> None:
        self.chrome = chrome
        self.click_delay_min = click_delay_min
        self.click_delay_max = click_delay_max
        self.package_spec = package_spec
        self.extra_mcp_args = extra_mcp_args
        self.npx_exe = _find_npx_executable()

        self._lock = asyncio.Lock()
        self._bridge_task: asyncio.Task[None] | None = None
        self._bridge_queue: asyncio.Queue[
            tuple[str, Any, asyncio.Future[Any]] | None
        ] | None = None
        self._cached_tools: list[types.Tool] | None = None

        self._page_origins: dict[int, str] = {}
        self._selected_page_id: int | None = None
        self._last_action_at: dict[str, float] = {}

    def _build_stdio_params(self) -> StdioServerParameters:
        self.chrome.screenshot_dir.mkdir(parents=True, exist_ok=True)
        return StdioServerParameters(
            command=self.npx_exe,
            args=[
                "-y",
                self.package_spec,
                "--browserUrl",
                self.chrome.browser_url,
                "--workspace",
                str(self.chrome.screenshot_dir),
                *self.extra_mcp_args,
            ],
            env={
                **os.environ,
                "CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS": "1",
            },
        )

    async def _bridge_loop(
        self,
        queue: asyncio.Queue[tuple[str, Any, asyncio.Future[Any]] | None],
    ) -> None:
        """Single-task owner for ``stdio_client`` / ``ClientSession``.

        Keeping enter and exit of anyio task groups inside this single task
        prevents cross-task cancel-scope errors across HTTP requests.
        """
        pending: tuple[str, Any, asyncio.Future[Any]] | None = None
        while True:
            item = pending if pending is not None else await queue.get()
            pending = None
            if item is None:
                return

            op, payload, fut = item
            if op == "restart":
                if not fut.done():
                    fut.set_result(None)
                continue

            try:
                async with stdio_client(self._build_stdio_params()) as (
                    read_stream,
                    write_stream,
                ):
                    async with ClientSession(read_stream, write_stream) as session:
                        await session.initialize()
                        current: tuple[str, Any, asyncio.Future[Any]] | None = (op, payload, fut)
                        while current is not None:
                            cur_op, cur_payload, cur_fut = current
                            if cur_op == "restart":
                                if not cur_fut.done():
                                    cur_fut.set_result(None)
                                break
                            try:
                                if cur_op == "list_tools":
                                    res = await session.list_tools()
                                elif cur_op == "call_tool":
                                    tool_name, tool_args = cur_payload
                                    res = await session.call_tool(tool_name, tool_args)
                                else:
                                    raise ValueError(f"unknown bridge op: {cur_op}")
                                if not cur_fut.done():
                                    cur_fut.set_result(res)
                            except Exception as exc:
                                if not cur_fut.done():
                                    cur_fut.set_exception(exc)
                                break
                            nxt = await queue.get()
                            if nxt is None:
                                return
                            current = nxt
            except Exception as exc:
                if not fut.done():
                    fut.set_exception(exc)

    def _ensure_bridge_started(self) -> asyncio.Queue[tuple[str, Any, asyncio.Future[Any]] | None]:
        if self._bridge_task is None or self._bridge_task.done():
            self._bridge_queue = asyncio.Queue()
            self._bridge_task = asyncio.create_task(self._bridge_loop(self._bridge_queue))
        assert self._bridge_queue is not None
        return self._bridge_queue

    async def _send_bridge(self, op: str, payload: Any = None) -> Any:
        queue = self._ensure_bridge_started()
        fut: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        await queue.put((op, payload, fut))
        return await fut

    async def list_tools(self) -> list[types.Tool]:
        async with self._lock:
            if self._cached_tools is not None:
                return list(self._cached_tools)
            result = await self._send_bridge("list_tools")
            self._cached_tools = list(result.tools)
            return list(self._cached_tools)

    def _extract_page_id(self, arguments: dict[str, Any]) -> int | None:
        raw = arguments.get("pageId")
        if raw is None:
            return self._selected_page_id
        try:
            return int(raw)
        except (TypeError, ValueError):
            return self._selected_page_id

    def _resolve_site_key(self, tool_name: str, arguments: dict[str, Any]) -> str | None:
        page_id = self._extract_page_id(arguments)
        url = arguments.get("url")
        if isinstance(url, str) and url.strip():
            return _site_key_from_url(url, page_id)
        if page_id is not None:
            if page_id in self._page_origins:
                return self._page_origins[page_id]
            return f"page:{page_id}"
        if self._selected_page_id is not None:
            return self._page_origins.get(
                self._selected_page_id, f"page:{self._selected_page_id}"
            )
        return "browser:default"

    def _should_rate_limit(self, tool_name: str, arguments: dict[str, Any]) -> bool:
        if self.click_delay_max <= 0.0:
            return False
        if tool_name in _CLICK_TOOLS:
            return True
        if tool_name == "new_page":
            url = arguments.get("url")
            return isinstance(url, str) and bool(url.strip()) and url.strip() != "about:blank"
        if tool_name == "navigate_page":
            nav_type = str(arguments.get("type") or "").strip().lower()
            if nav_type in ("back", "forward"):
                return False
            return True
        return False

    def _update_pages_from_result(self, result: types.CallToolResult) -> None:
        """Parse ``## Pages`` sections emitted by chrome-devtools-mcp to track tab origins."""
        for item in result.content:
            text = getattr(item, "text", None)
            if not isinstance(text, str) or "## Pages" not in text:
                continue
            in_pages = False
            parsed_any = False
            seen_ids: set[int] = set()
            for line in text.splitlines():
                stripped = line.strip()
                if stripped == "## Pages":
                    in_pages = True
                    continue
                if in_pages:
                    if stripped.startswith("## "):
                        break
                    match = _PAGE_LINE_RE.match(line)
                    if not match:
                        continue
                    parsed_any = True
                    pid = int(match.group(1))
                    url = match.group(2)
                    selected = bool(match.group(3))
                    seen_ids.add(pid)
                    origin = _site_key_from_url(url, pid)
                    if origin:
                        self._page_origins[pid] = origin
                    if selected:
                        self._selected_page_id = pid
            if parsed_any:
                for stale_id in list(self._page_origins):
                    if stale_id not in seen_ids:
                        self._page_origins.pop(stale_id, None)
                        self._last_action_at.pop(f"page:{stale_id}", None)

    async def _wait_for_click_delay_locked(self, site_key: str | None) -> None:
        if not site_key or self.click_delay_max <= 0.0:
            return
        last_at = self._last_action_at.get(site_key)
        if last_at is None:
            return
        target_delay = random.uniform(self.click_delay_min, self.click_delay_max)
        remaining = target_delay - (time.monotonic() - last_at)
        if remaining > 0.0:
            logger.debug(
                "Pausing %.2fs before next action on %s (target %.2fs)",
                remaining,
                site_key,
                target_delay,
            )
            await asyncio.sleep(remaining)

    def _record_action_timestamp(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        site_key: str | None,
    ) -> None:
        if self.click_delay_max <= 0.0:
            return
        if tool_name not in _RATE_LIMITED_TOOLS:
            return
        now = time.monotonic()
        if site_key:
            self._last_action_at[site_key] = now
        page_id = self._extract_page_id(arguments)
        if page_id is not None:
            final_key = self._page_origins.get(page_id)
            if final_key and (final_key == site_key or not final_key.startswith("page:")):
                self._last_action_at[final_key] = now

    async def call_tool(
        self, name: str, arguments: dict[str, Any] | None
    ) -> types.CallToolResult:
        args = dict(arguments or {})
        async with self._lock:
            chrome_relaunched = await asyncio.to_thread(self.chrome.ensure_running)
            if chrome_relaunched:
                self._page_origins.clear()
                self._selected_page_id = None
                self._last_action_at = {
                    k: v for k, v in self._last_action_at.items() if not k.startswith("page:")
                }
                if self._bridge_task is not None and not self._bridge_task.done():
                    await self._send_bridge("restart")

            if name == "select_page":
                pid = self._extract_page_id(args)
                if pid is not None:
                    self._selected_page_id = pid
            elif name == "close_page":
                pid = self._extract_page_id(args)
                if pid is not None:
                    self._page_origins.pop(pid, None)
                    self._last_action_at.pop(f"page:{pid}", None)

            rate_limit = self._should_rate_limit(name, args)
            site_key = self._resolve_site_key(name, args) if rate_limit else None
            if rate_limit:
                await self._wait_for_click_delay_locked(site_key)

            try:
                result = await self._send_bridge("call_tool", (name, args))
            except Exception as exc:
                # If the child stdio transport died or Chrome disconnected, restart once and retry.
                logger.warning("chrome-devtools-mcp call %s failed (%s); restarting bridge", name, exc)
                await asyncio.to_thread(self.chrome.ensure_running)
                result = await self._send_bridge("call_tool", (name, args))

            self._update_pages_from_result(result)
            if name == "navigate_page":
                pid = self._extract_page_id(args)
                url_arg = args.get("url")
                if pid is not None and isinstance(url_arg, str) and url_arg.strip():
                    nav_origin = _site_key_from_url(url_arg, pid)
                    if nav_origin:
                        self._page_origins[pid] = nav_origin
            if name in _NAVIGATION_TOOLS or name in _CLICK_TOOLS:
                self._record_action_timestamp(name, args, site_key)
            return result

    async def shutdown(self) -> None:
        async with self._lock:
            task, self._bridge_task = self._bridge_task, None
            queue, self._bridge_queue = self._bridge_queue, None
            if task is not None and not task.done():
                if queue is not None:
                    await queue.put(None)
                with contextlib.suppress(Exception):
                    await asyncio.wait_for(task, timeout=5.0)
        await asyncio.to_thread(self.chrome.close)


def _transport_security() -> TransportSecuritySettings:
    return TransportSecuritySettings(
        enable_dns_rebinding_protection=True,
        allowed_hosts=list(_ALLOWED_HOST_HEADERS),
        allowed_origins=list(_ALLOWED_ORIGINS),
    )


def build_mcp_server(proxy: HostBrowserProxy) -> Server[Any]:
    @contextlib.asynccontextmanager
    async def _lifespan(_server: Server[Any]) -> AsyncIterator[None]:
        try:
            yield
        finally:
            await proxy.shutdown()

    async def _on_list_tools(
        _ctx: Any, _params: types.PaginatedRequestParams | None
    ) -> types.ListToolsResult:
        tools = await proxy.list_tools()
        return types.ListToolsResult(tools=tools)

    async def _on_call_tool(
        _ctx: Any, params: types.CallToolRequestParams
    ) -> types.CallToolResult:
        return await proxy.call_tool(params.name, params.arguments)

    return Server(
        name="host-browser",
        instructions=_SERVER_INSTRUCTIONS,
        lifespan=_lifespan,
        on_list_tools=_on_list_tools,
        on_call_tool=_on_call_tool,
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="host-browser-proxy",
        description=(
            "Host-side vanilla CDP Chrome + chrome-devtools-mcp proxy with per-origin "
            "click/navigation delays and Streamable HTTP /mcp for Docker Sandboxes."
        ),
    )
    parser.add_argument(
        "--host",
        type=_parse_host,
        default=DEFAULT_HOST,
        help="Loopback host to bind the MCP HTTP server to (default: 127.0.0.1)",
    )
    parser.add_argument(
        "--port",
        type=_parse_port,
        default=None,
        metavar="PORT",
        help=f"MCP HTTP port on the host (default: $HOST_BROWSER_PORT or {DEFAULT_PORT})",
    )
    parser.add_argument(
        "--cdp-port",
        type=lambda v: _parse_port(v, allow_zero=True),
        default=None,
        metavar="PORT",
        help="Chrome --remote-debugging-port on 127.0.0.1 (default: auto-pick free port)",
    )
    parser.add_argument(
        "--user-data-dir",
        type=Path,
        default=None,
        metavar="DIR",
        help=(
            "Persistent Chrome profile directory (default: "
            "$HOST_BROWSER_USER_DATA_DIR or ~/.host-browser-mcp/browser)"
        ),
    )
    parser.add_argument(
        "--chrome-path",
        default=None,
        metavar="PATH",
        help="Explicit path to Chrome executable (auto-detected by default)",
    )
    parser.add_argument(
        "--click-delay-min",
        type=_parse_non_negative_float,
        default=None,
        metavar="SECONDS",
        help=(
            "Minimum random pause in seconds between consecutive clicks/navigations on the "
            f"same origin (default: $HOST_BROWSER_CLICK_DELAY_MIN or {DEFAULT_CLICK_DELAY_MIN:g})"
        ),
    )
    parser.add_argument(
        "--click-delay-max",
        type=_parse_non_negative_float,
        default=None,
        metavar="SECONDS",
        help=(
            "Maximum random pause in seconds between consecutive clicks/navigations on the "
            f"same origin (default: $HOST_BROWSER_CLICK_DELAY_MAX or {DEFAULT_CLICK_DELAY_MAX:g})"
        ),
    )
    parser.add_argument(
        "--stdio",
        action="store_true",
        help="Serve MCP over stdio instead of Streamable HTTP",
    )
    return parser


def main(argv: list[str] | None = None) -> None:
    parser = build_parser()
    args = parser.parse_args(argv)
    port = args.port if args.port is not None else _default_port_from_env()
    cdp_port = args.cdp_port if args.cdp_port is not None else _default_cdp_port_from_env()
    user_data_dir = args.user_data_dir or _default_user_data_dir()
    try:
        click_delay_min, click_delay_max = _resolve_click_delays(
            args.click_delay_min, args.click_delay_max
        )
    except ValueError as exc:
        parser.error(str(exc))

    chrome = ChromeProcessManager(
        user_data_dir=user_data_dir,
        cdp_port=cdp_port,
        chrome_path=args.chrome_path,
    )
    proxy = HostBrowserProxy(
        chrome=chrome,
        click_delay_min=click_delay_min,
        click_delay_max=click_delay_max,
    )
    server = build_mcp_server(proxy)

    if args.stdio:
        from mcp.server.stdio import stdio_server

        async def _run_stdio() -> None:
            async with stdio_server() as (read_stream, write_stream):
                await server.run(
                    read_stream,
                    write_stream,
                    server.create_initialization_options(),
                )

        asyncio.run(_run_stdio())
        return

    if _port_in_use(args.host, port):
        print(f"Host browser proxy port {args.host}:{port} is already in use.", file=sys.stderr)
        raise SystemExit(1)

    import uvicorn

    host_disp = f"[{args.host}]" if ":" in args.host else args.host
    print(f"Host browser MCP proxy: http://{host_disp}:{port}{MCP_PATH}", flush=True)
    print(f"Persistent Chrome state: {chrome.user_data_dir} (CDP {chrome.browser_url})", flush=True)
    if click_delay_max > 0.0:
        print(
            f"Click/navigation delay per website: {click_delay_min:g}-{click_delay_max:g}s",
            flush=True,
        )
    else:
        print("Click/navigation delay per website: disabled", flush=True)
    print("Vanilla Chrome launches on the host on the first browser tool call.", flush=True)

    app = server.streamable_http_app(
        streamable_http_path=MCP_PATH,
        transport_security=_transport_security(),
        host=args.host,
    )
    try:
        uvicorn.run(app, host=args.host, port=port, log_level="warning")
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
