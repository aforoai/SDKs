/**
 * Correlation ids (LLM-USAGE-SPEC.md section 5, Engineering Protocol rule 21):
 * the same provider response always gives the same UUID, so a resent event,
 * a redelivered gateway log line or two components metering one response all
 * dedupe in the ingestor.
 */
import { createHash, randomUUID } from 'crypto';

/** Namespace for `<provider>:<responseId>` names. Fixed: changing it re-keys every event. */
export const LLM_CORRELATION_NAMESPACE = 'c8a3a2f4-4b8e-5d39-9a6b-0f6a3c1e7d52';

/** RFC 4122 version 5 (SHA-1, name-based) UUID of `name` in `namespace`. */
export function uuidV5(name: string, namespace: string = LLM_CORRELATION_NAMESPACE): string {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  const hash = createHash('sha1').update(Buffer.concat([ns, Buffer.from(name, 'utf8')])).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const h = hash.subarray(0, 16).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** The correlation id of one provider response. */
export function correlationIdFor(provider: string, responseId: string): string {
  return uuidV5(`${provider}:${responseId}`);
}

/** A random (version 4) UUID, for a call that ended before the provider sent an id. */
export function randomCorrelationId(): string {
  return randomUUID();
}
