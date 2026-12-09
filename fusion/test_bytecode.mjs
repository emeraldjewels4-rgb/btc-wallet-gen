#!/usr/bin/env node
// Regression tests for fusion/bytecode.mjs.
//
//   node fusion/test_bytecode.mjs
//   bun fusion/test_bytecode.mjs
//
// No dependencies.

import assert from "node:assert/strict";
import {
  OPCODES,
  analyzeIntervals,
  assemble,
  decode,
  encode,
  packIntervals,
  reverseBits,
  scan,
} from "./bytecode.mjs";

let pass = 0;
let fail = 0;

function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`ok   ${name}`);
  } catch (error) {
    fail += 1;
    console.log(`FAIL ${name}: ${error.message}`);
  }
}

function throws(fn, pattern) {
  assert.throws(fn, pattern);
}

check("opcode table names the decimal values", () => {
  assert.equal(OPCODES[0].name, "NOP");
  assert.equal(OPCODES[2].name, "ADD");
  assert.equal(OPCODES[3].name, "PRINT");
  assert.equal(OPCODES[4].name, "HALT");
});

check("reverseBits turns 1000000 into 00000010", () => {
  assert.equal(reverseBits(64), 2);
  assert.equal(reverseBits(1), 128);
  assert.equal(reverseBits(0), 0);
  assert.equal(reverseBits(255), 255);
});

check("reverseBits refuses values outside its width", () => {
  throws(() => reverseBits(256), RangeError);
  throws(() => reverseBits(-1), RangeError);
  throws(() => reverseBits(1, 0), RangeError);
});

check("encode reverses each byte", () => {
  assert.deepEqual([...encode([64, 1, 0])], [2, 128, 0]);
});

check("decode undoes encode", () => {
  const bytes = [0, 1, 2, 10, 64, 128, 255];
  assert.deepEqual([...decode(encode(bytes))], bytes);
});

check("encoding twice returns the original bytes", () => {
  const bytes = [3, 5, 4];
  assert.deepEqual([...encode(encode(bytes))], bytes);
});

check("encode refuses a value that is not a byte", () => {
  throws(() => encode([256]), RangeError);
  throws(() => encode("02"), TypeError);
});

const HELLO = `
; 0 = NOP, 1 = LOAD, 2 = ADD, 3 = PRINT, 4 = HALT
1 10   ; LOAD 10
3 5    ; PRINT the string at 5
4      ; HALT
`;

check("scan reads decimal opcodes and skips comments", () => {
  const instructions = scan(HELLO);
  assert.deepEqual(
    instructions.map((instruction) => [instruction.opcode, instruction.mnemonic]),
    [
      [1, "LOAD"],
      [3, "PRINT"],
      [4, "HALT"],
    ],
  );
  assert.deepEqual(instructions[1].operands, [5]);
  assert.equal(instructions[1].line, 4);
});

check("scan refuses hex, binary and signs", () => {
  throws(() => scan("0x02"), /not a decimal integer/);
  throws(() => scan("0b10"), /not a decimal integer/);
  throws(() => scan("-2"), /not a decimal integer/);
});

check("scan refuses an undefined opcode", () => {
  throws(() => scan("5"), /opcode 5 is not defined/);
});

check("scan refuses an opcode outside one byte", () => {
  throws(() => scan("256"), /outside 0-255/);
});

check("scan refuses the wrong operand count", () => {
  throws(() => scan("2 1"), /ADD takes 0 operand/);
  throws(() => scan("1"), /LOAD takes 1 operand/);
});

check("scan refuses an operand outside one byte", () => {
  throws(() => scan("1 256"), /operand 256 is outside 0-255/);
});

check("assemble lays instructions out as decimal bytes", () => {
  const { bytes, instructions } = assemble("1 10\n2\n3 5\n4\n");
  assert.equal(instructions.length, 4);
  assert.deepEqual(bytes, [1, 10, 2, 3, 5, 4]);
});

check("an assembled program round-trips through bit reversal", () => {
  const { bytes } = assemble(HELLO);
  assert.deepEqual([...decode(encode(bytes))], bytes);
});

check("the spec's LOAD 10 / PRINT 5 / HALT example encodes", () => {
  const { bytes } = assemble("1 10\n3 5\n4\n");
  assert.deepEqual([...encode(bytes)], [128, 80, 192, 160, 32]);
});

check("packIntervals binds variables to half-open intervals", () => {
  const { intervals, end } = packIntervals({ message: 100, pc: 100 });
  assert.deepEqual(intervals.message, { start: 0, end: 100 });
  assert.deepEqual(intervals.pc, { start: 100, end: 200 });
  assert.equal(end, 200);
});

check("packIntervals refuses bad declarations", () => {
  throws(() => packIntervals({ x: 0 }), RangeError);
  throws(() => packIntervals({ x: 1, y: -1 }), RangeError);
  throws(() => packIntervals([{ name: "x", size: 1 }, { name: "x", size: 2 }]), /declared twice/);
});

check("analyzeIntervals accepts accesses inside their interval", () => {
  const { intervals } = packIntervals({ message: 100, pc: 100 });
  const findings = analyzeIntervals(intervals, [
    { name: "message", offset: 0, width: 100 },
    { name: "pc", offset: 100, width: 1 },
  ]);
  assert.ok(findings.every((finding) => finding.ok), JSON.stringify(findings));
});

check("analyzeIntervals reports an access outside its interval", () => {
  const { intervals } = packIntervals({ message: 100, pc: 100 });
  const findings = analyzeIntervals(intervals, [
    { name: "message", offset: 90, width: 20 },
  ]);
  assert.equal(findings.some((finding) => !finding.ok), true);
  assert.match(findings.find((finding) => !finding.ok).message, /outside/);
});

check("analyzeIntervals finds the interval for an unnamed access", () => {
  const { intervals } = packIntervals({ message: 100, pc: 100 });
  const good = analyzeIntervals(intervals, [{ offset: 100, width: 4 }]);
  assert.ok(good.every((finding) => finding.ok), JSON.stringify(good));
  const gap = analyzeIntervals({ message: [0, 10], spare: [20, 30] }, [
    { offset: 10, width: 2 },
  ]);
  assert.equal(gap.some((finding) => !finding.ok), true);
});

check("analyzeIntervals reports overlapping intervals", () => {
  const findings = analyzeIntervals({ x: [0, 10], y: [9, 20] });
  assert.equal(findings.some((finding) => !finding.ok), true);
  assert.match(findings.find((finding) => !finding.ok).message, /overlaps/);
});

check("analyzeIntervals reports an unknown name and a bad range", () => {
  const missing = analyzeIntervals({ x: [0, 10] }, [
    { name: "y", offset: 0, width: 1 },
  ]);
  assert.match(missing.find((finding) => !finding.ok).message, /no interval is named/);
  const bad = analyzeIntervals({ x: [10, 10] });
  assert.equal(bad.some((finding) => !finding.ok), true);
});

check("analyzeIntervals names an invalid interval on its access", () => {
  const findings = analyzeIntervals({ x: [10, 10] }, [
    { name: "x", offset: 0, width: 1 },
  ]);
  const access = findings.find((finding) => /its interval is invalid/.test(finding.message));
  assert.ok(access, JSON.stringify(findings));
  assert.equal(access.ok, false);
});

check("analyzeIntervals accepts a null access list", () => {
  const { intervals } = packIntervals({ x: 1 });
  assert.doesNotThrow(() => analyzeIntervals(intervals, null));
});

check("packIntervals keeps a __proto__ name as data", () => {
  const { intervals, end } = packIntervals(JSON.parse('{"__proto__": 4}'));
  assert.deepEqual(Object.keys(intervals), ["__proto__"]);
  assert.deepEqual(Object.getOwnPropertyDescriptor(intervals, "__proto__").value, {
    start: 0,
    end: 4,
  });
  assert.equal(Object.getPrototypeOf(intervals), Object.prototype);
  assert.equal(end, 4);
  const findings = analyzeIntervals(intervals, [
    { name: "__proto__", offset: 0, width: 2 },
  ]);
  assert.ok(findings.every((finding) => finding.ok), JSON.stringify(findings));
});

check("scan accepts CRLF line endings", () => {
  const instructions = scan("1 2\r\n3 4\r\n4\r\n");
  assert.deepEqual(instructions.map((instruction) => instruction.opcode), [1, 3, 4]);
});

check("reverseBits handles a 32-bit width", () => {
  assert.equal(reverseBits(0x80000000, 32), 1);
  assert.equal(reverseBits(1, 32), 0x80000000);
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
