#!/usr/bin/env python3
"""Minimal interpreter for a subset of Fusion.

Used by the differential testing harness: runs a Fusion function and prints a
JSON description of its result, revert status and resulting contract state, so
it can be compared against the Solidity generated from the same source.

Usage:
    python3 fusion/interp.py <file.fuse> <fn_name> [json_args] [sender]

json_args is a JSON object mapping parameter names to values.
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import fusec


class Revert(Exception):
    def __init__(self, msg):
        self.msg = msg


class ReturnSignal(Exception):
    def __init__(self, value):
        self.value = value


class Env:
    def __init__(self, parent=None):
        self.parent = parent
        self.vars = {}

    def has(self, name):
        if name in self.vars:
            return True
        if self.parent is not None:
            return self.parent.has(name)
        return False

    def get(self, name):
        if name in self.vars:
            return self.vars[name]
        if self.parent is not None:
            return self.parent.get(name)
        raise KeyError(name)

    def set(self, name, value):
        if name in self.vars:
            self.vars[name] = value
            return
        if self.parent is not None and self.parent.has(name):
            self.parent.set(name, value)
            return
        self.vars[name] = value


class Interpreter:
    ZERO_ADDRESS = "0x" + "0" * 40

    def __init__(self, ast, sender=None):
        self.ast = ast
        self.sender = (sender or self.ZERO_ADDRESS).lower()
        self.contract_node = None
        for node in ast.get("body", []):
            if node.get("kind") == "Contract":
                self.contract_node = node
                break
        if self.contract_node is None:
            # treat module-level functions only
            self.contract_node = {"kind": "Contract", "name": "M", "body": []}

        self.functions = {}
        self.state = {}
        self.events = []

        # register functions
        for node in ast.get("body", []):
            if node.get("kind") == "Fn":
                self.functions[node["name"]] = node
        for member in self.contract_node.get("body", []):
            if member.get("kind") == "Fn":
                self.functions[member["name"]] = member

        # init state fields
        for member in self.contract_node.get("body", []):
            if member.get("kind") == "LetDecl":
                if member.get("value") is not None:
                    env = Env()
                    env.vars["msg"] = {"__msg__": True}
                    self.state[member["name"]] = self.eval_expr(member["value"], env)
                else:
                    t = member.get("type")
                    if isinstance(t, dict) and t.get("kind") == "MappingType":
                        self.state[member["name"]] = {}
                    elif isinstance(t, dict) and t.get("kind") == "ArrayType":
                        self.state[member["name"]] = []
                    else:
                        self.state[member["name"]] = 0

    # ---------- helpers ----------
    def truthy(self, v):
        if isinstance(v, bool):
            return v
        if isinstance(v, int):
            return v != 0
        if v is None:
            return False
        if isinstance(v, str):
            return v != ""
        if isinstance(v, (list, dict)):
            return len(v) != 0
        return bool(v)

    def parse_number(self, s):
        s = s.strip()
        parts = s.split()
        unit = None
        if len(parts) == 2:
            s, unit = parts
        s = s.replace("_", "")
        val = self.parse_scalar(s)
        if unit == "ether":
            val = val * (10 ** 18)
        elif unit == "gwei":
            val = val * (10 ** 9)
        elif unit == "BTC":
            val = val * (10 ** 8)
        elif unit == "DOGE":
            val = val * (10 ** 8)
        elif unit in (None, "wei", "LOVER"):
            pass
        return val

    def parse_scalar(self, s):
        s = s.strip()
        low = s.lower()
        if "e" in low:
            mant, exp = low.split("e")
            exp = int(exp)
            if "." in mant:
                intpart, frac = mant.split(".")
                digits = intpart + frac
                scale = len(frac)
                e = exp - scale
                d = int(digits) if digits else 0
                if e >= 0:
                    return d * (10 ** e)
                return d // (10 ** (-e))
            return int(mant) * (10 ** exp)
        if "." in s:
            intpart, frac = s.split(".")
            body = intpart + frac
            if not body:
                return 0
            return int(body) // (10 ** len(frac))
        return int(s)

    def apply_assign_op(self, op, cur, rhs):
        if op == "=":
            return rhs
        if op == "+=":
            return cur + rhs
        if op == "-=":
            return cur - rhs
        if op == "*=":
            return cur * rhs
        if op == "/=":
            return cur // rhs if isinstance(cur, int) and isinstance(rhs, int) else cur / rhs
        if op == "%=":
            return cur % rhs
        return rhs

    # ---------- expressions ----------
    def eval_expr(self, node, env):
        if not isinstance(node, dict):
            return None
        kind = node.get("kind")
        if kind == "Number":
            return self.parse_number(node["value"])
        if kind == "String":
            if node.get("parts"):
                pieces = []
                for part in node["parts"]:
                    if part["kind"] == "StringPart":
                        pieces.append(part["text"])
                    elif part["kind"] == "Interpolation":
                        v = self.eval_expr(part["expr"], env)
                        if isinstance(v, int) and not isinstance(v, bool):
                            # mirror Solidity _toString for uint
                            pieces.append(str(v))
                        else:
                            pieces.append(str(v) if v is not None else "")
                return "".join(pieces)
            return node["value"]
        if kind == "Bool":
            return bool(node["value"])
        if kind == "Ident":
            name = node["name"]
            if env.has(name):
                return env.get(name)
            if name in self.state:
                return self.state[name]
            if name in ("sum", "enumerate", "address"):
                return name
            # msg handled via env normally; fallback
            return None
        if kind == "Paren":
            return self.eval_expr(node["expr"], env)
        if kind == "UnaryOp":
            operand = self.eval_expr(node["operand"], env)
            if node["op"] == "-":
                return -operand
            if node["op"] == "!":
                return not self.truthy(operand)
            return operand
        if kind == "BinOp":
            op = node["op"]
            if op == "&&":
                return self.truthy(self.eval_expr(node["left"], env)) and self.truthy(self.eval_expr(node["right"], env))
            if op == "||":
                return self.truthy(self.eval_expr(node["left"], env)) or self.truthy(self.eval_expr(node["right"], env))
            l = self.eval_expr(node["left"], env)
            r = self.eval_expr(node["right"], env)
            if op == "+":
                return l + r
            if op == "-":
                return l - r
            if op == "*":
                return l * r
            if op == "/":
                if isinstance(l, int) and isinstance(r, int):
                    return l // r
                return l / r
            if op == "%":
                return l % r
            if op == "==":
                return self._eq(l, r)
            if op == "!=":
                return not self._eq(l, r)
            if op == "<":
                return l < r
            if op == ">":
                return l > r
            if op == "<=":
                return l <= r
            if op == ">=":
                return l >= r
            return None
        if kind == "Call":
            callee = node["callee"]
            cname = callee if isinstance(callee, str) else (callee.get("name") if isinstance(callee, dict) else None)
            args = [self.eval_expr(a, env) for a in node.get("args", [])]
            if cname == "sum":
                arr = args[0] if args else []
                return sum(arr) if isinstance(arr, list) else 0
            if cname == "enumerate":
                arr = args[0] if args else []
                if not isinstance(arr, list):
                    return []
                return [[i, arr[i]] for i in range(len(arr))]
            if cname == "address":
                x = args[0] if args else 0
                if x == 0 or x == "0" or x is None:
                    return self.ZERO_ADDRESS
                if isinstance(x, str):
                    return x.lower()
                return str(x)
            if cname in self.functions:
                return self.call_function(cname, args)
            # method call on an object (e.g. arr.length handled in Member)
            if isinstance(callee, dict) and callee.get("kind") == "Member":
                obj = self.eval_expr(callee["object"], env)
                method = callee["member"]
                if method == "length" and isinstance(obj, list):
                    return len(obj)
            return None
        if kind == "Member":
            if node.get("object", {}).get("kind") == "Ident" and node["object"]["name"] == "msg":
                if node.get("member") == "sender":
                    return self.sender
            obj = self.eval_expr(node["object"], env)
            member = node["member"]
            if member == "sender" and isinstance(obj, dict) and obj.get("__msg__"):
                return self.sender
            if member == "length" and isinstance(obj, list):
                return len(obj)
            if isinstance(obj, dict) and member in obj:
                return obj[member]
            return None
        if kind == "Index":
            obj = self.eval_expr(node["object"], env)
            idx = self.eval_expr(node["index"], env)
            if isinstance(obj, dict):
                return obj.get(idx, 0) if idx in obj else obj.get(str(idx), 0)
            if isinstance(obj, list):
                if isinstance(idx, int) and 0 <= idx < len(obj):
                    return obj[idx]
                return 0
            return 0
        if kind == "Array":
            return [self.eval_expr(it, env) for it in node.get("items", [])]
        return None

    def _eq(self, l, r):
        if isinstance(l, str) and isinstance(r, str):
            return l.lower() == r.lower() if (l.startswith("0x") and r.startswith("0x")) else l == r
        return l == r

    # ---------- statements ----------
    def exec_block(self, stmts, env):
        for s in stmts:
            self.exec_stmt(s, env)

    def exec_stmt(self, node, env):
        kind = node.get("kind")
        if kind == "LetDecl":
            if node.get("value") is not None:
                val = self.eval_expr(node["value"], env)
            else:
                t = node.get("type")
                if isinstance(t, dict) and t.get("kind") == "MappingType":
                    val = {}
                elif isinstance(t, dict) and t.get("kind") == "ArrayType":
                    val = []
                else:
                    val = 0
            env.vars[node["name"]] = val
            return
        if kind == "Require":
            cond = self.eval_expr(node["cond"], env)
            if not self.truthy(cond):
                msg = ""
                if node.get("message") is not None:
                    msg = self.eval_expr(node["message"], env)
                raise Revert("" if msg is None else str(msg))
            return
        if kind == "Return":
            val = None
            if node.get("value") is not None:
                val = self.eval_expr(node["value"], env)
            raise ReturnSignal(val)
        if kind == "If":
            if self.truthy(self.eval_expr(node["cond"], env)):
                self.exec_block(node.get("then", []), Env(env))
            else:
                handled = False
                for elif_ in node.get("elifs", []):
                    if self.truthy(self.eval_expr(elif_["cond"], env)):
                        self.exec_block(elif_.get("body", []), Env(env))
                        handled = True
                        break
                if not handled and node.get("else") is not None:
                    self.exec_block(node["else"], Env(env))
            return
        if kind == "For":
            iterable = self.eval_expr(node["iterable"], env)
            vars_ = node.get("vars", [])
            if not isinstance(iterable, list):
                iterable = list(iterable) if iterable is not None else []
            for item in iterable:
                body_env = Env(env)
                if len(vars_) == 1:
                    body_env.vars[vars_[0]] = item
                else:
                    if isinstance(item, (list, tuple)):
                        for k, v in zip(vars_, item):
                            body_env.vars[k] = v
                    else:
                        if vars_:
                            body_env.vars[vars_[0]] = item
                self.exec_block(node.get("body", []), body_env)
            return
        if kind == "While":
            while self.truthy(self.eval_expr(node["cond"], env)):
                self.exec_block(node.get("body", []), Env(env))
            return
        if kind == "Emit":
            args = [self.eval_expr(a, env) for a in node.get("args", [])]
            self.events.append({"event": node["event"], "args": args})
            return
        if kind == "ExprStmt":
            expr = node["expr"]
            if isinstance(expr, dict) and expr.get("kind") == "Assign":
                self.exec_assign(expr, env)
            else:
                self.eval_expr(expr, env)
            return
        # unknown: skip
        return

    def exec_assign(self, node, env):
        op = node["op"]
        target = node["target"]
        if target.get("kind") == "Ident":
            name = target["name"]
            rhs = self.eval_expr(node["value"], env)
            if name in self.state:
                cur = self.state[name]
                self.state[name] = self.apply_assign_op(op, cur, rhs)
            else:
                cur = env.get(name) if env.has(name) else 0
                env.set(name, self.apply_assign_op(op, cur, rhs))
            return
        if target.get("kind") == "Index":
            obj = self.eval_expr(target["object"], env)
            idx = self.eval_expr(target["index"], env)
            rhs = self.eval_expr(node["value"], env)
            if isinstance(obj, dict):
                cur = obj.get(idx, 0)
                if cur == 0 and idx not in obj:
                    # try string key
                    cur = obj.get(str(idx), 0)
                new = self.apply_assign_op(op, cur, rhs)
                obj[idx] = new
            elif isinstance(obj, list):
                i = idx
                while len(obj) <= i:
                    obj.append(0)
                cur = obj[i]
                obj[i] = self.apply_assign_op(op, cur, rhs)
            return
        if target.get("kind") == "Member":
            # not commonly assigned; skip
            return

    def call_function(self, name, args):
        fn = self.functions[name]
        fenv = Env()
        for p, a in zip(fn.get("params", []), args):
            fenv.vars[p["name"]] = a
        try:
            self.exec_block(fn.get("body", []), fenv)
        except ReturnSignal as r:
            return r.value
        # Revert propagates naturally
        return None

    # ---------- serialization ----------
    def serialize(self, v):
        if isinstance(v, bool):
            return v
        if isinstance(v, int):
            return str(v)
        if isinstance(v, str):
            return v
        if isinstance(v, list):
            return [self.serialize(x) for x in v]
        if isinstance(v, dict):
            return {str(k): self.serialize(val) for k, val in v.items()}
        if v is None:
            return None
        return str(v)


def main():
    if len(sys.argv) < 3:
        print("usage: interp.py <file.fuse> <fn_name> [json_args] [sender]", file=sys.stderr)
        sys.exit(1)
    path = sys.argv[1]
    fn_name = sys.argv[2]
    args_json = sys.argv[3] if len(sys.argv) > 3 else "{}"
    sender = sys.argv[4] if len(sys.argv) > 4 else "0x0000000000000000000000000000000000000001"

    src = open(path).read()
    ast = fusec.Parser(fusec.tokenize(src)).parse()
    errs = fusec.analyze(ast)
    if errs:
        print(json.dumps({"error": "semantic errors", "errors": [str(e) for e in errs]}))
        sys.exit(1)

    interp = Interpreter(ast, sender=sender)
    # optional initial state (5th arg)
    if len(sys.argv) > 5:
        try:
            init = json.loads(sys.argv[5])
            def deser(v):
                if isinstance(v, dict):
                    return {k: deser(val) for k, val in v.items()}
                if isinstance(v, list):
                    return [deser(x) for x in v]
                if isinstance(v, str) and v.lstrip('-').isdigit():
                    return int(v)
                return v
            interp.state = {k: deser(v) for k, v in init.items()}
        except Exception:
            pass
    args = json.loads(args_json)

    fn = interp.functions.get(fn_name)
    if fn is None:
        print(json.dumps({"error": f"unknown function {fn_name}"}))
        sys.exit(1)
    param_names = [p["name"] for p in fn.get("params", [])]
    param_types = [p.get("type") for p in fn.get("params", [])]

    def norm(v, t=None):
        if isinstance(v, str) and v.startswith("0x"):
            return v.lower()
        if isinstance(v, list):
            elem_t = t.get("elem") if isinstance(t, dict) else None
            return [norm(x, elem_t) for x in v]
        if isinstance(v, dict):
            return {k: norm(val) for k, val in v.items()}
        # coerce numeric strings to int for uint256 params
        tn = t.get("name") if isinstance(t, dict) else None
        if tn in ("uint256",) and isinstance(v, str) and v.lstrip('-').isdigit():
            return int(v)
        if tn in ("uint256",) and isinstance(v, bool):
            return int(v)
        return v

    arg_list = [norm(args.get(n), param_types[i]) for i, n in enumerate(param_names)]

    reverted = False
    reason = None
    ret = None
    # snapshot for rollback on revert (Solidity reverts all state changes)
    import copy
    snap_state = copy.deepcopy(interp.state)
    snap_events = list(interp.events)
    try:
        ret = interp.call_function(fn_name, arg_list)
    except Revert as e:
        reverted = True
        reason = e.msg
        interp.state = snap_state
        interp.events = snap_events
    except Exception as e:  # noqa: BLE001
        reverted = True
        reason = str(e)
        interp.state = snap_state
        interp.events = snap_events

    result = {
        "return": interp.serialize(ret) if ret is not None or not reverted else None,
        "reverted": reverted,
        "revertReason": reason,
        "state": {k: interp.serialize(v) for k, v in interp.state.items()},
        "events": [{"event": e["event"], "args": [interp.serialize(a) for a in e["args"]]} for e in interp.events],
    }
    # if reverted, return is null
    if reverted:
        result["return"] = None
    print(json.dumps(result))


if __name__ == "__main__":
    main()
