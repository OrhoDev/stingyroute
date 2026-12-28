// Finds secret keys that an agent is about to put where others can read them. It never repeats a key.
import path from "node:path";

const KINDS = [
  ["an Anthropic key", /\bsk-ant-[\w-]{20,}/g],
  ["an OpenRouter key", /\bsk-or-[\w-]{20,}/g],
  ["an OpenAI key", /\bsk-(?!ant-|or-)(?:proj-|svcacct-|admin-)?[\w-]{32,}/g],
  ["a live Stripe key, which can move money", /\b[sr]k_live_[A-Za-z0-9]{16,}/g],
  ["a Stripe webhook secret", /\bwhsec_[A-Za-z0-9+/=]{24,}/g],
  ["an AWS key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ["a GitHub token", /\bgh[pousr]_[A-Za-z0-9]{36,}|\bgithub_pat_\w{40,}/g],
  ["a Slack token", /\bxox[abprs]-[A-Za-z0-9-]{20,}/g],
  ["a SendGrid key", /\bSG\.[\w-]{16,}\.[\w-]{16,}/g],
  ["a Resend key", /\bre_[A-Za-z0-9]{6,}_[A-Za-z0-9]{16,}/g],
  ["a Supabase secret key, which opens your whole database", /\bsb_secret_[\w-]{20,}/g],
  ["a private key", /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----\s*[\w+/=\s]{60,}/g],
  ["a database password", /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s:/@"'`]+:[^\s@"'`$\{<]{6,}@(?!(?:localhost|127\.0\.0\.1|db|postgres|mysql|redis|mongo|host)(?![\w.-]))[\w.-]+/g],
  ["a Gemini key", /(?:GEMINI|GENAI|GENERATIVE)\w*["']?\s*[:=]\s*["']?AIza[\w-]{35}/gi],
];
const JWT = /\beyJ[\w-]{10,}\.(eyJ[\w-]{20,})\.[\w-]{20,}/g;
const PLACEHOLDER = /x{5,}|\*{3,}|\.{3}|your[-_]?|example|placeholder|change[-_]?me|dummy|fake|0{8,}|12345678|abcdef/i;
// These names make a value part of the page that every visitor downloads.
const PUBLIC_NAME = /^\s*(?:export\s+)?((?:NEXT_PUBLIC|VITE|REACT_APP|EXPO_PUBLIC|NUXT_PUBLIC|GATSBY|PUBLIC)_\w+)\s*=/;
const ENV_FILE = /(?:^|[\\/])(?:\.env(?:\.[\w-]+)*|\.dev\.vars)$/i;
const ENV_SAMPLE = /\.(?:example|sample|template|dist)$/i;
export const isEnvFile = (file) => ENV_FILE.test(file) && !ENV_SAMPLE.test(file);

function serviceRole(text) {
  for (const [, body] of text.matchAll(JWT)) {
    try {
      if (JSON.parse(Buffer.from(body, "base64url").toString("utf8")).role === "service_role") return true;
    } catch {
      // Not a token after all.
    }
  }
  return false;
}
export function secretIn(text) {
  const value = String(text || "");
  for (const [kind, pattern] of KINDS) {
    for (const [found] of value.matchAll(pattern)) if (!PLACEHOLDER.test(found) && new Set(found).size >= 10) return kind;
  }
  return serviceRole(value) ? "a Supabase service key, which opens your whole database" : "";
}

// Returns { kind, file, name } when `text`, going into `file`, would show a key to others, or null.
export function exposedSecret(file, text) {
  if (!isEnvFile(file)) {
    const kind = secretIn(text);
    return kind ? { kind, file, name: "" } : null;
  }
  for (const line of String(text || "").split("\n")) {
    const name = PUBLIC_NAME.exec(line)?.[1];
    const kind = name && secretIn(line);
    if (kind) return { kind, file, name };
  }
  return null;
}

const shown = (file, cwd) => (path.relative(cwd || ".", path.resolve(cwd || ".", file)) || file).replace(/\\/g, "/").replace(/[\p{Cc}\p{Cf}]+/gu, " ");
export const forAgent = ({ kind, file, name }, cwd) => `StingyRoute: this would put ${kind} ${name ? `in ${name}, and values with that kind of name are sent to every visitor` : `in ${shown(file, cwd)}, where others can read it`}. Keep it in .env under a name that stays on the server, make sure .env is in .gitignore, and use it only in code that runs on the server. If this app has no server part, tell the user that this needs one. If the key was already public, tell the user to replace it.`;
export const forUser = ({ kind, file, name }, cwd) => `This puts ${kind} ${name ? `in ${name}, which every visitor of your app can read` : `into the code (${shown(file, cwd)})`}.\n\nAnyone who gets it can use it as you, and you may have to pay for that. The safe answer is No.`;
