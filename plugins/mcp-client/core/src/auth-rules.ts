/**
 * Validation of the `auth` settings of a server entry. Free of the MCP SDK, so
 * the settings page bundle can run the same checks before it writes. @module
 */

export const AUTH_TYPES = ['client-credentials', 'private-key-jwt', 'static-jwt'] as const;
export type AuthType = (typeof AUTH_TYPES)[number];

/** Asymmetric algorithms the SDK can sign with from a PEM key. */
export const JWT_ALGORITHMS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512'] as const;

/** Same grammar as DSH's `${credential:REF}` reference and a POSIX environment variable name. */
export const CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Auth as written in settings. */
export interface AuthInput {
  type: AuthType | string;
  /** OAuth `client_id`. Not a secret. */
  clientId?: string;
  /** Authorization server `issuer` the credential was registered with; the credential is sent nowhere else. */
  issuer?: string;
  /** Space-separated scopes to request. */
  scope?: string;
  /** client-credentials: reference to the client secret. */
  clientSecretRef?: string;
  /** private-key-jwt: reference to the PKCS#8 PEM private key. */
  privateKeyRef?: string;
  /** private-key-jwt: signing algorithm. */
  algorithm?: string;
  /** static-jwt: reference to a pre-built client assertion. */
  assertionRef?: string;
}

/** A validated auth entry; it holds references, never secret values. */
export type ServerAuth =
  | { readonly type: 'client-credentials'; readonly clientId: string; readonly issuer: string; readonly scope?: string; readonly clientSecretRef: string }
  | { readonly type: 'private-key-jwt'; readonly clientId: string; readonly issuer: string; readonly scope?: string; readonly privateKeyRef: string; readonly algorithm: string }
  | { readonly type: 'static-jwt'; readonly clientId: string; readonly issuer: string; readonly scope?: string; readonly assertionRef: string };

const COMMON = ['type', 'clientId', 'issuer', 'scope'];
const FIELDS: Record<AuthType, string[]> = {
  'client-credentials': [...COMMON, 'clientSecretRef'],
  'private-key-jwt': [...COMMON, 'privateKeyRef', 'algorithm'],
  'static-jwt': [...COMMON, 'assertionRef'],
};
const ALL_FIELDS = new Set(Object.values(FIELDS).flat());

/**
 * Validate an auth entry. Messages name fields and never repeat a value from
 * a reference field, in case a secret was pasted there by mistake.
 * @param path - configuration path of the auth object, for messages.
 * @param input - auth as written in settings.
 */
export function normalizeAuth(path: string, input: AuthInput): ServerAuth {
  const type = input.type;
  if (!(AUTH_TYPES as readonly string[]).includes(type)) throw new Error(`${path}.type: must be one of ${AUTH_TYPES.join(', ')}`);
  const allowed = FIELDS[type as AuthType];
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (!ALL_FIELDS.has(key)) throw new Error(`${path}.${key}: unknown field`);
    if (!allowed.includes(key)) throw new Error(`${path}.${key}: not a ${type} field`);
  }
  const clientId = requireString(path, 'clientId', input.clientId);
  const issuer = requireString(path, 'issuer', input.issuer);
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    throw new Error(`${path}.issuer: not a valid URL`);
  }
  if (url.protocol !== 'https:' && !isLoopback(url.hostname)) throw new Error(`${path}.issuer: must be an https URL (loopback hosts may use http)`);
  const scope = input.scope === undefined || input.scope === '' ? {} : { scope: input.scope };
  const base = { clientId, issuer, ...scope };
  switch (type as AuthType) {
    case 'client-credentials':
      return { type: 'client-credentials', ...base, clientSecretRef: requireRef(path, 'clientSecretRef', input.clientSecretRef) };
    case 'private-key-jwt': {
      const privateKeyRef = requireRef(path, 'privateKeyRef', input.privateKeyRef);
      const algorithm = requireString(path, 'algorithm', input.algorithm);
      if (!(JWT_ALGORITHMS as readonly string[]).includes(algorithm)) throw new Error(`${path}.algorithm: must be one of ${JWT_ALGORITHMS.join(', ')}`);
      return { type: 'private-key-jwt', ...base, privateKeyRef, algorithm };
    }
    case 'static-jwt':
      return { type: 'static-jwt', ...base, assertionRef: requireRef(path, 'assertionRef', input.assertionRef) };
  }
}

/** The credential references an auth entry names. */
export function authRefs(auth: ServerAuth): string[] {
  switch (auth.type) {
    case 'client-credentials': return [auth.clientSecretRef];
    case 'private-key-jwt': return [auth.privateKeyRef];
    case 'static-jwt': return [auth.assertionRef];
  }
}

function requireString(path: string, field: string, value: unknown): string {
  if (typeof value !== 'string' || value === '') throw new Error(`${path}.${field}: required`);
  return value;
}

function requireRef(path: string, field: string, value: unknown): string {
  if (typeof value !== 'string' || value === '') throw new Error(`${path}.${field}: required`);
  if (!CREDENTIAL_REF_PATTERN.test(value)) {
    throw new Error(`${path}.${field}: must be a credential or environment variable name (letters, digits, "_"), not the secret itself`);
  }
  return value;
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
}
