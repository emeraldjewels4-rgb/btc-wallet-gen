#!/usr/bin/env python3
"""Regression tests for fusion/fusec.py.

    python fusion/test_fusec.py
    python -m pytest -q fusion/test_fusec.py

No external dependencies; uses the standard library only.
"""
import json
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import fusec

EXAMPLE = os.path.join(HERE, "examples", "distribute.fuse")


class TestLexing(unittest.TestCase):
    def test_comments_are_skipped(self):
        src = "// line comment\nlet x: uint256 = 1 /* block */ + 2\n"
        toks = fusec.tokenize(src)
        kinds = [t.kind for t in toks]
        self.assertNotIn("COMMENT", kinds)
        self.assertIn("IDENT", kinds)
        # comment text must not leak into tokens
        vals = [t.value for t in toks]
        self.assertNotIn("line comment", vals)
        self.assertNotIn("block", vals)

    def test_template_literal_tokenized_as_string(self):
        src = 'fn f() -> string { return `paid ${n}/${t}` }'
        toks = fusec.tokenize(src)
        strs = [t for t in toks if t.kind == "STRING"]
        self.assertEqual(len(strs), 1)
        self.assertIn("${n}", strs[0].value)
        self.assertIn("${t}", strs[0].value)

    def test_unit_suffix_attached_to_number(self):
        src = "let x: uint256 = 1 ether + 2 gwei"
        toks = fusec.tokenize(src)
        nums = [t.value for t in toks if t.kind == "NUMBER"]
        self.assertIn("1 ether", nums)
        self.assertIn("2 gwei", nums)

    def test_hex_number(self):
        src = "let x: uint256 = 0xff"
        toks = fusec.tokenize(src)
        nums = [t.value for t in toks if t.kind == "NUMBER"]
        self.assertEqual(nums, ["0xff"])


class TestParsing(unittest.TestCase):
    def test_example_parses(self):
        src = open(EXAMPLE).read()
        ast = fusec.Parser(fusec.tokenize(src)).parse()
        self.assertEqual(ast["kind"], "Module")
        contracts = [c for c in ast["body"] if c["kind"] == "Contract"]
        self.assertEqual(len(contracts), 1)
        self.assertEqual(contracts[0]["name"], "LoverRiver")

    def test_example_members(self):
        src = open(EXAMPLE).read()
        ast = fusec.Parser(fusec.tokenize(src)).parse()
        c = ast["body"][0]
        kinds = [(m["kind"], m.get("name")) for m in c["body"]]
        self.assertIn(("LetDecl", "treasury"), kinds)
        self.assertIn(("LetDecl", "CAP"), kinds)
        self.assertIn(("LetDecl", "balances"), kinds)
        self.assertIn(("LetDecl", "totalMinted"), kinds)
        self.assertIn(("EventDecl", "RewardPaid"), kinds)
        self.assertIn(("Fn", "_checkCap"), kinds)
        self.assertIn(("Fn", "batchPayReward"), kinds)
        self.assertIn(("Fn", "report"), kinds)

    def test_mapping_type(self):
        src = "contract C { mapping(address => uint256) balances }"
        ast = fusec.Parser(fusec.tokenize(src)).parse()
        field = ast["body"][0]["body"][0]
        self.assertEqual(field["kind"], "LetDecl")
        self.assertEqual(field["type"]["kind"], "MappingType")
        self.assertEqual(field["type"]["key"]["name"], "address")
        self.assertEqual(field["type"]["value"]["name"], "uint256")

    def test_array_type(self):
        src = "contract C { let xs: uint256[] = [] }"
        ast = fusec.Parser(fusec.tokenize(src)).parse()
        field = ast["body"][0]["body"][0]
        self.assertEqual(field["type"]["kind"], "ArrayType")
        self.assertEqual(field["type"]["elem"]["name"], "uint256")

    def test_for_loop(self):
        src = "fn f(xs: uint256[]) { for i, x in enumerate(xs) { let y: uint256 = x } }"
        ast = fusec.Parser(fusec.tokenize(src)).parse()
        fn = ast["body"][0]
        self.assertEqual(fn["kind"], "Fn")
        stmts = fn["body"]
        self.assertEqual(stmts[0]["kind"], "For")
        self.assertEqual(stmts[0]["vars"], ["i", "x"])
        self.assertEqual(len(stmts[0]["body"]), 1)

    def test_if_elif_else(self):
        src = "fn f(x: uint256) { if x > 0 { return x } elif x == 0 { return 0 } else { return 1 } }"
        ast = fusec.Parser(fusec.tokenize(src)).parse()
        fn = ast["body"][0]
        ifstmt = fn["body"][0]
        self.assertEqual(ifstmt["kind"], "If")
        self.assertEqual(len(ifstmt["elifs"]), 1)
        self.assertIsNotNone(ifstmt["else"])

    def test_assignment_operators(self):
        src = "fn f() { let x: uint256 = 0\n x += 1\n x -= 2\n }"
        ast = fusec.Parser(fusec.tokenize(src)).parse()
        fn = ast["body"][0]
        assigns = [s for s in fn["body"] if s["kind"] == "ExprStmt" and s["expr"]["kind"] == "Assign"]
        self.assertEqual(len(assigns), 2)
        self.assertEqual(assigns[0]["expr"]["op"], "+=")
        self.assertEqual(assigns[1]["expr"]["op"], "-=")

    def test_emit_statement(self):
        src = 'contract C { event E(x: uint256)\n fn f() { emit E(5) } }'
        ast = fusec.Parser(fusec.tokenize(src)).parse()
        c = ast["body"][0]
        fn = [m for m in c["body"] if m["kind"] == "Fn"][0]
        self.assertEqual(fn["body"][0]["kind"], "Emit")
        self.assertEqual(fn["body"][0]["event"], "E")

    def test_require_with_message(self):
        src = 'fn f() { require(true, "msg") }'
        ast = fusec.Parser(fusec.tokenize(src)).parse()
        stmt = ast["body"][0]["body"][0]
        self.assertEqual(stmt["kind"], "Require")
        self.assertIsNotNone(stmt["message"])

    def test_roundtrip_json_serializable(self):
        src = open(EXAMPLE).read()
        ast = fusec.Parser(fusec.tokenize(src)).parse()
        # must serialize without error
        json.dumps(ast)

    def test_empty_contract(self):
        src = "contract Empty { }"
        ast = fusec.Parser(fusec.tokenize(src)).parse()
        self.assertEqual(ast["body"][0]["body"], [])

    def test_async_fn_flag(self):
        src = "async fn f() { }"
        ast = fusec.Parser(fusec.tokenize(src)).parse()
        self.assertTrue(ast["body"][0]["async"])

    def test_return_none(self):
        src = "fn f() { return }"
        ast = fusec.Parser(fusec.tokenize(src)).parse()
        self.assertEqual(ast["body"][0]["body"][0]["kind"], "Return")
        self.assertIsNone(ast["body"][0]["body"][0]["value"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
