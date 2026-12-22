import { isReported, report } from '@punyts/core';
import type { EventListenerFn } from '@punyts/state';
import { elapsed, REPEAT } from '../reporting.js';
import { normalizePath } from '../scope/path.js';
import type { LocalEntry, Scope } from '../scope/Scope.js';
import { classifyVariable } from '../scope/variables.js';
import { instantiate, type TemplateInstance } from '../template/instantiate.js';
import { createBinding, type Binding } from './Binding.js';
import type { RepeatEntryData } from './iterator.js';
import { reconcileKeyed as planKeyed } from './reconcile.js';
import type { PlanEntry } from './types.js';

//the iterator object @punyts/expression returns for "k,i,v in|for ..."
export interface ExpressionIterator {
    lookup: { key: string; index?: string; value?: string };
    keys: string[];
    collection: Record<string, unknown>;
}

interface ItemEntry {
    key: string;
    position: number;
    value: unknown;
    path?: string;
}

interface RenderedItem extends ItemEntry {
    //the key expression's value, for keyed repeats
    keyValue?: unknown;
    scope: Scope;
    instance: TemplateInstance;
    nodes: Node[];
}

//what one reconcile did, for the stateui.repeat report
interface ReconcileCounts {
    created: number;
    reused: number;
    moved: number;
    removed: number;
}

export const isIterator = (value: unknown): value is ExpressionIterator => {
    return !!value && typeof value === 'object' && Array.isArray((value as ExpressionIterator).keys);
};

/**
 * Returns an item's store path: a store proxy's own __path (right even when filter compacted the array), or
 * <collection>.<key> for a primitive of an unfiltered collection; otherwise none
 * @param value
 * @param key
 * @param collectionPath
 * @param filtered
 */
export const getItemPath = (value: unknown, key: string, collectionPath: string | undefined, filtered: boolean) => {
    const proxyPath = value && typeof value === 'object' ? (value as { __isProxy?: boolean; __path?: string }) : undefined;
    if (proxyPath?.__isProxy && typeof proxyPath.__path === 'string') {
        return normalizePath(proxyPath.__path);
    }
    if (collectionPath !== undefined && !filtered) {
        return `${collectionPath}.${key}`;
    }
    return undefined;
};

/**
 * An unkeyed item can be reused when key and path match; an item without a path must also hold the identical value
 * @param item
 * @param entry
 */
const canReuse = (item: RenderedItem, entry: ItemEntry) => {
    return item.key === entry.key
        && item.path === entry.path
        && (item.path !== undefined || Object.is(item.value, entry.value));
};

/**
 * Puts a node before reference in parent. A node already in parent is moved with moveBefore where the browser has it,
 * which keeps its state (the focus in it, an iframe's document); otherwise, or when the move is refused, it is inserted
 * @param parent
 * @param child
 * @param reference
 */
const placeBefore = (parent: Node, child: Node, reference: Node) => {
    const mover = parent as Node & { moveBefore?: (node: Node, before: Node | null) => void };
    if (child.parentNode === parent && typeof mover.moveBefore === 'function') {
        try {
            mover.moveBefore(child, reference);
            return;
        } catch {
            //a move between documents or out of a disconnected tree: insert instead
        }
    }
    parent.insertBefore(child, reference);
};

/**
 * Binds repeat to its anchor comment. Each evaluation yields an iterator; every entry gets a child scope with the
 * iterator locals ($k key, $i position, $v value with its store path when it has one, so item bindings subscribe to
 * their own item only) and an instance of the item template. Unkeyed reconcile: items are reused while (key, path)
 * matches at the same position; from the first mismatch on, items are disposed and recreated, and new items are
 * inserted before the anchor in one operation. A sort or filter reads item fields, so it also listens to every
 * change below the collection (one <collection>.$all listener owned by this binding)
 * @param node - the anchor comment
 * @param entry
 * @param scope
 */
export const attachRepeat = (node: Node, entry: PlanEntry, scope: Scope): Binding => {
    const data = entry as unknown as PlanEntry & RepeatEntryData;
    let items: RenderedItem[] = [];
    let itemListener: { path: string; listener: EventListenerFn } | undefined;

    const resolveCollectionPath = () => {
        if (data.collection === undefined) {
            return undefined;
        }
        const classified = classifyVariable(data.collection, scope);
        return classified?.kind === 'store' ? classified.path : undefined;
    };

    const disposeItem = (item: RenderedItem) => {
        item.instance.dispose();
        for (const itemNode of item.nodes) {
            itemNode.parentNode?.removeChild(itemNode);
        }
    };

    //the iterator locals of one entry: $k key, $i position, $v value (by store path when it has one)
    const localsFor = (iterator: ExpressionIterator, itemEntry: ItemEntry) => {
        const { lookup } = iterator;
        const locals: Record<string, LocalEntry> = { [lookup.key]: { value: itemEntry.key } };
        if (lookup.index) {
            locals[lookup.index] = { value: itemEntry.position };
        }
        if (lookup.value) {
            locals[lookup.value] = itemEntry.path !== undefined ? { path: itemEntry.path } : { value: itemEntry.value };
        }
        return locals;
    };

    const createItem = (iterator: ExpressionIterator, itemEntry: ItemEntry, keyValue?: unknown): RenderedItem => {
        const itemScope = scope.child(localsFor(iterator, itemEntry), itemEntry.path !== undefined ? { ancestorFloor: itemEntry.path } : {});
        const instance = instantiate(data.item, itemScope);
        return { ...itemEntry, keyValue, scope: itemScope, instance, nodes: Array.from(instance.fragment.childNodes) };
    };

    /**
     * Duplicate keys: the first entry owns a key and later duplicates get a fresh item on every reconcile. A real
     * duplicate (two different objects with the same key) is reported once per reconcile. Array mutators emit once per
     * index, so mid-call the same object can sit at two indexes; that transient duplicate is not reported (detected with
     * store.isRefMatch: both entries are the same raw object)
     * @param entries
     * @param keyValues
     */
    const reportDuplicateKeys = (entries: ItemEntry[], keyValues: unknown[]) => {
        const firstByKey = new Map<unknown, ItemEntry>();
        const duplicates = new Set<unknown>();
        keyValues.forEach((keyValue, position) => {
            const first = firstByKey.get(keyValue);
            if (!first) {
                firstByKey.set(keyValue, entries[position]);
                return;
            }
            const entry = entries[position];
            const sameObject = first.path !== undefined && scope.store.isRefMatch(first.path, entry.value);
            if (!sameObject) {
                duplicates.add(keyValue);
            }
        });
        if (duplicates.size) {
            report.error(`[repeat at node path ${JSON.stringify(entry.nodePath)}] duplicate key ${[...duplicates].map((key) => JSON.stringify(key)).join(', ')}: the first item owns it, later ones are recreated on every update`, {
                kind: entry.kind,
                nodePath: entry.nodePath,
                keys: [...duplicates],
            });
        }
    };

    /**
     * Keyed reconcile: items are matched by the value of the key expression (evaluated in each entry's item scope).
     * Reused items whose $k, $i or $v changed are retargeted with setLocals; removed keys are disposed; only new items
     * and reused items that left their relative order are inserted, so the DOM work is minimal
     * @param iterator
     * @param entries
     */
    /**
     * The item that holds the focus, through shadow roots: moving it would lose the focus or (with moveBefore) scroll it
     * into view, so the keyed reconcile keeps it in place
     */
    const focusedItem = (): RenderedItem | undefined => {
        const chain: Element[] = [];
        for (let active = node.ownerDocument?.activeElement ?? null; active; active = active.shadowRoot?.activeElement ?? null) {
            chain.push(active);
        }
        if (chain.length === 0) {
            return undefined;
        }
        return items.find((item) => item.nodes.some((itemNode) => chain.some((active) => itemNode.contains(active))));
    };

    const reconcileKeyed = (iterator: ExpressionIterator | undefined, entries: ItemEntry[]): ReconcileCounts => {
        //key="{{ $k }}" needs no scope per entry to say what the entry's key is
        const keyValues = data.keyIsItemKey ? entries.map((itemEntry) => itemEntry.key) : entries.map((itemEntry) => {
            const keyScope = scope.child(localsFor(iterator!, itemEntry));
            return keyScope.evaluate(data.key!);
        });
        reportDuplicateKeys(entries, keyValues);
        const plan = planKeyed(items, keyValues, (item) => item.keyValue, focusedItem());

        for (const item of plan.removed) {
            disposeItem(item);
        }

        const next = entries.map((itemEntry, position) => {
            const reused = plan.matches[position];
            if (!reused) {
                return createItem(iterator!, itemEntry, keyValues[position]);
            }
            if (reused.key !== itemEntry.key || reused.position !== itemEntry.position || reused.path !== itemEntry.path
                || (itemEntry.path === undefined && !Object.is(reused.value, itemEntry.value))) {
                reused.scope.setLocals(localsFor(iterator!, itemEntry), itemEntry.path !== undefined ? { ancestorFloor: itemEntry.path } : {});
                Object.assign(reused, itemEntry);
            }
            return reused;
        });

        //walk backwards so each item is placed before the one after it; stable items are already in place
        let reference: Node = node;
        let moved = 0;
        for (let position = next.length - 1; position >= 0; position--) {
            const item = next[position];
            if (!plan.stable.has(item)) {
                if (plan.matches[position]) {
                    moved++;
                }
                for (const itemNode of item.nodes) {
                    placeBefore(node.parentNode!, itemNode, reference);
                }
            }
            reference = item.nodes[0] ?? reference;
        }
        const reused = plan.matches.filter(Boolean).length;
        items = next;
        return { created: next.length - reused, reused, moved, removed: plan.removed.length };
    };

    const reconcile = (value: unknown): ReconcileCounts => {
        const iterator = isIterator(value) ? value : undefined;
        const collectionPath = resolveCollectionPath();
        const entries: ItemEntry[] = (iterator?.keys ?? []).map((key, position) => {
            const itemValue = iterator!.collection[key];
            return { key, position, value: itemValue, path: getItemPath(itemValue, key, collectionPath, data.filtered) };
        });

        if (data.key) {
            return reconcileKeyed(iterator, entries);
        }

        let firstChanged = 0;
        while (firstChanged < items.length && firstChanged < entries.length && canReuse(items[firstChanged], entries[firstChanged])) {
            firstChanged++;
        }
        for (const item of items.slice(firstChanged)) {
            disposeItem(item);
        }

        const kept = items.slice(0, firstChanged);
        const created = entries.slice(firstChanged).map((itemEntry) => createItem(iterator!, itemEntry));
        if (created.length) {
            const fragment = node.ownerDocument!.createDocumentFragment();
            for (const item of created) {
                for (const itemNode of item.nodes) {
                    fragment.appendChild(itemNode);
                }
            }
            node.parentNode!.insertBefore(fragment, node);
        }
        const removed = items.length - firstChanged;
        items = [...kept, ...created];
        return { created: created.length, reused: kept.length, moved: 0, removed };
    };

    /*
     * A reconcile renders items, and an item that writes below the collection (a sort or filter listens to every such
     * write) would start another reconcile from the items before this one's: it is run once this one is done instead
     */
    let reconciling = false;
    let stale = false;
    const apply = (value: unknown) => {
        if (reconciling) {
            stale = true;
            return;
        }
        reconciling = true;
        try {
            const start = isReported(REPEAT) ? performance.now() : undefined;
            const counts = reconcile(value);
            if (start !== undefined) {
                report(REPEAT, 'Reconciled %s: %s created, %s reused, %s moved, %s removed', {
                    nodePath: entry.nodePath,
                    ...counts,
                    keyed: data.key !== undefined,
                    path: scope.basePath,
                    ms: elapsed(start),
                });
            }
        } finally {
            reconciling = false;
        }
        if (stale) {
            stale = false;
            binding.update();
        }
    };

    const binding = createBinding({
        scope,
        expressions: entry.parts,
        kind: entry.kind,
        nodePath: entry.nodePath,
        apply,
        // A store collection that holds nothing repeats nothing. It is transient as a row is taken away: a template in
        // the row hears its collection go before the repeat that holds the row disposes it
        missing: () => {
            const collectionPath = resolveCollectionPath();
            return collectionPath !== undefined && scope.store.get(collectionPath) == null;
        },
    });

    //sort and filter read item fields, which only emit on item paths
    const listenToItems = () => {
        const collectionPath = data.readsItems ? resolveCollectionPath() : undefined;
        if (itemListener?.path === collectionPath) {
            return;
        }
        if (itemListener) {
            scope.store.off(itemListener.path, itemListener.listener);
            itemListener = undefined;
        }
        if (collectionPath !== undefined) {
            //a write below an item re-runs the repeat only when it reaches a field the sort or filter reads: the item
            //itself, a field read, or an object above one. Other writes (the rest of a row's fields) change no order
            const fields = data.itemFields;
            const listener: EventListenerFn = (path) => {
                if (fields !== undefined && path.startsWith(`${collectionPath}.`)) {
                    const below = path.slice(collectionPath.length + 1);
                    const dot = below.indexOf('.');
                    const field = dot < 0 ? '' : below.slice(dot + 1);
                    if (field !== '' && !fields.some((read) => read === field || read.startsWith(`${field}.`) || field.startsWith(`${read}.`))) {
                        return;
                    }
                }
                binding.update();
            };
            scope.store.on(`${collectionPath}.$all`, listener);
            itemListener = { path: `${collectionPath}.$all`, listener };
        }
    };
    listenToItems();

    return {
        get disposed() {
            return binding.disposed;
        },
        update: () => binding.update(),
        rebind: () => {
            listenToItems();
            binding.rebind();
        },
        dispose: () => {
            if (binding.disposed) {
                return;
            }
            binding.dispose();
            if (itemListener) {
                scope.store.off(itemListener.path, itemListener.listener);
                itemListener = undefined;
            }
            for (const item of items) {
                disposeItem(item);
            }
            items = [];
        },
    };
};
