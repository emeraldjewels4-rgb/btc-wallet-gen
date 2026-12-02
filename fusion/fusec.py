#!/usr/bin/env python3
"""Minimal Fusion lexer + parser.

Usage:
    python fusion/fusec.py fusion/examples/distribute.fuse
    python fusion/fusec.py --tokens fusion/examples/distribute.fuse

Prints a JSON AST of the input. First step toward the compiler described in
the "Fusion Language — Specification" doc.
"""
import json
import re
import sys
from pathlib import Path

KEYWORDS = {
    "contract", "module", "fn", "async", "let", "const", "event", "require",
    "return", "for", "in", "if", "elif", "else", "while", "match", "emit",
    "true", "false", "sum", "enumerate", "await", "skip",
}
UNITS = {"ether", "gwei", "wei", "LOVER"}


class Token:
    def __init__(self, kind, value, line):
        self.kind = kind
        self.value = value
        self.line = line

    def __repr__(self):
        return f"Token({self.kind}, {self.value!r}, line={self.line})"


def tokenize(src):
    tokens = []
    i = 0
    n = len(src)
    line = 1
    pending_nl = False

    def emit_nl():
        nonlocal pending_nl
        if tokens and tokens[-1].kind != "NEWLINE" and tokens[-1].kind != "INDENT":
            tokens.append(Token("NEWLINE", "\\n", line))
            pending_nl = False

    while i < n:
        c = src[i]
        if c == "\n":
            emit_nl()
            line += 1
            i += 1
            continue
        if c in " \t\r":
            i += 1
            continue
        if c == "/" and i + 1 < n and src[i + 1] == "/":
            while i < n and src[i] != "\n":
                i += 1
            continue
        if c == "/" and i + 1 < n and src[i + 1] == "*":
            j = src.find("*/", i + 2)
            if j == -1:
                j = n
            else:
                j += 2
            # count newlines inside
            line += src[i:j].count("\n")
            i = j
            continue
        if c == '"' or c == '`':
            quote = c
            j = i + 1
            buf = ""
            while j < n and src[j] != quote:
                if src[j] == "\\" and j + 1 < n:
                    buf += src[j:j + 2]
                    j += 2
                    continue
                buf += src[j]
                j += 1
            i = j + 1
            tokens.append(Token("STRING", buf, line))
            continue
        if c.isalpha() or c == "_":
            j = i
            while j < n and (src[j].isalnum() or src[j] == "_"):
                j += 1
            word = src[i:j]
            # unit suffix on a preceding NUMBER?
            if word in UNITS and tokens and tokens[-1].kind == "NUMBER":
                tokens[-1].value = tokens[-1].value + " " + word
                i = j
                continue
            if word in KEYWORDS:
                tokens.append(Token("KEYWORD", word, line))
            else:
                tokens.append(Token("IDENT", word, line))
            i = j
            continue
        if c.isdigit():
            j = i
            # hex
            if c == "0" and i + 1 < n and src[i + 1] in "xX":
                j = i + 2
                while j < n and (src[j] in "0123456789abcdefABCDEF" or src[j] == "_"):
                    j += 1
                num = src[i:j]
            else:
                # decimal with underscores, optional fractional/exponent
                while j < n and (src[j].isdigit() or src[j] == "_"):
                    j += 1
                if j < n and src[j] == ".":
                    j += 1
                    while j < n and (src[j].isdigit() or src[j] == "_"):
                        j += 1
                if j < n and src[j] in "eE":
                    k = j + 1
                    if k < n and src[k] in "+-":
                        k += 1
                    if k < n and src[k].isdigit():
                        j = k
                        while j < n and src[j].isdigit():
                            j += 1
                num = src[i:j]
            # unit suffix?
            k = j
            while k < n and src[k] in " \t":
                k += 1
            if k < n and src[k].isalpha():
                m = re.match(r"[A-Za-z_][A-Za-z0-9_]*", src[k:])
                if m and m.group(0) in UNITS:
                    num = num + " " + m.group(0)
                    j = k + m.end()
            tokens.append(Token("NUMBER", num, line))
            i = j
            continue
        # multi-char operators
        two = src[i:i + 2]
        three = src[i:i + 3]
        if three in ("...",):
            tokens.append(Token("OP", three, line)); i += 3; continue
        if two in ("==", "!=", "<=", ">=", "->", "=>", "+=", "-=", "*=", "/=", "&&", "||", "++", "--", "<<", ">>"):
            tokens.append(Token("OP", two, line)); i += 2; continue
        if c in "+-*/%<>=!&|":
            tokens.append(Token("OP", c, line)); i += 1; continue
        if c in ".,:;()[]{}":
            tokens.append(Token("PUNCT", c, line)); i += 1; continue
        # unknown
        tokens.append(Token("UNKNOWN", c, line)); i += 1

    if tokens and tokens[-1].kind != "NEWLINE":
        tokens.append(Token("NEWLINE", "\\n", line))
    tokens.append(Token("EOF", None, line))
    return tokens


# ---------- Parser ----------

class Parser:
    def __init__(self, tokens):
        self.toks = tokens
        self.pos = 0

    def peek(self, offset=0):
        idx = self.pos + offset
        if idx >= len(self.toks):
            return self.toks[-1]
        return self.toks[idx]

    def advance(self):
        t = self.toks[self.pos]
        self.pos += 1
        return t

    def skip_nl(self):
        while self.peek().kind == "NEWLINE":
            self.advance()

    def expect(self, kind, value=None):
        t = self.peek()
        if t.kind != kind or (value is not None and t.value != value):
            raise SyntaxError(f"line {t.line}: expected {kind} {value!r}, got {t.kind} {t.value!r}")
        return self.advance()

    def parse(self):
        node = {"kind": "Module", "body": []}
        self.skip_nl()
        while self.peek().kind != "EOF":
            if self.peek().kind == "NEWLINE":
                self.advance()
                continue
            node["body"].append(self.parse_top())
            self.skip_nl()
        return node

    def parse_top(self):
        t = self.peek()
        if t.kind == "KEYWORD" and t.value == "contract":
            return self.parse_contract()
        if t.kind == "KEYWORD" and t.value in ("async", "fn"):
            return self.parse_fn()
        if t.kind == "KEYWORD" and t.value == "event":
            return self.parse_event()
        return self.parse_stmt()

    def parse_contract(self):
        self.advance()  # contract
        name = self.expect("IDENT").value
        self.expect("PUNCT", "{")
        self.skip_nl()
        body = []
        while not (self.peek().kind == "PUNCT" and self.peek().value == "}"):
            if self.peek().kind == "NEWLINE":
                self.advance()
                continue
            if self.peek().kind == "EOF":
                break
            body.append(self.parse_decl_or_stmt())
            self.skip_nl()
        self.expect("PUNCT", "}")
        return {"kind": "Contract", "name": name, "body": body}

    def _is_type_start(self):
        t = self.peek()
        if (t.kind == "KEYWORD" or t.kind == "IDENT") and t.value == "mapping":
            return True
        if t.kind == "IDENT" and t.value in ("uint256", "address", "bool", "string", "bytes32", "mapping"):
            return True
        return False

    def parse_decl_or_stmt(self):
        t = self.peek()
        if t.kind == "KEYWORD" and t.value in ("let", "const"):
            return self.parse_let()
        if self._is_type_start():
            typ = self.parse_type()
            name = self.expect("IDENT").value
            value = None
            if self.peek().kind == "OP" and self.peek().value == "=":
                self.advance()
                value = self.parse_expr()
            return {"kind": "LetDecl", "const": False, "name": name, "type": typ, "value": value}
        if t.kind == "KEYWORD" and t.value == "event":
            return self.parse_event()
        if t.kind == "KEYWORD" and t.value in ("async", "fn"):
            return self.parse_fn()
        return self.parse_stmt()

    def parse_let(self):
        const = self.peek().value == "const"
        self.advance()
        name = self.expect("IDENT").value
        typ = None
        if self.peek().kind == "PUNCT" and self.peek().value == ":":
            self.advance()
            typ = self.parse_type()
        value = None
        if self.peek().kind == "OP" and self.peek().value == "=":
            self.advance()
            value = self.parse_expr()
        return {"kind": "LetDecl", "const": const, "name": name, "type": typ, "value": value}

    def parse_event(self):
        self.advance()  # event
        name = self.expect("IDENT").value
        params = self.parse_params()
        return {"kind": "EventDecl", "name": name, "params": params}

    def parse_fn(self):
        async_ = False
        if self.peek().kind == "KEYWORD" and self.peek().value == "async":
            async_ = True
            self.advance()
        self.expect("KEYWORD", "fn")
        name = self.expect("IDENT").value
        params = self.parse_params()
        ret = None
        if self.peek().kind == "OP" and self.peek().value == "->":
            self.advance()
            ret = self.parse_type()
        self.expect("PUNCT", "{")
        self.skip_nl()
        body = []
        while not (self.peek().kind == "PUNCT" and self.peek().value == "}"):
            if self.peek().kind == "NEWLINE":
                self.advance()
                continue
            if self.peek().kind == "EOF":
                break
            body.append(self.parse_decl_or_stmt())
            self.skip_nl()
        self.expect("PUNCT", "}")
        return {"kind": "Fn", "async": async_, "name": name, "params": params, "returnType": ret, "body": body}

    def parse_params(self):
        self.expect("PUNCT", "(")
        params = []
        self.skip_nl()
        if not (self.peek().kind == "PUNCT" and self.peek().value == ")"):
            params.append(self.parse_param())
            while self.peek().kind == "PUNCT" and self.peek().value == ",":
                self.advance()
                self.skip_nl()
                if self.peek().kind == "PUNCT" and self.peek().value == ")":
                    break
                params.append(self.parse_param())
        self.expect("PUNCT", ")")
        return params

    def parse_param(self):
        name = self.expect("IDENT").value
        typ = None
        if self.peek().kind == "PUNCT" and self.peek().value == ":":
            self.advance()
            typ = self.parse_type()
        return {"name": name, "type": typ}

    def parse_type(self):
        if (self.peek().kind in ("KEYWORD", "IDENT")) and self.peek().value == "mapping":
            self.advance()
            self.expect("PUNCT", "(")
            kt = self.parse_type()
            self.expect("OP", "=>")
            vt = self.parse_type()
            self.expect("PUNCT", ")")
            t = {"kind": "MappingType", "key": kt, "value": vt}
        else:
            t = {"kind": "NamedType", "name": self.expect("IDENT").value}
        # array suffix
        while self.peek().kind == "PUNCT" and self.peek().value == "[":
            self.advance()
            if self.peek().kind == "PUNCT" and self.peek().value == "]":
                self.advance()
                t = {"kind": "ArrayType", "elem": t}
            else:
                idx = self.parse_expr()
                self.expect("PUNCT", "]")
                t = {"kind": "ArrayType", "elem": t, "size": idx}
        return t

    def parse_stmt(self):
        t = self.peek()
        if t.kind == "KEYWORD" and t.value == "require":
            self.advance()
            self.expect("PUNCT", "(")
            cond = self.parse_expr()
            msg = None
            if self.peek().kind == "PUNCT" and self.peek().value == ",":
                self.advance()
                msg = self.parse_expr()
            self.expect("PUNCT", ")")
            return {"kind": "Require", "cond": cond, "message": msg}
        if t.kind == "KEYWORD" and t.value == "return":
            self.advance()
            if self.peek().kind in ("NEWLINE", "PUNCT") and self.peek().value in ("\n", "}"):
                return {"kind": "Return", "value": None}
            return {"kind": "Return", "value": self.parse_expr()}
        if t.kind == "KEYWORD" and t.value == "for":
            self.advance()
            # for i, r in enumerate(recipients)  OR  for r in items
            # parse first var
            first = self.expect("IDENT").value
            vars_ = [first]
            if self.peek().kind == "PUNCT" and self.peek().value == ",":
                while self.peek().kind == "PUNCT" and self.peek().value == ",":
                    self.advance()
                    vars_.append(self.expect("IDENT").value)
            self.expect("KEYWORD", "in")
            iterable = self.parse_expr()
            self.expect("PUNCT", "{")
            self.skip_nl()
            body = []
            while not (self.peek().kind == "PUNCT" and self.peek().value == "}"):
                if self.peek().kind == "NEWLINE":
                    self.advance()
                    continue
                if self.peek().kind == "EOF":
                    break
                body.append(self.parse_decl_or_stmt())
                self.skip_nl()
            self.expect("PUNCT", "}")
            return {"kind": "For", "vars": vars_, "iterable": iterable, "body": body}
        if t.kind == "KEYWORD" and t.value == "if":
            return self.parse_if()
        if t.kind == "KEYWORD" and t.value == "emit":
            self.advance()
            name = self.expect("IDENT").value
            args = self.parse_call_args()
            return {"kind": "Emit", "event": name, "args": args}
        if t.kind == "KEYWORD" and t.value == "while":
            self.advance()
            cond = self.parse_expr()
            self.expect("PUNCT", "{")
            self.skip_nl()
            body = []
            while not (self.peek().kind == "PUNCT" and self.peek().value == "}"):
                if self.peek().kind == "NEWLINE":
                    self.advance()
                    continue
                if self.peek().kind == "EOF":
                    break
                body.append(self.parse_decl_or_stmt())
                self.skip_nl()
            self.expect("PUNCT", "}")
            return {"kind": "While", "cond": cond, "body": body}
        # expression statement (may be assignment)
        expr = self.parse_expr()
        return {"kind": "ExprStmt", "expr": expr}

    def parse_if(self):
        self.advance()  # if
        cond = self.parse_expr()
        self.expect("PUNCT", "{")
        self.skip_nl()
        then_body = []
        while not (self.peek().kind == "PUNCT" and self.peek().value == "}"):
            if self.peek().kind == "NEWLINE":
                self.advance()
                continue
            if self.peek().kind == "EOF":
                break
            then_body.append(self.parse_decl_or_stmt())
            self.skip_nl()
        self.expect("PUNCT", "}")
        elifs = []
        else_body = None
        while self.peek().kind == "KEYWORD" and self.peek().value == "elif":
            self.advance()
            ec = self.parse_expr()
            self.expect("PUNCT", "{")
            self.skip_nl()
            eb = []
            while not (self.peek().kind == "PUNCT" and self.peek().value == "}"):
                if self.peek().kind == "NEWLINE":
                    self.advance()
                    continue
                if self.peek().kind == "EOF":
                    break
                eb.append(self.parse_decl_or_stmt())
                self.skip_nl()
            self.expect("PUNCT", "}")
            elifs.append({"cond": ec, "body": eb})
        if self.peek().kind == "KEYWORD" and self.peek().value == "else":
            self.advance()
            self.expect("PUNCT", "{")
            self.skip_nl()
            else_body = []
            while not (self.peek().kind == "PUNCT" and self.peek().value == "}"):
                if self.peek().kind == "NEWLINE":
                    self.advance()
                    continue
                if self.peek().kind == "EOF":
                    break
                else_body.append(self.parse_decl_or_stmt())
                self.skip_nl()
            self.expect("PUNCT", "}")
        return {"kind": "If", "cond": cond, "then": then_body, "elifs": elifs, "else": else_body}

    # ---- expressions ----
    def parse_expr(self):
        return self.parse_assignment()

    def parse_assignment(self):
        expr = self.parse_or()
        if self.peek().kind == "OP" and self.peek().value in ("=", "+=", "-=", "*=", "/="):
            op = self.advance().value
            rhs = self.parse_assignment()
            return {"kind": "Assign", "op": op, "target": expr, "value": rhs}
        return expr

    def parse_or(self):
        node = self.parse_and()
        while self.peek().kind == "OP" and self.peek().value == "||":
            self.advance()
            rhs = self.parse_and()
            node = {"kind": "BinOp", "op": "||", "left": node, "right": rhs}
        return node

    def parse_and(self):
        node = self.parse_equality()
        while self.peek().kind == "OP" and self.peek().value == "&&":
            self.advance()
            rhs = self.parse_equality()
            node = {"kind": "BinOp", "op": "&&", "left": node, "right": rhs}
        return node

    def parse_equality(self):
        node = self.parse_relational()
        while self.peek().kind == "OP" and self.peek().value in ("==", "!="):
            op = self.advance().value
            rhs = self.parse_relational()
            node = {"kind": "BinOp", "op": op, "left": node, "right": rhs}
        return node

    def parse_relational(self):
        node = self.parse_additive()
        while self.peek().kind == "OP" and self.peek().value in ("<", ">", "<=", ">="):
            op = self.advance().value
            rhs = self.parse_additive()
            node = {"kind": "BinOp", "op": op, "left": node, "right": rhs}
        return node

    def parse_additive(self):
        node = self.parse_multiplicative()
        while self.peek().kind == "OP" and self.peek().value in ("+", "-"):
            op = self.advance().value
            rhs = self.parse_multiplicative()
            node = {"kind": "BinOp", "op": op, "left": node, "right": rhs}
        return node

    def parse_multiplicative(self):
        node = self.parse_unary()
        while self.peek().kind == "OP" and self.peek().value in ("*", "/", "%"):
            op = self.advance().value
            rhs = self.parse_unary()
            node = {"kind": "BinOp", "op": op, "left": node, "right": rhs}
        return node

    def parse_unary(self):
        if self.peek().kind == "OP" and self.peek().value in ("!", "-"):
            op = self.advance().value
            operand = self.parse_unary()
            return {"kind": "UnaryOp", "op": op, "operand": operand}
        if self.peek().kind == "KEYWORD" and self.peek().value == "await":
            self.advance()
            operand = self.parse_unary()
            return {"kind": "Await", "expr": operand}
        return self.parse_primary()

    def parse_primary(self):
        t = self.peek()
        if t.kind == "NUMBER":
            self.advance()
            return {"kind": "Number", "value": t.value}
        if t.kind == "STRING":
            self.advance()
            return {"kind": "String", "value": t.value}
        if t.kind == "KEYWORD" and t.value in ("true", "false"):
            self.advance()
            return {"kind": "Bool", "value": t.value == "true"}
        if t.kind == "PUNCT" and t.value == "(":
            self.advance()
            e = self.parse_expr()
            self.expect("PUNCT", ")")
            return e
        if t.kind == "PUNCT" and t.value == "[":
            self.advance()
            items = []
            self.skip_nl()
            if not (self.peek().kind == "PUNCT" and self.peek().value == "]"):
                items.append(self.parse_expr())
                while self.peek().kind == "PUNCT" and self.peek().value == ",":
                    self.advance()
                    self.skip_nl()
                    if self.peek().kind == "PUNCT" and self.peek().value == "]":
                        break
                    items.append(self.parse_expr())
            self.expect("PUNCT", "]")
            return {"kind": "Array", "items": items}
        if t.kind == "IDENT" or (t.kind == "KEYWORD" and t.value not in ("true", "false")):
            # could be keyword used as value (e.g. sum, enumerate) - treat as ident
            self.advance()
            name = t.value
            # function call
            if self.peek().kind == "PUNCT" and self.peek().value == "(":
                args = self.parse_call_args()
                return {"kind": "Call", "callee": {"kind": "Ident", "name": name}, "args": args}
            node = {"kind": "Ident", "name": name}
            # member access / indexing
            while True:
                if self.peek().kind == "PUNCT" and self.peek().value == ".":
                    self.advance()
                    member = self.expect("IDENT").value
                    node = {"kind": "Member", "object": node, "member": member}
                    if self.peek().kind == "PUNCT" and self.peek().value == "(":
                        args = self.parse_call_args()
                        node = {"kind": "Call", "callee": node, "args": args}
                elif self.peek().kind == "PUNCT" and self.peek().value == "[":
                    self.advance()
                    idx = self.parse_expr()
                    self.expect("PUNCT", "]")
                    node = {"kind": "Index", "object": node, "index": idx}
                else:
                    break
            return node
        raise SyntaxError(f"line {t.line}: unexpected token {t.kind} {t.value!r}")

    def parse_call_args(self):
        self.expect("PUNCT", "(")
        args = []
        self.skip_nl()
        if not (self.peek().kind == "PUNCT" and self.peek().value == ")"):
            args.append(self.parse_expr())
            while self.peek().kind == "PUNCT" and self.peek().value == ",":
                self.advance()
                self.skip_nl()
                if self.peek().kind == "PUNCT" and self.peek().value == ")":
                    break
                args.append(self.parse_expr())
        self.expect("PUNCT", ")")
        return args


class SemanticAnalyzer:
    """Minimal semantic pass: resolve names, validate declared types, report errors."""

    BUILTIN_TYPES = {"uint256", "address", "bool", "string", "bytes32"}
    BUILTIN_FUNCS = {"sum", "enumerate"}
    BUILTIN_VARS = {"msg"}

    def __init__(self):
        self.errors = []

    def analyze(self, ast):
        self.errors = []
        if ast.get("kind") == "Module":
            gscope = self._scope(None)
            for node in ast.get("body", []):
                if node.get("kind") == "Contract":
                    gscope["symbols"][node["name"]] = "contract"
                elif node.get("kind") == "Fn":
                    gscope["symbols"][node["name"]] = "fn"
            for node in ast.get("body", []):
                self._top(node, gscope)
        return self.errors

    def _scope(self, parent):
        return {"parent": parent, "symbols": {}}

    def _lookup(self, name, scope):
        s = scope
        while s is not None:
            if name in s["symbols"]:
                return True
            s = s["parent"]
        return name in self.BUILTIN_VARS or name in self.BUILTIN_FUNCS or name in self.BUILTIN_TYPES

    def _declare(self, name, scope):
        if name in scope["symbols"]:
            self.errors.append(f"redeclaration of '{name}'")
        scope["symbols"][name] = True

    def _valid_type(self, tnode, scope):
        if tnode is None:
            return True
        kind = tnode.get("kind")
        if kind == "NamedType":
            if tnode["name"] not in self.BUILTIN_TYPES:
                self.errors.append(f"unknown type '{tnode['name']}'")
                return False
            return True
        if kind == "MappingType":
            ok = self._valid_type(tnode.get("key"), scope)
            ok = self._valid_type(tnode.get("value"), scope) and ok
            return ok
        if kind == "ArrayType":
            return self._valid_type(tnode.get("elem"), scope)
        self.errors.append(f"invalid type node '{kind}'")
        return False

    def _top(self, node, scope):
        kind = node.get("kind")
        if kind == "Contract":
            cscope = self._scope(scope)
            for m in node.get("body", []):
                if m.get("kind") == "LetDecl":
                    cscope["symbols"][m["name"]] = "field"
                elif m.get("kind") == "Fn":
                    cscope["symbols"][m["name"]] = "method"
                elif m.get("kind") == "EventDecl":
                    cscope["symbols"][m["name"]] = "event"
            for m in node.get("body", []):
                self._member(m, cscope)
        elif kind == "Fn":
            self._function(node, scope)
        elif kind == "LetDecl":
            self._let(node, scope)
        else:
            self._stmt(node, scope)

    def _member(self, node, scope):
        kind = node.get("kind")
        if kind == "LetDecl":
            self._let(node, scope)
        elif kind == "Fn":
            self._function(node, scope)
        elif kind == "EventDecl":
            for p in node.get("params", []):
                self._valid_type(p.get("type"), scope)
        else:
            self._stmt(node, scope)

    def _function(self, node, parent_scope):
        fscope = self._scope(parent_scope)
        for p in node.get("params", []):
            self._valid_type(p.get("type"), fscope)
            self._declare(p["name"], fscope)
        for stmt in node.get("body", []):
            self._stmt(stmt, fscope)

    def _let(self, node, scope):
        self._valid_type(node.get("type"), scope)
        if node.get("value") is not None:
            self._expr(node["value"], scope)
        # Avoid redeclaration errors for names pre-registered during the
        # two-pass contract analysis (forward references).
        if node["name"] not in scope["symbols"]:
            self._declare(node["name"], scope)

    def _stmt(self, node, scope):
        kind = node.get("kind")
        if kind == "LetDecl":
            self._let(node, scope)
        elif kind == "Require":
            self._expr(node.get("cond"), scope)
            if node.get("message") is not None:
                self._expr(node["message"], scope)
        elif kind == "Return":
            if node.get("value") is not None:
                self._expr(node["value"], scope)
        elif kind == "For":
            self._expr(node.get("iterable"), scope)
            body_scope = self._scope(scope)
            for v in node.get("vars", []):
                body_scope["symbols"][v] = True
            for s in node.get("body", []):
                self._stmt(s, body_scope)
        elif kind == "If":
            self._expr(node.get("cond"), scope)
            then_scope = self._scope(scope)
            for s in node.get("then", []):
                self._stmt(s, then_scope)
            for elif_ in node.get("elifs", []):
                self._expr(elif_.get("cond"), scope)
                es = self._scope(scope)
                for s in elif_.get("body", []):
                    self._stmt(s, es)
            if node.get("else") is not None:
                es = self._scope(scope)
                for s in node["else"]:
                    self._stmt(s, es)
        elif kind == "While":
            self._expr(node.get("cond"), scope)
            body_scope = self._scope(scope)
            for s in node.get("body", []):
                self._stmt(s, body_scope)
        elif kind == "Emit":
            for a in node.get("args", []):
                self._expr(a, scope)
        elif kind == "ExprStmt":
            self._expr(node.get("expr"), scope)
        else:
            self.errors.append(f"unknown statement kind '{kind}'")

    def _expr(self, node, scope):
        if not isinstance(node, dict):
            return
        kind = node.get("kind")
        if kind == "Ident":
            if not self._lookup(node["name"], scope):
                self.errors.append(f"undefined name '{node['name']}'")
        elif kind in ("Number", "String", "Bool"):
            pass
        elif kind == "Array":
            for it in node.get("items", []):
                self._expr(it, scope)
        elif kind == "UnaryOp":
            self._expr(node.get("operand"), scope)
        elif kind == "Await":
            self._expr(node.get("expr"), scope)
        elif kind == "BinOp":
            self._expr(node.get("left"), scope)
            self._expr(node.get("right"), scope)
        elif kind == "Assign":
            self._expr(node.get("target"), scope)
            self._expr(node.get("value"), scope)
        elif kind == "Member":
            self._expr(node.get("object"), scope)
        elif kind == "Index":
            self._expr(node.get("object"), scope)
            self._expr(node.get("index"), scope)
        elif kind == "Call":
            callee = node.get("callee")
            if isinstance(callee, str):
                if callee not in self.BUILTIN_FUNCS and callee not in self.BUILTIN_TYPES and not self._lookup(callee, scope):
                    self.errors.append(f"undefined function '{callee}'")
                callee = None
            if isinstance(callee, dict) and callee.get("kind") == "Ident":
                if not self._lookup(callee["name"], scope) and callee["name"] not in self.BUILTIN_FUNCS and callee["name"] not in self.BUILTIN_TYPES:
                    self.errors.append(f"undefined function '{callee['name']}'")
            elif isinstance(callee, dict):
                self._expr(callee, scope)
            for a in node.get("args", []):
                self._expr(a, scope)
        else:
            if kind is not None:
                self.errors.append(f"unknown expression kind '{kind}'")


def analyze(ast):
    """Run semantic analysis on an AST; return list of error strings."""
    return SemanticAnalyzer().analyze(ast)


class SolidityGenerator:
    """Emit a Solidity contract from a parsed (and optionally checked) AST."""

    TYPE_MAP = {"uint256": "uint256", "address": "address", "bool": "bool",
                "string": "string", "bytes32": "bytes32"}

    def __init__(self):
        self.scope_stack = []

    def generate(self, ast):
        lines = ["// SPDX-License-Identifier: MIT", "pragma solidity ^0.8.20;", ""]
        for node in ast.get("body", []):
            if node.get("kind") == "Contract":
                lines.append(self.gen_contract(node))
                lines.append("")
            elif node.get("kind") == "Fn":
                lines.append(self.gen_fn(node))
                lines.append("")
        return "\n".join(lines).rstrip() + "\n"

    # ---- type helpers ----
    def sol_type(self, tnode):
        if tnode is None:
            return "uint256"
        kind = tnode.get("kind")
        if kind == "NamedType":
            return self.TYPE_MAP.get(tnode["name"], tnode["name"])
        if kind == "ArrayType":
            return self.sol_type(tnode.get("elem")) + "[]"
        if kind == "MappingType":
            return f"mapping({self.sol_type(tnode.get('key'))} => {self.sol_type(tnode.get('value'))})"
        return "uint256"

    def _is_reference(self, tnode):
        if not isinstance(tnode, dict):
            return False
        if tnode.get("kind") == "ArrayType":
            return True
        if tnode.get("kind") == "NamedType" and tnode.get("name") == "string":
            return True
        return False

    def ref_type(self, tnode, location):
        base = self.sol_type(tnode)
        if self._is_reference(tnode):
            return f"{base} {location}"
        return base

    def lookup_type(self, name):
        for scope in reversed(self.scope_stack):
            if name in scope:
                return scope[name]
        return None

    def expr_type(self, node):
        if not isinstance(node, dict):
            return None
        kind = node.get("kind")
        if kind == "Number":
            return "uint256"
        if kind == "String":
            return "string"
        if kind == "Bool":
            return "bool"
        if kind == "Ident":
            tn = self.lookup_type(node["name"])
            if isinstance(tn, dict):
                if tn.get("kind") == "NamedType":
                    return tn["name"]
                if tn.get("kind") == "ArrayType":
                    return "array"
            return None
        if kind == "BinOp":
            lt = self.expr_type(node.get("left"))
            rt = self.expr_type(node.get("right"))
            if lt == "uint256" and rt == "uint256" and node.get("op") in ("+", "-", "*", "/", "%"):
                return "uint256"
            if node.get("op") in ("==", "!=", "<", ">", "<=", ">=", "&&", "||"):
                return "bool"
            return None
        if kind == "Member":
            if node.get("object", {}).get("kind") == "Ident" and node["object"]["name"] == "msg" and node.get("member") == "sender":
                return "address"
            return None
        if kind == "Index":
            tn = self.lookup_type_for_expr(node.get("object"))
            if isinstance(tn, dict) and tn.get("kind") == "ArrayType":
                et = tn.get("elem")
                if isinstance(et, dict) and et.get("kind") == "NamedType":
                    return et["name"]
            return None
        if kind == "Call":
            callee = node.get("callee")
            cname = callee if isinstance(callee, str) else (callee.get("name") if isinstance(callee, dict) else None)
            if cname == "address":
                return "address"
            return None
        return None

    def lookup_type_for_expr(self, expr):
        if isinstance(expr, dict) and expr.get("kind") == "Ident":
            return self.lookup_type(expr["name"])
        return None

    def indent(self, text):
        return "\n".join("    " + line if line.strip() else line for line in text.split("\n"))

    def quote(self, s):
        s = s.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")
        return '"' + s + '"'

    def _is_constant_expr(self, node):
        if not isinstance(node, dict):
            return True
        kind = node.get("kind")
        if kind in ("Number", "String", "Bool"):
            return True
        if kind == "UnaryOp":
            return self._is_constant_expr(node.get("operand"))
        if kind == "BinOp":
            return self._is_constant_expr(node.get("left")) and self._is_constant_expr(node.get("right"))
        if kind == "Ident":
            # A const field reference is constant; other idents (msg, params) are not.
            tn = self.lookup_type(node["name"])
            # We don't track const-ness in type map; treat unknown idents as non-constant.
            return False
        # Calls, members (msg.sender), indexing, arrays are non-constant.
        return False

    def _collect_reassigned(self, node, out):
        if not isinstance(node, dict):
            return
        kind = node.get("kind")
        if kind == "ExprStmt" and isinstance(node.get("expr"), dict) and node["expr"].get("kind") == "Assign":
            target = node["expr"].get("target")
            if isinstance(target, dict) and target.get("kind") == "Ident":
                out.add(target["name"])
        for v in node.values():
            if isinstance(v, dict):
                self._collect_reassigned(v, out)
            elif isinstance(v, list):
                for item in v:
                    self._collect_reassigned(item, out)

    def gen_contract(self, node):
        self.scope_stack.append({})
        for m in node.get("body", []):
            if m.get("kind") == "LetDecl":
                self.scope_stack[-1][m["name"]] = m.get("type")
        # Determine which fields need constructor initialization.
        reassigned = set()
        for m in node.get("body", []):
            if m.get("kind") == "Fn":
                self._collect_reassigned(m, reassigned)
        ctor_fields = []
        for m in node.get("body", []):
            if m.get("kind") == "LetDecl" and m.get("value") is not None and not m.get("const"):
                if not self._is_constant_expr(m["value"]):
                    ctor_fields.append(m["name"])
        self._ctor_fields = ctor_fields
        self._ctor_immutable = {name: (name not in reassigned) for name in ctor_fields}
        self._reassigned = reassigned

        body_lines = []
        for m in node.get("body", []):
            if m.get("kind") == "LetDecl":
                body_lines.append(self.gen_let(m))
            elif m.get("kind") == "EventDecl":
                body_lines.append(self.gen_event(m))
            elif m.get("kind") == "Fn":
                body_lines.append(self.gen_fn(m))
            else:
                body_lines.append(f"/* unsupported {m.get('kind')} */")
        if self._ctor_fields:
            ctor_lines = ["constructor() {"]
            for name in self._ctor_fields:
                # find the field's initializer expr
                pass
            # Build assignments from field decls.
            init_map = {}
            for m in node.get("body", []):
                if m.get("kind") == "LetDecl" and m["name"] in self._ctor_fields:
                    init_map[m["name"]] = m["value"]
            for name in self._ctor_fields:
                val = self.gen_expr(init_map[name])
                ctor_lines.append(f"    {name} = {val};")
            ctor_lines.append("}")
            body_lines.append("\n".join(ctor_lines))
        # Helper for the Fusion `sum(...)` builtin.
        body_lines.append("function _sum(uint256[] calldata arr) internal pure returns (uint256) {\n    uint256 s = 0;\n    for (uint256 i = 0; i < arr.length; i++) {\n        s += arr[i];\n    }\n    return s;\n}")
        # Helper for rendering uint256 in template literals.
        body_lines.append("function _toString(uint256 value) internal pure returns (string memory) {\n    if (value == 0) { return \"0\"; }\n    uint256 temp = value;\n    uint256 digits;\n    while (temp != 0) { digits++; temp /= 10; }\n    bytes memory buffer = new bytes(digits);\n    while (value != 0) {\n        digits -= 1;\n        buffer[digits] = bytes1(uint8(48 + uint256(value % 10)));\n        value /= 10;\n    }\n    return string(buffer);\n}")
        self.scope_stack.pop()
        body = self.indent("\n".join(body_lines))
        return f"contract {node['name']} {{\n{body}\n}}"

    def gen_let(self, node):
        t = self.sol_type(node.get("type"))
        name = node["name"]
        scope = self.scope_stack[-1]
        scope[name] = node.get("type")
        if node.get("const"):
            if node.get("value") is not None:
                return f"{t} public constant {name} = {self.gen_expr(node['value'])};"
            return f"{t} public constant {name};"
        # Non-constant initializer -> initialized in constructor.
        if node.get("value") is not None and not self._is_constant_expr(node["value"]):
            immutable = getattr(self, "_ctor_immutable", {}).get(name, False)
            if immutable:
                return f"{t} public immutable {name};"
            return f"{t} public {name};"
        if node.get("value") is not None:
            return f"{t} public {name} = {self.gen_expr(node['value'])};"
        return f"{t} public {name};"

    def gen_event(self, node):
        params = ", ".join(f"{self.sol_type(p.get('type'))} {p['name']}" for p in node.get("params", []))
        return f"event {node['name']}({params});"

    def gen_fn(self, node):
        name = node["name"]
        params = ", ".join(f"{self.ref_type(p.get('type'), 'calldata')} {p['name']}" for p in node.get("params", []))
        fscope = {}
        for p in node.get("params", []):
            fscope[p["name"]] = p.get("type")
        self.scope_stack.append(fscope)
        ret = node.get("returnType")
        ret_str = f" returns ({self.ref_type(ret, 'memory')})" if ret else ""
        body_lines = [self.gen_stmt(s) for s in node.get("body", [])]
        body = "\n".join(body_lines)
        self.scope_stack.pop()
        return f"function {name}({params}) public{ret_str} {{\n{self.indent(body)}\n}}"

    def gen_stmt(self, node):
        kind = node.get("kind")
        if kind == "LetDecl":
            t = self.sol_type(node.get("type"))
            name = node["name"]
            self.scope_stack[-1][name] = node.get("type")
            if node.get("value") is not None:
                return f"{t} {name} = {self.gen_expr(node['value'])};"
            return f"{t} {name};"
        if kind == "Require":
            cond = self.gen_expr(node.get("cond"))
            if node.get("message") is not None:
                msg = self.gen_expr(node["message"])
                return f'require({cond}, {msg});'
            return f"require({cond});"
        if kind == "Return":
            if node.get("value") is None:
                return "return;"
            return f"return {self.gen_expr(node['value'])};"
        if kind == "For":
            vars_ = node.get("vars", [])
            iterable = node.get("iterable")
            if (isinstance(iterable, dict) and iterable.get("kind") == "Call"
                    and isinstance(iterable.get("callee"), dict)
                    and iterable["callee"].get("name") == "enumerate"):
                arr_expr = iterable["args"][0]
                arr_code = self.gen_expr(arr_expr)
                idx = vars_[0]
                elem_var = vars_[1] if len(vars_) > 1 else None
                arr_type = self.lookup_type_for_expr(arr_expr)
                elem_type = "address"
                if isinstance(arr_type, dict) and arr_type.get("kind") == "ArrayType":
                    elem_type = self.sol_type(arr_type.get("elem"))
                loop_scope = dict(self.scope_stack[-1])
                loop_scope[idx] = {"kind": "NamedType", "name": "uint256"}
                if elem_var:
                    loop_scope[elem_var] = {"kind": "NamedType", "name": elem_type}
                self.scope_stack.append(loop_scope)
                lines = [f"for (uint256 {idx} = 0; {idx} < {arr_code}.length; {idx}++) {{"]
                if elem_var:
                    lines.append(f"    {elem_type} {elem_var} = {arr_code}[{idx}];")
                for s in node.get("body", []):
                    lines.append("    " + self.gen_stmt(s))
                lines.append("}")
                self.scope_stack.pop()
                return "\n".join(lines)
            return "/* unsupported for */;"
        if kind == "If":
            cond = self.gen_expr(node.get("cond"))
            lines = [f"if ({cond}) {{"]
            then_scope = dict(self.scope_stack[-1])
            self.scope_stack.append(then_scope)
            for s in node.get("then", []):
                lines.append("    " + self.gen_stmt(s))
            self.scope_stack.pop()
            lines.append("}")
            for elif_ in node.get("elifs", []):
                ec = self.gen_expr(elif_.get("cond"))
                lines.append(f"else if ({ec}) {{")
                es = dict(self.scope_stack[-1])
                self.scope_stack.append(es)
                for s in elif_.get("body", []):
                    lines.append("    " + self.gen_stmt(s))
                self.scope_stack.pop()
                lines.append("}")
            if node.get("else") is not None:
                lines.append("else {")
                es = dict(self.scope_stack[-1])
                self.scope_stack.append(es)
                for s in node["else"]:
                    lines.append("    " + self.gen_stmt(s))
                self.scope_stack.pop()
                lines.append("}")
            return "\n".join(lines)
        if kind == "While":
            cond = self.gen_expr(node.get("cond"))
            lines = [f"while ({cond}) {{"]
            ws = dict(self.scope_stack[-1])
            self.scope_stack.append(ws)
            for s in node.get("body", []):
                lines.append("    " + self.gen_stmt(s))
            self.scope_stack.pop()
            lines.append("}")
            return "\n".join(lines)
        if kind == "Emit":
            args = ", ".join(self.gen_expr(a) for a in node.get("args", []))
            return f"emit {node['event']}({args});"
        if kind == "ExprStmt":
            expr = node.get("expr")
            if isinstance(expr, dict) and expr.get("kind") == "Assign":
                target = self.gen_expr(expr.get("target"))
                val = self.gen_expr(expr.get("value"))
                return f"{target} {expr.get('op')} {val};"
            return f"{self.gen_expr(expr)};"
        return f"/* unsupported stmt {kind} */;"

    def gen_expr(self, node):
        if not isinstance(node, dict):
            return str(node)
        kind = node.get("kind")
        if kind == "Ident":
            return node["name"]
        if kind == "Number":
            return node["value"]
        if kind == "Bool":
            return "true" if node.get("value") else "false"
        if kind == "String":
            return self.gen_string(node.get("value", ""))
        if kind == "UnaryOp":
            op = node.get("op")
            operand = self.gen_expr(node.get("operand"))
            if op == "-":
                return f"-{operand}"
            return f"{op}{operand}"
        if kind == "BinOp":
            left = self.gen_expr(node.get("left"))
            right = self.gen_expr(node.get("right"))
            return f"({left} {node.get('op')} {right})"
        if kind == "Await":
            return self.gen_expr(node.get("expr"))
        if kind == "Member":
            return f"{self.gen_expr(node.get('object'))}.{node.get('member')}"
        if kind == "Index":
            return f"{self.gen_expr(node.get('object'))}[{self.gen_expr(node.get('index'))}]"
        if kind == "Call":
            callee = node.get("callee")
            if isinstance(callee, str):
                cname = "_sum" if callee == "sum" else callee
            elif isinstance(callee, dict):
                cname = callee.get("name") if callee.get("kind") == "Ident" else self.gen_expr(callee)
                if cname == "sum":
                    cname = "_sum"
            else:
                cname = str(callee)
            args = ", ".join(self.gen_expr(a) for a in node.get("args", []))
            return f"{cname}({args})"
        if kind == "Array":
            items = node.get("items", [])
            if not items:
                return ""
            return "/* array literal unsupported */"
        return f"/* expr {kind} */"

    def gen_string(self, value):
        # split template literal on ${...}
        segments = []
        buf = ""
        i = 0
        n = len(value)
        while i < n:
            if value[i] == "$" and i + 1 < n and value[i + 1] == "{":
                if buf:
                    segments.append(("str", buf))
                    buf = ""
                depth = 0
                j = i
                while j < n:
                    if value[j] == "{":
                        depth += 1
                    elif value[j] == "}":
                        depth -= 1
                        if depth == 0:
                            break
                    j += 1
                expr_src = value[i + 2:j]
                toks = tokenize(expr_src)
                p = Parser(toks)
                expr_node = p.parse_expr()
                segments.append(("expr", expr_node))
                i = j + 1
            else:
                buf += value[i]
                i += 1
        if buf:
            segments.append(("str", buf))
        if not segments:
            return '""'
        if len(segments) == 1 and segments[0][0] == "str":
            return self.quote(segments[0][1])
        parts = []
        for typ, val in segments:
            if typ == "str":
                parts.append(self.quote(val))
            else:
                code = self.gen_expr(val)
                t = self.expr_type(val)
                if t == "string":
                    parts.append(code)
                else:
                    parts.append(f"_toString({code})")
        return f"string(abi.encodePacked({', '.join(parts)}))"


def generate_solidity(ast):
    return SolidityGenerator().generate(ast)


def main():
    args = sys.argv[1:]
    show_tokens = False
    check = False
    solidity = False
    path = None
    for a in args:
        if a == "--tokens":
            show_tokens = True
        elif a == "--check":
            check = True
        elif a == "--solidity":
            solidity = True
        else:
            path = a
    if path is None:
        print("usage: fusec.py [--tokens|--check|--solidity] <file.fuse>", file=sys.stderr)
        sys.exit(1)
    src = Path(path).read_text()
    toks = tokenize(src)
    if show_tokens:
        for t in toks:
            print(t)
        return
    parser = Parser(toks)
    ast = parser.parse()
    if check:
        errs = analyze(ast)
        if errs:
            for e in errs:
                print(f"error: {e}", file=sys.stderr)
            sys.exit(1)
        print("ok: no semantic errors")
        return
    if solidity:
        print(generate_solidity(ast))
        return
    print(json.dumps(ast, indent=2))


if __name__ == "__main__":
    main()
