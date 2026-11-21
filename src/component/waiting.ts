import { isReported, report } from '@punyts/core';
import { COMPONENT, describeConsumer, WAITING } from '../reporting.js';
import { findMountRoot, findParentScope, findScopeOwnerElement, isBeneath } from './context.js';
import type { ScopeConsumer } from './types.js';

//consumers that connected before any scope was resolvable for them
const waiting: Set<ScopeConsumer> = new Set();
//consumers that are attached, so unmount can detach the ones its root owns
const attached: Set<ScopeConsumer> = new Set();
//the element that provided each attached consumer's scope, so a move under the same one keeps it attached
const owners: WeakMap<ScopeConsumer, Element | undefined> = new WeakMap();

/**
 * Parks a consumer until a mount above it makes a scope resolvable. Emits one debug report: waiting is normal (e.g.
 * components defined before the app calls mount), not an error
 * @param consumer
 */
export const registerWaiting = (consumer: ScopeConsumer): void => {
    if (waiting.has(consumer)) {
        return;
    }
    waiting.add(consumer);
    report(WAITING, `<${consumer.element.localName}> is waiting for a mounted store above it`, { tag: consumer.element.localName });
};

export const unregisterWaiting = (consumer: ScopeConsumer): void => {
    waiting.delete(consumer);
};

/**
 * Attaches a consumer that just connected if a scope is resolvable, otherwise parks it in the waiting set
 * @param consumer
 */
export const connectConsumer = (consumer: ScopeConsumer): void => {
    if (findParentScope(consumer.element)) {
        attached.add(consumer);
        owners.set(consumer, findScopeOwnerElement(consumer.element));
        consumer.attach();
        if (isReported(COMPONENT)) {
            report(COMPONENT, 'Connected a component', { ...describeConsumer(consumer), event: 'connected' });
        }
        return;
    }
    registerWaiting(consumer);
};

/**
 * Handles a consumer moved with moveBefore (connectedMoveCallback). Under the same scope owner it stays attached as it
 * is, so what it renders (and the focus in it) is kept; under another one it is detached and connected again
 * @param consumer
 */
export const moveConsumer = (consumer: ScopeConsumer): void => {
    const kept = attached.has(consumer) && owners.get(consumer) === findScopeOwnerElement(consumer.element);
    if (isReported(COMPONENT)) {
        report(COMPONENT, 'Moved a component', { ...describeConsumer(consumer), event: 'moved', kept });
    }
    if (kept) {
        return;
    }
    disconnectConsumer(consumer);
    connectConsumer(consumer);
};

/**
 * Detaches a consumer that just disconnected and removes it from both sets
 * @param consumer
 */
export const disconnectConsumer = (consumer: ScopeConsumer): void => {
    unregisterWaiting(consumer);
    if (attached.delete(consumer)) {
        const described = isReported(COMPONENT) ? describeConsumer(consumer) : undefined;
        consumer.detach();
        if (described) {
            report(COMPONENT, 'Disconnected a component', { ...described, event: 'disconnected' });
        }
    }
};

/**
 * Attaches every waiting consumer below host whose scope now resolves (called by mount)
 * @param host
 */
export const attachWaitingBeneath = (host: Element): void => {
    for (const consumer of [...waiting]) {
        if (isBeneath(consumer.element, host) && findParentScope(consumer.element)) {
            waiting.delete(consumer);
            attached.add(consumer);
            owners.set(consumer, findScopeOwnerElement(consumer.element));
            consumer.attach();
            if (isReported(COMPONENT)) {
                report(COMPONENT, 'Connected a component', { ...describeConsumer(consumer), event: 'connected' });
            }
        }
    }
};

/**
 * Detaches every attached consumer whose nearest mounted root is host, runs forget (which removes the mount), then
 * returns still-connected consumers to the waiting set (called by unmount)
 * @param host
 * @param forget
 */
export const detachAttachedOwnedBy = (host: Element, forget: () => void): void => {
    const owned = [...attached].filter((consumer) => findMountRoot(consumer.element) === host);
    for (const consumer of owned) {
        attached.delete(consumer);
        consumer.detach();
    }
    forget();
    for (const consumer of owned) {
        if (consumer.element.isConnected) {
            registerWaiting(consumer);
        }
    }
};
