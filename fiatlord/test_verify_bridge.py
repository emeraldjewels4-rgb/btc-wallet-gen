#!/usr/bin/env python3
"""Focused tests for verify_bridge.py's mint-log reconciliation.

    python3 test_verify_bridge.py
    python3 -m pytest -q test_verify_bridge.py

The RPC is a fake: eth_getLogs answers from a fixed log list and eth_blockNumber
returns a fixed height. No network access is used. Covers ERC-20 Transfer and
ERC-1155 TransferSingle, a wrong total, an on-chain mint missing from the
record, and records with and without a deployment block.
"""
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import verify_bridge as vb

ADDRESS = "0x" + "11" * 20
ZERO = "0x" + "00" * 32
RECIPIENT = "0x" + "00" * 12 + "ab" * 20
OPERATOR = "0x" + "00" * 12 + "cd" * 20
OTHER = "0x" + "00" * 12 + "ef" * 20


def tx_hash(number):
    return "0x" + f"{number:064x}"


def transfer_log(tx, amount, block, sender=ZERO):
    return {
        "address": ADDRESS,
        "blockNumber": hex(block),
        "transactionHash": tx,
        "topics": [vb.TRANSFER_TOPIC, sender, RECIPIENT],
        "data": "0x" + f"{amount:064x}",
    }


def transfer_single_log(tx, value, block, token_id=7):
    return {
        "address": ADDRESS,
        "blockNumber": hex(block),
        "transactionHash": tx,
        "topics": [vb.TRANSFER_SINGLE_TOPIC, OPERATOR, ZERO, RECIPIENT],
        "data": "0x" + f"{token_id:064x}" + f"{value:064x}",
    }


def receipt(tx, block=100):
    return {"tx": tx, "block": hex(block), "status": "0x1"}


class FakeRpc:
    """Answer eth_getLogs from a fixed log list and record every call."""

    def __init__(self, logs):
        self.logs = logs
        self.calls = []

    def __call__(self, url, timeout, method, params):
        self.calls.append((method, params))
        if method == "eth_getLogs":
            query = params[0]
            low = int(query["fromBlock"], 16)
            high = int(query["toBlock"], 16)
            return [log for log in self.logs if self._matches(log, query, low, high)]
        if method == "eth_blockNumber":
            return hex(10_000)
        raise AssertionError(f"unexpected RPC method {method}")

    @staticmethod
    def _matches(log, query, low, high):
        if log["address"].lower() != query["address"].lower():
            return False
        if not low <= int(log["blockNumber"], 16) <= high:
            return False
        wanted = query.get("topics") or []
        have = log["topics"]
        if len(wanted) > len(have):
            return False
        for index, topic in enumerate(wanted):
            if topic is not None and have[index].lower() != topic.lower():
                return False
        return True


class TestReconcileMinted(unittest.TestCase):
    def setUp(self):
        self.original_rpc = vb.rpc

    def tearDown(self):
        vb.rpc = self.original_rpc

    def run_reconcile(self, row, mints, logs):
        fake = FakeRpc(logs)
        vb.rpc = fake
        findings = []
        result = vb.reconcile_minted("http://fake-rpc", 1, ADDRESS, row, mints, findings)
        return result, findings, fake

    def test_matching_total(self):
        tx = tx_hash(1)
        result, findings, fake = self.run_reconcile(
            {"mintedPerChain": "1000", "mints": [tx], "block": 90},
            [receipt(tx, 100)],
            [transfer_log(tx, 1000, 100)],
        )
        self.assertEqual(findings, [])
        self.assertTrue(result["matches"])
        self.assertEqual(result["event"], "ERC-20 Transfer from the zero address")
        self.assertEqual(result["totalWei"], "1000")
        self.assertEqual(result["transactions"], 1)
        self.assertEqual(result["fromBlock"], 90)
        self.assertEqual(result["toBlock"], 100)
        scans = [call[1][0]["topics"] for call in fake.calls if call[0] == "eth_getLogs"]
        self.assertEqual(
            {tuple(topics) for topics in scans},
            {tuple(spec["topics"]) for spec in vb.MINT_EVENTS},
        )
        self.assertEqual(len(result["tried"]), len(vb.MINT_EVENTS))

    def test_transfer_single_matches_the_value_word(self):
        tx = tx_hash(6)
        result, findings, _ = self.run_reconcile(
            {"mintedPerChain": "700", "mints": [tx], "block": 90},
            [receipt(tx, 100)],
            [
                # Before the scanned range and from a non-zero sender: both
                # must be excluded, or the Transfer scan would not total 0.
                transfer_log(tx_hash(98), 999, 80),
                transfer_log(tx_hash(99), 555, 100, sender=OTHER),
                transfer_single_log(tx, 700, 100, token_id=7),
            ],
        )
        self.assertEqual(findings, [])
        self.assertTrue(result["matches"])
        self.assertEqual(result["event"], "ERC-1155 TransferSingle from the zero address")
        self.assertEqual(result["totalWei"], "700")
        self.assertEqual(result["transactions"], 1)
        tried = {entry["signature"]: entry for entry in result["tried"]}
        self.assertEqual(tried["Transfer(address,address,uint256)"]["totalWei"], "0")

    def test_wrong_total_is_reported(self):
        tx = tx_hash(2)
        result, findings, _ = self.run_reconcile(
            {"mintedPerChain": "999", "mints": [tx], "block": 90},
            [receipt(tx, 100)],
            [transfer_log(tx, 1000, 100)],
        )
        self.assertFalse(result["matches"])
        message = " ".join(findings)
        self.assertIn("totals 1000 wei", message)
        self.assertIn("record says 999 wei", message)

    def test_unlisted_mint_is_reported(self):
        first, second = tx_hash(3), tx_hash(4)
        result, findings, _ = self.run_reconcile(
            {"mintedPerChain": "1000", "mints": [first], "block": 90},
            [receipt(first, 100)],
            [transfer_log(first, 500, 100), transfer_log(second, 500, 100)],
        )
        self.assertFalse(result["matches"])
        message = " ".join(findings)
        self.assertIn("not in the record", message)
        self.assertIn(second, message)

    def test_no_deployment_block_uses_the_mint_block(self):
        tx = tx_hash(5)
        result, findings, _ = self.run_reconcile(
            {"mintedPerChain": "1000", "mints": [tx]},
            [receipt(tx, 5000)],
            [transfer_log(tx, 1000, 5000)],
        )
        self.assertEqual(findings, [])
        self.assertTrue(result["matches"])
        self.assertEqual(result["fromBlock"], 5000)
        self.assertEqual(result["toBlock"], 5000)

    def test_zero_mint_with_a_deployment_block(self):
        result, findings, fake = self.run_reconcile(
            {"mintedPerChain": "0", "mints": [], "block": 90},
            [],
            [],
        )
        self.assertEqual(findings, [])
        self.assertTrue(result["matches"])
        self.assertEqual(result["event"], "no mint logs (zero minted)")
        self.assertEqual(result["fromBlock"], 90)
        self.assertEqual(result["toBlock"], 10_000)
        self.assertTrue(any(call[0] == "eth_blockNumber" for call in fake.calls))

    def test_no_deployment_block_without_mints_is_refused(self):
        result, findings, fake = self.run_reconcile(
            {"mintedPerChain": "0", "mints": []},
            [],
            [],
        )
        self.assertIsNone(result)
        self.assertTrue(any(
            "cannot scan without a deployment block" in message
            for message in findings
        ))
        self.assertEqual(fake.calls, [])


class TestRedact(unittest.TestCase):
    def test_userinfo_and_query_are_removed(self):
        self.assertEqual(
            vb.redact("https://user:secret@rpc.example/path?apikey=secret"),
            "https://rpc.example",
        )

    def test_port_is_kept(self):
        self.assertEqual(vb.redact("http://rpc.example:8545/key"), "http://rpc.example:8545")

    def test_unparseable_url(self):
        self.assertEqual(vb.redact("not a url"), "(unparseable url)")


if __name__ == "__main__":
    unittest.main(verbosity=2)
