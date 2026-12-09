#!/usr/bin/env python3
"""Focused tests for verify_bridge.py.

    python3 test_verify_bridge.py
    python3 -m pytest -q test_verify_bridge.py

The RPC is a fake: eth_getLogs answers from a fixed log list and eth_blockNumber
returns a fixed height. No network access is used. Covers mint-log
reconciliation, verify() success and failures, verify_all_rows() output and
failure messages, endpoint selection by chain name, chain id and shared URL,
and the redaction of endpoint credentials.
"""
import contextlib
import io
import json
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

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


def transfer_log(tx, amount, block, sender=ZERO, address=ADDRESS):
    return {
        "address": address,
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


def chain_receipt(tx, block=100, logs=None):
    return {"status": "0x1", "blockNumber": hex(block), "logs": logs or []}


class FakeChainRpc:
    """Answer the read-only calls verify() makes, from fixed data."""

    def __init__(self, chain_id=1, code="0x6000", receipts=None, logs=None, block_number=10_000):
        self.chain_id = chain_id
        self.code = code
        self.receipts = receipts or {}
        self.logs = logs or []
        self.block_number = block_number
        self.calls = []

    def __call__(self, url, timeout, method, params):
        self.calls.append((url, method, params))
        if method == "eth_chainId":
            return hex(self.chain_id)
        if method == "eth_getCode":
            return self.code
        if method == "eth_getTransactionReceipt":
            return self.receipts.get(params[0])
        if method == "eth_getLogs":
            query = params[0]
            low = int(query["fromBlock"], 16)
            high = int(query["toBlock"], 16)
            return [log for log in self.logs if FakeRpc._matches(log, query, low, high)]
        if method == "eth_blockNumber":
            return hex(self.block_number)
        raise AssertionError(f"unexpected RPC method {method}")


class MultiRpc:
    """Route each endpoint URL to its own FakeChainRpc."""

    def __init__(self, by_url):
        self.by_url = by_url
        self.calls = []

    def __call__(self, url, timeout, method, params):
        self.calls.append((url, method, params))
        return self.by_url[url](url, timeout, method, params)


class TestVerify(unittest.TestCase):
    def setUp(self):
        self.original_rpc = vb.rpc

    def tearDown(self):
        vb.rpc = self.original_rpc

    def test_success_returns_record_and_redacts_endpoint(self):
        tx = tx_hash(1)
        log = transfer_log(tx, 1000, 100)
        fake = FakeChainRpc(receipts={tx: chain_receipt(tx, 100, [log])}, logs=[log])
        vb.rpc = fake
        row = {
            "chain": "doge",
            "chainId": 1,
            "predicted": ADDRESS,
            "mintedPerChain": "1000",
            "mints": [tx],
            "block": 90,
        }
        record, problems = vb.verify(
            ADDRESS, 1, "https://user:secret@rpc.example/path?apikey=secret", 1, row, []
        )
        self.assertEqual(problems, [])
        self.assertIsNotNone(record)
        self.assertEqual(record["chain"], "doge")
        self.assertEqual(record["chainId"], 1)
        self.assertEqual(record["address"], ADDRESS.lower())
        self.assertEqual(record["endpoint"], "https://rpc.example")
        self.assertEqual(record["codeSizeBytes"], 2)
        self.assertEqual(record["mintCount"], 1)
        self.assertTrue(record["mintLogs"]["matches"])
        self.assertTrue(record["record"]["checked"])
        methods = [call[1] for call in fake.calls]
        self.assertIn("eth_chainId", methods)
        self.assertIn("eth_getCode", methods)
        self.assertIn("eth_getTransactionReceipt", methods)

    def test_chain_id_and_code_failures_are_reported(self):
        fake = FakeChainRpc(chain_id=2, code="0x")
        vb.rpc = fake
        row = {
            "chain": "doge",
            "chainId": 1,
            "predicted": ADDRESS,
            "mintedPerChain": "0",
            "mints": [],
            "block": 90,
        }
        record, problems = vb.verify(ADDRESS, 1, "http://rpc.example", 1, row, [])
        self.assertIsNone(record)
        message = " ".join(problems)
        self.assertIn("chain id: endpoint reports 2, expected 1", message)
        self.assertIn("deployment: no contract code", message)

    def test_rpc_error_is_reported(self):
        class FailingRpc:
            def __call__(self, url, timeout, method, params):
                raise vb.RpcError("boom")

        vb.rpc = FailingRpc()
        record, problems = vb.verify(ADDRESS, 1, "http://rpc.example", 1, None, [])
        self.assertIsNone(record)
        self.assertIn("chain id: boom", " ".join(problems))

    def test_record_mismatch_is_reported(self):
        other = "0x" + "44" * 20
        fake = FakeChainRpc()
        vb.rpc = fake
        row = {
            "chain": "doge",
            "chainId": 2,
            "predicted": other,
            "mintedPerChain": "0",
            "mints": [],
            "block": 90,
        }
        record, problems = vb.verify(ADDRESS, 1, "http://rpc.example", 1, row, [])
        self.assertIsNone(record)
        message = " ".join(problems)
        self.assertIn(f"record: predicted address {other} does not match {ADDRESS}", message)
        self.assertIn("record: chainId 2 does not match 1", message)

    def test_failed_receipt_and_missing_bridge_log_are_reported(self):
        first, second = tx_hash(9), tx_hash(10)
        bad_status = {
            "status": "0x0",
            "blockNumber": "0x64",
            "logs": [transfer_log(first, 0, 100)],
        }
        no_bridge_log = {
            "status": "0x1",
            "blockNumber": "0x64",
            "logs": [transfer_log(second, 0, 100, address=OTHER)],
        }
        fake = FakeChainRpc(receipts={first: bad_status, second: no_bridge_log})
        vb.rpc = fake
        row = {
            "chain": "doge",
            "chainId": 1,
            "predicted": ADDRESS,
            "mintedPerChain": "0",
            "mints": [first, second],
            "block": 90,
        }
        record, problems = vb.verify(ADDRESS, 1, "http://rpc.example", 1, row, [])
        self.assertIsNone(record)
        message = " ".join(problems)
        self.assertIn("receipt status '0x0', not success", message)
        self.assertIn(f"receipt has no log emitted by {ADDRESS}", message)

    def test_missing_receipt_is_reported(self):
        tx = tx_hash(2)
        fake = FakeChainRpc()
        vb.rpc = fake
        row = {
            "chain": "doge",
            "chainId": 1,
            "predicted": ADDRESS,
            "mintedPerChain": "1000",
            "mints": [tx],
            "block": 90,
        }
        record, problems = vb.verify(ADDRESS, 1, "http://rpc.example", 1, row, [])
        self.assertIsNone(record)
        self.assertIn("no receipt", " ".join(problems))


class TestVerifyAllRows(unittest.TestCase):
    def setUp(self):
        self.original_rpc = vb.rpc
        self.tmpdir = tempfile.TemporaryDirectory()
        self.record_path = Path(self.tmpdir.name) / "multichain.json"
        self.out_path = Path(self.tmpdir.name) / "verified.json"

    def tearDown(self):
        vb.rpc = self.original_rpc
        self.tmpdir.cleanup()

    def write_record(self, rows):
        self.record_path.write_text(json.dumps({"deployments": rows}), encoding="utf-8")

    def run_rows(self, env, out=None):
        args = types.SimpleNamespace(record=str(self.record_path), out=str(out or self.out_path))
        stdout = io.StringIO()
        stderr = io.StringIO()
        with mock.patch.dict(os.environ, env, clear=True), \
             contextlib.redirect_stdout(stdout), \
             contextlib.redirect_stderr(stderr):
            code = vb.verify_all_rows(args, 1)
        return code, stdout.getvalue(), stderr.getvalue()

    def test_success_writes_output_and_prints_json(self):
        first, second = tx_hash(1), tx_hash(2)
        address2 = "0x" + "22" * 20
        log1 = transfer_log(first, 1000, 100)
        log2 = transfer_log(second, 2000, 100, address=address2)
        url1, url2 = "http://doge.example", "http://lover.example"
        fake = MultiRpc({
            url1: FakeChainRpc(chain_id=1, receipts={first: chain_receipt(first, 100, [log1])}, logs=[log1]),
            url2: FakeChainRpc(chain_id=2, receipts={second: chain_receipt(second, 100, [log2])}, logs=[log2]),
        })
        vb.rpc = fake
        self.write_record([
            {"chain": "doge", "chainId": 1, "predicted": ADDRESS,
             "mintedPerChain": "1000", "mints": [first], "block": 90},
            {"chain": "lover", "chainId": 2, "predicted": address2,
             "mintedPerChain": "2000", "mints": [second], "block": 90},
        ])
        code, stdout, stderr = self.run_rows({
            "BRIDGE_RPC_URL_DOGE": url1,
            "BRIDGE_RPC_URL_LOVER": url2,
        })
        self.assertEqual(code, 0)
        self.assertEqual(stderr, "")
        document = json.loads(stdout)
        self.assertEqual(document["chainsVerified"], 2)
        self.assertEqual([row["chain"] for row in document["chains"]], ["doge", "lover"])
        self.assertTrue(self.out_path.is_file())
        self.assertEqual(json.loads(self.out_path.read_text(encoding="utf-8"))["chainsVerified"], 2)
        self.assertEqual({call[0] for call in fake.calls}, {url1, url2})

    def test_failure_prints_mismatch_and_writes_nothing(self):
        first, second = tx_hash(3), tx_hash(4)
        address2 = "0x" + "33" * 20
        log1 = transfer_log(first, 1000, 100)
        log2 = transfer_log(second, 2000, 100, address=address2)
        url1, url2 = "http://doge.example", "http://lover.example"
        fake = MultiRpc({
            url1: FakeChainRpc(chain_id=1, receipts={first: chain_receipt(first, 100, [log1])}, logs=[log1]),
            url2: FakeChainRpc(chain_id=3, receipts={second: chain_receipt(second, 100, [log2])}, logs=[log2]),
        })
        vb.rpc = fake
        self.write_record([
            {"chain": "doge", "chainId": 1, "predicted": ADDRESS,
             "mintedPerChain": "1000", "mints": [first], "block": 90},
            {"chain": "lover", "chainId": 2, "predicted": address2,
             "mintedPerChain": "2000", "mints": [second], "block": 90},
        ])
        code, stdout, stderr = self.run_rows({
            "BRIDGE_RPC_URL_DOGE": url1,
            "BRIDGE_RPC_URL_LOVER": url2,
        })
        self.assertEqual(code, 1)
        self.assertEqual(stdout, "")
        self.assertIn("mismatch: lover: chain id: endpoint reports 3, expected 2", stderr)
        self.assertIn("nothing written: 1 row(s) failed, 1 row(s) ok", stderr)
        self.assertFalse(self.out_path.exists())

    def test_missing_endpoint_names_variable(self):
        self.write_record([
            {"chain": "doge", "chainId": 1, "predicted": ADDRESS,
             "mintedPerChain": "0", "mints": [], "block": 90},
        ])
        code, stdout, stderr = self.run_rows({})
        self.assertEqual(code, 1)
        self.assertEqual(stdout, "")
        self.assertIn("no endpoint: set BRIDGE_RPC_URL_DOGE or BRIDGE_RPC_URL", stderr)
        self.assertIn("nothing written: 1 row(s) failed, 0 row(s) ok", stderr)
        self.assertFalse(self.out_path.exists())

    def test_empty_record_is_reported(self):
        self.write_record([])
        code, stdout, stderr = self.run_rows({})
        self.assertEqual(code, 1)
        self.assertEqual(stdout, "")
        self.assertIn("mismatch: the record has no bridge rows", stderr)
        self.assertIn("nothing written", stderr)
        self.assertFalse(self.out_path.exists())

    def test_duplicate_chain_is_reported(self):
        tx = tx_hash(7)
        log = transfer_log(tx, 1000, 100)
        url = "http://doge.example"
        vb.rpc = MultiRpc({
            url: FakeChainRpc(chain_id=1, receipts={tx: chain_receipt(tx, 100, [log])}, logs=[log]),
        })
        row = {"chain": "doge", "chainId": 1, "predicted": ADDRESS,
               "mintedPerChain": "1000", "mints": [tx], "block": 90}
        self.write_record([row, dict(row)])
        code, stdout, stderr = self.run_rows({"BRIDGE_RPC_URL_DOGE": url})
        self.assertEqual(code, 1)
        self.assertEqual(stdout, "")
        self.assertIn("mismatch: doge: record: a second row for chain 'doge'", stderr)
        self.assertIn("nothing written: 1 row(s) failed, 1 row(s) ok", stderr)
        self.assertFalse(self.out_path.exists())

    def test_output_write_failure_is_reported(self):
        tx = tx_hash(8)
        log = transfer_log(tx, 1000, 100)
        url = "http://doge.example"
        vb.rpc = MultiRpc({
            url: FakeChainRpc(chain_id=1, receipts={tx: chain_receipt(tx, 100, [log])}, logs=[log]),
        })
        self.write_record([
            {"chain": "doge", "chainId": 1, "predicted": ADDRESS,
             "mintedPerChain": "1000", "mints": [tx], "block": 90},
        ])
        missing = Path(self.tmpdir.name) / "missing" / "verified.json"
        code, stdout, stderr = self.run_rows({"BRIDGE_RPC_URL_DOGE": url}, out=missing)
        self.assertEqual(code, 1)
        self.assertEqual(stdout, "")
        self.assertIn("verified, but the record could not be written", stderr)
        self.assertFalse(missing.exists())

    def test_invalid_row_is_reported(self):
        self.write_record([
            {"chain": "doge", "chainId": "bad", "predicted": "0x1234",
             "mintedPerChain": "0", "mints": [], "block": 90},
        ])
        code, stdout, stderr = self.run_rows({"BRIDGE_RPC_URL_DOGE": "http://doge.example"})
        self.assertEqual(code, 1)
        self.assertEqual(stdout, "")
        self.assertIn("record: predicted address '0x1234' is not a 20-byte 0x address", stderr)
        self.assertIn("record: chainId 'bad' is not a number", stderr)
        self.assertIn("nothing written: 1 row(s) failed, 0 row(s) ok", stderr)
        self.assertFalse(self.out_path.exists())

    def test_missing_record_is_reported(self):
        missing = Path(self.tmpdir.name) / "missing.json"
        args = types.SimpleNamespace(record=str(missing), out=str(self.out_path))
        stdout = io.StringIO()
        stderr = io.StringIO()
        with mock.patch.dict(os.environ, {}, clear=True), \
             contextlib.redirect_stdout(stdout), \
             contextlib.redirect_stderr(stderr):
            code = vb.verify_all_rows(args, 1)
        self.assertEqual(code, 1)
        self.assertEqual(stdout.getvalue(), "")
        self.assertIn(f"mismatch: record file {missing} does not exist", stderr.getvalue())
        self.assertIn("nothing written", stderr.getvalue())
        self.assertFalse(self.out_path.exists())

    def test_chain_id_endpoint_is_used(self):
        tx = tx_hash(5)
        log = transfer_log(tx, 1000, 100)
        url = "http://chain37.example"
        vb.rpc = MultiRpc({
            url: FakeChainRpc(chain_id=37, receipts={tx: chain_receipt(tx, 100, [log])}, logs=[log]),
        })
        self.write_record([
            {"chain": "unknown", "chainId": 37, "predicted": ADDRESS,
             "mintedPerChain": "1000", "mints": [tx], "block": 90},
        ])
        code, stdout, stderr = self.run_rows({"BRIDGE_RPC_URL_37": url})
        self.assertEqual(code, 0)
        self.assertEqual(stderr, "")
        self.assertEqual(json.loads(stdout)["chainsVerified"], 1)

    def test_shared_endpoint_is_used(self):
        tx = tx_hash(6)
        log = transfer_log(tx, 1000, 100)
        url = "http://shared.example"
        vb.rpc = MultiRpc({
            url: FakeChainRpc(chain_id=37, receipts={tx: chain_receipt(tx, 100, [log])}, logs=[log]),
        })
        self.write_record([
            {"chain": "unknown", "chainId": 37, "predicted": ADDRESS,
             "mintedPerChain": "1000", "mints": [tx], "block": 90},
        ])
        code, stdout, stderr = self.run_rows({"BRIDGE_RPC_URL": url})
        self.assertEqual(code, 0)
        self.assertEqual(stderr, "")
        self.assertEqual(json.loads(stdout)["chainsVerified"], 1)


class TestEndpointFor(unittest.TestCase):
    def test_chain_name_and_id_suffixes(self):
        with mock.patch.dict(os.environ, {
            "BRIDGE_RPC_URL_DOGE": "http://doge",
            "BRIDGE_RPC_URL_BASE_SEPOLIA": "http://base",
            "BRIDGE_RPC_URL_37": "http://37",
            "BRIDGE_RPC_URL": "http://shared",
        }, clear=True):
            self.assertEqual(vb.endpoint_for("doge"), "http://doge")
            self.assertEqual(vb.endpoint_for("base-sepolia"), "http://base")
            self.assertEqual(vb.endpoint_for(37), "http://37")
            self.assertIsNone(vb.endpoint_for("missing"))
            self.assertIsNone(vb.endpoint_for(None))


if __name__ == "__main__":
    unittest.main(verbosity=2)
