// "Ask in chat" (settings.askInChat): agents without a popup get the question as an ordinary answer in their chat. When
// a model wants something that is hard to undo, or would put a key where others can read it, the tool call is held back
// and the user is asked. A "yes" as the next message lets exactly that call through.
import crypto from "node:crypto";
import { connectorRisk, isUsers, riskOf, shellWrites } from "./explain-first.js";
import { WRITE_NAME } from "./ledger.js";
import { extractResponseToolCalls, fingerprintToolCall, messageText, parseArgs, pathsOf, shellCommand } from "./loop-guard.js";
import { isShell, nameOf } from "./agent-watch.js";
import { callsInScript } from "./script-calls.js";
import { exposedSecret, forUser } from "./secret-guard.js";

// Signs each question, so that a model cannot write one itself. After a restart of the proxy it is asked again.
const KEY = crypto.randomBytes(32);
const MARK = "StingyRoute asks first";
const SHOW_MAX = 1500;
// A command that is not valid JSON may still be understood by the agent, so its raw text counts then.
const commandOf = (call, args) => shellCommand(args) || String(call?.function?.arguments ?? call?.arguments ?? "");
const signOf = (session, call) => crypto.createHmac("sha256", KEY).update(`${session}\n${fingerprintToolCall(call)}`).digest("hex").slice(0, 16);
const plain = (text) => String(text).replace(/\r\n?/g, "\n").replace(/[^\P{C}\n\t]/gu, " ").replaceAll("```", "'''");

// The text that a call would add to a file. What it takes out does not count.
function added(args) {
  const texts = [];
  const walk = (value, key = "", depth = 0) => {
    if (typeof value === "string") {
      if (!/^old|path|file_?name/i.test(key)) texts.push(value.replace(/<{5,} SEARCH[\s\S]*?={5,}/g, "").replace(/^-.*$/gm, (line) => (/^-{5}BEGIN/.test(line) ? line : "")));
    } else if (value && typeof value === "object" && depth < 5) for (const [name, item] of Object.entries(value)) walk(item, Array.isArray(value) ? key : name, depth + 1);
  };
  walk(args);
  return texts.join("\n");
}

function secretOf(call, name, args, cwd) {
  if (isShell(name)) {
    const command = commandOf(call, args);
    const target = shellWrites(command, cwd) && />{1,2}\s*["']?([^\s"'|;&<>]+)/.exec(command)?.[1];
    return target && isUsers(target, cwd) ? exposedSecret(target, command) : null;
  }
  if (!WRITE_NAME.test(name)) return null;
  const text = added(args);
  const files = [...pathsOf(args), ...[...text.matchAll(/^\*\*\* (?:Add|Update) File: (.+)$/gm)].map((match) => match[1].trim())];
  for (const file of files) {
    const found = isUsers(file, cwd) && exposedSecret(file, text);
    if (found) return found;
  }
  return null;
}

// What to tell the user about one call: a list of { why, what }, which is empty when it may simply run.
function concerns(call, cwd) {
  const { code } = parseArgs(call);
  const steps = typeof code === "string" && !isShell(nameOf(call)) ? callsInScript(code) : [];
  if (!steps.length) return [concern(call, cwd)].filter(Boolean);
  const found = new Map();
  for (const { path, args } of steps) {
    const about = concern({ function: { name: path.length > 1 ? `mcp__${path.slice(0, -1).join("_")}__${path.at(-1)}` : path[0], arguments: JSON.stringify(args) } }, cwd, path.join("."));
    if (about) found.set(`${about.why}\n${about.what}`, { ...about, why: `${about.why} It is one step of a small program, and a yes runs all of it.` });
  }
  return [...found.values()];
}

function concern(call, cwd, shown = "") {
  const name = nameOf(call);
  const args = parseArgs(call);
  const secret = secretOf(call, name, args, cwd);
  // The question itself must not repeat the key.
  if (secret) return { why: forUser(secret, cwd).split("\n\n").slice(0, 1).join(""), what: "" };
  const full = String(call?.function?.name || call?.name || "");
  const risk = isShell(name) ? riskOf(commandOf(call, args)) : connectorRisk(full.startsWith("mcp__") ? full : `mcp__agent__${full}`, args);
  return risk ? { why: `This ${risk}.`, what: isShell(name) ? commandOf(call, args) : `${shown || full} ${JSON.stringify(args)}` } : null;
}

const YES = /^(?:yes|yep|yeah|y|ok|okay|sure|go ahead|do it|go for it|approved?|allow(?: it)?)\b/i;
const LIMITS_IT = /\b(?:no|not|never|don'?t|stop|wait|instead|but|except|first|only|unless|without|cancel)\b/i;
// Clients wrap what the user typed, and add notes of their own.
const typed = (content) => messageText(content).replace(/<(environment_details|system-reminder|context)\b[\s\S]*?(?:<\/\1>|$)/gi, " ").replace(/<\/?[\w-]+[^>]*>/g, " ").replace(/[’`]/g, "'").replace(/^[\s"']+|[\s"']+$/g, "");
export const saysYes = (content) => {
  const text = typed(content);
  return text.length <= 200 && YES.test(text) && !LIMITS_IT.test(text);
};

// The signs of the calls that the user agreed to. Only an answer to the question just before it counts, and only until
// the user says something else.
function agreedTo(messages) {
  for (let i = messages.length - 1; i > 0; i -= 1) {
    if (messages[i]?.role !== "user" || messages[i - 1]?.role === "tool") continue;
    const question = messages[i - 1];
    if (question?.role !== "assistant" || !saysYes(messages[i].content)) return new Set();
    const text = messageText(question.content);
    return new Set(text.includes(MARK) ? SIGNS.exec(text)?.[1].split(", ") : []);
  }
  return new Set();
}

// What the model really answered, for each question, so that it is not told that it wrote the question itself.
const replies = new Map();
const REPLIES_MAX = 200;
const SIGNS = /\[ask ([0-9a-f, ]+)\]\s*$/;
const HELD = "Held back by StingyRoute, the safety proxy between you and the user. This has not run. StingyRoute showed the user the exact call in the chat and asked whether to go ahead. Their next message is the answer. After a yes, make exactly the same call again.";
const heldBy = (msg) => {
  if (msg?.role !== "assistant") return null;
  const text = messageText(msg.content);
  return text.includes(MARK) ? replies.get(SIGNS.exec(text)?.[1]) || null : null;
};
// What the agent had already said in that message, before the question.
const saidBefore = (msg) => messageText(msg.content).split(MARK)[0].trim();
// Nine letters and digits is what every provider takes as an id. The place in the history keeps it the same each time.
const idAt = (i, j) => `h${i.toString(36).padStart(4, "0")}${j.toString(36).padStart(4, "0")}`;

// The history for the model, with its own call and that it was held back in place of each question.
export function withHeldCalls(messages) {
  if (!Array.isArray(messages) || !messages.some(heldBy)) return messages;
  return messages.flatMap((msg, i) => {
    const reply = heldBy(msg);
    if (!reply) return [msg];
    const calls = reply.tool_calls.map((call, j) => ({ ...call, id: idAt(i, j) }));
    return [{ ...reply, role: "assistant", content: saidBefore(msg) || null, tool_calls: calls }, ...calls.map(({ id }) => ({ role: "tool", tool_call_id: id, content: HELD }))];
  });
}
// The same for a request in Anthropic's own format.
export function withHeldBlocks(body) {
  const { messages, thinking } = body;
  // With thinking on, a call has to come with its signed thinking, which is not kept here.
  if (!Array.isArray(messages) || (thinking && thinking.type !== "disabled") || !messages.some(heldBy)) return body;
  let results = [];
  const next = [];
  messages.forEach((msg, i) => {
    const reply = heldBy(msg);
    if (results.length) {
      const own = msg.role === "user" ? (typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : msg.content) : [];
      next.push({ role: "user", content: [...results, ...own] });
      results = [];
      if (msg.role === "user") return;
    }
    if (!reply) return void next.push(msg);
    const text = saidBefore(msg);
    next.push({ role: "assistant", content: [...(text ? [{ type: "text", text }] : []), ...reply.tool_calls.map((call, j) => ({ type: "tool_use", id: idAt(i, j), name: call.function.name, input: parseArgs(call) }))] });
    results = reply.tool_calls.map((call, j) => ({ type: "tool_result", tool_use_id: idAt(i, j), content: HELD }));
  });
  if (results.length) next.push({ role: "user", content: results });
  return { ...body, messages: next };
}

// The question to answer with in place of this reply, or "".
export function questionFor({ session, messages, reply, cwd = "" }) {
  const calls = extractResponseToolCalls(reply);
  if (!calls.length) return "";
  const agreed = agreedTo(messages);
  const held = calls.map((call) => ({ call, sign: signOf(session, call) })).filter(({ sign }) => !agreed.has(sign)).map((item) => ({ ...item, about: concerns(item.call, cwd) })).filter(({ about }) => about.length);
  if (!held.length) return "";
  const signs = held.map(({ sign }) => sign).join(", ");
  const message = reply.choices[0].message;
  if (!replies.has(signs) && message?.tool_calls?.every((item) => item?.function?.name)) {
    replies.set(signs, message);
    while (replies.size > REPLIES_MAX) replies.delete(replies.keys().next().value);
  }
  const parts = held.flatMap(({ about }) => about).map(({ why, what }) => {
    const text = plain(what);
    return `${plain(why)}${text ? `\n\n\`\`\`\n${text.slice(0, SHOW_MAX)}\n\`\`\`${text.length > SHOW_MAX ? `\nThis is not all of it: ${text.length - SHOW_MAX} more characters are not shown.` : ""}` : ""}`;
  });
  return `${MARK}. Nothing has happened yet.\n\n${parts.join("\n\n")}\n\nReply "yes" to go ahead, or say what to do instead.\n\n[ask ${signs}]`;
}
