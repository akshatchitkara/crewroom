// Hide secrets before anything is stored or sent to a browser.
// This runs on prompts, tool summaries and hook names. It is a safety net,
// not a guarantee, so tool output and file contents are never kept at all.

const MASK = '[hidden]';

const TOKEN_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bsk-ant-[A-Za-z0-9_-]{10,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g,
];

const BEARER = /(\bBearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi;
const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)[^@\s]+(@)/gi;

// KEY=value, KEY: value, "key": "value" where the key name looks secret.
// Values may be quoted (spaces allowed inside) or bare.
const SECRET_ASSIGNMENT =
  /(["']?\b[A-Za-z0-9_.-]*(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth)[A-Za-z0-9_.-]*["']?\s*[:=]\s*)(?:"([^"]*)"|'([^']*)'|([^\s"',;]+))/gi;
const AUTH_SCHEME = /^(bearer|basic|token|\[hidden\])$/i;

const ENV_FILE = /(^|[\s"'=/])((?:[^\s"'=]*\/)?\.env(?:\.[A-Za-z0-9_-]+)?)(?=$|[\s"'])/g;

export function redact(text: string): string {
  let out = text;
  for (const re of TOKEN_PATTERNS) out = out.replace(re, MASK);
  out = out.replace(BEARER, `$1${MASK}`);
  out = out.replace(URL_PASSWORD, `$1${MASK}$2`);
  out = out.replace(SECRET_ASSIGNMENT, (m, key: string, dq?: string, sq?: string, bare?: string) => {
    if (bare !== undefined && AUTH_SCHEME.test(bare)) return m; // "Authorization: Bearer …" is handled above
    return dq !== undefined ? `${key}"${MASK}"` : sq !== undefined ? `${key}'${MASK}'` : `${key}${MASK}`;
  });
  out = out.replace(ENV_FILE, (_m, lead: string) => `${lead}[secret file]`);
  return out;
}

export function isSecretPath(path: string): boolean {
  return /(^|\/)\.env(\.[A-Za-z0-9_-]+)?$/.test(path) || /(^|\/)(id_rsa|id_ed25519)[^/]*$/.test(path) || /\.(pem|key|p12|pfx)$/i.test(path);
}

export function safePath(path: string): string {
  return isSecretPath(path) ? '[secret file]' : path;
}

export function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}
