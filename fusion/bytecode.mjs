// Fusion bytecode prototype: decimal opcodes, bit-reversed storage, and
// integer-interval variable binding. Built from the "Fusion Bytecode Spec"
// Phase 2 items. Node/Bun, no dependencies.
//
// The opcode table follows the spec's "Hello, World" example. Opcodes are
// decimal integers 0-255; operands are bytes too, so an instruction is a
// whole number of bytes and can be stored bit-reversed. The table holds the
// five opcodes that example defines; extend it when the table is finalized.
//
//   reverseBits(64)            -> 2      (binary 1000000 -> 0000010)
//   encode([64])               -> [2]    (one reversed byte)
//   scan("2 10\n3 5\n4\n")     -> instructions for LOAD 10, PRINT 5, HALT
//   packIntervals({msg: 100, pc: 100})
//                              -> msg [0, 100), pc [100, 200)
//   analyzeIntervals(...)      -> [{ok, message}, ...]

export const OPCODES = Object.freeze({
  0: Object.freeze({ name: "NOP", operands: 0 }),
  1: Object.freeze({ name: "LOAD", operands: 1 }),
  2: Object.freeze({ name: "ADD", operands: 0 }),
  3: Object.freeze({ name: "PRINT", operands: 1 }),
  4: Object.freeze({ name: "HALT", operands: 0 }),
});

const MAX_BYTE = 255;

// Reverse the low `width` bits of `value`. The default is one byte, which is
// what the spec's 1000000 -> 00000010 example shows.
export function reverseBits(value, width = 8) {
  if (!Number.isInteger(width) || width < 1 || width > 32) {
    throw new RangeError(`width must be an integer 1-32, got ${width}`);
  }
  if (!Number.isInteger(value) || value < 0 || value >= 2 ** width) {
    throw new RangeError(`value must be an integer 0-${2 ** width - 1}, got ${value}`);
  }
  let reversed = 0;
  for (let bit = 0; bit < width; bit += 1) {
    reversed = (reversed << 1) | ((value >>> bit) & 1);
  }
  return reversed >>> 0;
}

function asBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (Array.isArray(data)) {
    for (const [index, byte] of data.entries()) {
      if (!Number.isInteger(byte) || byte < 0 || byte > MAX_BYTE) {
        throw new RangeError(`byte ${index} is not an integer 0-255: ${byte}`);
      }
    }
    return Uint8Array.from(data);
  }
  throw new TypeError("data must be an array of bytes or a Uint8Array");
}

// Every byte's bits are reversed. The transform is its own inverse, so decode
// is the same work under a different name and a round trip is exact.
export function encode(data) {
  const bytes = asBytes(data);
  const out = new Uint8Array(bytes.length);
  for (let index = 0; index < bytes.length; index += 1) {
    out[index] = reverseBits(bytes[index], 8);
  }
  return out;
}

export function decode(data) {
  return encode(data);
}

// Decimal opcode scanner. One instruction per line, whitespace-separated
// decimal integers: the opcode first, then its operands. Blank lines and
// `;` or `//` comments are skipped. Hex, binary, signs and fractions are
// refused, because the point of the system is decimal opcodes.
export function scan(source) {
  if (typeof source !== "string") throw new TypeError("source must be a string");
  const instructions = [];
  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = index + 1;
    const text = lines[index].replace(/;.*$/, "").replace(/\/\/.*$/, "").trim();
    if (!text) continue;
    const fields = text.split(/\s+/);
    const numbers = fields.map((field) => {
      if (!/^\d+$/.test(field)) {
        throw new SyntaxError(`line ${line}: ${JSON.stringify(field)} is not a decimal integer`);
      }
      return Number(field);
    });
    const [opcode, ...operands] = numbers;
    if (opcode > MAX_BYTE) {
      throw new SyntaxError(`line ${line}: opcode ${opcode} is outside 0-255`);
    }
    const spec = OPCODES[opcode];
    if (!spec) {
      throw new SyntaxError(`line ${line}: opcode ${opcode} is not defined`);
    }
    if (operands.length !== spec.operands) {
      throw new SyntaxError(
        `line ${line}: ${spec.name} takes ${spec.operands} operand(s), got ${operands.length}`,
      );
    }
    for (const operand of operands) {
      if (operand > MAX_BYTE) {
        throw new SyntaxError(`line ${line}: operand ${operand} is outside 0-255`);
      }
    }
    instructions.push({ line, opcode, mnemonic: spec.name, operands });
  }
  return instructions;
}

// Scan and lay the instructions out as bytes, in decimal opcode order.
export function assemble(source) {
  const instructions = scan(source);
  const bytes = [];
  for (const instruction of instructions) {
    bytes.push(instruction.opcode, ...instruction.operands);
  }
  return { instructions, bytes };
}

// Bind variables to half-open integer intervals [start, end), in declaration
// order. The span is the smallest that holds every variable once.
export function packIntervals(declarations) {
  const items = Array.isArray(declarations)
    ? declarations
    : Object.entries(declarations).map(([name, size]) => ({ name, size }));
  const pairs = [];
  const seen = new Set();
  let cursor = 0;
  for (const item of items) {
    const name = item?.name;
    const size = item?.size;
    if (typeof name !== "string" || !name) {
      throw new TypeError("each declaration needs a non-empty name");
    }
    if (!Number.isInteger(size) || size <= 0) {
      throw new RangeError(`${name}: size must be a positive integer, got ${size}`);
    }
    if (seen.has(name)) {
      throw new Error(`${name}: declared twice`);
    }
    seen.add(name);
    pairs.push([name, { start: cursor, end: cursor + size }]);
    cursor += size;
  }
  // fromEntries makes one own property per name, so a variable called
  // __proto__ is stored as data instead of changing the result's prototype.
  return { intervals: Object.fromEntries(pairs), end: cursor };
}

function readInterval(name, interval) {
  const start = Array.isArray(interval) ? interval[0] : interval?.start;
  const end = Array.isArray(interval) ? interval[1] : interval?.end;
  return { name, start, end };
}

// Check intervals and accesses. An access is {name?, offset, width}; when it
// names an interval the access must fit inside that one, and otherwise it must
// fit inside exactly one named interval. Returns [{ok, message}, ...].
export function analyzeIntervals(intervals, accesses) {
  const findings = [];
  const note = (ok, message) => findings.push({ ok, message });
  const named = [];
  const invalid = new Set();
  for (const [name, interval] of Object.entries(intervals ?? {})) {
    const { start, end } = readInterval(name, interval);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) {
      note(false, `${name}: [${start}, ${end}) is not a valid half-open interval`);
      invalid.add(name);
      continue;
    }
    named.push({ name, start, end });
  }
  named.sort((left, right) => left.start - right.start);
  for (let index = 1; index < named.length; index += 1) {
    const previous = named[index - 1];
    const current = named[index];
    if (current.start < previous.end) {
      note(
        false,
        `${previous.name} [${previous.start}, ${previous.end}) overlaps ` +
          `${current.name} [${current.start}, ${current.end})`,
      );
    }
  }

  for (const access of accesses ?? []) {
    const label = access?.name ? `${access.name}: ` : "";
    if (
      !Number.isInteger(access?.offset) ||
      access.offset < 0 ||
      !Number.isInteger(access?.width) ||
      access.width <= 0
    ) {
      note(false, `${label}access needs a non-negative integer offset and a positive width`);
      continue;
    }
    const low = access.offset;
    const high = low + access.width;
    const span = `[${low}, ${high})`;
    if (access.name) {
      if (invalid.has(access.name)) {
        note(false, `${label}its interval is invalid`);
        continue;
      }
      const target = named.find((interval) => interval.name === access.name);
      if (!target) {
        note(false, `${label}no interval is named ${JSON.stringify(access.name)}`);
      } else if (low < target.start || high > target.end) {
        note(
          false,
          `${label}${span} is outside [${target.start}, ${target.end})`,
        );
      } else {
        note(true, `${label}${span} is inside [${target.start}, ${target.end})`);
      }
      continue;
    }
    const holding = named.filter(
      (interval) => low >= interval.start && high <= interval.end,
    );
    if (holding.length === 1) {
      note(true, `${span} is inside ${holding[0].name} [${holding[0].start}, ${holding[0].end})`);
    } else if (holding.length === 0) {
      note(false, `${span} is outside every named interval`);
    } else {
      const names = holding.map((interval) => interval.name).join(", ");
      note(false, `${span} fits more than one interval: ${names}`);
    }
  }

  if (findings.length === 0) {
    note(true, "no intervals or accesses to check");
  }
  return findings;
}
