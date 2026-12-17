/**
 * Lightweight client-side Verilog RTL + Testbench simulator for SiliconPulse.
 * Supports basic combinational (assign, always @(*)) and sequential
 * (always @(posedge/negedge ...)) RTL plus testbench initial/always/#delay/$display/$monitor.
 */
(function (global) {
  "use strict";

  function stripCommentsPreserveStrings(source) {
    let out = "";
    let i = 0;
    while (i < source.length) {
      const ch = source[i];
      const next = source[i + 1];
      if (ch === '"') {
        out += ch;
        i++;
        while (i < source.length) {
          if (source[i] === "\\" && i + 1 < source.length) {
            out += source[i] + source[i + 1];
            i += 2;
            continue;
          }
          out += source[i];
          if (source[i] === '"') {
            i++;
            break;
          }
          i++;
        }
      } else if (ch === "/" && next === "/") {
        i += 2;
        while (i < source.length && source[i] !== "\n") i++;
      } else if (ch === "/" && next === "*") {
        i += 2;
        while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i++;
        i += 2;
      } else {
        out += ch;
        i++;
      }
    }
    return out;
  }

  function tokenize(source) {
    const clean = stripCommentsPreserveStrings(source);
    const tokens = [];
    let i = 0;

    const multiOps = [
      "===", "!==", "==", "!=", "<=", ">=", "&&", "||", "<<", ">>", "+:", "-:"
    ];

    while (i < clean.length) {
      const ch = clean[i];
      if (/\s/.test(ch)) {
        i++;
        continue;
      }

      // String literal
      if (ch === '"') {
        let str = "";
        i++;
        while (i < clean.length) {
          if (clean[i] === "\\" && i + 1 < clean.length) {
            const esc = clean[i + 1];
            if (esc === "n") str += "\n";
            else if (esc === "t") str += "\t";
            else str += esc;
            i += 2;
            continue;
          }
          if (clean[i] === '"') {
            i++;
            break;
          }
          str += clean[i];
          i++;
        }
        tokens.push({ type: "string", value: str });
        continue;
      }

      // Sized or unsized Verilog number literal: e.g. 4'b1010, 'b1, 12, 8'hFF
      const numMatch = clean.slice(i).match(/^(\d*'[bBoOdDhH][0-9a-fA-FxXzZ_?]+|\d+)/);
      if (numMatch) {
        tokens.push({ type: "number", value: numMatch[0] });
        i += numMatch[0].length;
        continue;
      }

      // Multi-char operators
      let matchedOp = null;
      for (const op of multiOps) {
        if (clean.startsWith(op, i)) {
          matchedOp = op;
          break;
        }
      }
      if (matchedOp) {
        tokens.push({ type: "op", value: matchedOp });
        i += matchedOp.length;
        continue;
      }

      // Identifiers & system tasks ($display, $monitor, $time, $finish)
      if (/[a-zA-Z_$]/.test(ch)) {
        let id = "";
        while (i < clean.length && /[a-zA-Z0-9_$]/.test(clean[i])) {
          id += clean[i];
          i++;
        }
        tokens.push({ type: "ident", value: id });
        continue;
      }

      // Single-char punctuation / operators
      tokens.push({ type: "punct", value: ch });
      i++;
    }

    return tokens;
  }

  function parseNumberLiteral(raw) {
    const clean = raw.replace(/_/g, "");
    const tick = clean.indexOf("'");
    if (tick === -1) {
      return { value: parseInt(clean, 10) >>> 0, width: 32 };
    }
    const widthStr = clean.slice(0, tick);
    const width = widthStr ? parseInt(widthStr, 10) : 32;
    const baseChar = clean[tick + 1].toLowerCase();
    let digits = clean.slice(tick + 2).replace(/[xXzZ?]/g, "0");
    let radix = 10;
    if (baseChar === "b") radix = 2;
    else if (baseChar === "o") radix = 8;
    else if (baseChar === "h") radix = 16;
    const val = digits ? parseInt(digits, radix) : 0;
    return { value: maskValue(val, width), width };
  }

  function maskValue(val, width) {
    const w = Math.max(1, Math.min(32, width || 32));
    if (w === 32) return val >>> 0;
    const mask = ((1 << w) - 1) >>> 0;
    return (val >>> 0) & mask;
  }

  function TokenStream(tokens) {
    this.tokens = tokens;
    this.pos = 0;
  }

  TokenStream.prototype.peek = function (offset = 0) {
    return this.tokens[this.pos + offset] || null;
  };

  TokenStream.prototype.next = function () {
    return this.tokens[this.pos++] || null;
  };

  TokenStream.prototype.is = function (val, offset = 0) {
    const t = this.peek(offset);
    return Boolean(t && t.value === val);
  };

  TokenStream.prototype.eat = function (val) {
    if (this.is(val)) {
      return this.next();
    }
    return null;
  };

  TokenStream.prototype.expect = function (val) {
    const t = this.next();
    if (!t || t.value !== val) {
      throw new Error(`Expected '${val}' but found '${t ? t.value : "EOF"}'`);
    }
    return t;
  };

  function parseExpression(ts) {
    return parseTernary(ts);
  }

  function parseTernary(ts) {
    const cond = parseLogicalOr(ts);
    if (ts.eat("?")) {
      const thenExpr = parseExpression(ts);
      ts.expect(":");
      const elseExpr = parseExpression(ts);
      return { type: "ternary", cond, thenExpr, elseExpr };
    }
    return cond;
  }

  function parseBinary(ts, ops, nextFn) {
    let left = nextFn(ts);
    while (ts.peek() && ops.includes(ts.peek().value)) {
      const op = ts.next().value;
      const right = nextFn(ts);
      left = { type: "binary", op, left, right };
    }
    return left;
  }

  function parseLogicalOr(ts) {
    return parseBinary(ts, ["||"], parseLogicalAnd);
  }
  function parseLogicalAnd(ts) {
    return parseBinary(ts, ["&&"], parseBitOr);
  }
  function parseBitOr(ts) {
    return parseBinary(ts, ["|"], parseBitXor);
  }
  function parseBitXor(ts) {
    return parseBinary(ts, ["^"], parseBitAnd);
  }
  function parseBitAnd(ts) {
    return parseBinary(ts, ["&"], parseEquality);
  }
  function parseEquality(ts) {
    return parseBinary(ts, ["==", "!=", "===", "!=="], parseRelational);
  }
  function parseRelational(ts) {
    return parseBinary(ts, ["<", "<=", ">", ">="], parseShift);
  }
  function parseShift(ts) {
    return parseBinary(ts, ["<<", ">>"], parseAdd);
  }
  function parseAdd(ts) {
    return parseBinary(ts, ["+", "-"], parseMul);
  }
  function parseMul(ts) {
    return parseBinary(ts, ["*", "/", "%"], parseUnary);
  }

  function parseUnary(ts) {
    const t = ts.peek();
    if (t && ["!", "~", "+", "-", "&", "|", "^"].includes(t.value)) {
      ts.next();
      return { type: "unary", op: t.value, expr: parseUnary(ts) };
    }
    return parsePrimary(ts);
  }

  function parsePrimary(ts) {
    const t = ts.peek();
    if (!t) throw new Error("Unexpected end of expression");

    if (t.type === "number") {
      ts.next();
      return { type: "literal", ...parseNumberLiteral(t.value) };
    }

    if (t.type === "string") {
      ts.next();
      return { type: "string", value: t.value };
    }

    if (ts.eat("(")) {
      const expr = parseExpression(ts);
      ts.expect(")");
      return expr;
    }

    if (ts.eat("{")) {
      const parts = [];
      if (!ts.is("}")) {
        do {
          parts.push(parseExpression(ts));
        } while (ts.eat(","));
      }
      ts.expect("}");
      return { type: "concat", parts };
    }

    if (t.type === "ident") {
      ts.next();
      if (t.value === "$time") {
        return { type: "time" };
      }
      let node = { type: "var", name: t.value };
      if (ts.eat("[")) {
        const msb = parseExpression(ts);
        let lsb = null;
        if (ts.eat(":")) {
          lsb = parseExpression(ts);
        }
        ts.expect("]");
        node = { type: "slice", name: t.value, msb, lsb };
      }
      return node;
    }

    throw new Error(`Unexpected token in expression: '${t.value}'`);
  }

  function parseWidth(ts) {
    if (!ts.eat("[")) return { msb: 0, lsb: 0, width: 1 };
    const msbLit = parseNumberLiteral(ts.next().value).value;
    ts.expect(":");
    const lsbLit = parseNumberLiteral(ts.next().value).value;
    ts.expect("]");
    const width = Math.abs(msbLit - lsbLit) + 1;
    return { msb: msbLit, lsb: lsbLit, width };
  }

  function parseLValue(ts) {
    if (ts.eat("{")) {
      const targets = [];
      do {
        targets.push(parseLValue(ts));
      } while (ts.eat(","));
      ts.expect("}");
      return { type: "concat_lhs", targets };
    }
    const nameTok = ts.next();
    if (!nameTok || nameTok.type !== "ident") {
      throw new Error(`Expected signal name, got '${nameTok ? nameTok.value : "EOF"}'`);
    }
    if (ts.eat("[")) {
      const msb = parseExpression(ts);
      let lsb = null;
      if (ts.eat(":")) {
        lsb = parseExpression(ts);
      }
      ts.expect("]");
      return { type: "slice_lhs", name: nameTok.value, msb, lsb };
    }
    return { type: "var_lhs", name: nameTok.value };
  }

  function parseStatement(ts) {
    if (!ts.peek()) return null;

    if (ts.eat(";")) {
      return { type: "noop" };
    }

    if (ts.eat("#")) {
      const delayTok = ts.next();
      const delay = parseNumberLiteral(delayTok.value).value;
      let inner = null;
      if (ts.eat(";")) {
        inner = null;
      } else {
        inner = parseStatement(ts);
      }
      return { type: "delay", delay, stmt: inner };
    }

    if (ts.eat("begin")) {
      const stmts = [];
      while (ts.peek() && !ts.is("end")) {
        const s = parseStatement(ts);
        if (s) stmts.push(s);
      }
      ts.expect("end");
      return { type: "block", stmts };
    }

    if (ts.eat("if")) {
      ts.expect("(");
      const cond = parseExpression(ts);
      ts.expect(")");
      const thenStmt = parseStatement(ts);
      let elseStmt = null;
      if (ts.eat("else")) {
        elseStmt = parseStatement(ts);
      }
      return { type: "if", cond, thenStmt, elseStmt };
    }

    if (ts.eat("case")) {
      ts.expect("(");
      const expr = parseExpression(ts);
      ts.expect(")");
      const cases = [];
      let defaultStmt = null;
      while (ts.peek() && !ts.is("endcase")) {
        if (ts.eat("default")) {
          ts.eat(":");
          defaultStmt = parseStatement(ts);
        } else {
          const matchExprs = [];
          do {
            matchExprs.push(parseExpression(ts));
          } while (ts.eat(","));
          ts.expect(":");
          const stmt = parseStatement(ts);
          cases.push({ matchExprs, stmt });
        }
      }
      ts.expect("endcase");
      return { type: "case", expr, cases, defaultStmt };
    }

    if (ts.eat("repeat")) {
      ts.expect("(");
      const countExpr = parseExpression(ts);
      ts.expect(")");
      const body = parseStatement(ts);
      return { type: "repeat", countExpr, body };
    }

    if (ts.eat("for")) {
      ts.expect("(");
      const init = parseInlineAssign(ts);
      ts.expect(";");
      const cond = parseExpression(ts);
      ts.expect(";");
      const step = parseInlineAssign(ts);
      ts.expect(")");
      const body = parseStatement(ts);
      return { type: "for", init, cond, step, body };
    }

    if (ts.is("$display") || ts.is("$monitor")) {
      const kind = ts.next().value;
      ts.expect("(");
      const args = [];
      if (!ts.is(")")) {
        do {
          args.push(parseExpression(ts));
        } while (ts.eat(","));
      }
      ts.expect(")");
      ts.eat(";");
      return { type: "sysprint", kind, args };
    }

    if (ts.eat("$finish")) {
      if (ts.eat("(")) {
        while (ts.peek() && !ts.is(")")) ts.next();
        ts.expect(")");
      }
      ts.eat(";");
      return { type: "finish" };
    }

    // Assignment: lhs = expr; or lhs <= expr;
    const lhs = parseLValue(ts);
    let op = null;
    if (ts.eat("=")) op = "=";
    else if (ts.eat("<=")) op = "<=";
    else throw new Error(`Expected '=' or '<=' after '${lhs.name || "lhs"}'`);
    const expr = parseExpression(ts);
    ts.expect(";");
    return { type: "assign", op, lhs, expr };
  }

  function parseInlineAssign(ts) {
    const lhs = parseLValue(ts);
    ts.expect("=");
    const expr = parseExpression(ts);
    return { type: "assign", op: "=", lhs, expr };
  }

  function parseSensitivity(ts) {
    ts.expect("@");
    if (ts.eat("*")) return { kind: "comb" };
    ts.expect("(");
    if (ts.eat("*")) {
      ts.expect(")");
      return { kind: "comb" };
    }
    const edges = [];
    while (ts.peek() && !ts.is(")")) {
      if (ts.is("posedge") || ts.is("negedge")) {
        const edge = ts.next().value;
        const sig = ts.next().value;
        edges.push({ edge, signal: sig });
      } else if (ts.is("or") || ts.is(",")) {
        ts.next();
      } else {
        const sig = ts.next().value;
        edges.push({ edge: "any", signal: sig });
      }
    }
    ts.expect(")");
    const hasEdge = edges.some((e) => e.edge === "posedge" || e.edge === "negedge");
    return hasEdge ? { kind: "seq", edges } : { kind: "comb" };
  }

  function parseModule(ts) {
    ts.expect("module");
    const nameTok = ts.next();
    if (!nameTok) throw new Error("Missing module name");

    const mod = {
      name: nameTok.value,
      ports: [],
      signals: {},
      assigns: [],
      alwaysBlocks: [],
      initials: [],
      instances: []
    };

    const ensureSignal = (name, meta = {}) => {
      if (!mod.signals[name]) {
        mod.signals[name] = {
          name,
          dir: meta.dir || "internal",
          kind: meta.kind || "wire",
          width: meta.width || 1,
          msb: meta.msb ?? 0,
          lsb: meta.lsb ?? 0
        };
      } else {
        if (meta.dir && meta.dir !== "internal") mod.signals[name].dir = meta.dir;
        if (meta.kind) mod.signals[name].kind = meta.kind;
        if (meta.width) {
          mod.signals[name].width = meta.width;
          mod.signals[name].msb = meta.msb;
          mod.signals[name].lsb = meta.lsb;
        }
      }
    };

    // Optional #(parameters)
    if (ts.eat("#")) {
      ts.expect("(");
      while (ts.peek() && !ts.is(")")) ts.next();
      ts.expect(")");
    }

    // Optional port list
    if (ts.eat("(")) {
      let lastDir = null;
      let lastKind = "wire";
      let lastRange = { msb: 0, lsb: 0, width: 1 };
      while (ts.peek() && !ts.is(")")) {
        if (ts.is("input") || ts.is("output") || ts.is("inout")) {
          lastDir = ts.next().value;
          lastKind = "wire";
          lastRange = { msb: 0, lsb: 0, width: 1 };
          if (ts.is("reg") || ts.is("wire") || ts.is("logic")) {
            lastKind = ts.next().value;
          }
          if (ts.is("[")) {
            lastRange = parseWidth(ts);
          }
          const sigName = ts.next().value;
          ensureSignal(sigName, { dir: lastDir, kind: lastKind, ...lastRange });
          mod.ports.push(sigName);
        } else if (ts.is("reg") || ts.is("wire") || ts.is("logic")) {
          lastKind = ts.next().value;
          if (ts.is("[")) lastRange = parseWidth(ts);
          const sigName = ts.next().value;
          ensureSignal(sigName, { dir: lastDir || "internal", kind: lastKind, ...lastRange });
          mod.ports.push(sigName);
        } else {
          const sigName = ts.next().value;
          ensureSignal(sigName, { dir: lastDir || "port", kind: lastKind, ...lastRange });
          mod.ports.push(sigName);
        }
        ts.eat(",");
      }
      ts.expect(")");
    }
    ts.expect(";");

    // Module body
    while (ts.peek() && !ts.is("endmodule")) {
      if (ts.is("input") || ts.is("output") || ts.is("inout")) {
        const dir = ts.next().value;
        let kind = "wire";
        if (ts.is("reg") || ts.is("wire") || ts.is("logic")) kind = ts.next().value;
        const range = ts.is("[") ? parseWidth(ts) : { msb: 0, lsb: 0, width: 1 };
        do {
          const sName = ts.next().value;
          ensureSignal(sName, { dir, kind, ...range });
        } while (ts.eat(","));
        ts.expect(";");
      } else if (ts.is("reg") || ts.is("wire") || ts.is("logic") || ts.is("integer")) {
        const kind = ts.next().value;
        const range =
          kind === "integer"
            ? { msb: 31, lsb: 0, width: 32 }
            : ts.is("[")
              ? parseWidth(ts)
              : { msb: 0, lsb: 0, width: 1 };
        do {
          const sName = ts.next().value;
          ensureSignal(sName, { kind, ...range });
        } while (ts.eat(","));
        ts.expect(";");
      } else if (ts.eat("parameter") || ts.eat("localparam")) {
        while (ts.peek() && !ts.is(";")) ts.next();
        ts.expect(";");
      } else if (ts.eat("assign")) {
        const lhs = parseLValue(ts);
        ts.expect("=");
        const expr = parseExpression(ts);
        ts.expect(";");
        mod.assigns.push({ lhs, expr });
      } else if (ts.eat("always_comb")) {
        const stmt = parseStatement(ts);
        mod.alwaysBlocks.push({ sens: { kind: "comb" }, stmt });
      } else if (ts.eat("always_ff")) {
        const sens = parseSensitivity(ts);
        const stmt = parseStatement(ts);
        mod.alwaysBlocks.push({ sens, stmt });
      } else if (ts.eat("always")) {
        if (ts.is("#")) {
          // e.g. always #5 clk = ~clk;
          const stmt = parseStatement(ts);
          mod.alwaysBlocks.push({ sens: { kind: "periodic" }, stmt });
        } else {
          const sens = parseSensitivity(ts);
          const stmt = parseStatement(ts);
          mod.alwaysBlocks.push({ sens, stmt });
        }
      } else if (ts.eat("initial")) {
        const stmt = parseStatement(ts);
        mod.initials.push(stmt);
      } else if (ts.peek().type === "ident") {
        // Module instantiation: dut_name inst_name (.port(sig), ...);
        const modType = ts.next().value;
        if (ts.eat("#")) {
          ts.expect("(");
          while (ts.peek() && !ts.is(")")) ts.next();
          ts.expect(")");
        }
        const instName = ts.next().value;
        ts.expect("(");
        const connections = [];
        let positional = false;
        while (ts.peek() && !ts.is(")")) {
          if (ts.eat(".")) {
            const portName = ts.next().value;
            ts.expect("(");
            const sigExpr = ts.is(")") ? null : parseExpression(ts);
            ts.expect(")");
            connections.push({ port: portName, expr: sigExpr });
          } else {
            positional = true;
            connections.push({ port: null, expr: parseExpression(ts) });
          }
          ts.eat(",");
        }
        ts.expect(")");
        ts.expect(";");
        mod.instances.push({ modType, instName, connections, positional });
      } else {
        throw new Error(`Unexpected token in module '${mod.name}': '${ts.peek().value}'`);
      }
    }

    ts.expect("endmodule");
    return mod;
  }

  function parseProgram(source) {
    const tokens = tokenize(source);
    const ts = new TokenStream(tokens);
    const modules = [];
    while (ts.peek()) {
      modules.push(parseModule(ts));
    }
    return modules;
  }

  function evalExpr(expr, state, widths, currentTime) {
    if (!expr) return { value: 0, width: 1 };

    switch (expr.type) {
      case "literal":
        return { value: expr.value >>> 0, width: expr.width || 32 };
      case "string":
        return { value: expr.value, width: 0, isString: true };
      case "time":
        return { value: currentTime >>> 0, width: 32 };
      case "var": {
        const w = widths[expr.name] || 32;
        return { value: maskValue(state[expr.name] ?? 0, w), width: w };
      }
      case "slice": {
        const full = state[expr.name] ?? 0;
        const msb = evalExpr(expr.msb, state, widths, currentTime).value;
        const lsb = expr.lsb ? evalExpr(expr.lsb, state, widths, currentTime).value : msb;
        const hi = Math.max(msb, lsb);
        const lo = Math.min(msb, lsb);
        const w = hi - lo + 1;
        return { value: maskValue(full >>> lo, w), width: w };
      }
      case "concat": {
        let combined = 0;
        let totalW = 0;
        for (const p of expr.parts) {
          const r = evalExpr(p, state, widths, currentTime);
          const pw = Math.min(32, r.width || 1);
          combined = ((combined << pw) | maskValue(r.value, pw)) >>> 0;
          totalW += pw;
        }
        return { value: maskValue(combined, Math.min(32, totalW)), width: Math.min(32, totalW) };
      }
      case "unary": {
        const r = evalExpr(expr.expr, state, widths, currentTime);
        const w = r.width || 1;
        switch (expr.op) {
          case "!":
            return { value: r.value === 0 ? 1 : 0, width: 1 };
          case "~":
            return { value: maskValue(~r.value, w), width: w };
          case "+":
            return { value: r.value, width: w };
          case "-":
            return { value: maskValue(-r.value, w), width: w };
          case "&":
            return { value: r.value === maskValue(0xffffffff, w) ? 1 : 0, width: 1 };
          case "|":
            return { value: r.value !== 0 ? 1 : 0, width: 1 };
          case "^": {
            let v = r.value;
            let parity = 0;
            for (let b = 0; b < w; b++) parity ^= (v >>> b) & 1;
            return { value: parity, width: 1 };
          }
          default:
            return { value: 0, width: 1 };
        }
      }
      case "binary": {
        const l = evalExpr(expr.left, state, widths, currentTime);
        const r = evalExpr(expr.right, state, widths, currentTime);
        const w = Math.max(l.width || 1, r.width || 1);
        const lv = l.value >>> 0;
        const rv = r.value >>> 0;
        switch (expr.op) {
          case "+": return { value: (lv + rv) >>> 0, width: Math.min(32, w + 1) };
          case "-": return { value: (lv - rv) >>> 0, width: Math.min(32, w + 1) };
          case "*": return { value: Math.imul(lv, rv) >>> 0, width: Math.min(32, l.width + r.width) };
          case "/": return { value: rv === 0 ? 0 : maskValue(Math.floor(lv / rv), w), width: w };
          case "%": return { value: rv === 0 ? 0 : maskValue(lv % rv, w), width: w };
          case "&": return { value: maskValue(lv & rv, w), width: w };
          case "|": return { value: maskValue(lv | rv, w), width: w };
          case "^": return { value: maskValue(lv ^ rv, w), width: w };
          case "<<": return { value: maskValue(lv << rv, w), width: w };
          case ">>": return { value: maskValue(lv >>> rv, w), width: w };
          case "==":
          case "===": return { value: lv === rv ? 1 : 0, width: 1 };
          case "!=":
          case "!==": return { value: lv !== rv ? 1 : 0, width: 1 };
          case "<": return { value: lv < rv ? 1 : 0, width: 1 };
          case "<=": return { value: lv <= rv ? 1 : 0, width: 1 };
          case ">": return { value: lv > rv ? 1 : 0, width: 1 };
          case ">=": return { value: lv >= rv ? 1 : 0, width: 1 };
          case "&&": return { value: lv !== 0 && rv !== 0 ? 1 : 0, width: 1 };
          case "||": return { value: lv !== 0 || rv !== 0 ? 1 : 0, width: 1 };
          default: return { value: 0, width: 1 };
        }
      }
      case "ternary": {
        const c = evalExpr(expr.cond, state, widths, currentTime);
        return c.value !== 0
          ? evalExpr(expr.thenExpr, state, widths, currentTime)
          : evalExpr(expr.elseExpr, state, widths, currentTime);
      }
      default:
        return { value: 0, width: 1 };
    }
  }

  function writeLValue(lhs, val, targetState, readState, widths, currentTime) {
    if (lhs.type === "var_lhs") {
      const w = widths[lhs.name] || 32;
      targetState[lhs.name] = maskValue(val, w);
    } else if (lhs.type === "slice_lhs") {
      const w = widths[lhs.name] || 32;
      const msb = evalExpr(lhs.msb, readState, widths, currentTime).value;
      const lsb = lhs.lsb ? evalExpr(lhs.lsb, readState, widths, currentTime).value : msb;
      const hi = Math.max(msb, lsb);
      const lo = Math.min(msb, lsb);
      const sliceW = hi - lo + 1;
      const sliceMask = maskValue(0xffffffff, sliceW) << lo;
      const cur = targetState[lhs.name] ?? readState[lhs.name] ?? 0;
      targetState[lhs.name] = maskValue((cur & ~sliceMask) | ((maskValue(val, sliceW) << lo) & sliceMask), w);
    } else if (lhs.type === "concat_lhs") {
      let shift = 0;
      for (let i = lhs.targets.length - 1; i >= 0; i--) {
        const t = lhs.targets[i];
        const tw = widths[t.name] || 1;
        const part = maskValue(val >>> shift, tw);
        writeLValue(t, part, targetState, readState, widths, currentTime);
        shift += tw;
      }
    }
  }

  function formatSysPrint(args, state, widths, currentTime) {
    if (!args.length) return "";
    const first = evalExpr(args[0], state, widths, currentTime);
    if (!first.isString) {
      return args.map((a) => String(evalExpr(a, state, widths, currentTime).value)).join(" ");
    }
    let argIdx = 1;
    return first.value.replace(/%0?([bdhsBDHS]|0?t)/g, (match, spec) => {
      const arg = args[argIdx++];
      if (!arg) return match;
      const res = evalExpr(arg, state, widths, currentTime);
      const s = spec.toLowerCase();
      if (s === "t") return String(res.value);
      if (s === "d") return String(res.value);
      if (s === "b") {
        const w = res.width || 1;
        return (res.value >>> 0).toString(2).padStart(w > 32 ? 1 : w, "0");
      }
      if (s === "h") {
        const hexW = Math.ceil((res.width || 4) / 4);
        return (res.value >>> 0).toString(16).toUpperCase().padStart(hexW, "0");
      }
      if (s === "s") return String(res.value);
      return String(res.value);
    });
  }

  function execSyncStmt(stmt, state, pendingNBA, widths, currentTime, logs, monitors, control) {
    if (!stmt || control.finished) return;
    switch (stmt.type) {
      case "noop":
        return;
      case "block":
        for (const s of stmt.stmts) {
          execSyncStmt(s, state, pendingNBA, widths, currentTime, logs, monitors, control);
          if (control.finished) return;
        }
        return;
      case "assign": {
        const val = evalExpr(stmt.expr, state, widths, currentTime).value;
        if (stmt.op === "<=" && pendingNBA) {
          pendingNBA.push({ lhs: stmt.lhs, val });
        } else {
          writeLValue(stmt.lhs, val, state, state, widths, currentTime);
        }
        return;
      }
      case "if": {
        const c = evalExpr(stmt.cond, state, widths, currentTime).value;
        if (c !== 0) {
          execSyncStmt(stmt.thenStmt, state, pendingNBA, widths, currentTime, logs, monitors, control);
        } else if (stmt.elseStmt) {
          execSyncStmt(stmt.elseStmt, state, pendingNBA, widths, currentTime, logs, monitors, control);
        }
        return;
      }
      case "case": {
        const target = evalExpr(stmt.expr, state, widths, currentTime).value;
        let matched = false;
        for (const c of stmt.cases) {
          if (c.matchExprs.some((m) => evalExpr(m, state, widths, currentTime).value === target)) {
            execSyncStmt(c.stmt, state, pendingNBA, widths, currentTime, logs, monitors, control);
            matched = true;
            break;
          }
        }
        if (!matched && stmt.defaultStmt) {
          execSyncStmt(stmt.defaultStmt, state, pendingNBA, widths, currentTime, logs, monitors, control);
        }
        return;
      }
      case "repeat": {
        const n = Math.min(256, evalExpr(stmt.countExpr, state, widths, currentTime).value);
        for (let i = 0; i < n; i++) {
          execSyncStmt(stmt.body, state, pendingNBA, widths, currentTime, logs, monitors, control);
        }
        return;
      }
      case "for": {
        execSyncStmt(stmt.init, state, pendingNBA, widths, currentTime, logs, monitors, control);
        let guard = 0;
        while (evalExpr(stmt.cond, state, widths, currentTime).value !== 0 && guard < 256) {
          execSyncStmt(stmt.body, state, pendingNBA, widths, currentTime, logs, monitors, control);
          execSyncStmt(stmt.step, state, pendingNBA, widths, currentTime, logs, monitors, control);
          guard++;
        }
        return;
      }
      case "sysprint":
        if (stmt.kind === "$display") {
          logs.push({ time: currentTime, text: formatSysPrint(stmt.args, state, widths, currentTime) });
        } else if (stmt.kind === "$monitor") {
          monitors.push({ args: stmt.args, lastText: null });
        }
        return;
      case "finish":
        control.finished = true;
        return;
      default:
        return;
    }
  }

  // Flatten timed statement into discrete scheduled steps for initial blocks
  function flattenTimedSteps(stmt, state, widths, currentTime) {
    // Returns a generator-like step runner
    function* walk(node) {
      if (!node) return;
      if (node.type === "delay") {
        yield { kind: "wait", delay: node.delay };
        if (node.stmt) yield* walk(node.stmt);
      } else if (node.type === "block") {
        for (const s of node.stmts) {
          yield* walk(s);
        }
      } else if (node.type === "repeat") {
        const n = Math.min(256, evalExpr(node.countExpr, state, widths, currentTime).value);
        for (let i = 0; i < n; i++) {
          yield* walk(node.body);
        }
      } else if (node.type === "for") {
        yield { kind: "exec", stmt: node.init };
        let guard = 0;
        while (evalExpr(node.cond, state, widths, currentTime).value !== 0 && guard < 256) {
          yield* walk(node.body);
          yield { kind: "exec", stmt: node.step };
          guard++;
        }
      } else {
        yield { kind: "exec", stmt: node };
      }
    }
    return walk(stmt);
  }

  function simulateVerilog(rtlSource, tbSource, options = {}) {
    const maxTime = options.maxTime || 200;
    const rtlModules = parseProgram(rtlSource);
    const tbModules = parseProgram(tbSource);

    if (!rtlModules.length) throw new Error("No RTL module found.");
    if (!tbModules.length) throw new Error("No Testbench module found.");

    const dutMod = rtlModules[0];
    const tbMod = tbModules[0];

    // Build shared signal namespace (single-instance binding between TB and DUT)
    const widths = {};
    const state = {};
    const signalOrder = [];
    const seenSignals = new Set();

    const addSig = (name, width) => {
      widths[name] = width || 1;
      if (!(name in state)) state[name] = 0;
      if (!seenSignals.has(name)) {
        seenSignals.add(name);
        signalOrder.push(name);
      }
    };

    for (const s of Object.values(tbMod.signals)) {
      addSig(s.name, s.width);
    }

    // Resolve port mapping from TB instance to DUT ports
    const inst = tbMod.instances.find((i) => i.modType === dutMod.name) || tbMod.instances[0];
    const dutToTb = {};
    const tbToDut = {};
    if (inst) {
      inst.connections.forEach((c, idx) => {
        const portName = inst.positional ? dutMod.ports[idx] : c.port;
        if (portName && c.expr && c.expr.type === "var") {
          dutToTb[portName] = c.expr.name;
          tbToDut[c.expr.name] = portName;
        }
      });
    }

    for (const s of Object.values(dutMod.signals)) {
      const mapped = dutToTb[s.name] || s.name;
      addSig(mapped, Math.max(widths[mapped] || 1, s.width));
    }

    // Remap DUT expressions/statements so port names resolve to bound TB signals
    function remapExpr(expr) {
      if (!expr) return expr;
      const copy = { ...expr };
      if (copy.type === "var" && dutToTb[copy.name]) {
        copy.name = dutToTb[copy.name];
      } else if (copy.type === "slice" && dutToTb[copy.name]) {
        copy.name = dutToTb[copy.name];
      }
      if (copy.left) copy.left = remapExpr(copy.left);
      if (copy.right) copy.right = remapExpr(copy.right);
      if (copy.expr) copy.expr = remapExpr(copy.expr);
      if (copy.cond) copy.cond = remapExpr(copy.cond);
      if (copy.thenExpr) copy.thenExpr = remapExpr(copy.thenExpr);
      if (copy.elseExpr) copy.elseExpr = remapExpr(copy.elseExpr);
      if (copy.msb) copy.msb = remapExpr(copy.msb);
      if (copy.lsb) copy.lsb = remapExpr(copy.lsb);
      if (copy.parts) copy.parts = copy.parts.map(remapExpr);
      return copy;
    }

    function remapLhs(lhs) {
      if (!lhs) return lhs;
      const copy = { ...lhs };
      if ((copy.type === "var_lhs" || copy.type === "slice_lhs") && dutToTb[copy.name]) {
        copy.name = dutToTb[copy.name];
      }
      if (copy.msb) copy.msb = remapExpr(copy.msb);
      if (copy.lsb) copy.lsb = remapExpr(copy.lsb);
      if (copy.targets) copy.targets = copy.targets.map(remapLhs);
      return copy;
    }

    function remapStmt(stmt) {
      if (!stmt) return stmt;
      const copy = { ...stmt };
      if (copy.lhs) copy.lhs = remapLhs(copy.lhs);
      if (copy.expr) copy.expr = remapExpr(copy.expr);
      if (copy.cond) copy.cond = remapExpr(copy.cond);
      if (copy.countExpr) copy.countExpr = remapExpr(copy.countExpr);
      if (copy.stmts) copy.stmts = copy.stmts.map(remapStmt);
      if (copy.thenStmt) copy.thenStmt = remapStmt(copy.thenStmt);
      if (copy.elseStmt) copy.elseStmt = remapStmt(copy.elseStmt);
      if (copy.body) copy.body = remapStmt(copy.body);
      if (copy.stmt) copy.stmt = remapStmt(copy.stmt);
      if (copy.init) copy.init = remapStmt(copy.init);
      if (copy.step) copy.step = remapStmt(copy.step);
      if (copy.cases) {
        copy.cases = copy.cases.map((c) => ({
          matchExprs: c.matchExprs.map(remapExpr),
          stmt: remapStmt(c.stmt)
        }));
      }
      if (copy.defaultStmt) copy.defaultStmt = remapStmt(copy.defaultStmt);
      return copy;
    }

    const dutAssigns = dutMod.assigns.map((a) => ({
      lhs: remapLhs(a.lhs),
      expr: remapExpr(a.expr)
    }));
    const tbAssigns = tbMod.assigns;
    const allAssigns = [...dutAssigns, ...tbAssigns];

    const dutAlways = dutMod.alwaysBlocks.map((b) => ({
      sens: {
        kind: b.sens.kind,
        edges: (b.sens.edges || []).map((e) => ({
          edge: e.edge,
          signal: dutToTb[e.signal] || e.signal
        }))
      },
      stmt: remapStmt(b.stmt)
    }));

    const periodicBlocks = tbMod.alwaysBlocks.filter((b) => b.sens.kind === "periodic");
    const seqBlocks = dutAlways.filter((b) => b.sens.kind === "seq");
    const combBlocks = dutAlways.filter((b) => b.sens.kind === "comb");

    const logs = [];
    const monitors = [];
    const control = { finished: false };
    const timeline = [];
    const events = [];

    const pushEvent = (time, fn) => {
      if (time > maxTime) return;
      events.push({ time, fn });
      events.sort((a, b) => a.time - b.time);
    };

    const settleCombinational = (currentTime) => {
      for (let iter = 0; iter < 16; iter++) {
        let changed = false;
        const snapshot = { ...state };
        for (const a of allAssigns) {
          const v = evalExpr(a.expr, state, widths, currentTime).value;
          writeLValue(a.lhs, v, state, state, widths, currentTime);
        }
        for (const cb of combBlocks) {
          execSyncStmt(cb.stmt, state, null, widths, currentTime, logs, monitors, control);
        }
        for (const k of signalOrder) {
          if (state[k] !== snapshot[k]) {
            changed = true;
            break;
          }
        }
        if (!changed) break;
      }
    };

    const evalSequential = (prevState, currentTime) => {
      const pendingNBA = [];
      for (const sb of seqBlocks) {
        const triggered = sb.sens.edges.some((e) => {
          const prev = prevState[e.signal] ?? 0;
          const curr = state[e.signal] ?? 0;
          if (e.edge === "posedge") return prev === 0 && curr !== 0;
          if (e.edge === "negedge") return prev !== 0 && curr === 0;
          return prev !== curr;
        });
        if (triggered) {
          execSyncStmt(sb.stmt, state, pendingNBA, widths, currentTime, logs, monitors, control);
        }
      }
      for (const upd of pendingNBA) {
        writeLValue(upd.lhs, upd.val, state, state, widths, currentTime);
      }
    };

    const recordSnapshot = (t) => {
      const values = {};
      for (const s of signalOrder) values[s] = state[s];
      const last = timeline[timeline.length - 1];
      if (last && last.time === t) {
        last.values = values;
      } else {
        timeline.push({ time: t, values });
      }
    };

    const checkMonitors = (t) => {
      for (const m of monitors) {
        const txt = formatSysPrint(m.args, state, widths, t);
        if (txt !== m.lastText) {
          m.lastText = txt;
          logs.push({ time: t, text: txt });
        }
      }
    };

    // Schedule initial blocks
    for (const initStmt of tbMod.initials) {
      const gen = flattenTimedSteps(initStmt, state, widths, 0);
      const scheduleNext = (t) => {
        if (control.finished || t > maxTime) return;
        while (!control.finished) {
          const step = gen.next();
          if (step.done) break;
          if (step.value.kind === "wait") {
            pushEvent(t + step.value.delay, (nextT) => scheduleNext(nextT));
            break;
          } else {
            execSyncStmt(step.value.stmt, state, null, widths, t, logs, monitors, control);
          }
        }
      };
      pushEvent(0, (t) => scheduleNext(t));
    }

    // Schedule periodic blocks (e.g. always #5 clk = ~clk;)
    for (const pb of periodicBlocks) {
      if (pb.stmt.type === "delay" && pb.stmt.delay > 0) {
        const period = pb.stmt.delay;
        const inner = pb.stmt.stmt;
        const tickFn = (t) => {
          if (control.finished || t > maxTime) return;
          if (inner) execSyncStmt(inner, state, null, widths, t, logs, monitors, control);
          if (!control.finished && t + period <= maxTime) {
            pushEvent(t + period, tickFn);
          }
        };
        pushEvent(period, tickFn);
      }
    }

    // Event loop
    let eventCount = 0;
    let currentTime = 0;
    settleCombinational(0);
    recordSnapshot(0);

    while (events.length && !control.finished && eventCount < 2000) {
      const nextTime = events[0].time;
      if (nextTime > maxTime) break;
      currentTime = nextTime;
      const prevState = { ...state };

      while (events.length && events[0].time === currentTime && !control.finished) {
        const ev = events.shift();
        ev.fn(currentTime);
        eventCount++;
      }

      evalSequential(prevState, currentTime);
      settleCombinational(currentTime);
      recordSnapshot(currentTime);
      checkMonitors(currentTime);
    }

    return {
      dutName: dutMod.name,
      tbName: tbMod.name,
      signals: signalOrder.map((name) => ({ name, width: widths[name] || 1 })),
      timeline,
      logs,
      endTime: currentTime
    };
  }

  global.SiliconPulseVerilog = {
    simulate: simulateVerilog
  };
})(window);
