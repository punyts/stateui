import type { ScopeConsumer, ScopeProvider } from './component/types.js';

/** A component or sui-node rendered: its tag, scope path and duration */
export const RENDER = 'stateui.render';
/** A component's lifecycle: connected, waiting, disconnected, moved, disposed */
export const COMPONENT = 'stateui.component';
/** A repeat reconciled its items: counts created, reused, moved and removed */
export const REPEAT = 'stateui.repeat';
/** A binding created or applied, by kind and node path (very hot: always guarded) */
export const BIND = 'stateui.bind';
/** A template compiled, served from the cache, or instantiated */
export const TEMPLATE = 'stateui.template';
/** A consumer waiting for a mounted store above it */
export const WAITING = 'stateui.waiting';

/**
 * Milliseconds since start (a performance.now() reading), rounded to a tenth
 * @param start
 */
export const elapsed = (start: number): number => Math.round((performance.now() - start) * 10) / 10;

/**
 * The tag and scope path of a consumer, for a report
 * @param consumer
 */
export const describeConsumer = (consumer: ScopeConsumer): { tag: string; path: string | undefined } => ({
    tag: consumer.element.localName,
    path: (consumer as ScopeConsumer & Partial<ScopeProvider>).scope?.basePath,
});
