"""Bloody Jupyter Remote Protocol (BJRP v1) host daemon, client, and SSH tunnel.

Wire format (matches `src/remote/protocol.blood`):
  Header (8 bytes): `[4-byte big-endian u32 payload_len][1-byte u8 msg_type][3-byte reserved]`
  Payload: JSON UTF-8 bytes or raw PNG bytes (`MSG_PNG_BLOB`).
"""

from __future__ import annotations

import atexit
import base64
import hmac
import json
import os
import platform
import secrets
import shutil
import socket
import struct
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from .lite_worker import PersistentSession, format_wrangler_legacy_text, run_wrangler_on_df
from .lite_wrangler_v3 import active_wrangler_engine, execute_wrangler_v3


BJRP_HEADER_STRUCT = struct.Struct(">IB3x")
BJRP_HEADER_LEN = 8
BJRP_MAX_PAYLOAD = 64 * 1024 * 1024
BJRP_DEFAULT_BIND = "127.0.0.1"
BJRP_DEFAULT_PORT = 8942

# Message types
MSG_AUTH_REQ = 0x01
MSG_AUTH_OK = 0x02
MSG_AUTH_ERR = 0x03

MSG_FS_LIST = 0x10
MSG_FS_READ = 0x11
MSG_FS_WRITE = 0x12
MSG_FS_OP = 0x13

MSG_EXEC_REQ = 0x20
MSG_EXEC_STREAM = 0x21
MSG_EXEC_DONE = 0x22
MSG_PNG_BLOB = 0x23
MSG_INTERRUPT = 0x24

MSG_WRANGLE_REQ = 0x30
MSG_WRANGLE_RES = 0x31

MSG_VARS_REQ = 0x40
MSG_VARS_RES = 0x41


def generate_token() -> str:
    """Generate a cryptographically random 32-hex-char session token prefixed with `bj_`."""
    return "bj_" + secrets.token_hex(16)


def verify_token(expected: str, provided: str) -> bool:
    """Constant-time session token verification."""
    return hmac.compare_digest(expected.encode("utf-8"), provided.encode("utf-8"))


def encode_frame(msg_type: int, payload: bytes) -> bytes:
    """Encode an 8-byte BJRP v1 header followed by payload bytes."""
    if len(payload) > BJRP_MAX_PAYLOAD:
        raise ValueError(f"BJRP payload too large: {len(payload)} bytes")
    return BJRP_HEADER_STRUCT.pack(len(payload), msg_type) + payload


def encode_json_frame(msg_type: int, obj: Dict[str, Any]) -> bytes:
    return encode_frame(msg_type, json.dumps(obj).encode("utf-8"))


def decode_header(data: bytes) -> Tuple[int, int]:
    """Decode an 8-byte header into `(payload_len, msg_type)`."""
    if len(data) < BJRP_HEADER_LEN:
        raise ValueError(f"Short BJRP header: got {len(data)} bytes")
    payload_len, msg_type = BJRP_HEADER_STRUCT.unpack(data[:BJRP_HEADER_LEN])
    if payload_len > BJRP_MAX_PAYLOAD:
        raise ValueError(f"BJRP payload exceeds limit: {payload_len}")
    return payload_len, msg_type


def _recv_exact(sock: socket.socket, n: int) -> Optional[bytes]:
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            return None
        buf.extend(chunk)
    return bytes(buf)


def recv_frame(sock: socket.socket) -> Optional[Tuple[int, bytes]]:
    """Receive one complete BJRP v1 frame `(msg_type, payload)` from a TCP socket."""
    hdr = _recv_exact(sock, BJRP_HEADER_LEN)
    if hdr is None:
        return None
    payload_len, msg_type = decode_header(hdr)
    if payload_len == 0:
        return msg_type, b""
    payload = _recv_exact(sock, payload_len)
    if payload is None:
        return None
    return msg_type, payload


def send_frame(sock: socket.socket, msg_type: int, payload: bytes) -> None:
    sock.sendall(encode_frame(msg_type, payload))


def send_json(sock: socket.socket, msg_type: int, obj: Dict[str, Any]) -> None:
    send_frame(sock, msg_type, json.dumps(obj).encode("utf-8"))


def resolve_safe_path(root: Path, rel: str) -> Path:
    """Resolve `rel` safely inside `root`, rejecting directory traversal escapes."""
    root_resolved = root.resolve()
    rel_clean = (rel or "").replace("\\", "/").lstrip("/")
    if rel_clean.startswith(".."):
        raise PermissionError("Path traversal outside workspace root denied.")
    target = (root_resolved / rel_clean).resolve()
    try:
        target.relative_to(root_resolved)
    except ValueError as exc:
        raise PermissionError(f"Path outside workspace root denied: {rel}") from exc
    return target


def config_path() -> Path:
    return Path.home() / ".bloody-jupyter" / "config.json"


def load_saved_hosts() -> List[Dict[str, Any]]:
    p = config_path()
    if not p.is_file():
        return []
    try:
        cfg = json.loads(p.read_text(encoding="utf-8"))
        hosts = cfg.get("saved_hosts", [])
        return hosts if isinstance(hosts, list) else []
    except Exception:
        return []


def save_host_entry(target: str, token: str = "", direct: bool = False) -> None:
    p = config_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    cfg: Dict[str, Any] = {}
    if p.is_file():
        try:
            cfg = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            cfg = {}
    hosts = cfg.get("saved_hosts", [])
    if not isinstance(hosts, list):
        hosts = []
    hosts = [h for h in hosts if h.get("target") != target]
    hosts.insert(0, {"target": target, "token": token, "direct": direct})
    cfg["saved_hosts"] = hosts[:12]
    p.write_text(json.dumps(cfg, indent=2), encoding="utf-8")


def find_free_local_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def parse_target(target: str, default_port: int = BJRP_DEFAULT_PORT) -> Tuple[str, int, bool]:
    """Return `(host_or_ssh_target, port, is_ssh_user_host)`."""
    t = target.strip()
    if "@" in t:
        return t, default_port, True
    if ":" in t:
        host, port_s = t.rsplit(":", 1)
        try:
            return host.strip(), int(port_s.strip()), False
        except ValueError:
            pass
    return t, default_port, False


class SshTunnel:
    """Manages an automatic `ssh -N -L <local>:127.0.0.1:<remote> user@host` tunnel."""

    def __init__(self, ssh_target: str, remote_port: int = BJRP_DEFAULT_PORT) -> None:
        self.ssh_target = ssh_target
        self.remote_port = remote_port
        self.local_port = find_free_local_port()
        self.proc: Optional[subprocess.Popen[Any]] = None

    def start(self, timeout: float = 12.0) -> Tuple[str, int]:
        cmd = [
            "ssh",
            "-N",
            "-L",
            f"{self.local_port}:127.0.0.1:{self.remote_port}",
            self.ssh_target,
        ]
        kwargs: Dict[str, Any] = {}
        if os.name == "nt":
            kwargs["creationflags"] = 0x08000000
        self.proc = subprocess.Popen(cmd, **kwargs)
        atexit.register(self.stop)

        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                raise RuntimeError(f"SSH tunnel exited prematurely (code {self.proc.returncode}).")
            try:
                with socket.create_connection(("127.0.0.1", self.local_port), timeout=0.4):
                    return "127.0.0.1", self.local_port
            except OSError:
                time.sleep(0.15)
        raise TimeoutError(f"Timed out waiting for SSH tunnel to {self.ssh_target}")

    def stop(self) -> None:
        if self.proc is not None and self.proc.poll() is None:
            try:
                self.proc.terminate()
                self.proc.wait(timeout=3)
            except Exception:
                try:
                    self.proc.kill()
                except Exception:
                    pass
        self.proc = None

    def __enter__(self) -> Tuple[str, int]:
        return self.start()

    def __exit__(self, *_exc: Any) -> None:
        self.stop()


class BJRPHost:
    """Headless BJRP v1 TCP server hosting a persistent Python workspace."""

    def __init__(
        self,
        bind_ip: str = BJRP_DEFAULT_BIND,
        port: int = BJRP_DEFAULT_PORT,
        token: Optional[str] = None,
        workspace_root: Optional[str] = None,
        lite_mode: bool = False,
    ) -> None:
        self.bind_ip = bind_ip
        self.port = port
        self.token = token or generate_token()
        self.workspace_root = Path(workspace_root or os.getcwd()).resolve()
        self.lite_mode = lite_mode
        self.session = PersistentSession(cwd=str(self.workspace_root))
        self._stop = threading.Event()
        self._sock: Optional[socket.socket] = None

    def startup_banner(self) -> str:
        mode = "Lite Host (single-worker)" if self.lite_mode else "Host"
        sub = "bloody jupyter lite cloud" if self.lite_mode else "bloody jupyter cloud"
        return (
            f"Bloody Jupyter v0.3.3 — Headless {mode}\n"
            f"Listening on {self.bind_ip}:{self.port}\n"
            f"Workspace:     {self.workspace_root}\n"
            f"Session Token: {self.token}\n\n"
            f"Connect via SSH tunnel (recommended):\n"
            f"  {sub} user@<vm-host> --token {self.token}\n\n"
            f"Connect directly:\n"
            f"  {sub} {self.bind_ip}:{self.port} --token {self.token} --direct\n"
        )

    def _handle_fs_list(self, req: Dict[str, Any]) -> Dict[str, Any]:
        sub = req.get("path", "")
        target = resolve_safe_path(self.workspace_root, sub)
        if not target.is_dir():
            return {"ok": False, "error": f"Not a directory: {sub}"}
        entries = []
        for entry in sorted(target.iterdir(), key=lambda e: (not e.is_dir(), e.name.lower())):
            if entry.name.startswith(".") or entry.name == "__pycache__":
                continue
            rel = str(entry.relative_to(self.workspace_root)).replace("\\", "/")
            entries.append({"name": entry.name, "rel": rel, "is_dir": entry.is_dir()})
        return {"ok": True, "root": str(self.workspace_root), "path": sub, "entries": entries}

    def _handle_fs_read(self, req: Dict[str, Any]) -> Dict[str, Any]:
        rel = req.get("path", "")
        target = resolve_safe_path(self.workspace_root, rel)
        if not target.is_file():
            return {"ok": False, "error": f"File not found: {rel}"}
        return {"ok": True, "path": rel, "content": target.read_text(encoding="utf-8", errors="replace")}

    def _handle_fs_write(self, req: Dict[str, Any]) -> Dict[str, Any]:
        rel = req.get("path", "")
        target = resolve_safe_path(self.workspace_root, rel)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(str(req.get("content", "")), encoding="utf-8")
        return {"ok": True, "path": rel}

    def _handle_fs_op(self, req: Dict[str, Any]) -> Dict[str, Any]:
        op = req.get("op", "")
        rel = req.get("path", "")
        target = resolve_safe_path(self.workspace_root, rel)
        if op == "mkdir":
            target.mkdir(parents=True, exist_ok=True)
            return {"ok": True, "path": rel}
        if op == "touch":
            target.parent.mkdir(parents=True, exist_ok=True)
            if not target.exists():
                if target.suffix.lower() == ".ipynb":
                    nb = {"cells": [{"cell_type": "code", "execution_count": None, "metadata": {}, "outputs": [], "source": []}], "metadata": {}, "nbformat": 4, "nbformat_minor": 5}
                    target.write_text(json.dumps(nb, indent=1), encoding="utf-8")
                else:
                    target.write_text("", encoding="utf-8")
            return {"ok": True, "path": rel}
        if op == "rename":
            dst = resolve_safe_path(self.workspace_root, req.get("dst", ""))
            os.rename(target, dst)
            return {"ok": True, "path": req.get("dst", "")}
        if op == "delete":
            if target.is_dir():
                shutil.rmtree(target)
            elif target.exists():
                target.unlink()
            return {"ok": True}
        return {"ok": False, "error": f"Unknown fs op: {op}"}

    def _handle_client(self, conn: socket.socket) -> None:
        authed = False
        with conn:
            while not self._stop.is_set():
                frame = recv_frame(conn)
                if frame is None:
                    break
                msg_type, payload = frame
                try:
                    req = json.loads(payload.decode("utf-8")) if payload else {}
                except Exception as exc:
                    send_json(conn, MSG_AUTH_ERR, {"ok": False, "error": f"Bad JSON: {exc}"})
                    continue

                if msg_type == MSG_AUTH_REQ:
                    provided = str(req.get("token", ""))
                    if verify_token(self.token, provided):
                        authed = True
                        send_json(
                            conn,
                            MSG_AUTH_OK,
                            {
                                "ok": True,
                                "hostname": socket.gethostname(),
                                "os": f"{platform.system()} {platform.release()}",
                                "python": platform.python_version(),
                                "wrangler_engine": active_wrangler_engine() if self.lite_mode else "pandas",
                                "workspace": str(self.workspace_root),
                                "lite_mode": self.lite_mode,
                            },
                        )
                    else:
                        send_json(conn, MSG_AUTH_ERR, {"ok": False, "error": "Invalid session token"})
                    continue

                if not authed:
                    send_json(conn, MSG_AUTH_ERR, {"ok": False, "error": "Authentication required"})
                    continue

                try:
                    if msg_type == MSG_FS_LIST:
                        send_json(conn, MSG_FS_LIST, self._handle_fs_list(req))
                    elif msg_type == MSG_FS_READ:
                        send_json(conn, MSG_FS_READ, self._handle_fs_read(req))
                    elif msg_type == MSG_FS_WRITE:
                        send_json(conn, MSG_FS_WRITE, self._handle_fs_write(req))
                    elif msg_type == MSG_FS_OP:
                        send_json(conn, MSG_FS_OP, self._handle_fs_op(req))
                    elif msg_type == MSG_EXEC_REQ:
                        res = self.session.execute(
                            req.get("code", ""),
                            cell_type=req.get("cell_type", "code"),
                            cwd=str(self.workspace_root),
                        )
                        if res.get("stdout"):
                            send_json(conn, MSG_EXEC_STREAM, {"stream": "stdout", "text": res["stdout"]})
                        if res.get("stderr"):
                            send_json(conn, MSG_EXEC_STREAM, {"stream": "stderr", "text": res["stderr"]})
                        for fp in res.get("png_paths", []):
                            try:
                                png_bytes = Path(fp).read_bytes()
                                send_frame(conn, MSG_PNG_BLOB, png_bytes)
                            except OSError:
                                pass
                        send_json(conn, MSG_EXEC_DONE, res)
                    elif msg_type == MSG_INTERRUPT:
                        send_json(conn, MSG_EXEC_DONE, {"ok": True, "interrupted": True})
                    elif msg_type == MSG_WRANGLE_REQ:
                        if self.lite_mode and ("steps" in req or "code_target" in req):
                            target_var = req.get("var_name", "df")
                            obj = eval(target_var, self.session.ns)
                            wres = execute_wrangler_v3(
                                obj,
                                var_name=target_var,
                                steps=req.get("steps", []),
                                filter_text=req.get("filter", ""),
                                page=int(req.get("page", 0) or 0),
                                page_size=int(req.get("page_size", 50) or 50),
                                col_offset=int(req.get("col_offset", 0) or 0),
                                code_target=req.get("code_target", "pandas"),
                                do_export=bool(req.get("do_export", False)),
                                chart_cols=req.get("chart_cols"),
                            )
                        else:
                            wres = self.session.wrangle(
                                req.get("var_name", "df"),
                                filter_text=req.get("filter", ""),
                                page=int(req.get("page", 0) or 0),
                                flags=req.get("flags", ""),
                            )
                            wres["legacy_text"] = format_wrangler_legacy_text(wres)
                        send_json(conn, MSG_WRANGLE_RES, wres)
                    elif msg_type == MSG_VARS_REQ:
                        vlist = self.session.inspect_vars()
                        send_json(conn, MSG_VARS_RES, {"ok": True, "vars": vlist, "text": self.session.format_vars_text()})
                    else:
                        send_json(conn, MSG_EXEC_DONE, {"ok": False, "error": f"Unsupported msg_type: {msg_type:#x}"})
                except PermissionError as exc:
                    send_json(conn, msg_type, {"ok": False, "error": str(exc)})
                except Exception as exc:
                    send_json(conn, msg_type, {"ok": False, "error": str(exc)})

    def serve_forever(self, print_banner: bool = True) -> None:
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind((self.bind_ip, self.port))
        self.port = int(srv.getsockname()[1])
        srv.listen(1 if self.lite_mode else 16)
        srv.settimeout(0.5)
        self._sock = srv
        if print_banner:
            sys.stdout.write(self.startup_banner() + "\n")
            sys.stdout.flush()
        try:
            while not self._stop.is_set():
                try:
                    conn, _ = srv.accept()
                except socket.timeout:
                    continue
                if self.lite_mode:
                    self._handle_client(conn)
                else:
                    t = threading.Thread(target=self._handle_client, args=(conn,), daemon=True)
                    t.start()
        except KeyboardInterrupt:
            pass
        finally:
            srv.close()

    def stop(self) -> None:
        self._stop.set()
        if self._sock is not None:
            try:
                self._sock.close()
            except OSError:
                pass


class BJRPClient:
    """Synchronous BJRP v1 client for CLI verification, bridge RPC, and tests."""

    def __init__(self, host: str, port: int, token: str, timeout: float = 30.0) -> None:
        self.host = host
        self.port = port
        self.token = token
        self.timeout = timeout
        self.sock: Optional[socket.socket] = None
        self.server_info: Dict[str, Any] = {}

    def connect(self) -> Dict[str, Any]:
        self.sock = socket.create_connection((self.host, self.port), timeout=self.timeout)
        self.sock.settimeout(self.timeout)
        send_json(self.sock, MSG_AUTH_REQ, {"token": self.token})
        frame = recv_frame(self.sock)
        if frame is None:
            raise ConnectionError("Server closed connection during AUTH.")
        mtype, payload = frame
        data = json.loads(payload.decode("utf-8"))
        if mtype != MSG_AUTH_OK:
            raise PermissionError(data.get("error", "Authentication failed"))
        self.server_info = data
        return data

    def close(self) -> None:
        if self.sock is not None:
            try:
                self.sock.close()
            except OSError:
                pass
            self.sock = None

    def _assert_sock(self) -> socket.socket:
        if self.sock is None:
            raise ConnectionError("BJRPClient is not connected.")
        return self.sock

    def execute(self, code: str, cell_type: str = "code") -> Dict[str, Any]:
        sock = self._assert_sock()
        send_json(sock, MSG_EXEC_REQ, {"code": code, "cell_type": cell_type})
        streams: List[Dict[str, str]] = []
        pngs: List[bytes] = []
        while True:
            frame = recv_frame(sock)
            if frame is None:
                raise ConnectionError("Connection lost during execution.")
            mtype, payload = frame
            if mtype == MSG_EXEC_STREAM:
                streams.append(json.loads(payload.decode("utf-8")))
            elif mtype == MSG_PNG_BLOB:
                pngs.append(payload)
            elif mtype == MSG_EXEC_DONE:
                res = json.loads(payload.decode("utf-8"))
                res["streams"] = streams
                res["png_blobs_count"] = len(pngs)
                res["png_blobs"] = [base64.b64encode(b).decode("ascii") for b in pngs]
                return res

    def fs_list(self, path: str = "") -> Dict[str, Any]:
        sock = self._assert_sock()
        send_json(sock, MSG_FS_LIST, {"path": path})
        frame = recv_frame(sock)
        return json.loads(frame[1].decode("utf-8")) if frame else {"ok": False}

    def fs_read(self, path: str) -> Dict[str, Any]:
        sock = self._assert_sock()
        send_json(sock, MSG_FS_READ, {"path": path})
        frame = recv_frame(sock)
        return json.loads(frame[1].decode("utf-8")) if frame else {"ok": False}

    def fs_write(self, path: str, content: str) -> Dict[str, Any]:
        sock = self._assert_sock()
        send_json(sock, MSG_FS_WRITE, {"path": path, "content": content})
        frame = recv_frame(sock)
        return json.loads(frame[1].decode("utf-8")) if frame else {"ok": False}

    def wrangle(self, var_name: str, filter_text: str = "", page: int = 0, flags: str = "") -> Dict[str, Any]:
        sock = self._assert_sock()
        send_json(sock, MSG_WRANGLE_REQ, {"var_name": var_name, "filter": filter_text, "page": page, "flags": flags})
        frame = recv_frame(sock)
        return json.loads(frame[1].decode("utf-8")) if frame else {"ok": False}

    def vars(self) -> Dict[str, Any]:
        sock = self._assert_sock()
        send_json(sock, MSG_VARS_REQ, {})
        frame = recv_frame(sock)
        return json.loads(frame[1].decode("utf-8")) if frame else {"ok": False}
