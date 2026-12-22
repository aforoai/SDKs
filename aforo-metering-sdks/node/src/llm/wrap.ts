/**
 * Client proxies and result observation. A wrapped client is a Proxy over the
 * original: every property and method is the original's (methods called on
 * the original object), except the few metered methods named in the intercept
 * tree. Results are never replaced: the caller gets the provider SDK's own
 * promise and stream objects.
 */
import type { MeteredCall } from './call.js';

export type Interceptor = (target: any, original: Function, args: any[]) => unknown;
export interface InterceptTree {
  [prop: string]: InterceptTree | Interceptor;
}

/** Proxy `client` so the methods at the tree's leaves go through their interceptor. */
export function proxyClient<T extends object>(client: T, tree: InterceptTree): T {
  return proxyNode(client, tree, new WeakMap());
}

function proxyNode<T extends object>(target: T, node: InterceptTree, cache: WeakMap<object, any>): T {
  const cached = cache.get(target);
  if (cached) return cached;
  const fns = new Map<PropertyKey, { original: Function; wrapped: Function }>();
  const children = new WeakMap<object, any>();
  const proxy = new Proxy(target, {
    get(t, prop) {
      const value = Reflect.get(t, prop, t);
      const child = typeof prop === 'string' && Object.prototype.hasOwnProperty.call(node, prop) ? node[prop] : undefined;
      if (typeof value === 'function') {
        const known = fns.get(prop);
        if (known && known.original === value) return known.wrapped;
        let wrapped: Function;
        if (typeof child === 'function') {
          const interceptor = child;
          wrapped = function (this: unknown, ...args: any[]) {
            return interceptor(t, value, args);
          };
        } else {
          // Not metered: called on the original object (private fields keep working).
          wrapped = value.bind(t);
        }
        fns.set(prop, { original: value, wrapped });
        return wrapped;
      }
      if (child && typeof child === 'object' && value !== null && typeof value === 'object') {
        return proxyNode(value, child, children);
      }
      return value;
    },
  });
  cache.set(target, proxy);
  return proxy;
}

/**
 * Call `onValue` with the call's result, before the caller's own handlers run,
 * and `onError` if it rejects. The result object itself is not replaced.
 *
 * A Stainless APIPromise (OpenAI, Anthropic) parses its body only when asked
 * (then / withResponse call parse()). Hooking parse() keeps that: a caller who
 * only takes the raw response with asResponse() still gets an unread body
 * (and that call is not metered).
 */
export function observeResult(result: any, onValue: (v: unknown) => void, onError: (e: unknown) => void): void {
  const safeValue = (v: unknown) => {
    try {
      onValue(v);
    } catch {
      // metering never breaks the caller; errors are counted inside onValue's callees
    }
  };
  const safeError = (e: unknown) => {
    try {
      onError(e);
    } catch {
      // as above
    }
  };
  if (result !== null && typeof result === 'object' && typeof result.then === 'function' && typeof result.parse === 'function' && typeof result.asResponse === 'function') {
    const parse = result.parse;
    let hooked = false;
    try {
      Object.defineProperty(result, 'parse', {
        configurable: true,
        writable: true,
        enumerable: false,
        value: function (this: unknown, ...a: any[]) {
          const p = parse.apply(this, a);
          if (!hooked) {
            hooked = true;
            Promise.resolve(p).then(safeValue, safeError);
          }
          return p;
        },
      });
      return;
    } catch {
      // a frozen promise: observe it directly below
    }
  }
  if (result !== null && (typeof result === 'object' || typeof result === 'function') && typeof result.then === 'function') {
    result.then(safeValue, safeError);
    return;
  }
  safeValue(result);
}

/**
 * Meter a provider stream in place: the caller keeps the SDK's own stream
 * object. Every chunk is observed once, whichever way the stream is read.
 *
 * - Stainless streams keep their iterator factory in `iterator`; their
 *   prototype [Symbol.asyncIterator], tee() and toReadableStream() call it.
 * - openai's streamed chat.completions also get an own [Symbol.asyncIterator]
 *   (normalizeChatCompletionStream). Up to openai 7.79 it calls `iterator`
 *   while tee() calls `iterator` directly; from 7.80.0 it reads the SSE body
 *   itself, never calling `iterator`, and tee() goes through it. So both are
 *   wrapped: the own [Symbol.asyncIterator] always meters, and `iterator`
 *   meters only when it is not reached through it.
 * - Any other async iterable (Gemini's async generator) gets an own
 *   [Symbol.asyncIterator].
 *
 * Returns false when the value is not a stream this code knows.
 */
export function decorateStream(stream: any, call: MeteredCall, registry: { register(target: object, held: unknown): void } | null): boolean {
  if (stream === null || typeof stream !== 'object') return false;
  const ownAsyncIterator = Object.prototype.hasOwnProperty.call(stream, Symbol.asyncIterator)
    && typeof stream[Symbol.asyncIterator] === 'function';
  const hasFactory = typeof stream.iterator === 'function';
  if (!ownAsyncIterator && !hasFactory && typeof stream[Symbol.asyncIterator] !== 'function') return false;
  // Set once the own [Symbol.asyncIterator] is read: a stream is read once, so
  // `iterator` reached after that is the inner source of that same read.
  let readThroughOwn = false;
  if (hasFactory) {
    const factory = stream.iterator;
    stream.iterator = function (this: unknown, ...a: any[]) {
      const it = factory.apply(this, a);
      return readThroughOwn ? it : call.wrapIterator(it);
    };
  }
  if (ownAsyncIterator || !hasFactory) {
    const own = stream[Symbol.asyncIterator];
    Object.defineProperty(stream, Symbol.asyncIterator, {
      configurable: true,
      writable: true,
      enumerable: false,
      value: function () {
        readThroughOwn = true;
        return call.wrapIterator(own.call(stream));
      },
    });
  }
  const signal = stream.controller?.signal;
  if (signal) call.signal = signal;
  try {
    registry?.register(stream, call);
  } catch {
    // FinalizationRegistry rejects some targets; shutdown() still ends the call
  }
  return true;
}
