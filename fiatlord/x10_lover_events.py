#!/usr/bin/env python3
"""Index LOVER token events (Transfer, RewardPaid, OperatorTransfer) from BSC
into the MySQL database used by fiatlord.

Features
--------
- Finality tracking: stores a confirmation count for each event and a
  finalized block in the state file. Events inside the confirmation window are
  provisional.

Usage
~~~~~
    python x10_lover_events.py                 # index from saved state to latest
    python x10_lover_events.py --from-block N   # start from a given block
    python x10_lover_events.py --from-block 0   # full backfill from genesis
    python x10_lover_events.py --dry-run        # fetch and decode only, no DB writes

Configuration (env or .env)
~~~~~~~~~~~~~~~~~~~~~~~~~~~
    LOVER_RPC_URL           BSC RPC endpoint (Tatum or any BSC RPC)
    LOVER_CONTRACT_ADDRESS  LOVER token contract
    LOVER_DEPLOY_BLOCK      LOVER deployment block (overrides auto-detection)
    LOVER_CHAIN_ID          chain id (default 97)
    LOVER_DEPLOYMENTS_DIR   directory containing deployments/<id>.json files
    X10_DB_*                MySQL credentials (same as x10_fuse push)
    LOVER_CONFIRMATIONS     confirmation depth for finality (default: 12 blocks)
    LOVER_FINALIZED_BLOCK   override the finalized block (for testing/CI)

Event topic0 hashes
~~~~~~~~~~~~~~~~~~~~~
    Transfer(address,address,uint256)          0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef
    RewardPaid(address,uint256)                0xe2403640ba68fed3a2f88b7557551d1993f84b99bb10ff833f0cf8db0c5e0486
    OperatorTransfer(address,address,uint256)  0x721095e2ec15219dd833a9c2e53432eb3d20a40ccba7a7ed3ffcb2c19b0fcf5b

Amount semantics
~~~~~~~~~~~~~~~~~~
    RewardPaid and OperatorTransfer carry the NET amount the recipient
    receives after the 66.6666 bps LOVER fee; the fee is paid to feeWallet as
    a separate Transfer.  Consumers must treat `amount` as net, not gross.
"""

import argparse
import json
import os
import sys
import time
import urllib.request
from pathlib import Path

# --------------------------------------------------------------------------- #
# Configuration / constants
# --------------------------------------------------------------------------- #

HERE = Path(__file__).resolve().parent
STATE_FILE = HERE / "build" / "lover_events_state.json"

# Default confirmation depth: after this many blocks, an event is considered
# final and immune to reorgs. 12 is a common choice for BSC (similar to
# ~12-block Ethereum finality).
DEFAULT_CONFIRMATION_DEPTH = 12

TOPICS = {
    "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef": "Transfer",
    "0xe2403640ba68fed3a2f88b7557551d1993f84b99bb10ff833f0cf8db0c5e0486": "RewardPaid",
    "0x721095e2ec15219dd833a9c2e53432eb3d20a40ccba7a7ed3ffcb2c19b0fcf5b": "OperatorTransfer",
}

# --------------------------------------------------------------------------- #
# Helpers
# --------------------------------------------------------------------------- #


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


# --------------------------------------------------------------------------- #
# State management (last_indexed_block + finality)
# --------------------------------------------------------------------------- #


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
    candidate_dirs = [
        HERE / "deployments",
        HERE.parent / "loveriver" / "deployments",
        HERE.parent / "deployments",
        Path.cwd() / "deployments",
        Path.cwd() / "loveriver" / "deployments",
    ]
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


# --------------------------------------------------------------------------- #
# RPC & log decoding (unchanged from original)
# --------------------------------------------------------------------------- #


def fetch_logs(url, address, from_block, to_block):
    return rpc_call(url, "eth_getLogs", [
        {"address": address, "fromBlock": hex(from_block), "toBlock": hex(to_block)}
    ]) or []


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


# --------------------------------------------------------------------------- #
# Database helpers (with confirmations column for reorg handling)
# --------------------------------------------------------------------------- #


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
    """Create the table if it does not exist, adding a `confirmations` column.

    The `confirmations` column stores current_tip_block - event_block_number,
    so a value at or above the configured depth means the event is final.
    """
    import pymysql

    with conn.cursor() as cur:
        # MySQL doesn't support IF NOT EXISTS ALTER, so we use CREATE TABLE IF NOT
        # EXISTS and then add the column if it's missing.
        cur.execute(
            """
            CREATE TABLE IF NOT EXISTS lover_token_events (
                id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
                tx_hash CHAR(66) NOT NULL,
                block_number BIGINT UNSIGNED NOT NULL,
                log_index INT UNSIGNED NOT NULL,
                event_name VARCHAR(32) NOT NULL,
                from_address CHAR(42) NULL,
                to_address CHAR(42) NULL,
                amount DECIMAL(65,0) NULL,
                confirmations INT UNSIGNED NOT NULL DEFAULT 0,
                UNIQUE KEY uq_lover_event (tx_hash, log_index),
                KEY idx_block (block_number),
                KEY idx_event (event_name)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            """
        )
        # If the table was created without `confirmations` (old schema), add it.
        # We try an ALTER; if the column already exists, it’s a no-op error we ignore.
        try:
            cur.execute(
                "ALTER TABLE lover_token_events ADD COLUMN confirmations INT UNSIGNED NOT NULL DEFAULT 0 AFTER amount"
            )
        except pymysql.MySQLError as error:
            # 1060 is "duplicate column name"; anything else is a real failure.
            if not error.args or error.args[0] != 1060:
                raise


def insert_events(conn, events):
    """Insert decoded events, keeping the first row for each tx and log index."""
    if not events:
        return 0
    with conn.cursor() as cur:
        cur.executemany(
            """INSERT IGNORE INTO lover_token_events
               (tx_hash, block_number, log_index, event_name, from_address, to_address, amount, confirmations)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s)""",
            [(e["tx_hash"], e["block_number"], e["log_index"], e["event_name"],
              e["from_address"], e["to_address"], e["amount"], e["confirmations"])
             for e in events],
        )
    return len(events)


def load_events_summary(conn):
    """Load cumulative net amounts per event type and per address from the DB.

    Also returns the max confirmations seen, for debugging.
    """
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT event_name,
                   from_address,
                   SUM(CAST(amount AS DECIMAL(65,0))) AS total_net,
                   COUNT(*) AS event_count,
                   MAX(confirmations) AS max_confirmations
            FROM lover_token_events
            WHERE event_name IN ('RewardPaid', 'OperatorTransfer')
            GROUP BY event_name, from_address
            """
        )
        event_totals = {}
        for row in cur.fetchall():
            event_totals.setdefault(row[0], {})[row[1]] = {
                "total_net": int(row[2]) if row[2] else 0,
                "event_count": int(row[3]),
                "max_confirmations": int(row[4]) if row[4] else 0,
            }

        cur.execute(
            """
            SELECT MAX(confirmations) AS global_max_confirmations
            FROM lover_token_events
            """
        )
        row = cur.fetchone()
        global_max = int(row[0]) if row and row[0] is not None else 0

    return event_totals, global_max


# --------------------------------------------------------------------------- #
# On-chain indexing with confirmation depth
# --------------------------------------------------------------------------- #


def compute_confirmations(tip_block, event_block_number):
    """Return the number of blocks between the event and the current tip.

    A high value means the event is deep in the chain and very unlikely to be
    reorged.  An event is *final* when confirmations >= CONFIRMATION_DEPTH.
    """
    return max(0, tip_block - event_block_number)


def main():
    load_env()
    parser = argparse.ArgumentParser(description="Index LOVER token events into MySQL")
    parser.add_argument("--from-block", type=int, default=None, help="starting block (overrides state)")
    parser.add_argument("--to-block", type=int, default=None, help="ending block (default: latest)")
    parser.add_argument("--chunk", type=int, default=5000, help="blocks per eth_getLogs request")
    parser.add_argument("--confirmations", type=int, default=None,
                        help=f"override confirmation depth (default: {DEFAULT_CONFIRMATION_DEPTH})")
    parser.add_argument("--dry-run", action="store_true", help="fetch and decode only, no DB writes")
    args = parser.parse_args()

    # Resolve confirmation depth: CLI > env > default
    if args.confirmations is not None:
        confirmation_depth = args.confirmations
    else:
        confirmation_depth = int(os.environ.get("LOVER_CONFIRMATIONS", DEFAULT_CONFIRMATION_DEPTH))

    rpc_url = os.environ.get("LOVER_RPC_URL") or os.environ.get("BSC_RPC_URL")
    contract = os.environ.get("LOVER_CONTRACT_ADDRESS")
    if not rpc_url or not contract:
        print("set LOVER_RPC_URL and LOVER_CONTRACT_ADDRESS", file=sys.stderr)
        sys.exit(1)

    state = load_state()
    # State fields: last_indexed_block, finalized_block, contract, updated_at
    last_indexed = state.get("last_indexed_block")
    finalized_block = state.get("finalized_block", 0)
    if os.environ.get("LOVER_FINALIZED_BLOCK") is not None:
        finalized_block = int(os.environ["LOVER_FINALIZED_BLOCK"])

    # Determine starting block
    if args.from_block is not None:
        from_block = args.from_block
    elif last_indexed is not None:
        from_block = last_indexed + 1
    else:
        deploy_block = resolve_deploy_block()
        if deploy_block is None:
            print("no deployment block found: set LOVER_DEPLOY_BLOCK, or pass --from-block (use --from-block 0 for a full backfill)",
                  file=sys.stderr)
            sys.exit(1)
        from_block = deploy_block
        print(f"no saved state; starting from LOVER deployment block {deploy_block}")

    # Determine ending block (chain tip)
    latest_hex = rpc_call(rpc_url, "eth_blockNumber", [])
    tip_block = int(latest_hex, 16)
    to_block = min(args.to_block, tip_block) if args.to_block is not None else tip_block

    # The "safe" block: everything up to (tip - confirmation_depth) is considered final.
    # Events in the last `confirmation_depth` blocks are provisional.
    safe_block = tip_block - confirmation_depth
    if safe_block < 0:
        safe_block = 0

    print(f"indexing LOVER events: blocks {from_block}..{to_block} (confirmation depth={confirmation_depth})")
    print(f"safe block (finalized): {safe_block} | finalized from state: {finalized_block}")

    if from_block > to_block:
        print(f"nothing to do: from_block {from_block} > to_block {to_block}")
        return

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
            if ev is None:
                continue

            # Compute confirmations: how many blocks since this event was in,
            # relative to the current chain tip.
            ev["confirmations"] = compute_confirmations(to_block, ev["block_number"])

            # Determine if this event is final or provisional.
            # An event is final when its confirmations >= confirmation_depth.
            # We store this in the DB; the row is "provisional" if confirmations < depth.
            events.append(ev)

        if events:
            if args.dry_run:
                for ev in events:
                    final = "final" if ev["confirmations"] >= confirmation_depth else "provisional"
                    print(f"  {ev['block_number']} {ev['event_name']} {ev['from_address']} -> {ev['to_address']} {ev['amount']} confirmations={ev['confirmations']} ({final})")
            else:
                insert_events(conn, events)

        total += len(events)
        print(f"  blocks {block}..{end}: {len(logs)} logs, {len(events)} events (total {total})")
        block = end + 1

    if not args.dry_run and safe_block > finalized_block:
        finalized_block = min(safe_block, to_block)

    # Persist state: last_indexed_block + finalized_block
    new_state = {
        "last_indexed_block": max(last_indexed or 0, to_block),
        "finalized_block": finalized_block,
        "contract": contract,
        "updated_at": int(time.time()),
        "confirmation_depth": confirmation_depth,
    }
    if not args.dry_run:
        conn.close()
        save_state(new_state)

    print(f"done: {total} events indexed, last block {to_block}, finalized_block={finalized_block}")


if __name__ == "__main__":
    main()
