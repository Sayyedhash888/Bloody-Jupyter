"""Hardening tests for BJRP v1: live streaming, real interrupts, reconnect/reattach, and security."""

from __future__ import annotations

import os
import stat
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "python"))

from bloody_jupyter import __version__, bjrp


def _start_host(workspace: str, lite_mode: bool = True) -> tuple[bjrp.BJRPHost, threading.Thread]:
    host = bjrp.BJRPHost(bind_ip="127.0.0.1", port=0, workspace_root=workspace, lite_mode=lite_mode)
    t = threading.Thread(target=host.serve_forever, kwargs={"print_banner": False}, daemon=True)
    t.start()
    deadline = time.monotonic() + 3.0
    while host.port == 0 and time.monotonic() < deadline:
        time.sleep(0.02)
    return host, t


class TestBJRPHardening(unittest.TestCase):
    def test_banner_version_worker_label_and_direct_warning(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            host = bjrp.BJRPHost(bind_ip="127.0.0.1", port=0, workspace_root=td, lite_mode=False)
            banner = host.startup_banner()
            self.assertIn(f"v{__version__}", banner)
            self.assertIn("worker", banner.lower())
            self.assertIn("not full ipykernel", banner)
            self.assertIn("UNENCRYPTED", banner)

    def test_save_host_entry_permissions_and_atomic(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            cfg = Path(td) / ".bloody-jupyter" / "config.json"
            with mock.patch.object(bjrp, "config_path", return_value=cfg):
                bjrp.save_host_entry("user@gpu-box", token="bj_secret_123", direct=False)
                self.assertTrue(cfg.is_file())
                if os.name == "posix":
                    file_mode = stat.S_IMODE(cfg.stat().st_mode)
                    dir_mode = stat.S_IMODE(cfg.parent.stat().st_mode)
                    self.assertEqual(file_mode, 0o600)
                    self.assertEqual(dir_mode, 0o700)
                loaded = bjrp.load_saved_hosts()
                self.assertEqual(len(loaded), 1)
                self.assertEqual(loaded[0]["target"], "user@gpu-box")
                # Ensure no leftover temp files
                self.assertEqual([p.name for p in cfg.parent.iterdir()], ["config.json"])

    def test_fs_write_atomic_and_safe_wrangle_lookup(self) -> None:
        orig_cwd = os.getcwd()
        with tempfile.TemporaryDirectory() as td:
            host, t = _start_host(td, lite_mode=True)
            cli = bjrp.BJRPClient("127.0.0.1", host.port, host.token)
            try:
                info = cli.connect()
                self.assertEqual(info["kernel_type"], "persistent_python_worker")
                self.assertIn("interrupt", info["capabilities"])
                self.assertIn("job_attach", info["capabilities"])

                # Atomic write leaves no temp files behind
                w = cli.fs_write("notes.txt", "alpha")
                self.assertTrue(w["ok"])
                self.assertEqual((Path(td) / "notes.txt").read_text(encoding="utf-8"), "alpha")
                self.assertEqual([p.name for p in Path(td).iterdir()], ["notes.txt"])

                # Wrangler v3 rejects arbitrary expressions instead of calling eval()
                bjrp.send_json(
                    cli._assert_sock(),
                    bjrp.MSG_WRANGLE_REQ,
                    {"var_name": "__import__('os').listdir('.')", "steps": []},
                )
                frame = bjrp.recv_frame(cli._assert_sock())
                self.assertIsNotNone(frame)
                mtype, payload = frame  # type: ignore[misc]
                self.assertEqual(mtype, bjrp.MSG_WRANGLE_RES)
                self.assertIn(b"Invalid variable name", payload)
            finally:
                cli.close()
                host.stop()
                t.join(timeout=2)
                os.chdir(orig_cwd)

    def test_live_streaming_arrives_before_cell_completes(self) -> None:
        orig_cwd = os.getcwd()
        with tempfile.TemporaryDirectory() as td:
            host, t = _start_host(td, lite_mode=True)
            cli = bjrp.BJRPClient("127.0.0.1", host.port, host.token, timeout=10.0)
            try:
                cli.connect()
                events: list[tuple[float, str, str]] = []
                t0 = time.monotonic()

                def _on_stream(stream_name: str, text: str) -> None:
                    events.append((time.monotonic() - t0, stream_name, text))

                res = cli.execute(
                    "import time, sys\n"
                    "print('tick-1', flush=True)\n"
                    "time.sleep(0.35)\n"
                    "print('err-1', file=sys.stderr, flush=True)\n"
                    "print('tick-2', flush=True)\n",
                    on_stream=_on_stream,
                )
                self.assertTrue(res["ok"], res.get("stderr"))
                joined_out = "".join(txt for _, s, txt in events if s == "stdout")
                joined_err = "".join(txt for _, s, txt in events if s == "stderr")
                self.assertIn("tick-1", joined_out)
                self.assertIn("tick-2", joined_out)
                self.assertIn("err-1", joined_err)
                # First tick must arrive meaningfully before the final tick
                t_first = next(ts for ts, _, txt in events if "tick-1" in txt)
                t_last = next(ts for ts, _, txt in events if "tick-2" in txt)
                self.assertGreaterEqual(t_last - t_first, 0.25)
            finally:
                cli.close()
                host.stop()
                t.join(timeout=2)
                os.chdir(orig_cwd)

    def test_real_interrupt_preserves_state(self) -> None:
        orig_cwd = os.getcwd()
        with tempfile.TemporaryDirectory() as td:
            host, t = _start_host(td, lite_mode=True)
            cli = bjrp.BJRPClient("127.0.0.1", host.port, host.token, timeout=10.0)
            ctrl = bjrp.BJRPClient("127.0.0.1", host.port, host.token, timeout=5.0)
            try:
                cli.connect()
                ctrl.connect()

                # Idle interrupt honestly reports interrupted=False
                idle = ctrl.interrupt()
                self.assertTrue(idle["ok"])
                self.assertFalse(idle["interrupted"])
                self.assertEqual(idle["status"], "idle")

                # Preserve state before long cell
                self.assertTrue(cli.execute("saved_var = 99")["ok"])

                holder: dict = {}

                def _run_long() -> None:
                    holder["res"] = cli.execute(
                        "import time\n"
                        "for i in range(50):\n"
                        "    time.sleep(0.1)\n"
                    )

                exec_t = threading.Thread(target=_run_long, daemon=True)
                exec_t.start()

                # Wait until job becomes active
                deadline = time.monotonic() + 2.0
                active_id = None
                while time.monotonic() < deadline:
                    st = ctrl.job_status()
                    if st.get("active_job_id"):
                        active_id = st["active_job_id"]
                        break
                    time.sleep(0.03)
                self.assertIsNotNone(active_id)

                ack = ctrl.interrupt(job_id=active_id)
                self.assertTrue(ack["ok"])
                self.assertTrue(ack["interrupted"])

                exec_t.join(timeout=4.0)
                self.assertFalse(exec_t.is_alive())
                self.assertTrue(holder["res"]["interrupted"])
                self.assertFalse(holder["res"]["ok"])

                # Session state survived interrupt
                check = cli.execute("saved_var + 1")
                self.assertTrue(check["ok"])
                self.assertEqual(check["result"], "100")
            finally:
                ctrl.close()
                cli.close()
                host.stop()
                t.join(timeout=2)
                os.chdir(orig_cwd)

    def test_disconnect_and_reattach_replays_output(self) -> None:
        orig_cwd = os.getcwd()
        with tempfile.TemporaryDirectory() as td:
            host, t = _start_host(td, lite_mode=True)
            c1 = bjrp.BJRPClient("127.0.0.1", host.port, host.token, timeout=5.0)
            c2 = bjrp.BJRPClient("127.0.0.1", host.port, host.token, timeout=10.0)
            try:
                c1.connect()
                # Fire EXEC_REQ then immediately drop the socket without reading
                bjrp.send_json(
                    c1._assert_sock(),
                    bjrp.MSG_EXEC_REQ,
                    {
                        "code": (
                            "import time\n"
                            "print('before-drop', flush=True)\n"
                            "time.sleep(0.3)\n"
                            "print('after-drop', flush=True)\n"
                            "42 * 2\n"
                        )
                    },
                )
                time.sleep(0.08)
                c1.close()

                # Reconnect on a brand-new socket and attach to the running/finished job
                c2.connect()
                st = c2.job_status()
                self.assertTrue(st["ok"])
                job_id = st.get("active_job_id") or st.get("latest_job_id")
                self.assertIsNotNone(job_id)

                res = c2.attach_job(job_id=job_id, since_seq=0)
                self.assertTrue(res["ok"], res.get("stderr"))
                self.assertEqual(res["result"], "84")
                stream_text = "".join(ev.get("text", "") for ev in res["streams"])
                self.assertIn("before-drop", stream_text)
                self.assertIn("after-drop", stream_text)
            finally:
                c1.close()
                c2.close()
                host.stop()
                t.join(timeout=2)
                os.chdir(orig_cwd)


if __name__ == "__main__":
    unittest.main()
