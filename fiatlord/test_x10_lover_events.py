#!/usr/bin/env python3
"""Focused tests for x10_lover_events.py.

    python test_x10_lover_events.py
    python -m pytest -q test_x10_lover_events.py

Covers log decoding (Transfer / RewardPaid / OperatorTransfer), topic0 handling,
resume from finalized_block and last_indexed_block, and the --dry-run path. No
RPC, database, or network access is used.
"""
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import x10_lover_events as ev


TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
REWARD_TOPIC = "0xe2403640ba68fed3a2f88b7557551d1993f84b99bb10ff833f0cf8db0c5e0486"
OP_TRANSFER_TOPIC = "0x721095e2ec15219dd833a9c2e53432eb3d20a40ccba7a7ed3ffcb2c19b0fcf5b"

FROM_ADDR = "0x" + "a" * 40
TO_ADDR = "0x" + "b" * 40
RECIPIENT = "0x" + "c" * 40
AMOUNT = 12345


def make_log(topic, topics_extra, data_amount=AMOUNT):
    topics = [topic] + topics_extra
    return {
        "topics": topics,
        "data": hex(data_amount),
        "transactionHash": "0x" + "1" * 64,
        "blockNumber": "0x64",
        "logIndex": "0x2",
    }


class TestDecodeLog(unittest.TestCase):
    def test_transfer(self):
        log = make_log(TRANSFER_TOPIC, [
            "0x000000000000000000000000" + FROM_ADDR[2:],
            "0x000000000000000000000000" + TO_ADDR[2:],
        ])
        ev_decoded = ev.decode_log(log)
        self.assertIsNotNone(ev_decoded)
        self.assertEqual(ev_decoded["event_name"], "Transfer")
        self.assertEqual(ev_decoded["from_address"], FROM_ADDR)
        self.assertEqual(ev_decoded["to_address"], TO_ADDR)
        self.assertEqual(ev_decoded["amount"], AMOUNT)
        self.assertEqual(ev_decoded["block_number"], 100)
        # Transfer is not flagged net_of_fee (the flag targets RewardPaid/OperatorTransfer).
        self.assertEqual(ev_decoded["log_index"], 2)

    def test_reward_paid(self):
        log = make_log(REWARD_TOPIC, [
            "0x000000000000000000000000" + RECIPIENT[2:],
        ])
        ev_decoded = ev.decode_log(log)
        self.assertIsNotNone(ev_decoded)
        self.assertEqual(ev_decoded["event_name"], "RewardPaid")
        self.assertIsNone(ev_decoded["from_address"])
        self.assertEqual(ev_decoded["to_address"], RECIPIENT)
        self.assertEqual(ev_decoded["amount"], AMOUNT)
        # RewardPaid amounts are net of the 66.6666 bps fee.
        self.assertTrue(ev_decoded["net_of_fee"])

    def test_operator_transfer(self):
        log = make_log(OP_TRANSFER_TOPIC, [
            "0x000000000000000000000000" + FROM_ADDR[2:],
            "0x000000000000000000000000" + TO_ADDR[2:],
        ])
        ev_decoded = ev.decode_log(log)
        self.assertIsNotNone(ev_decoded)
        self.assertEqual(ev_decoded["event_name"], "OperatorTransfer")
        self.assertEqual(ev_decoded["from_address"], FROM_ADDR)
        self.assertEqual(ev_decoded["to_address"], TO_ADDR)
        # OperatorTransfer amounts are net of the 66.6666 bps fee.
        self.assertTrue(ev_decoded["net_of_fee"])

    def test_unknown_topic_returns_none(self):
        log = make_log("0x" + "f" * 64, [])
        self.assertIsNone(ev.decode_log(log))

    def test_empty_topics_returns_none(self):
        self.assertIsNone(ev.decode_log({"topics": []}))

    def test_topic0_case_insensitive(self):
        # TOPICS keys are lowercase; input topic in mixed case should still match.
        log = make_log(TRANSFER_TOPIC.upper(), [
            "0x000000000000000000000000" + FROM_ADDR[2:],
            "0x000000000000000000000000" + TO_ADDR[2:],
        ])
        # decode_log lowercases topics[0], so mixed case must resolve.
        self.assertEqual(ev.decode_log(log)["event_name"], "Transfer")

    def test_topics_map_has_three_events(self):
        self.assertEqual(set(ev.TOPICS.values()), {"Transfer", "RewardPaid", "OperatorTransfer"})
        self.assertEqual(len(ev.TOPICS), 3)


class TestResume(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.state_path = Path(self.tmpdir.name) / "state.json"
        # redirect module global
        self._orig_state = ev.STATE_FILE
        ev.STATE_FILE = self.state_path

    def tearDown(self):
        ev.STATE_FILE = self._orig_state
        self.tmpdir.cleanup()

    def test_load_state_missing_returns_empty(self):
        self.assertEqual(ev.load_state(), {})

    def test_save_and_load_state(self):
        ev.save_state({"last_indexed_block": 42, "contract": "0x1"})
        loaded = ev.load_state()
        self.assertEqual(loaded["last_indexed_block"], 42)

    def test_resume_uses_finalized_block_plus_one(self):
        ev.save_state({"last_indexed_block": 100, "finalized_block": 90})
        # Mock RPC + fetch + DB so main() runs without network.
        with mock.patch.object(ev, "rpc_call", return_value="0x68") as rpc, \
             mock.patch.object(ev, "fetch_logs", return_value=[]) as fetch, \
             mock.patch.object(ev, "db_connect") as db, \
             mock.patch.object(ev, "ensure_table"), \
             mock.patch.object(ev, "save_state") as save, \
             mock.patch("sys.argv", ["x10_lover_events.py"]):
            # provide env
            with mock.patch.dict("os.environ", {"LOVER_RPC_URL": "http://x", "LOVER_CONTRACT_ADDRESS": "0x1"}):
                # suppress stdout noise
                buf = io.StringIO()
                with mock.patch("sys.stdout", buf):
                    ev.main()
        # rpc called for eth_blockNumber
        self.assertTrue(rpc.called)
        # fetch_logs starts after the finalized block, not after the indexed tip
        self.assertTrue(fetch.called)
        args, kwargs = fetch.call_args
        self.assertEqual(args[2], 91)
        # save_state advances finalized to 92 and last indexed to 104 (0x68)
        self.assertTrue(save.called)
        saved = save.call_args[0][0]
        self.assertEqual(saved["last_indexed_block"], 104)
        self.assertEqual(saved["finalized_block"], 92)

    def test_saved_finalized_block_changes_the_next_run(self):
        ev.save_state({"last_indexed_block": 100, "finalized_block": 90})
        with mock.patch.object(ev, "rpc_call", side_effect=["0x68", "0x6e"]), \
             mock.patch.object(ev, "fetch_logs", return_value=[]) as fetch, \
             mock.patch.object(ev, "db_connect"), \
             mock.patch.object(ev, "ensure_table"), \
             mock.patch("sys.argv", ["x10_lover_events.py"]):
            with mock.patch.dict("os.environ", {"LOVER_RPC_URL": "http://x", "LOVER_CONTRACT_ADDRESS": "0x1"}):
                buf = io.StringIO()
                with mock.patch("sys.stdout", buf):
                    ev.main()
                    ev.main()
        starts = [call.args[2] for call in fetch.call_args_list]
        self.assertEqual(starts, [91, 93])
        state = ev.load_state()
        self.assertEqual(state["last_indexed_block"], 110)
        self.assertEqual(state["finalized_block"], 98)

    def test_from_block_overrides_stored_finalized_block(self):
        ev.save_state({"last_indexed_block": 100, "finalized_block": 90})
        with mock.patch.object(ev, "rpc_call", return_value="0x68"), \
             mock.patch.object(ev, "fetch_logs", return_value=[]) as fetch, \
             mock.patch.object(ev, "db_connect"), \
             mock.patch.object(ev, "ensure_table"), \
             mock.patch.object(ev, "save_state"), \
             mock.patch("sys.argv", ["x10_lover_events.py", "--from-block", "50"]):
            with mock.patch.dict("os.environ", {"LOVER_RPC_URL": "http://x", "LOVER_CONTRACT_ADDRESS": "0x1"}):
                buf = io.StringIO()
                with mock.patch("sys.stdout", buf):
                    ev.main()
        self.assertTrue(fetch.called)
        args, _ = fetch.call_args
        self.assertEqual(args[2], 50)

    def test_resume_zero_finalized_block_reprocesses_from_start(self):
        ev.save_state({"last_indexed_block": 100, "finalized_block": 0})
        with mock.patch.object(ev, "rpc_call", return_value="0x68"), \
             mock.patch.object(ev, "fetch_logs", return_value=[]) as fetch, \
             mock.patch.object(ev, "db_connect"), \
             mock.patch.object(ev, "ensure_table"), \
             mock.patch.object(ev, "save_state"), \
             mock.patch("sys.argv", ["x10_lover_events.py"]):
            with mock.patch.dict("os.environ", {"LOVER_RPC_URL": "http://x", "LOVER_CONTRACT_ADDRESS": "0x1"}):
                buf = io.StringIO()
                with mock.patch("sys.stdout", buf):
                    ev.main()
        self.assertTrue(fetch.called)
        args, kwargs = fetch.call_args
        self.assertEqual(args[2], 1)

    def test_resume_legacy_state_uses_last_indexed_plus_one(self):
        ev.save_state({"last_indexed_block": 100})
        # Mock RPC + fetch + DB so main() runs without network.
        with mock.patch.object(ev, "rpc_call", return_value="0x68"), \
             mock.patch.object(ev, "fetch_logs", return_value=[]) as fetch, \
             mock.patch.object(ev, "db_connect"), \
             mock.patch.object(ev, "ensure_table"), \
             mock.patch.object(ev, "save_state"), \
             mock.patch("sys.argv", ["x10_lover_events.py"]):
            with mock.patch.dict("os.environ", {"LOVER_RPC_URL": "http://x", "LOVER_CONTRACT_ADDRESS": "0x1"}):
                buf = io.StringIO()
                with mock.patch("sys.stdout", buf):
                    ev.main()
        self.assertTrue(fetch.called)
        args, kwargs = fetch.call_args
        self.assertEqual(args[2], 101)


class TestDryRun(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.state_path = Path(self.tmpdir.name) / "state.json"
        self._orig_state = ev.STATE_FILE
        ev.STATE_FILE = self.state_path

    def tearDown(self):
        ev.STATE_FILE = self._orig_state
        self.tmpdir.cleanup()

    def test_dry_run_does_not_touch_db_and_prints_events(self):
        sample_log = {
            "topics": [TRANSFER_TOPIC,
                       "0x000000000000000000000000" + "a" * 40,
                       "0x000000000000000000000000" + "b" * 40],
            "data": hex(999),
            "transactionHash": "0x" + "2" * 64,
            "blockNumber": "0xa",
            "logIndex": "0x0",
        }
        with mock.patch.object(ev, "rpc_call", return_value="0xa") as rpc, \
             mock.patch.object(ev, "fetch_logs", return_value=[sample_log]) as fetch, \
             mock.patch.object(ev, "db_connect") as db, \
             mock.patch.object(ev, "ensure_table") as ensure, \
             mock.patch.object(ev, "insert_events") as insert, \
             mock.patch.object(ev, "save_state") as save, \
             mock.patch("sys.argv", ["x10_lover_events.py", "--dry-run", "--from-block", "5"]):
            with mock.patch.dict("os.environ", {"LOVER_RPC_URL": "http://x", "LOVER_CONTRACT_ADDRESS": "0x1"}):
                buf = io.StringIO()
                with mock.patch("sys.stdout", buf):
                    ev.main()
        # DB never touched
        db.assert_not_called()
        ensure.assert_not_called()
        insert.assert_not_called()
        # state not saved in dry-run
        save.assert_not_called()
        out = buf.getvalue()
        self.assertIn("Transfer", out)
        self.assertIn("999", out)

    def test_dry_run_with_deploy_block_default(self):
        # No state, but LOVER_DEPLOY_BLOCK set -> uses it as from_block.
        with mock.patch.dict("os.environ", {"LOVER_RPC_URL": "http://x",
                                           "LOVER_CONTRACT_ADDRESS": "0x1",
                                           "LOVER_DEPLOY_BLOCK": "7"}):
            with mock.patch.object(ev, "rpc_call", return_value="0x10"), \
                 mock.patch.object(ev, "fetch_logs", return_value=[]) as fetch, \
                 mock.patch.object(ev, "db_connect"), \
                 mock.patch.object(ev, "ensure_table"), \
                 mock.patch.object(ev, "save_state"), \
                 mock.patch("sys.argv", ["x10_lover_events.py", "--dry-run"]):
                buf = io.StringIO()
                with mock.patch("sys.stdout", buf):
                    ev.main()
        self.assertTrue(fetch.called)
        args, _ = fetch.call_args
        self.assertEqual(args[2], 7)


class TestResolveDeployBlock(unittest.TestCase):
    def test_env_var_wins(self):
        with mock.patch.dict("os.environ", {"LOVER_DEPLOY_BLOCK": "42"}):
            self.assertEqual(ev.resolve_deploy_block(), 42)

    def test_no_source_returns_none(self):
        with mock.patch.dict("os.environ", {}, clear=True):
            # ensure no stray env
            for k in ("LOVER_DEPLOY_BLOCK", "LOVER_DEPLOYMENTS_DIR"):
                import os
                os.environ.pop(k, None)
            self.assertIsNone(ev.resolve_deploy_block())


if __name__ == "__main__":
    unittest.main(verbosity=2)
