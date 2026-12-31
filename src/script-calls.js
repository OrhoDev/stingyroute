// Some agents put their tool calls into a small JavaScript program and send that as one call ("code mode", as in
// OpenCode 2). This finds the calls in such a program: which tool, and with what. The program is only read, never run,
// so what is worked out while it runs stays unknown. It is there to notice accidents, not to stop a determined program.
const MAX_CODE = 400000;
const MAX_CALLS = 300;
const MAX_DEPTH = 20;
// Names that hold names that hold names can grow without end, so what they add up to is limited.
const MAX_TEXT = 2000000;
const ESCAPES = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", 0: "\0" };
const BEFORE_PATTERN = /^(?:return|typeof|case|in|of|do|else|void|delete|await|yield|new)$/;
const INPUT_BLOCK = /^\s*\/\/\s*@input:\s*([\w$]+)\s*<<\s*(['"]?)([\w$]+)\2\s*$/;

const unescape = (text) => text.replace(/\\(?:u\{([\da-f]{1,6})\}|u([\da-f]{4})|x([\da-f]{2})|\r?\n|([\s\S]))/gi, (_, long, four, two, one) => {
  const hex = long || four || two;
  if (hex) return parseInt(hex, 16) <= 0x10ffff ? String.fromCodePoint(parseInt(hex, 16)) : "";
  return one === undefined ? "" : (ESCAPES[one] ?? one);
});

// Takes out the blocks of plain text that OpenCode allows: from "// @input: name <<'TAG'" to a line with only TAG.
function takeInputs(source) {
  const inputs = new Map();
  if (!source.includes("@input:")) return { inputs, code: source };
  const lines = source.split("\n");
  const ends = new Map();
  lines.forEach((line, i) => {
    const tag = line.trimEnd();
    if (/^[\w$]+$/.test(tag)) ends.set(tag, [...(ends.get(tag) || []).slice(-50), i]);
  });
  const left = [];
  for (let i = 0; i < lines.length; i += 1) {
    const [, name, , tag] = INPUT_BLOCK.exec(lines[i]) || [];
    const end = name && ends.get(tag)?.find((at) => at > i);
    if (end) {
      inputs.set(name, lines.slice(i + 1, end).join("\n").replace(/\r$/, ""));
      i = end;
    } else left.push(lines[i]);
  }
  return { inputs, code: left.join("\n") };
}

// Splits a program into words, texts and signs. A template keeps its parts: plain text, and the words of each ${...}.
function split(code) {
  let at = 0;
  const words = (inside, depth) => {
    const out = [];
    let open = 0;
    let line = false;
    const add = (type, value, extra) => {
      out.push({ type, value, line, ...extra });
      line = false;
    };
    while (at < code.length) {
      const char = code[at];
      if (/\s/.test(char)) {
        if (char === "\n") line = true;
        at += 1;
      } else if (code.startsWith("//", at)) {
        const end = code.indexOf("\n", at);
        at = end < 0 ? code.length : end;
      } else if (code.startsWith("/*", at)) {
        const end = code.indexOf("*/", at + 2);
        at = end < 0 ? code.length : end + 2;
      } else if (char === '"' || char === "'") {
        const from = (at += 1);
        while (at < code.length && code[at] !== char && code[at] !== "\n") at += code[at] === "\\" ? 2 : 1;
        add("text", unescape(code.slice(from, at)));
        at += 1;
      } else if (char === "`") {
        const parts = [];
        let from = (at += 1);
        while (at < code.length && code[at] !== "`") {
          if (code.startsWith("${", at) && depth < MAX_DEPTH) {
            parts.push(unescape(code.slice(from, at)));
            const start = (at += 2);
            const inner = words(true, depth + 1);
            parts.push({ words: inner, raw: code.slice(start, at) });
            from = at += 1;
          } else at += code[at] === "\\" ? 2 : 1;
        }
        parts.push(unescape(code.slice(from, at)));
        at += 1;
        add("template", parts);
      } else if (/[\w$]/.test(char) || char > "\x7f") {
        const from = at;
        while (at < code.length && (/[\w$]/.test(code[at]) || code[at] > "\x7f")) at += 1;
        const word = code.slice(from, at);
        add(/^\d/.test(word) ? "number" : "name", word);
      } else {
        const last = out.at(-1);
        if (char === "/" && (!last || (last.type === "sign" && !")]}".includes(last.value)) || (last.type === "name" && BEFORE_PATTERN.test(last.value)))) {
          const from = at;
          let set = false;
          for (at += 1; at < code.length && code[at] !== "\n" && (set || code[at] !== "/"); at += 1) {
            if (code[at] === "\\") at += 1;
            else if (code[at] === "[") set = true;
            else if (code[at] === "]") set = false;
          }
          at += 1;
          add("pattern", code.slice(from, at));
          continue;
        }
        if (inside && char === "{") open += 1;
        if (inside && char === "}" && (open -= 1) < 0) return out;
        add("sign", char);
        at += 1;
      }
    }
    return out;
  };
  return words(false, 0);
}

const isSign = (word, value) => word?.type === "sign" && word.value === value;
const isName = (word, value) => word?.type === "name" && (value === undefined || word.value === value);
// Whether the word at `at` belongs to what stands before it, as in a.b, and not in ...b.
const isPart = (list, at) => isSign(list[at - 1], ".") && !isSign(list[at - 2], ".");
// Two values that may each be meant, such as both sides of a condition, are kept as two statements.
const either = (values) => values.map(textOf).filter(Boolean).join(";\n");
const textOf = (value) => (typeof value === "string" ? value : Array.isArray(value) ? either(value) : "");
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
// A name that has one of several values, such as in a loop over a list.
function oneOf(values) {
  if (values.length < 2 && !Array.isArray(values[0])) return values[0];
  if (!values.some(isObject)) return either(values);
  const keys = [...new Set(values.filter(isObject).flatMap(Object.keys))];
  return Object.fromEntries(keys.map((key) => [key, oneOf(values.filter((value) => isObject(value) && Object.hasOwn(value, key)).map((value) => value[key]))]));
}
// The text as written, with what is filled in later left as it is.
const asWritten = ({ type, value }) => (type === "template" ? value.map((part) => (typeof part === "string" ? part : `\${${part.raw}}`)).join("") : value);

export function callsInScript(source) {
  if (typeof source !== "string" || source.length > MAX_CODE || !source.includes("tools")) return [];
  const { inputs, code } = takeInputs(source);
  const words = split(code);
  // Where each name gets its value, and which names stand for a tool or a group of tools.
  const values = new Map();
  const known = new Map();
  const groups = new Map([["tools", []]]);
  const note = (name, where) => values.set(name, [...(values.get(name) || []).slice(-9), where]);
  let unsure = false;
  let spent = 0;

  // The path of names from `at` on, such as a.b["c"]: { path, next }.
  const chain = (list, at) => {
    const path = [list[at].value];
    let next = at + 1;
    for (;;) {
      if (isSign(list[next], "?") && isSign(list[next + 1], ".")) next += isName(list[next + 2]) ? 1 : 2;
      if (isSign(list[next], ".") && isName(list[next + 1])) {
        path.push(list[next + 1].value);
        next += 2;
      } else if (isSign(list[next], "[") && list[next + 1]?.type === "text" && isSign(list[next + 2], "]")) {
        path.push(list[next + 1].value);
        next += 3;
      } else return { path, next };
    }
  };
  const toolPath = ([root, ...rest]) => (groups.has(root) ? [...groups.get(root), ...rest] : null);

  const valueOf = (name, depth) => {
    if (!known.has(name)) {
      if (!values.has(name) || depth > MAX_DEPTH) return undefined;
      known.set(name, { value: undefined, unsure: true, size: 0 });
      const before = unsure;
      unsure = false;
      const found = values.get(name).flatMap(({ at, each }) => {
        const { value } = read(words, at, depth + 1);
        return each ? (Array.isArray(value) ? value : []) : value === undefined ? [] : [value];
      });
      const value = found.length > 1 ? oneOf(found) : found[0];
      const size = value === undefined || spent > MAX_TEXT ? 0 : JSON.stringify(value).length;
      known.set(name, { value, unsure, size });
      unsure = before;
    }
    const item = known.get(name);
    spent += item.size;
    if (item.unsure || spent > MAX_TEXT) unsure = true;
    return spent > MAX_TEXT ? undefined : item.value;
  };

  // Reads one value and stops at the sign that ends it: { value, next }.
  function read(list, at, depth) {
    const parts = [];
    let joined = false;
    const put = (value) => {
      const last = parts.length - 1;
      if (joined && last >= 0) parts[last] = textOf(parts[last]) + textOf(value);
      else parts.push(value);
      joined = false;
    };
    const unknown = (raw) => {
      unsure = true;
      put(`\${${raw}}`);
    };
    let next = at;
    for (; next < list.length; next += 1) {
      const word = list[next];
      const last = next > at ? list[next - 1] : undefined;
      if (word.line && next > at && word.type !== "sign" && !(last.type === "sign" && !")]}".includes(last.value))) break;
      if (word.type === "sign") {
        if (",;)]}".includes(word.value)) break;
        if (word.value === "+") joined = true;
        else if (word.value === "(" || word.value === "[" || word.value === "{") {
          if (depth > MAX_DEPTH) return { value: undefined, next: list.length };
          const group = word.value === "{" ? object(list, next + 1, depth + 1) : several(list, next + 1, depth + 1);
          // Brackets after a value are a call or a position in it. What they hold may still matter.
          const after = last && (["name", "text", "template"].includes(last.type) || isSign(last, ")") || isSign(last, "]"));
          if (after) parts.push(...group.value.filter?.((value) => typeof value === "string") || []);
          else put(word.value === "(" ? group.value.at(-1) : group.value);
          next = group.next;
        }
      } else if (word.type === "text") put(word.value);
      else if (word.type === "number") put(word.value);
      else if (word.type === "template") {
        put(word.value.map((part) => {
          if (typeof part === "string") return part;
          const before = unsure;
          unsure = false;
          const text = depth > MAX_DEPTH ? "" : textOf(read(part.words, 0, depth + 1).value);
          const failed = unsure || !text;
          unsure = before || failed;
          return failed ? `\${${part.raw}}` : text;
        }).join(""));
      } else if (word.type === "name" && !/^(?:await|new|typeof|void|async|function|return)$/.test(word.value)) {
        if (next > at && isPart(list, next)) {
          // A method. Only putting a list together changes what the text means here.
          if (word.value === "join" && Array.isArray(parts.at(-1)) && isSign(list[next + 1], "(")) {
            const glue = several(list, next + 2, depth + 1);
            parts[parts.length - 1] = parts.at(-1).map(textOf).join(textOf(glue.value[0] ?? ","));
            next = glue.next;
          }
          continue;
        }
        const { path, next: end } = chain(list, next);
        let value = path[0] === "inputs" ? inputs.get(path[1]) : valueOf(path[0], depth);
        if (path[0] !== "inputs") for (const key of path.slice(1)) if (value && typeof value === "object" && Object.hasOwn(value, key)) value = value[key];
        if (value === undefined) unknown(path.join("."));
        else put(value);
        // A method at the end of the path is looked at again above.
        next = end - 1;
        if (path.length > 1 && path.at(-1) === "join" && Array.isArray(value)) next = end - 2;
      }
    }
    return { value: parts.length > 1 ? either(parts) : parts[0], next };
  }

  function several(list, at, depth) {
    const value = [];
    let next = at;
    while (next < list.length && !(list[next].type === "sign" && ")]}".includes(list[next].value))) {
      const item = read(list, next, depth);
      if (item.value !== undefined) value.push(item.value);
      next = isSign(list[item.next], ",") || isSign(list[item.next], ";") ? item.next + 1 : item.next > next ? item.next : next + 1;
    }
    return { value, next };
  }

  function object(list, at, depth) {
    const value = {};
    let next = at;
    while (next < list.length && !isSign(list[next], "}")) {
      const key = list[next];
      if (isSign(key, ".") && isSign(list[next + 1], ".") && isSign(list[next + 2], ".")) {
        const spread = read(list, next + 3, depth);
        if (spread.value && typeof spread.value === "object") Object.assign(value, spread.value);
        next = spread.next;
      } else if (["name", "text", "number"].includes(key.type) && isSign(list[next + 1], ":")) {
        const item = read(list, next + 2, depth);
        if (item.value !== undefined && key.value !== "__proto__") value[key.value] = item.value;
        next = item.next;
      } else if (isName(key) && (isSign(list[next + 1], ",") || isSign(list[next + 1], "}"))) {
        const same = valueOf(key.value, depth);
        if (same === undefined) unsure = true;
        value[key.value] = same ?? `\${${key.value}}`;
        next += 1;
      } else next = Math.max(read(list, next, depth).next, next + 1);
      if (isSign(list[next], ",") || isSign(list[next], ";")) next += 1;
      else if (next < list.length && !isSign(list[next], "}")) next += 1;
    }
    return { value, next };
  }

  words.forEach((word, at) => {
    if (!isName(word) || isPart(words, at)) return;
    if (/^(?:const|let|var)$/.test(word.value) && isSign(words[at + 1], "{")) {
      const end = at + 1 + words.slice(at + 1, at + 200).findIndex((item) => isSign(item, "}"));
      if (end <= at || !isSign(words[end + 1], "=") || !isName(words[end + 2])) return;
      const from = toolPath(chain(words, end + 2).path);
      if (from) for (let i = at + 2; i < end; i += 1) {
        if (!isName(words[i])) continue;
        const renamed = isSign(words[i + 1], ":") && isName(words[i + 2]) ? words[i + 2].value : words[i].value;
        groups.set(renamed, [...from, words[i].value]);
        if (renamed !== words[i].value) i += 2;
      }
    } else if (isName(words[at + 1], "of")) note(word.value, { at: at + 2, each: true });
    else {
      const start = isSign(words[at + 1], "=") ? at + 2 : isSign(words[at + 1], "+") && isSign(words[at + 2], "=") ? at + 3 : 0;
      if (!start || isSign(words[start], "=") || isSign(words[start], ">")) return;
      const group = isName(words[start]) ? chain(words, start) : null;
      const from = group && !isSign(words[group.next], "(") ? toolPath(group.path) : null;
      if (from) groups.set(word.value, from);
      else note(word.value, { at: start, each: false });
    }
  });

  const calls = [];
  const open = [];
  const outside = new Set(words.flatMap((word) => (word.type === "text" || word.type === "template" ? [word] : [])));
  const visit = (list) => {
    for (let at = 0; at < list.length && calls.length < MAX_CALLS; at += 1) {
      const word = list[at];
      if (word.type === "template") for (const part of word.value) if (part.words) visit(part.words);
      if (!isName(word) || !groups.has(word.value) || isPart(list, at)) continue;
      const { path, next } = chain(list, at);
      const tool = toolPath(path);
      if (!tool.length || !isSign(list[next], "(")) continue;
      unsure = false;
      const { value: [first], next: end } = several(list, next + 1, 0);
      const args = isObject(first) ? first : first === undefined ? {} : { command: textOf(first) };
      calls.push({ path: tool, args });
      if (unsure) open.push(tool);
      for (let i = next; i < end; i += 1) outside.delete(list[i]);
    }
  };
  visit(words);
  // What a call gets while the program runs has to come from somewhere, so each text outside the calls may be it.
  const texts = open.length ? [...new Set([...[...outside].map(asWritten), ...inputs.values()])].filter((text) => /\s/.test(text)) : [];
  for (const path of new Map(open.map((item) => [item.join("."), item])).values()) for (const text of texts) if (calls.length < MAX_CALLS) calls.push({ path, args: { command: text } });
  return calls;
}
