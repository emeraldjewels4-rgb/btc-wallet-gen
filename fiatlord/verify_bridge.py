#!/usr/bin/env python3
"""Verify a bridge deployment and its mint records against a live chain.

Reads, from the environment:

    BRIDGE_ADDRESS    0x-prefixed 20-byte bridge contract address
    BRIDGE_CHAIN_ID   expected EVM chain id (decimal, or 0x-prefixed hex)
    BRIDGE_RPC_URL    HTTP(S) JSON-RPC endpoint
    BRIDGE_RPC_TIMEOUT  optional, seconds (default 15)

Usage:

    BRIDGE_ADDRESS=0x... BRIDGE_CHAIN_ID=37 BRIDGE_RPC_URL=https://... \\
        python3 verify_bridge.py --record build/multichain.json --chain doge

    ... --out build/verified/doge.json

    To verify every row of a record in one run, leave out --chain:

    BRIDGE_RPC_URL=https://... python3 verify_bridge.py \\
        --record build/multichain.json --out build/verified/multichain.json

    Each row then supplies its own address and chain id. Its endpoint comes
    from BRIDGE_RPC_URL_<CHAIN> (the chain name uppercased, e.g.
    BRIDGE_RPC_URL_DOGE) or BRIDGE_RPC_URL_<CHAINID>, and otherwise from the
    shared BRIDGE_RPC_URL. Every row is checked and the run fails if any single
    row mismatches; the output then lists each chain's result.

What it checks, all by reading:

  1. eth_chainId equals BRIDGE_CHAIN_ID.
  2. eth_getCode at BRIDGE_ADDRESS is not "0x" (the contract is deployed).
  3. When --record/--chain are given, the record row's predicted address and
     chainId equal the environment's.
  4. Every recorded mint transaction has a receipt, status 1, and at least one
     log emitted by the bridge address.
  5. When --record/--chain are given, the minted amount is reconciled against
     the chain, not just the mint transactions. The tool scans the block range
     the record covers for the common mint events emitted by the bridge address,
     and sums the ones that come from the zero address:

         ERC-20    Transfer(address,address,uint256) with topic1 = 0x0
         ERC-1155  TransferSingle(address,address,address,uint256,uint256)
                   with topic2 = 0x0
         ERC-1155  TransferBatch(address,address,address,uint256[],uint256[])
                   with topic2 = 0x0
         ERC-20    Mint(address,uint256) with an indexed recipient

     The row's mintedPerChain must equal one of those sums, or the sum of all
     of them when a bridge uses more than one standard, and the recorded mint
     transactions must be exactly the ones that emitted those logs. The output
     names the event that matched, so a different mint event is easy to spot.

Read-only and quiet: only eth_chainId, eth_getCode, eth_getTransactionReceipt
and eth_getLogs are sent, plus eth_blockNumber when the record's mint
transactions do not put an upper bound on the range. Nothing is printed on
stdout and nothing is written unless every check matches; with --out the file
appears only after the last check passes. In the all-rows mode one row that
mismatches fails the whole run: its reasons are printed on stderr and the exit
status is 1.

Transient HTTP 429 and 5xx answers are retried briefly. A log scan shrinks the
block range only when the endpoint says the range is too wide; a rate limit or
an auth failure is reported as itself, not as a mint mismatch.

The RPC URL is never echoed: it commonly carries an API key, so any output names
only scheme and host.
"""
import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

ADDRESS = re.compile(r"^0x[0-9a-fA-F]{40}$")
TX_HASH = re.compile(r"^[0-9a-fA-F]{64}$")

# Event topics, all computed with keccak256 over the signature. A mint is the
# event with the zero address as `from`; the filter fixes that position.
TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
TRANSFER_SINGLE_TOPIC = "0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62"
TRANSFER_BATCH_TOPIC = "0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb"
MINT_TOPIC = "0x0f6798a560793a54c3bcfe86a93cde1e73087d944c0ea20544137d4121396885"
ZERO_TOPIC = "0x" + "0" * 64

# The mint events this tool understands. `topics` is the eth_getLogs filter;
# None is a wildcard. `amount` says where the minted value sits: first data
# word, second data word (ERC-1155 id then value), or an ABI uint256[] pair.
MINT_EVENTS = (
    {
        "name": "ERC-20 Transfer from the zero address",
        "signature": "Transfer(address,address,uint256)",
        "topic": TRANSFER_TOPIC,
        "topics": [TRANSFER_TOPIC, ZERO_TOPIC],
        "amount": "first",
    },
    {
        "name": "ERC-1155 TransferSingle from the zero address",
        "signature": "TransferSingle(address,address,address,uint256,uint256)",
        "topic": TRANSFER_SINGLE_TOPIC,
        "topics": [TRANSFER_SINGLE_TOPIC, None, ZERO_TOPIC],
        "amount": "second",
    },
    {
        "name": "ERC-1155 TransferBatch from the zero address",
        "signature": "TransferBatch(address,address,address,uint256[],uint256[])",
        "topic": TRANSFER_BATCH_TOPIC,
        "topics": [TRANSFER_BATCH_TOPIC, None, ZERO_TOPIC],
        "amount": "batch",
    },
    {
        "name": "ERC-20 Mint event",
        "signature": "Mint(address,uint256)",
        "topic": MINT_TOPIC,
        "topics": [MINT_TOPIC],
        "amount": "first",
        # The amount is only the first data word when `to` is indexed. A log
        # with no topic1 has a different layout, so it is left unreadable.
        "require_topic": 1,
    },
)
# Public endpoints cap the block span of eth_getLogs; scan in chunks and shrink
# the chunk when a range is refused.
SCAN_CHUNK = 50_000
SCAN_MIN_CHUNK = 1_000


class RpcError(RuntimeError):
    """A JSON-RPC call that could not produce a usable result."""

    def __init__(self, message, status=None):
        super().__init__(message)
        self.status = status


def _http_detail(error):
    """The useful part of an HTTP error body, for the message."""
    try:
        body = error.read(400)
    except Exception:
        return ""
    text = body.decode("utf-8", "replace") if isinstance(body, bytes) else str(body)
    try:
        document = json.loads(text)
    except ValueError:
        document = None
    if isinstance(document, dict) and document.get("error"):
        detail = document["error"]
        text = detail.get("message") if isinstance(detail, dict) else str(detail)
    return " ".join(str(text).split())[:200]


def _retry_delay(error, attempt):
    """Seconds to wait before retrying a transient HTTP answer."""
    raw = error.headers.get("Retry-After") if error.headers else None
    if raw:
        try:
            seconds = float(raw)
        except ValueError:
            seconds = None
        if seconds is not None:
            return max(0.0, min(seconds, 10.0))
    return float(attempt + 1) * 2.0


_RATE_ERROR_WORDS = (
    "rate limit", "too many requests", "quota", "throttl",
    "per second", "requests per",
)
_RANGE_ERROR_WORDS = (
    "range", "block span", "too large", "too many blocks",
    "more than", "exceed", "maximum", "greater than",
)


def _is_range_error(error):
    """True when the endpoint says the block range itself is too wide.

    A rate limit, an auth failure, or a malformed request is not a range
    error: shrinking the range would not help, and must not hide the cause.
    """
    text = str(error).lower()
    if error.status == 429 or any(word in text for word in _RATE_ERROR_WORDS):
        return False
    return any(word in text for word in _RANGE_ERROR_WORDS)


def env(name):
    value = os.environ.get(name)
    return value.strip() if isinstance(value, str) and value.strip() else None


def parse_chain_id(text):
    """Accept 1, 0x1, or 0X1 and return an int."""
    raw = str(text).strip()
    try:
        return int(raw, 16) if raw.lower().startswith("0x") else int(raw, 10)
    except ValueError as error:
        raise ValueError(f"BRIDGE_CHAIN_ID is not a number: {raw!r}") from error


def redact(url):
    """Scheme, host and port only: a path, query or userinfo can hold a secret."""
    parts = urllib.parse.urlsplit(url)
    if not parts.scheme or not parts.hostname:
        return "(unparseable url)"
    host = parts.hostname
    if ":" in host:
        host = f"[{host}]"
    try:
        port = parts.port
    except ValueError:
        port = None
    return f"{parts.scheme}://{host}{f':{port}' if port else ''}"


def rpc(url, timeout, method, params):
    payload = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode("utf-8")
    for attempt in range(3):
        request = urllib.request.Request(
            url,
            data=payload,
            headers={"Content-Type": "application/json", "Accept": "application/json"},
        )
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                body = response.read()
            break
        except urllib.error.HTTPError as error:
            detail = _http_detail(error)
            message = f"{method}: HTTP {error.code}"
            if detail:
                message += f": {detail}"
            retry = error.code == 429 or (error.code >= 500 and attempt == 0)
            if retry and attempt < 2:
                time.sleep(_retry_delay(error, attempt))
                continue
            raise RpcError(message, status=error.code) from error
        except OSError as error:
            raise RpcError(f"{method}: {error}") from error
    else:
        raise RpcError(f"{method}: no answer")
    try:
        document = json.loads(body)
    except ValueError as error:
        raise RpcError(f"{method}: the endpoint answered with something other than JSON") from error
    if not isinstance(document, dict):
        raise RpcError(f"{method}: the endpoint answered with a non-object")
    if document.get("error"):
        detail = document["error"]
        message = detail.get("message") if isinstance(detail, dict) else str(detail)
        raise RpcError(f"{method}: {message}")
    if "result" not in document:
        raise RpcError(f"{method}: the answer carried no result")
    return document["result"]


def load_record(path, chain):
    """Return (row, problems) for the requested bridge row, or (None, problems)."""
    if not os.path.isfile(path):
        return None, [f"record file {path} does not exist"]
    try:
        with open(path, encoding="utf-8") as handle:
            document = json.load(handle)
    except (OSError, ValueError) as error:
        return None, [f"record file {path} is not readable JSON: {error}"]
    rows = document.get("deployments") if isinstance(document, dict) else None
    if not isinstance(rows, list):
        return None, [f"record file {path} has no deployments list"]
    for row in rows:
        if isinstance(row, dict) and row.get("chain") == chain:
            return row, []
    return None, [f"record file {path} has no row for chain {chain!r}"]


def load_rows(path):
    """Return (rows, problems) for every bridge row in the record."""
    if not os.path.isfile(path):
        return [], [f"record file {path} does not exist"]
    try:
        with open(path, encoding="utf-8") as handle:
            document = json.load(handle)
    except (OSError, ValueError) as error:
        return [], [f"record file {path} is not readable JSON: {error}"]
    rows = document.get("deployments") if isinstance(document, dict) else None
    if not isinstance(rows, list):
        return [], [f"record file {path} has no deployments list"]
    return rows, []


def endpoint_for(key):
    """BRIDGE_RPC_URL_<KEY> for a chain name or chain id, or None."""
    suffix = re.sub(r"[^0-9A-Za-z]+", "_", str(key)).strip("_").upper()
    return env(f"BRIDGE_RPC_URL_{suffix}") if suffix else None


def row_target(row):
    """Return (address, chain_id, problems) taken from a record row itself."""
    problems = []
    address = str(row.get("predicted") or "").strip()
    if not ADDRESS.match(address):
        problems.append(f"record: predicted address {address!r} is not a 20-byte 0x address")
        address = None
    try:
        chain_id = parse_chain_id(row.get("chainId"))
    except ValueError:
        problems.append(f"record: chainId {row.get('chainId')!r} is not a number")
        chain_id = None
    if chain_id is not None and chain_id <= 0:
        problems.append(f"record: chainId {chain_id} is not a positive number")
        chain_id = None
    return address, chain_id, problems


def parse_amount(value):
    """A decimal or 0x-prefixed unsigned integer, or None."""
    raw = str(value).strip()
    if not raw:
        return None
    try:
        number = int(raw, 16) if raw.lower().startswith("0x") else int(raw, 10)
    except ValueError:
        return None
    return number if number >= 0 else None


def as_block(value):
    """A block height from an int, a decimal string or a hex quantity, or None."""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value >= 0 else None
    return parse_amount(value) if isinstance(value, str) else None


def tokens(wei):
    """A wei amount as an 18-decimal token figure, for the error line only."""
    return f"{wei / 10 ** 18:.18f}".rstrip("0").rstrip(".") or "0"


def _hex_bytes(value):
    """A 0x-prefixed even-length hex string as bytes, or None."""
    if not isinstance(value, str) or not value.startswith("0x"):
        return None
    body = value[2:]
    if len(body) % 2 or re.fullmatch(r"[0-9a-fA-F]*", body) is None:
        return None
    return bytes.fromhex(body)


def _uint_at(raw, offset):
    """The 32-byte big-endian word at `offset`, or None."""
    if offset < 0 or offset + 32 > len(raw):
        return None
    return int.from_bytes(raw[offset:offset + 32], "big")


def _uint_array_at(raw, offset):
    """An ABI-encoded uint256[] at `offset`, or None."""
    length = _uint_at(raw, offset)
    if length is None:
        return None
    start = offset + 32
    if length > (len(raw) - start) // 32:
        return None
    values = []
    for index in range(length):
        value = _uint_at(raw, start + index * 32)
        if value is None:
            return None
        values.append(value)
    return values


def log_amount(log, spec):
    """The minted amount in a log, or None when its layout is not readable."""
    topics = log.get("topics")
    if spec.get("require_topic") and (
        not isinstance(topics, list) or len(topics) <= spec["require_topic"]
    ):
        return None
    data = _hex_bytes(log.get("data"))
    if data is None:
        return None
    if spec["amount"] == "first":
        return _uint_at(data, 0)
    if spec["amount"] == "second":
        return _uint_at(data, 32)
    if spec["amount"] == "batch":
        # ABI: offset(ids), offset(values), then the two uint256[] arrays.
        values_at = _uint_at(data, 32)
        if values_at is None:
            return None
        values = _uint_array_at(data, values_at)
        return None if values is None else sum(values)
    return None


def fetch_mint_logs(url, timeout, address, from_block, to_block, topics):
    """Every log at `address` matching `topics`, in the block range.

    Chunked so a provider that caps the span of eth_getLogs still answers: a
    refused chunk is retried smaller instead of failing the whole check.
    """
    logs = []
    step = SCAN_CHUNK
    start = from_block
    while start <= to_block:
        end = min(start + step - 1, to_block)
        try:
            batch = rpc(url, timeout, "eth_getLogs", [{
                "address": address,
                "fromBlock": hex(start),
                "toBlock": hex(end),
                "topics": topics,
            }])
        except RpcError as error:
            if not _is_range_error(error) or step <= SCAN_MIN_CHUNK:
                raise
            step = max(step // 4, SCAN_MIN_CHUNK)
            continue
        if not isinstance(batch, list):
            raise RpcError("eth_getLogs: result is not a list")
        logs.extend(log for log in batch if isinstance(log, dict))
        start = end + 1
    return logs


def normalize_hash(value):
    text = str(value or "").strip().lower()
    if TX_HASH.match(text):
        return "0x" + text
    if text.startswith("0x") and TX_HASH.match(text[2:]):
        return text
    return None


def verify(address, chain_id, url, timeout, row, problems):
    """Return (record, problems). record is None when any check fails."""
    findings = list(problems)

    try:
        onchain = rpc(url, timeout, "eth_chainId", [])
    except RpcError as error:
        return None, findings + [f"chain id: {error}"]
    try:
        onchain_id = int(str(onchain), 16)
    except (TypeError, ValueError):
        return None, findings + [f"chain id: endpoint returned {onchain!r}"]

    if onchain_id != chain_id:
        findings.append(f"chain id: endpoint reports {onchain_id}, expected {chain_id}")

    try:
        code = rpc(url, timeout, "eth_getCode", [address, "latest"])
    except RpcError as error:
        return None, findings + [f"deployment: {error}"]
    if not isinstance(code, str) or code in ("", "0x", "0x0"):
        findings.append(f"deployment: no contract code at {address} on chain {onchain_id}")
        code = "0x"
    code_bytes = max(0, (len(code) - 2) // 2)

    if row is not None:
        predicted = str(row.get("predicted") or "")
        if predicted.lower() != address.lower():
            findings.append(f"record: predicted address {predicted} does not match {address}")
        recorded_id = row.get("chainId")
        try:
            if int(recorded_id) != chain_id:
                findings.append(f"record: chainId {recorded_id} does not match {chain_id}")
        except (TypeError, ValueError):
            findings.append(f"record: chainId {recorded_id!r} is not a number")

    mints = []
    for entry in (row.get("mints") if isinstance(row, dict) else None) or []:
        tx = normalize_hash(entry)
        if tx is None:
            findings.append(f"mint: {entry!r} is not a 32-byte transaction hash")
            continue
        try:
            receipt = rpc(url, timeout, "eth_getTransactionReceipt", [tx])
        except RpcError as error:
            findings.append(f"mint {tx}: {error}")
            continue
        if not isinstance(receipt, dict):
            findings.append(f"mint {tx}: no receipt (not mined, or unknown to this endpoint)")
            continue
        status = receipt.get("status")
        if status not in ("0x1", 1, True):
            findings.append(f"mint {tx}: receipt status {status!r}, not success")
        logs = receipt.get("logs") or []
        bridge_logs = [
            log for log in logs
            if isinstance(log, dict) and str(log.get("address", "")).lower() == address.lower()
        ]
        if not bridge_logs:
            findings.append(f"mint {tx}: receipt has no log emitted by {address}")
        mints.append({
            "tx": tx,
            "block": receipt.get("blockNumber"),
            "status": status,
            "bridgeLogs": len(bridge_logs),
        })

    reconciliation = reconcile_minted(url, timeout, address, row, mints, findings)

    if findings:
        return None, findings

    return {
        "format": "x10-bridge-verify/1",
        "chain": row.get("chain") if isinstance(row, dict) else None,
        "chainId": onchain_id,
        "address": address.lower(),
        "endpoint": redact(url),
        "codeSizeBytes": code_bytes,
        "mints": mints,
        "mintCount": len(mints),
        "mintLogs": reconciliation,
        "record": {
            "checked": row is not None,
            "addressMatches": row is not None,
            "chainIdMatches": row is not None,
        },
        "verifiedAt": int(time.time()),
    }, []


def _scan_event(url, timeout, address, from_block, to_block, spec):
    """Fetch one event's mint logs and total the readable amounts."""
    logs = fetch_mint_logs(url, timeout, address, from_block, to_block, spec["topics"])
    total = 0
    unreadable = 0
    emitted = set()
    for log in logs:
        amount = log_amount(log, spec)
        if amount is None:
            unreadable += 1
            continue
        total += amount
        tx = normalize_hash(log.get("transactionHash"))
        if tx:
            emitted.add(tx)
    return {
        "spec": spec,
        "logs": len(logs),
        "total": total,
        "emitted": emitted,
        "unreadable": unreadable,
    }


def _merged(scans):
    """One pseudo-scan that sums several events, for a bridge using more."""
    emitted = set()
    for scan in scans:
        emitted |= scan["emitted"]
    return {
        "logs": sum(scan["logs"] for scan in scans),
        "total": sum(scan["total"] for scan in scans),
        "emitted": emitted,
        "unreadable": sum(scan["unreadable"] for scan in scans),
    }


def _matches(scan, recorded, listed, mined):
    """True when the logs equal the record: amount, tx set, and receipts."""
    return (
        recorded is not None
        and scan["total"] == recorded
        and scan["emitted"] == listed
        and mined <= scan["emitted"]
        and scan["unreadable"] == 0
    )


def _tried(scans):
    """What each known mint event produced, for the verified output."""
    return [
        {
            "signature": scan["spec"]["signature"],
            "logs": scan["logs"],
            "totalWei": str(scan["total"]),
            "readable": scan["logs"] - scan["unreadable"],
        }
        for scan in scans
    ]


def reconcile_minted(url, timeout, address, row, mints, findings):
    """Sum the on-chain mint logs and compare them with mintedPerChain.

    Tries each event in MINT_EVENTS, then the sum of all of them, and accepts
    the first whose amount and transaction set equal the record. The summary
    names the event that matched. Returns None when there is no row.
    """
    if not isinstance(row, dict):
        return None

    recorded_text = row.get("mintedPerChain")
    recorded = parse_amount(recorded_text) if recorded_text is not None else None
    if recorded is None:
        findings.append(f"mint logs: record mintedPerChain {recorded_text!r} is not a wei amount")

    heights = [height for height in (as_block(mint["block"]) for mint in mints) if height is not None]
    from_block = as_block(row.get("block"))
    if heights:
        low = min(heights)
        from_block = low if from_block is None else min(from_block, low)
    if from_block is None:
        findings.append("mint logs: cannot scan without a deployment block or a mint transaction in the record")
        return None

    to_block = max(heights) if heights else None
    if to_block is None:
        try:
            to_block = int(str(rpc(url, timeout, "eth_blockNumber", [])), 16)
        except (RpcError, TypeError, ValueError) as error:
            findings.append(f"mint logs: block number: {error}")
            return None

    scans = []
    for spec in MINT_EVENTS:
        try:
            scans.append(_scan_event(url, timeout, address, from_block, to_block, spec))
        except RpcError as error:
            findings.append(f"mint logs: {spec['signature']}: {error}")
    active = [scan for scan in scans if scan["logs"]]

    listed = {normalize_hash(entry) for entry in (row.get("mints") or [])}
    listed.discard(None)
    mined = {mint["tx"] for mint in mints if mint["status"] in ("0x1", 1, True)}

    if (recorded == 0 and not listed and not mined and not active
            and len(scans) == len(MINT_EVENTS)):
        return {
            "fromBlock": from_block,
            "toBlock": to_block,
            "event": "no mint logs (zero minted)",
            "signature": None,
            "topic": None,
            "logs": 0,
            "transactions": 0,
            "totalWei": "0",
            "recordedWei": "0",
            "matches": True,
            "tried": _tried(scans),
        }

    candidates = [
        (scan["spec"]["name"], scan["spec"]["signature"], [scan], scan)
        for scan in active
    ]
    if len(active) > 1:
        candidates.append((
            "all mint events combined",
            " + ".join(scan["spec"]["signature"] for scan in active),
            active,
            _merged(active),
        ))

    for name, signature, members, scan in candidates:
        if _matches(scan, recorded, listed, mined):
            return {
                "fromBlock": from_block,
                "toBlock": to_block,
                "event": name,
                "signature": signature,
                "topic": members[0]["spec"]["topic"] if len(members) == 1 else None,
                "logs": scan["logs"],
                "transactions": len(scan["emitted"]),
                "totalWei": str(scan["total"]),
                "recordedWei": str(recorded),
                "matches": True,
                "tried": _tried(scans),
            }

    # Failure: say what every known mint event produced.
    if not active:
        findings.append(
            "mint logs: no known mint event (ERC-20 Transfer, ERC-1155 "
            "TransferSingle or TransferBatch from the zero address, or "
            "Mint(address,uint256)) was emitted by "
            f"{address} in blocks {from_block}-{to_block}"
        )
    else:
        for scan in active:
            if recorded is not None and scan["total"] != recorded:
                findings.append(
                    f"mint logs: {scan['spec']['signature']} totals {scan['total']} wei "
                    f"({tokens(scan['total'])}), record says {recorded} wei ({tokens(recorded)})"
                )
            if scan["unreadable"]:
                findings.append(
                    f"mint logs: {scan['spec']['signature']}: "
                    f"{scan['unreadable']} log(s) carry no readable amount"
                )
        exact = [scan for scan in active if recorded is not None and scan["total"] == recorded]
        closest = exact[0] if exact else min(
            active, key=lambda scan: abs(scan["total"] - (recorded or 0))
        )
        missing = sorted(listed - closest["emitted"])
        extra = sorted(closest["emitted"] - listed)
        if missing:
            findings.append(
                f"mint logs: {len(missing)} recorded mint transaction(s) emitted no "
                f"{closest['spec']['signature']} log from the zero address: "
                + ", ".join(missing[:5]) + (" ..." if len(missing) > 5 else "")
            )
        if extra:
            findings.append(
                f"mint logs: {len(extra)} on-chain {closest['spec']['signature']} "
                "mint transaction(s) are not in the record: "
                + ", ".join(extra[:5]) + (" ..." if len(extra) > 5 else "")
            )
        if not findings:
            findings.append("mint logs: the record does not match any known mint event")

    merged = _merged(active) if active else {"logs": 0, "total": 0, "emitted": set(), "unreadable": 0}
    return {
        "fromBlock": from_block,
        "toBlock": to_block,
        "event": None,
        "signature": None,
        "topic": None,
        "logs": merged["logs"],
        "transactions": len(merged["emitted"]),
        "totalWei": str(merged["total"]),
        "recordedWei": None if recorded is None else str(recorded),
        "matches": False,
        "tried": _tried(scans),
    }


def verify_all_rows(arguments, timeout):
    """Verify every row of the record; fail if any single row mismatches."""
    rows, problems = load_rows(arguments.record)
    if problems:
        for problem in problems:
            print(f"mismatch: {problem}", file=sys.stderr)
        print("nothing written", file=sys.stderr)
        return 1
    if not rows:
        print("mismatch: the record has no bridge rows", file=sys.stderr)
        print("nothing written", file=sys.stderr)
        return 1

    results = []
    failures = []
    seen = set()
    for row in rows:
        if not isinstance(row, dict):
            failures.append(("row", [f"record row {row!r} is not an object"]))
            continue
        chain = row.get("chain")
        label = str(chain) if chain else "row"
        if not isinstance(chain, str) or not chain.strip():
            failures.append((label, ["record: the row has no chain name"]))
            continue
        chain = chain.strip()
        if chain in seen:
            failures.append((label, [f"record: a second row for chain {chain!r}"]))
            continue
        seen.add(chain)

        address, chain_id, row_problems = row_target(row)
        url = endpoint_for(chain) or endpoint_for(chain_id) or env("BRIDGE_RPC_URL")
        if not url:
            suffix = re.sub(r"[^0-9A-Za-z]+", "_", chain).strip("_").upper()
            failures.append((label, row_problems + [
                f"no endpoint: set BRIDGE_RPC_URL_{suffix} or BRIDGE_RPC_URL",
            ]))
            continue
        if address is None or chain_id is None:
            failures.append((label, row_problems))
            continue

        record, row_problems = verify(address, chain_id, url, timeout, row, row_problems)
        if record is None:
            failures.append((label, row_problems))
        else:
            results.append(record)

    if failures:
        for label, row_problems in failures:
            for problem in row_problems:
                print(f"mismatch: {label}: {problem}", file=sys.stderr)
        print(f"nothing written: {len(failures)} row(s) failed, {len(results)} row(s) ok", file=sys.stderr)
        return 1

    document = {
        "format": "x10-bridge-verify/1",
        "chains": results,
        "chainsVerified": len(results),
        "verifiedAt": int(time.time()),
    }
    if arguments.out:
        try:
            write_atomically(arguments.out, document)
        except OSError as error:
            print(f"verified, but the record could not be written: {error}", file=sys.stderr)
            return 1
    print(json.dumps(document, indent=1, sort_keys=True))
    return 0


def write_atomically(path, document):
    directory = os.path.dirname(os.path.abspath(path))
    temporary = os.path.join(directory, f".{os.path.basename(path)}.{os.getpid()}.tmp")
    with open(temporary, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(json.dumps(document, indent=1, sort_keys=True) + "\n")
    os.replace(temporary, path)


def main(argv=None):
    parser = argparse.ArgumentParser(description="Verify a bridge deployment and its mints on chain (read-only).")
    parser.add_argument("--record", help="multichain.json to take expected address, chainId and mints from")
    parser.add_argument("--chain", help="row name inside --record (e.g. doge)")
    parser.add_argument("--out", help="write the verified record here, only when every check passes")
    arguments = parser.parse_args(argv)

    if arguments.chain and not arguments.record:
        print("--chain needs --record", file=sys.stderr)
        return 2
    try:
        timeout = float(env("BRIDGE_RPC_TIMEOUT") or 15)
    except ValueError:
        print("BRIDGE_RPC_TIMEOUT is not a number", file=sys.stderr)
        return 2

    if arguments.record and not arguments.chain:
        return verify_all_rows(arguments, timeout)

    address = env("BRIDGE_ADDRESS")
    chain_text = env("BRIDGE_CHAIN_ID")
    url = env("BRIDGE_RPC_URL")
    missing = [name for name, value in
               (("BRIDGE_ADDRESS", address), ("BRIDGE_CHAIN_ID", chain_text), ("BRIDGE_RPC_URL", url))
               if not value]
    if missing:
        print("missing from the environment: " + ", ".join(missing), file=sys.stderr)
        return 2
    if not ADDRESS.match(address):
        print(f"BRIDGE_ADDRESS is not a 20-byte 0x address: {address}", file=sys.stderr)
        return 2
    try:
        chain_id = parse_chain_id(chain_text)
    except ValueError as error:
        print(str(error), file=sys.stderr)
        return 2

    row, problems = (None, [])
    if arguments.record:
        row, problems = load_record(arguments.record, arguments.chain)

    record, problems = verify(address, chain_id, url, timeout, row, problems)
    if record is None:
        for problem in problems:
            print(f"mismatch: {problem}", file=sys.stderr)
        print("nothing written", file=sys.stderr)
        return 1

    if arguments.out:
        try:
            write_atomically(arguments.out, record)
        except OSError as error:
            print(f"verified, but the record could not be written: {error}", file=sys.stderr)
            return 1
    print(json.dumps(record, indent=1, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
