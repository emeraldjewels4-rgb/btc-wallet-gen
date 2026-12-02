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


class TestSemantics(unittest.TestCase):
    def _errs(self, src):
        ast = fusec.Parser(fusec.tokenize(src)).parse()
        return fusec.analyze(ast)

    def test_example_clean(self):
        src = open(EXAMPLE).read()
        self.assertEqual(self._errs(src), [])

    def test_undefined_name_in_let_value(self):
        errs = self._errs("contract C { let x: uint256 = y }\n")
        self.assertTrue(any("undefined name 'y'" in e for e in errs))

    def test_undefined_name_in_function(self):
        errs = self._errs("fn f() { let x: uint256 = z }\n")
        self.assertTrue(any("undefined name 'z'" in e for e in errs))

    def test_unknown_type_in_let(self):
        errs = self._errs("contract C { let x: foo = 1 }\n")
        self.assertTrue(any("unknown type 'foo'" in e for e in errs))

    def test_unknown_type_in_param(self):
        errs = self._errs("fn f(x: bar) { }\n")
        self.assertTrue(any("unknown type 'bar'" in e for e in errs))

    def test_unknown_type_in_mapping(self):
        errs = self._errs("contract C { mapping(foo => uint256) m }\n")
        self.assertTrue(any("unknown type 'foo'" in e for e in errs))

    def test_for_loop_var_in_scope(self):
        src = "fn f(xs: uint256[]) { for i, x in enumerate(xs) { let y: uint256 = x } }\n"
        self.assertEqual(self._errs(src), [])

    def test_for_loop_var_leaks_not_required(self):
        # using loop var after loop is undefined
        src = "fn f(xs: uint256[]) { for i, x in enumerate(xs) { } let y: uint256 = x }\n"
        errs = self._errs(src)
        self.assertTrue(any("undefined name 'x'" in e for e in errs))

    def test_msg_sender_ok(self):
        src = "contract C { let o: address = msg.sender }\n"
        self.assertEqual(self._errs(src), [])

    def test_field_reference_ok(self):
        src = "contract C { let a: uint256 = 1\n let b: uint256 = a + 2 }\n"
        self.assertEqual(self._errs(src), [])

    def test_method_call_ok(self):
        src = "contract C { fn g() { }\n fn f() { g() } }\n"
        self.assertEqual(self._errs(src), [])

    def test_undefined_function(self):
        errs = self._errs("fn f() { h() }\n")
        self.assertTrue(any("undefined function 'h'" in e for e in errs))

    def test_mapping_field_ok(self):
        src = "contract C { mapping(address => uint256) balances }\n"
        self.assertEqual(self._errs(src), [])

    def test_valid_types_all(self):
        for t in ("uint256", "address", "bool", "string", "bytes32"):
            src = f"contract C {{ let x: {t} = 0 }}\n" if t != "string" else f"contract C {{ let x: {t} = \"\" }}\n"
            self.assertEqual(self._errs(src), [], msg=t)


class TestCodegen(unittest.TestCase):
    def _sol(self, src=None):
        if src is None:
            src = open(EXAMPLE).read()
        ast = fusec.Parser(fusec.tokenize(src)).parse()
        fusec.analyze(ast)
        return fusec.generate_solidity(ast)

    def test_example_generates(self):
        sol = self._sol()
        self.assertIn("contract LoverRiver", sol)
        self.assertIn("pragma solidity", sol)

    def test_fields(self):
        sol = self._sol()
        self.assertIn("address public immutable treasury;", sol)
        self.assertIn("constructor() {", sol)
        self.assertIn("treasury = msg.sender;", sol)
        self.assertIn("uint256 public constant CAP", sol)
        self.assertIn("mapping(address => uint256) public balances;", sol)
        self.assertIn("uint256 public totalMinted", sol)

    def test_event(self):
        sol = self._sol()
        self.assertIn("event RewardPaid(address recipient, uint256 amount);", sol)

    def test_functions(self):
        sol = self._sol()
        self.assertIn("function _checkCap(uint256 amount) public", sol)
        self.assertIn("function batchPayReward(address[] calldata recipients, uint256[] calldata amounts) public returns (uint256)", sol)
        self.assertIn("function report(uint256 paid, uint256 total) public returns (string memory)", sol)

    def test_require(self):
        sol = self._sol()
        self.assertIn('require(((totalMinted + amount) <= CAP), "cap exceeded");', sol)

    def test_for_loop(self):
        sol = self._sol()
        self.assertIn("for (uint256 i = 0; i < recipients.length; i++)", sol)
        self.assertIn("address r = recipients[i];", sol)

    def test_sum_builtin(self):
        sol = self._sol()
        self.assertIn("uint256 total = _sum(amounts);", sol)
        self.assertIn("function _sum(uint256[] calldata arr) internal pure returns (uint256)", sol)

    def test_template_literal(self):
        sol = self._sol()
        self.assertIn('string(abi.encodePacked("paid ", _toString(paid)', sol)

    def test_emit(self):
        sol = self._sol()
        self.assertIn("emit RewardPaid(r, amounts[i]);", sol)

    def test_simple_contract(self):
        src = "contract C { let x: uint256 = 5\n fn get() -> uint256 { return x } }"
        sol = self._sol(src)
        self.assertIn("uint256 public x = 5;", sol)
        self.assertIn("function get() public returns (uint256)", sol)
        self.assertIn("return x;", sol)

    def test_if_else(self):
        src = "fn f(x: uint256) -> uint256 { if x > 0 { return x } else { return 0 } }"
        sol = self._sol(src)
        self.assertIn("if ((x > 0))", sol)
        self.assertIn("else {", sol)

    def test_assign(self):
        src = "fn f() { let x: uint256 = 0\n x += 1 }"
        sol = self._sol(src)
        self.assertIn("x += 1;", sol)


if __name__ == "__main__":
    unittest.main(verbosity=2)
