/**
 * Which upstreams' response ids are trusted as unique (LLM-USAGE-SPEC.md
 * section 5). An OpenAI-compatible server may reuse ids (Ollama 0.5.x
 * answered chatcmpl-<0..998>); keyed by such an id, a later call would reuse
 * an earlier call's measurement keys and be dropped as a duplicate. So the
 * correlation id comes from the response id only for the providers' own APIs.
 */

/** The providers' own API hosts. `*` + suffix matches any longer host that ends with the suffix. */
export const TRUSTED_RESPONSE_ID_HOSTS: readonly string[] = Object.freeze([
  'api.openai.com',
  '*.openai.azure.com',
  '*.cognitiveservices.azure.com',
  'api.anthropic.com',
  'generativelanguage.googleapis.com',
  'aiplatform.googleapis.com',
  '*-aiplatform.googleapis.com',
]);

/** The lower-cased host of a URL, or undefined. */
export function hostOf(url: unknown): string | undefined {
  if (typeof url !== 'string' || url === '') return undefined;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === '' ? undefined : host;
  } catch {
    return undefined;
  }
}

/**
 * Whether `host` matches `pattern`, case-insensitive: an exact host, or `*`
 * followed by a suffix, which matches any host that ends with the suffix and
 * is longer than it (`*.openai.azure.com`, `*-aiplatform.googleapis.com`).
 * `*` alone matches nothing. The gateways use the same rule.
 */
export function hostMatches(host: string, pattern: string): boolean {
  const h = host.toLowerCase();
  const p = pattern.trim().toLowerCase();
  if (!p.startsWith('*')) return h === p;
  const suffix = p.slice(1);
  return suffix !== '' && h.length > suffix.length && h.endsWith(suffix);
}

/** Whether response ids from the upstream at `baseUrl` are trusted. */
export function trustsResponseIds(baseUrl: unknown, extraHosts: readonly string[] = []): boolean {
  const host = hostOf(baseUrl);
  if (!host) return false;
  return [...TRUSTED_RESPONSE_ID_HOSTS, ...extraHosts].some((p) => hostMatches(host, p));
}
