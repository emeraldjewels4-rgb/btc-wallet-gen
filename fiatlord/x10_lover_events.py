#!/usr/bin/env python3
"""Index LOVER token events (Transfer, RewardPaid, OperatorTransfer) from the
BNB Smart Chain into the same MySQL database the fiatlord mirror uses.

Usage:
    python x10_lover_events.py                 # index from saved state, or the LOVER deploy block, to latest
    python x10_lover_events.py --from-block N   # override the starting block
    python x10_lover_events.py --from-block 0   # full backfill from genesis
    python x10_lover_events.py --dry-run        # fetch and decode, print, do not write

Configuration (env or .env):
    LOVER_RPC_URL           BSC RPC endpoint (Tatum or any BSC RPC)
    LOVER_CONTRACT_ADDRESS  LOVER token contract
    LOVER_DEPLOY_BLOCK      LOVER deployment block (overrides auto-detection)
    LOVER_CHAIN_ID          chain id whose deployments/<id>.json to read (default 97)
    LOVER_DEPLOYMENTS_DIR   directory containing deployments/<id>.json files
    X10_DB_*                MySQL credentials (same as x10_fuse push)

Event topic0 hashes:
    Transfer(address,address,uint256)          0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef
    RewardPaid(address,uint256)                0xe2403640ba68fed3a2f88b7557551d1993f84b99bb10ff833f0cf8db0c5e0486
    OperatorTransfer(address,address,uint256)  0x721095e2ec15219dd833a9c2e53432eb3d20a40ccba7a7ed3ffcb2c19b0fcf5b

Amount semantics:
    RewardPaid and OperatorTransfer carry the NET amount the recipient
    receives after the LOVER fee; the fee rate is owner-adjustable (default
    66.6666 bps, capped at 10%) and the fee is paid to feeWallet as a
    separate Transfer. Consumers must treat `amount` as net, not gross, and
    must not assume a fixed rate across all blocks.
"""
import argparse
import json
import os
import sys
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
STATE_FILE = HERE / "build" / "lover_events_state.json"


def resolve_deploy_block():
    """Best-effort lookup of the LOVER deployment block.

    Priority: LOVER_DEPLOY_BLOCK env var, then a deployments/<chainId>.json file
    produced by loveriver/scripts/deploy.mjs. Returns an int or None.
    """
    env_block = os.environ.get("LOVER_DEPLOY_BLOCK")
    if env_block:
        try:
            return int(env_block)
        except ValueError:
            pass
    chain_id = os.environ.get("LOVER_CHAIN_ID", "97")
    candidate_dirs = []
    if os.environ.get("LOVER_DEPLOYMENTS_DIR"):
        candidate_dirs.append(Path(os.environ["LOVER_DEPLOYMENTS_DIR"]))
    candidate_dirs.extend([
        HERE / "deployments",
        HERE.parent / "loveriver" / "deployments",
        HERE.parent / "deployments",
        Path.cwd() / "deployments",
        Path.cwd() / "loveriver" / "deployments",
    ])
    chain_ids = [chain_id]
    for fallback in ("97", "56"):
        if fallback not in chain_ids:
            chain_ids.append(fallback)
    for directory in candidate_dirs:
        for cid in chain_ids:
            path = directory / f"{cid}.json"
            if path.exists():
                try:
                    record = json.loads(path.read_text())
                    if "blockNumber" in record:
                        return int(record["blockNumber"])
                except (json.JSONDecodeError, OSError, ValueError):
                    continue
    return None

TOPICS = {
    "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef": "Transfer",
    "0xe2403640ba68fed3a2f88b7557551d1993f84b99bb10ff833f0cf8db0c5e0486": "RewardPaid",
    "0x721095e2ec15219dd833a9c2e53432eb3d20a40ccba7a7ed3ffcb2c19b0fcf5b": "OperatorTransfer",
}


def load_env():
    env_path = HERE / ".env"
    if env_path.exists():
        for line in env_path.read_text().splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, value = line.partition("=")
            os.environ.setdefault(key.strip(), value.strip())


def rpc_call(url, method, params):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        payload = json.loads(resp.read().decode("utf-8", "replace"))
    if payload.get("error"):
        raise RuntimeError(payload["error"].get("message", "rpc error"))
    return payload.get("result")


def hex_to_int(value):
    if value is None:
        return None
    return int(value, 16) if isinstance(value, str) else int(value)


def pad_address(topic):
    if not topic or len(topic) < 42:
        return None
    return "0x" + topic[-40:]


def decode_amount(data):
    if not data or data == "0x":
        return 0
    return int(data, 16)


def fetch_logs(url, address, from_block, to_block):
    return rpc_call(url, "eth_getLogs", [{
        "address": address,
        "fromBlock": hex(from_block),
        "toBlock": hex(to_block),
    }]) or []


def decode_log(log):
    topics = log.get("topics") or []
    if not topics:
        return None
    event_name = TOPICS.get(topics[0].lower())
    if event_name is None:
        return None
    if event_name == "Transfer":
        from_addr = pad_address(topics[1]) if len(topics) > 1 else None
        to_addr = pad_address(topics[2]) if len(topics) > 2 else None
    elif event_name == "RewardPaid":
        from_addr = None
        to_addr = pad_address(topics[1]) if len(topics) > 1 else None
    elif event_name == "OperatorTransfer":
        from_addr = pad_address(topics[1]) if len(topics) > 1 else None
        to_addr = pad_address(topics[2]) if len(topics) > 2 else None
    else:
        from_addr = None
        to_addr = None
    amount = decode_amount(log.get("data", "0x"))
    # RewardPaid and OperatorTransfer report the NET amount the recipient
    # receives after the LOVER fee (default 66.6666 bps, owner-adjustable up to
    # 10%); the fee itself is minted to feeWallet as a separate Transfer.
    # Consumers must not treat these as gross or assume a fixed rate.
    net_of_fee = event_name in ("RewardPaid", "OperatorTransfer")
    return {
        "tx_hash": log.get("transactionHash"),
        "block_number": hex_to_int(log.get("blockNumber")),
        "log_index": hex_to_int(log.get("logIndex")),
        "event_name": event_name,
        "from_address": from_addr,
        "to_address": to_addr,
        "amount": amount,
        "net_of_fee": net_of_fee,
    }


def load_state():
    if STATE_FILE.exists():
        try:
            return json.loads(STATE_FILE.read_text())
        except (json.JSONDecodeError, OSError):
            pass
    return {}


def save_state(state):
    STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
    STATE_FILE.write_text(json.dumps(state, indent=2) + "\n")


def db_connect():
    import pymysql
    host = os.environ.get("X10_DB_HOST", "localhost")
    port = int(os.environ.get("X10_DB_PORT", "3306"))
    user = os.environ.get("X10_DB_USER")
    password = os.environ.get("X10_DB_PASSWORD")
    database = os.environ.get("X10_DB_NAME")
    if not all([user, password, database]):
        raise RuntimeError("set X10_DB_USER, X10_DB_PASSWORD, X10_DB_NAME (and optionally X10_DB_HOST/PORT)")
    return pymysql.connect(host=host, port=port, user=user, password=password, database=database, autocommit=True)


def ensure_table(conn):
    with conn.cursor() as cur:
        cur.execute("""
            CREATE TABLE IF NOT EXISTS lover_token_events (
                id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
                tx_hash CHAR(66) NOT NULL,
                block_number BIGINT UNSIGNED NOT NULL,
                log_index INT UNSIGNED NOT NULL,
                event_name VARCHAR(32) NOT NULL,
                from_address CHAR(42) NULL,
                to_address CHAR(42) NULL,
                amount DECIMAL(65,0) NULL,
                UNIQUE KEY uq_lover_event (tx_hash, log_index),
                KEY idx_block (block_number),
                KEY idx_event (event_name)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        """)


def insert_events(conn, events):
    if not events:
        return 0
    with conn.cursor() as cur:
        cur.executemany(
            """INSERT IGNORE INTO lover_token_events
               (tx_hash, block_number, log_index, event_name, from_address, to_address, amount)
               VALUES (%s, %s, %s, %s, %s, %s, %s)""",
            [(e["tx_hash"], e["block_number"], e["log_index"], e["event_name"],
              e["from_address"], e["to_address"], e["amount"]) for e in events],
        )
    return len(events)


def main():
    load_env()
    parser = argparse.ArgumentParser(description="Index LOVER token events into MySQL")
    parser.add_argument("--from-block", type=int, default=None, help="starting block (overrides state; defaults to the LOVER deployment block, or LOVER_DEPLOY_BLOCK env; pass 0 for a full backfill)")
    parser.add_argument("--to-block", type=int, default=None, help="ending block (default: latest)")
    parser.add_argument("--chunk", type=int, default=5000, help="blocks per eth_getLogs request")
    parser.add_argument("--dry-run", action="store_true", help="fetch and decode only, no DB writes")
    args = parser.parse_args()

    rpc_url = os.environ.get("LOVER_RPC_URL") or os.environ.get("BSC_RPC_URL")
    contract = os.environ.get("LOVER_CONTRACT_ADDRESS")
    if not rpc_url or not contract:
        print("set LOVER_RPC_URL and LOVER_CONTRACT_ADDRESS", file=sys.stderr)
        sys.exit(1)

    state = load_state()
    if args.from_block is not None:
        from_block = args.from_block
    else:
        last = state.get("last_indexed_block")
        if last is not None:
            from_block = last + 1
        else:
            deploy_block = resolve_deploy_block()
            if deploy_block is None:
                print("no deployment block found: set LOVER_DEPLOY_BLOCK, or pass --from-block (use --from-block 0 for a full backfill)", file=sys.stderr)
                sys.exit(1)
            from_block = deploy_block
            print(f"no saved state; starting from LOVER deployment block {deploy_block}")

    if args.to_block is not None:
        to_block = args.to_block
    else:
        latest_hex = rpc_call(rpc_url, "eth_blockNumber", [])
        to_block = int(latest_hex, 16)

    if from_block > to_block:
        print(f"nothing to do: from_block {from_block} > to_block {to_block}")
        return

    print(f"indexing LOVER events: blocks {from_block}..{to_block} (chunk {args.chunk})")

    conn = None
    if not args.dry_run:
        conn = db_connect()
        ensure_table(conn)

    total = 0
    block = from_block
    while block <= to_block:
        end = min(block + args.chunk - 1, to_block)
        try:
            logs = fetch_logs(rpc_url, contract, block, end)
        except Exception as exc:
            print(f"  fetch {block}..{end} failed: {exc}; retrying in 2s", file=sys.stderr)
            time.sleep(2)
            continue
        events = []
        for log in logs:
            ev = decode_log(log)
            if ev is not None:
                events.append(ev)
        if events:
            if args.dry_run:
                for ev in events:
                    print(f"  {ev['block_number']} {ev['event_name']} {ev['from_address']} -> {ev['to_address']} {ev['amount']}")
            else:
                insert_events(conn, events)
        total += len(events)
        print(f"  blocks {block}..{end}: {len(logs)} logs, {len(events)} events (total {total})")
        block = end + 1

    if conn is not None:
        conn.close()

    if not args.dry_run:
        save_state({"last_indexed_block": to_block, "contract": contract, "updated_at": int(time.time())})
    print(f"done: {total} events indexed, last block {to_block}")


if __name__ == "__main__":
    main()
