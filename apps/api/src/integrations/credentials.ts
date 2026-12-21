import { INTEGRATION_INFO, seal, unseal, vaultKey } from '../ai/vault.ts';

/**
 * AN INTEGRATION'S CREDENTIALS, SEALED (ADR-0059 §6).
 *
 * The same AES-256-GCM as a named secret (ADR-0045), under a key of its own (`INTEGRATION_INFO`) and
 * bound to its org, its connection and its kind, so a row copied to another connection or org does not
 * open. Read by server code only: the inbound route opens a webhook secret to check a signature, and
 * the sender opens a token to make a call. No route returns a value.
 *
 * The cost is ADR-0045's: rotating the farm's signing key makes every credential unreadable, and each
 * tool has to be connected again. The list route says which (`readable: false`).
 */

export type CredentialKind = 'webhook_secret' | 'token';
export const CREDENTIAL_KINDS: readonly CredentialKind[] = ['webhook_secret', 'token'];
export const MAX_CREDENTIAL_LENGTH = 4096;

export const integrationKey = (signingKeyPem: string): Buffer => vaultKey(signingKeyPem, INTEGRATION_INFO);

/** A connection id is a lowercase uuid, which no named secret's name (capitals) can ever equal. */
const boundTo = (connectionId: string, kind: CredentialKind) => `${connectionId}/${kind}`;

export function sealCredential(key: Buffer, orgId: string, connectionId: string, kind: CredentialKind, value: string): Buffer {
  return seal(key, orgId, boundTo(connectionId, kind), value);
}

export function openCredential(
  key: Buffer, orgId: string, connectionId: string, kind: CredentialKind, sealed: Buffer,
): string | null {
  return unseal(key, orgId, boundTo(connectionId, kind), sealed);
}
