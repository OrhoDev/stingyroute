const SECRET_PATTERNS = [
  /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{16,}/g,
  /(?<![A-Za-z0-9_-])sk-or-v1-[A-Za-z0-9]{16,}/g,
  /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{16,}/g,
  /(?<![A-Za-z0-9_-])gsk_[A-Za-z0-9]{16,}/g,
  /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{30,}/g,
  /(?<![A-Za-z0-9_-])sr_[0-9a-f]{32}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9_-])vaaya_sk_[A-Za-z0-9_-]{12,}/g,
  /(?<![A-Za-z0-9_-])gh[pousr]_[A-Za-z0-9]{20,}/g,
  /(?<![A-Za-z0-9_-])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9_-])Authorization:\s*Bearer\s+[A-Za-z0-9._\-+/=]{20,}/gi,
  /(?<![A-Za-z0-9_-])Bearer\s+[A-Za-z0-9._\-+/=]{20,}/gi,
  /(?<![A-Za-z0-9_-])github_pat_[A-Za-z0-9_]{20,}/g,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /(?<![A-Za-z0-9_-])(?:sk|rk)_live_[A-Za-z0-9]{16,}/g,
  /(?<![A-Za-z0-9_-])xox[bapr]-[A-Za-z0-9-]{10,}/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
];

const AWS_SECRET = /(aws_secret_access_key\s*[=:]\s*["']?)[A-Za-z0-9/+=]{40}(?![A-Za-z0-9/+=])/gi;

export function redactSecrets(text) {
  let out = String(text ?? "");
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, "[REDACTED_SECRET]");
  }
  AWS_SECRET.lastIndex = 0;
  return out.replace(AWS_SECRET, "$1[REDACTED_SECRET]");
}

// Logs and error messages never need a token, so scrub any bearer value, however short.
export function redactLogText(text) {
  return redactSecrets(text)
    .replace(/\bBearer\s+(?!\[REDACTED)[^\s"',;]+/gi, "Bearer [REDACTED_SECRET]")
    .replace(/sk-ant-oat[A-Za-z0-9_-]*/g, "[REDACTED_SECRET]");
}
