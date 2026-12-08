#!/usr/bin/env python3
"""Regression tests for fusion/fusec.py.

    python fusion/test_fusec.py
    python -m pytest -q fusion/test_fusec.py

No external dependencies; uses the standard library only.
"""
import json
import os
import subprocess
import sys
import tempfile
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


class TestSpans(unittest.TestCase):
    def _ast(self, src):
        return fusec.Parser(fusec.tokenize(src)).parse()

    def test_token_positions(self):
        toks = fusec.tokenize("let x: uint256 = 1\n")
        let_tok = toks[0]
        self.assertEqual((let_tok.kind, let_tok.line, let_tok.col), ("KEYWORD", 1, 1))
        self.assertEqual((let_tok.end_line, let_tok.end_col), (1, 4))
        self.assertEqual((let_tok.start, let_tok.end), (0, 3))
        type_tok = [t for t in toks if t.value == "uint256"][0]
        self.assertEqual((type_tok.line, type_tok.col), (1, 8))
        self.assertEqual((type_tok.end_line, type_tok.end_col), (1, 15))
        num = [t for t in toks if t.kind == "NUMBER"][0]
        self.assertEqual((num.line, num.col), (1, 18))
        self.assertEqual((num.end_line, num.end_col), (1, 19))

    def test_multiline_token_positions(self):
        toks = fusec.tokenize("fn f() {\n    return 1\n}\n")
        ret = [t for t in toks if t.value == "return"][0]
        self.assertEqual((ret.line, ret.col), (2, 5))
        num = [t for t in toks if t.kind == "NUMBER"][0]
        self.assertEqual((num.line, num.col), (2, 12))

    def test_ast_nodes_have_spans(self):
        ast = self._ast("contract C {\n    fn f() {\n        return 1\n    }\n}\n")
        self.assertEqual(ast["kind"], "Module")
        self.assertIn("span", ast)
        c = ast["body"][0]
        self.assertEqual((c["span"]["start"]["line"], c["span"]["start"]["col"]), (1, 1))
        fn = c["body"][0]
        self.assertEqual((fn["span"]["start"]["line"], fn["span"]["start"]["col"]), (2, 5))
        ret = fn["body"][0]
        self.assertEqual((ret["span"]["start"]["line"], ret["span"]["start"]["col"]), (3, 9))
        self.assertEqual((ret["span"]["end"]["line"], ret["span"]["end"]["col"]), (3, 17))

    def test_expression_spans_are_nested(self):
        ast = self._ast("fn f() { let x: uint256 = 1 + 2 }")
        binop = ast["body"][0]["body"][0]["value"]
        self.assertEqual(binop["kind"], "BinOp")
        self.assertEqual(binop["span"]["start"], binop["left"]["span"]["start"])
        self.assertEqual(binop["span"]["end"], binop["right"]["span"]["end"])

    def test_span_offsets_slice_source(self):
        src = "fn f() {\n    let total: uint256 = paid + 1\n}\n"
        ast = self._ast(src)
        binop = ast["body"][0]["body"][0]["value"]
        start = binop["span"]["start"]["offset"]
        end = binop["span"]["end"]["offset"]
        self.assertEqual(src[start:end], "paid + 1")

    def test_diagnostic_has_location(self):
        ast = self._ast("fn f() {\n    let x: uint256 = z\n}\n")
        errs = fusec.analyze(ast)
        e = [e for e in errs if "undefined name 'z'" in e][0]
        self.assertEqual((e.line, e.col), (2, 22))
        self.assertEqual((e.end_line, e.end_col), (2, 23))
        self.assertEqual(str(e), "2:22: error: undefined name 'z'")
        self.assertEqual(e.severity, "error")
        self.assertEqual(e.message, "undefined name 'z'")
        self.assertIsNone(e.filename)

    def test_diagnostic_unknown_type_location(self):
        ast = self._ast("contract C { let x: foo = 1 }")
        errs = fusec.analyze(ast)
        e = [e for e in errs if "unknown type 'foo'" in e][0]
        self.assertEqual((e.line, e.col), (1, 21))

    def test_diagnostic_filename_prefix(self):
        ast = self._ast("fn f() { h() }\n")
        errs = fusec.analyze(ast, "sample.fuse")
        self.assertTrue(errs)
        self.assertTrue(str(errs[0]).startswith("sample.fuse:1:10: error:"), str(errs[0]))

    def test_every_ast_node_has_span(self):
        ast = self._ast(open(EXAMPLE).read())

        def walk(node):
            if isinstance(node, dict):
                if "kind" in node:
                    self.assertIn("span", node, msg=f"missing span on {node['kind']}")
                    span = node["span"]
                    self.assertIn("line", span["start"])
                    self.assertIn("col", span["start"])
                    self.assertIn("line", span["end"])
                    self.assertIn("col", span["end"])
                    self.assertLessEqual(span["start"]["offset"], span["end"]["offset"])
                for value in node.values():
                    walk(value)
            elif isinstance(node, list):
                for item in node:
                    walk(item)

        walk(ast)

    def test_module_span_covers_whole_file(self):
        src = open(EXAMPLE).read()
        ast = self._ast(src)
        span = ast["span"]
        self.assertEqual(
            (span["start"]["line"], span["start"]["col"], span["start"]["offset"]),
            (1, 1, 0),
        )
        self.assertEqual(span["end"]["offset"], len(src))

    def test_unit_suffix_span_includes_unit(self):
        src = "let x: uint256 = 1 ether\n"
        toks = fusec.tokenize(src)
        num = [t for t in toks if t.kind == "NUMBER"][0]
        self.assertEqual(num.value, "1 ether")
        self.assertEqual(src[num.start:num.end], "1 ether")
        self.assertEqual((num.line, num.col, num.end_line, num.end_col), (1, 18, 1, 25))

    def test_multiline_string_positions(self):
        src = 'let s: string = "a\nb"\n'
        toks = fusec.tokenize(src)
        string = [t for t in toks if t.kind == "STRING"][0]
        self.assertEqual((string.line, string.col), (1, 17))
        self.assertEqual((string.end_line, string.end_col), (2, 3))
        self.assertEqual(src[string.start:string.end], '"a\nb"')

    def test_block_comment_newlines_do_not_break_positions(self):
        src = "/* a\n   b */\nlet x: uint256 = 1\n"
        toks = fusec.tokenize(src)
        let_tok = [t for t in toks if t.value == "let"][0]
        self.assertEqual((let_tok.line, let_tok.col), (3, 1))

    def _run_cli(self, src):
        with tempfile.NamedTemporaryFile("w", suffix=".fuse", delete=False) as fh:
            fh.write(src)
            name = fh.name
        try:
            run = subprocess.run(
                [sys.executable, os.path.join(HERE, "fusec.py"), "--check", name],
                capture_output=True,
                text=True,
            )
        finally:
            os.unlink(name)
        return run, name

    def test_cli_syntax_error_is_diagnostic(self):
        run, name = self._run_cli("contract { }\n")
        self.assertEqual(run.returncode, 1)
        self.assertIn(f"{name}:1:10: error:", run.stderr)
        self.assertNotIn("Traceback", run.stderr)

    def test_cli_semantic_error_is_diagnostic(self):
        run, name = self._run_cli("fn f() {\n    let x: uint256 = z\n}\n")
        self.assertEqual(run.returncode, 1)
        self.assertIn(f"{name}:2:22: error: undefined name 'z'", run.stderr)

    def test_template_interpolation_has_absolute_span(self):
        src = "fn f() {\n    let s: string = `paid ${n} of ${t}`\n}\n"
        ast = self._ast(src)
        string = ast["body"][0]["body"][0]["value"]
        self.assertEqual(string["kind"], "String")
        interps = [p for p in string["parts"] if p["kind"] == "Interpolation"]
        self.assertEqual(len(interps), 2)
        for interp in interps:
            start = interp["span"]["start"]["offset"]
            end = interp["span"]["end"]["offset"]
            self.assertTrue(src[start:end].startswith("${"))
            expr = interp["expr"]
            self.assertIn(
                src[expr["span"]["start"]["offset"]:expr["span"]["end"]["offset"]],
                ("n", "t"),
            )

    def test_interpolation_brace_inside_string(self):
        src = 'fn f() -> string { return `x ${ "}" }` }'
        ast = self._ast(src)
        string = ast["body"][0]["body"][0]["value"]
        interps = [p for p in string["parts"] if p["kind"] == "Interpolation"]
        self.assertEqual(len(interps), 1)
        expr = interps[0]["expr"]
        start = expr["span"]["start"]["offset"]
        end = expr["span"]["end"]["offset"]
        self.assertEqual(src[start:end], '"}"')
        self.assertEqual(fusec.analyze(ast), [])

    def test_escaped_interpolation_is_literal(self):
        src = 'fn f() -> string { return `x \\${y}` }'
        ast = self._ast(src)
        string = ast["body"][0]["body"][0]["value"]
        parts = string["parts"]
        self.assertEqual(len(parts), 1)
        self.assertEqual(parts[0]["kind"], "StringPart")
        self.assertEqual(parts[0]["text"], "x ${y}")
        self.assertEqual(fusec.analyze(ast), [])

    def test_check_reports_undefined_in_interpolation(self):
        ast = self._ast("fn f() {\n    return `paid ${n}`\n}\n")
        errs = fusec.analyze(ast)
        e = [e for e in errs if "undefined name 'n'" in e][0]
        self.assertEqual((e.line, e.col), (2, 20))

    def test_cli_bad_interpolation_is_diagnostic(self):
        run, name = self._run_cli("fn f() {\n    return `x ${}`\n}\n")
        self.assertEqual(run.returncode, 1)
        self.assertIn(f"{name}:2:17: error:", run.stderr)
        self.assertNotIn("Traceback", run.stderr)

    def test_parenthesized_expression_keeps_inner_span(self):
        src = "fn f() { let x: uint256 = (nope) }"
        ast = self._ast(src)
        paren = ast["body"][0]["body"][0]["value"]
        self.assertEqual(paren["kind"], "Paren")
        inner = paren["expr"]
        inner_start = inner["span"]["start"]["offset"]
        inner_end = inner["span"]["end"]["offset"]
        self.assertEqual(src[inner_start:inner_end], "nope")
        errs = fusec.analyze(ast)
        e = [e for e in errs if "undefined name 'nope'" in e][0]
        self.assertEqual(e.col, inner["span"]["start"]["col"])

    def test_return_on_own_line(self):
        ast = self._ast("fn f() {\n    return\n}\n")
        ret = ast["body"][0]["body"][0]
        self.assertEqual(ret["kind"], "Return")
        self.assertIsNone(ret["value"])

    def test_parser_error_has_location(self):
        with self.assertRaises(SyntaxError) as ctx:
            fusec.Parser(fusec.tokenize("contract { }")).parse()
        self.assertIn("line 1, col 10", str(ctx.exception))


if __name__ == "__main__":
    unittest.main(verbosity=2)
