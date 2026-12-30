import { lazy, type ComponentType, type LazyExoticComponent } from 'react';

/** A component from a chunk of its own, for what the chat does not need to
 *  start with. Render it inside a `Suspense`. */
export function lazyNamed<M, K extends keyof M>(load: () => Promise<M>, name: K) {
  // biome-ignore lint/suspicious/noExplicitAny: the constraint `lazy` itself uses; props stay typed through M[K]
  type C = M[K] extends ComponentType<any> ? M[K] : never;
  return lazy(async () => ({ default: (await load())[name] as C })) as LazyExoticComponent<C>;
}
