/**
 * Non-interactive OAuth for a Streamable HTTP server: the `client_credentials`
 * grant with a client secret (`client_secret_basic`), a key-signed assertion
 * (`private_key_jwt`) or a pre-built assertion, through the SDK's
 * `ClientCredentialsProvider`, `PrivateKeyJwtProvider` and
 * `StaticPrivateKeyJwtProvider`. Configuration carries credential references
 * only; values are resolved by the host at connect time and every resolved
 * value and issued token is redacted from errors and logs. @module
 */
import { ClientCredentialsProvider, PrivateKeyJwtProvider, StaticPrivateKeyJwtProvider } from '@modelcontextprotocol/client';
import type { OAuthClientProvider } from '@modelcontextprotocol/client';

export { AUTH_TYPES, CREDENTIAL_REF_PATTERN, JWT_ALGORITHMS, authRefs, normalizeAuth } from './auth-rules.ts';
export type { AuthInput, AuthType, ServerAuth } from './auth-rules.ts';
import type { ServerAuth } from './auth-rules.ts';

/** Looks up a credential reference; `undefined` or `''` means not configured. */
export type SecretResolver = (ref: string) => Promise<string | undefined>;

/** Console-compatible sink the SDK auth code writes warnings to. */
export interface SdkLogSink {
  debug: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

/** Shortest value worth redacting; shorter strings would mangle ordinary text. */
const MIN_REDACT_LENGTH = 6;
export const REDACTED = '[redacted]';

/** Every secret one connection has resolved or been issued, and their encoded forms. */
export class Redactor {
  private readonly values = new Set<string>();

  /** Add a secret and the URL-encoded and base64 forms it can appear in. */
  add(value: string | undefined): void {
    if (value === undefined || value.length < MIN_REDACT_LENGTH) return;
    for (const form of [value, encodeURIComponent(value), Buffer.from(value).toString('base64'), Buffer.from(value).toString('base64url')]) {
      if (form.length >= MIN_REDACT_LENGTH) this.values.add(form);
    }
  }

  /** Add the `client_secret_basic` header value for this client id and secret. */
  addBasic(clientId: string, secret: string): void {
    this.add(`${clientId}:${secret}`);
    this.add(`${encodeURIComponent(clientId)}:${encodeURIComponent(secret)}`);
  }

  get size(): number {
    return this.values.size;
  }

  redact(text: string): string {
    if (this.values.size === 0) return text;
    let out = text;
    for (const value of [...this.values].sort((a, b) => b.length - a.length)) out = out.split(value).join(REDACTED);
    return out;
  }

  /** Redact an error in place (message, stack, string or JSON `data`, cause chain) and return it. */
  redactError<T>(error: T, depth = 0): T {
    if (this.values.size === 0 || depth > 4 || error === null || typeof error !== 'object') return error;
    const e = error as Record<string, unknown>;
    for (const key of ['message', 'stack', 'description', 'errorDescription']) {
      if (typeof e[key] === 'string') {
        try { e[key] = this.redact(e[key] as string); } catch { /* read-only property */ }
      }
    }
    if (e.data !== undefined) {
      try {
        e.data = typeof e.data === 'string' ? this.redact(e.data) : JSON.parse(this.redact(JSON.stringify(e.data)));
      } catch { /* not serializable or read-only */ }
    }
    if (e.cause !== undefined) this.redactError(e.cause, depth + 1);
    return error;
  }
}

/** Turn an escaped one-line PEM (`\n` written as two characters, as in an `.env` file) back into lines. */
export function unescapePem(value: string): string {
  return !value.includes('\n') && value.includes('\\n') ? value.replaceAll('\\n', '\n') : value;
}

/**
 * Resolve the referenced credential and build the SDK provider. Resolved
 * values and every token the provider saves are added to `redactor`.
 * @param serverName - server label for messages.
 * @param auth - validated auth entry.
 * @param resolve - host credential lookup.
 * @param redactor - the connection's redaction set.
 * @param logger - sink for SDK warnings; it must already redact.
 */
export async function createAuthProvider(serverName: string, auth: ServerAuth, resolve: SecretResolver | undefined, redactor: Redactor, logger: SdkLogSink): Promise<OAuthClientProvider> {
  const lookup = async (ref: string): Promise<string> => {
    if (resolve === undefined) throw new Error(`mcp-client(${serverName}): auth needs a credential resolver, and the host supplied none`);
    const value = await resolve(ref);
    if (value === undefined || value === '') {
      throw new Error(`mcp-client(${serverName}): credential "${ref}" is not configured; set it in the DSH credential store or the environment`);
    }
    redactor.add(value);
    return value;
  };
  const common = { clientId: auth.clientId, expectedIssuer: auth.issuer, logger, ...(auth.scope === undefined ? {} : { scope: auth.scope }) };
  let provider: OAuthClientProvider;
  switch (auth.type) {
    case 'client-credentials': {
      const clientSecret = await lookup(auth.clientSecretRef);
      redactor.addBasic(auth.clientId, clientSecret);
      provider = new ClientCredentialsProvider({ ...common, clientSecret });
      break;
    }
    case 'private-key-jwt': {
      const raw = await lookup(auth.privateKeyRef);
      const privateKey = unescapePem(raw);
      redactor.add(privateKey);
      // A partial leak of a key body is still a leak: redact each base64 line of the PEM too.
      for (const line of privateKey.split('\n')) if (!line.startsWith('-----') && line.trim().length >= 16) redactor.add(line.trim());
      provider = new PrivateKeyJwtProvider({ ...common, privateKey, algorithm: auth.algorithm });
      break;
    }
    case 'static-jwt':
      provider = new StaticPrivateKeyJwtProvider({ ...common, jwtBearerAssertion: await lookup(auth.assertionRef) });
      break;
  }
  return withTokenRedaction(provider, redactor);
}

/** Wrap `saveTokens` so every issued access and refresh token joins the redaction set. */
function withTokenRedaction(provider: OAuthClientProvider, redactor: Redactor): OAuthClientProvider {
  const save = provider.saveTokens.bind(provider);
  provider.saveTokens = (tokens, ctx) => {
    redactor.add(tokens.access_token);
    redactor.add(tokens.refresh_token);
    return save(tokens, ctx);
  };
  const add = provider.addClientAuthentication;
  if (add !== undefined) {
    // Signed assertions are fresh per request; redact each one as it is made.
    provider.addClientAuthentication = async (headers, params, url, metadata) => {
      await add.call(provider, headers, params, url, metadata);
      redactor.add(params.get('client_assertion') ?? undefined);
    };
  }
  return provider;
}

/** OAuth error codes meaning the client's own credentials were refused; retrying with them cannot succeed. */
const REJECTED_CLIENT_CODES = new Set(['invalid_client', 'unauthorized_client']);

/**
 * The OAuth error code when `error` (or its cause chain) is the authorization
 * server refusing the client credentials (`invalid_client`,
 * `unauthorized_client`); otherwise `undefined`. The SDK has already retried
 * once without stored credentials before such an error reaches the caller.
 * @param error - a failure from connect or a request.
 */
export function credentialRejection(error: unknown): string | undefined {
  for (let e = error, depth = 0; e !== null && typeof e === 'object' && depth < 5; e = (e as { cause?: unknown }).cause, depth += 1) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && REJECTED_CLIENT_CODES.has(code)) return code;
  }
  return undefined;
}
