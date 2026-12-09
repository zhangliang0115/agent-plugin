/**
 * Environment for stdio server children: the parent environment without
 * credential-shaped names, plus the entry's own `env`. @module
 */

const CREDENTIAL_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|AUTH)/i;

/**
 * Copy `env`, dropping undefined values, credential-shaped names and `DSH_*`.
 * @param env - usually `process.env`.
 */
export function scrubEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (CREDENTIAL_NAME.test(key) || key.startsWith('DSH_')) continue;
    out[key] = value;
  }
  return out;
}
