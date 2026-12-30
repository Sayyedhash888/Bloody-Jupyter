"""Unit and integration tests for Bloody Jupyter v0.3.3 dual-backend & Data Wrangler v3."""

from __future__ import annotations

import json
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "python"))

from bloody_jupyter import bjrp, cli
from bloody_jupyter.lite_worker import PersistentSession
from bloody_jupyter.lite_wrangler_v3 import (
    active_wrangler_engine,
    execute_wrangler_v3,
    generate_multi_target_code,
)


class TestDualBackendMetadata(unittest.TestCase):
    def test_pyproject_keeps_base_deps_lean_and_defines_lite_host_extra(self) -> None:
        text = (ROOT / "pyproject.toml").read_text(encoding="utf-8")
        self.assertIn('version = "0.3.5"', text)
        self.assertIn("[project.optional-dependencies]", text)
        self.assertIn("lite-host = [", text)
        self.assertIn('"polars>=1.0"', text)
        self.assertIn('"duckdb>=1.0"', text)
        self.assertIn('"pyarrow>=15.0"', text)
        deps_section = text.split("dependencies = [", 1)[1].split("]", 1)[0]
        self.assertNotIn("polars", deps_section)
        self.assertNotIn("duckdb", deps_section)
        self.assertNotIn("pyarrow", deps_section)

    def test_cli_version(self) -> None:
        self.assertEqual(cli.VERSION, "0.3.5")


class TestBJRPWireProtocol(unittest.TestCase):
    def test_frame_encode_decode_roundtrip(self) -> None:
        payload = json.dumps({"token": "bj_test"}).encode("utf-8")
        frame = bjrp.encode_frame(bjrp.MSG_AUTH_REQ, payload)
        self.assertEqual(len(frame), 8 + len(payload))
        plen, mtype = bjrp.decode_header(frame[:8])
        self.assertEqual(plen, len(payload))
        self.assertEqual(mtype, bjrp.MSG_AUTH_REQ)
        self.assertEqual(frame[5:8], b"\x00\x00\x00")

    def test_constant_time_token_auth(self) -> None:
        tok = bjrp.generate_token()
        self.assertTrue(tok.startswith("bj_"))
        self.assertEqual(len(tok), 35)
        self.assertTrue(bjrp.verify_token(tok, tok))
        self.assertFalse(bjrp.verify_token(tok, "bj_" + "0" * 32))
        self.assertFalse(bjrp.verify_token(tok, "wrong"))

    def test_safe_path_blocks_traversal(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            self.assertEqual(bjrp.resolve_safe_path(root, "sub/a.ipynb"), (root / "sub" / "a.ipynb").resolve())
            with self.assertRaises(PermissionError):
                bjrp.resolve_safe_path(root, "../secret.txt")
            with self.assertRaises(PermissionError):
                bjrp.resolve_safe_path(root, "a/../../secret.txt")

    def test_host_client_end_to_end(self) -> None:
        import os

        orig_cwd = os.getcwd()
        with tempfile.TemporaryDirectory() as td:
            host = bjrp.BJRPHost(bind_ip="127.0.0.1", port=0, workspace_root=td, lite_mode=True)
            t = threading.Thread(target=host.serve_forever, kwargs={"print_banner": False}, daemon=True)
            t.start()
            # Wait for ephemeral port bind
            deadline = time.monotonic() + 3.0
            while host.port == 0 and time.monotonic() < deadline:
                time.sleep(0.02)

            # Wrong token fails
            bad = bjrp.BJRPClient("127.0.0.1", host.port, "bj_wrong")
            with self.assertRaises(PermissionError):
                bad.connect()
            bad.close()

            # Valid token succeeds and preserves state across EXEC_REQ
            cli_conn = bjrp.BJRPClient("127.0.0.1", host.port, host.token)
            try:
                info = cli_conn.connect()
                self.assertTrue(info["ok"])
                self.assertIn("wrangler_engine", info)

                r1 = cli_conn.execute("x = 42")
                self.assertTrue(r1["ok"])
                r2 = cli_conn.execute("x + 8")
                self.assertTrue(r2["ok"])
                self.assertEqual(r2["result"], "50")

                v = cli_conn.vars()
                self.assertTrue(v["ok"])
                self.assertTrue(any(row["name"] == "x" for row in v["vars"]))

                w = cli_conn.fs_write("hello.py", "print('hi')\n")
                self.assertTrue(w["ok"])
                rd = cli_conn.fs_read("hello.py")
                self.assertTrue(rd["ok"])
                self.assertIn("print('hi')", rd["content"])
                ls = cli_conn.fs_list()
                self.assertTrue(any(e["name"] == "hello.py" for e in ls["entries"]))
            finally:
                cli_conn.close()
                host.stop()
                t.join(timeout=2)
                os.chdir(orig_cwd)


class TestPersistentWorkerAndWranglerV3(unittest.TestCase):
    def test_persistent_session_state_and_sql(self) -> None:
        sess = PersistentSession()
        r1 = sess.execute("import pandas as pd\ndf_sql = pd.DataFrame({'city': ['Jaipur', 'Delhi'], 'score': [10, 20]})")
        self.assertTrue(r1["ok"], r1["stderr"])
        r2 = sess.execute("SELECT city, score FROM df_sql WHERE score > 15", cell_type="sql")
        self.assertTrue(r2["ok"], r2["stderr"])
        self.assertIn("Delhi", r2["output"])

    def test_wrangler_v3_step_stack_diffs_health_and_multi_target_code(self) -> None:
        import pandas as pd

        df = pd.DataFrame(
            {
                "city": [" Jaipur ", "Delhi", "Jaipur", "Mumbai"],
                "age": [25.0, None, 35.0, 45.0],
                "const_col": [1, 1, 1, 1],
                "age_dup": [25.0, 30.0, 35.0, 45.0],
            }
        )
        steps = [
            {"op": "trim", "enabled": True},
            {"op": "fill_na", "params": {"strategy": "median"}, "enabled": True},
            {"op": "scale_minmax", "col": "age", "enabled": True},
        ]
        res = execute_wrangler_v3(
            df,
            var_name="df",
            steps=steps,
            page=0,
            page_size=50,
            code_target="polars",
        )
        self.assertTrue(res["ok"])
        self.assertIn(active_wrangler_engine(), res["engine"])
        self.assertTrue(len(res["cell_diffs"]) > 0)
        self.assertIn("polars", res["code_polars"])
        self.assertIn("df_w =", res["code_pandas"])
        self.assertIn("SELECT", res["code_sql"])
        self.assertTrue(any(a["kind"] == "constant" for a in res["health_alerts"]))
        self.assertIn("kind", res["chart"])

        # Inline SQL filter
        sql_res = execute_wrangler_v3(df, var_name="df", filter_text="SELECT * FROM df WHERE const_col = 1")
        self.assertTrue(sql_res["ok"])
        self.assertEqual(sql_res["rows_count"], 4)

    def test_multi_target_codegen_includes_all_three(self) -> None:
        codes = generate_multi_target_code(
            "sales",
            [
                {"op": "drop_na", "enabled": True},
                {"op": "one_hot", "enabled": True},
                {"op": "dedup", "enabled": True},
            ],
        )
        self.assertIn("dropna()", codes["pandas"])
        self.assertIn("drop_nulls()", codes["polars"])
        self.assertIn("SELECT DISTINCT *", codes["sql"])


if __name__ == "__main__":
    unittest.main()
