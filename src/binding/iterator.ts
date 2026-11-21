import type { CompiledExpression } from '@punyts/expression';
import { TemplateCompileError } from '../errors.js';
import type { CompiledTemplate } from '../template/compile.js';
import { tokenize } from '../template/tokenize.js';
import type { PlanEntry } from './types.js';

export const REPEAT_KIND = 'repeat';
const REPEAT = 'repeat';
const KEY = 'key';

//the iterator grammar of @punyts/expression: k[,i[,v]] in|for <collection> [sort <by> [asc|desc]] [filter <expr>]
export const PATT_ITERATOR = /^([A-Za-z0-9$_]+)(?:, ?([A-Za-z0-9$_]+))?(?:, ?([A-Za-z0-9$_]+))? (in|for) (.+?)(?: sort ([A-z0-9$._[\]]+)(?: (desc|asc))?)?(?: filter (.+))?$/i;

export interface RepeatEntryData {
    iterator: CompiledExpression;
    operator: 'in' | 'for';
    //the collection variable for "in" iterators (a store path or a local with a store path)
    collection?: string;
    //sort or filter read item fields, so item-level writes must re-run the repeat
    readsItems: boolean;
    //filter compacts array keys, so <collection>.<key> is not an item path
    filtered: boolean;
    //the fields below an item that the sort and filter read ("slotOrder", "a.b"); undefined when they read the whole
    //item or a field chosen at run time, so every item-level write re-runs the repeat
    itemFields?: string[];
    item: CompiledTemplate;
    key?: CompiledExpression;
    //the key expression is the iterator's own key local (key="{{ $k }}"): each entry's key value is its key
    keyIsItemKey: boolean;
}

const PATT_PLAIN_FIELD = /^[A-Za-z0-9_$]+(\.[A-Za-z0-9_$]+)*$/;

/**
 * The fields below an item that a sort path and a filter's variables read through the value local; undefined when one
 * reads the whole item, a field by a dynamic index, or anything else it cannot name
 * @param valueLocal
 * @param keyLocals - the key and index locals, which read no field
 * @param sortBy
 * @param filterVariables
 */
const itemFieldsOf = (valueLocal: string | undefined, keyLocals: string[], sortBy: string | undefined, filterVariables: string[]): string[] | undefined => {
    const fields = new Set<string>();
    const add = (path: string): boolean => {
        const head = path.split(/[.[]/)[0];
        if (keyLocals.includes(head)) {
            return true;
        }
        if (valueLocal === undefined || head !== valueLocal || !path.startsWith(`${head}.`)) {
            return false;
        }
        const field = path.slice(head.length + 1);
        if (!PATT_PLAIN_FIELD.test(field) || field.split('.').some((segment) => segment.startsWith('$'))) {
            return false;
        }
        fields.add(field);
        return true;
    };
    //a sort names an item field bare ("sort name") or through the value local ("sort $v.name")
    if (sortBy !== undefined && !sortBy.startsWith('$') && PATT_PLAIN_FIELD.test(sortBy)) {
        fields.add(sortBy);
    }
    else if (sortBy !== undefined && !add(sortBy)) {
        return undefined;
    }
    for (const variable of filterVariables) {
        const head = variable.split(/[.[]/)[0];
        if ((head === valueLocal || keyLocals.includes(head)) && !add(variable)) {
            return undefined;
        }
    }
    return [...fields];
};

/**
 * When element has repeat="{{ k,i,v in collection ... }}", compiles it: the element, minus repeat and key, becomes
 * the item template, and a comment anchor takes its place (items are inserted before it). Returns the plan entry, or
 * undefined when element has no repeat
 * @param element
 * @param nodePath
 * @param compileNodes - compiles moved nodes into a CompiledTemplate (passed in to avoid an import cycle)
 * @throws TemplateCompileError when the value isn't a single iterator expression, or an "in" collection isn't a
 * plain variable
 */
export const compileRepeat = (
    element: Element,
    nodePath: number[],
    compileNodes: (nodes: readonly Node[]) => CompiledTemplate
): PlanEntry | undefined => {
    if (!element.hasAttribute(REPEAT)) {
        return undefined;
    }

    const value = element.getAttribute(REPEAT)!;
    const tokens = value.includes('{{') ? tokenize(value) : undefined;
    const iterator = tokens?.isSingleExpression ? tokens.parts[0] as CompiledExpression : undefined;
    const match = iterator ? PATT_ITERATOR.exec(iterator.original.trim()) : null;
    if (!iterator || !match) {
        throw new TemplateCompileError(`repeat="${value}" must be one {{ }} iterator, e.g. {{ $k,$i,$v in $.items }}`, { nodePath });
    }

    const operator = match[4].toLowerCase() as 'in' | 'for';
    const collection = operator === 'in' ? match[5].trim() : undefined;
    if (collection !== undefined && collection !== iterator.variables[0]) {
        throw new TemplateCompileError(`repeat collection "${collection}" must be a store path or a local with a store path`, { nodePath });
    }

    let key: CompiledExpression | undefined;
    if (element.hasAttribute(KEY)) {
        const keyTokens = tokenize(element.getAttribute(KEY)!);
        if (!keyTokens.isSingleExpression) {
            throw new TemplateCompileError(`key="${element.getAttribute(KEY)}" must be one {{ }} expression`, { nodePath });
        }
        key = keyTokens.parts[0] as CompiledExpression;
    }

    const anchor = element.ownerDocument.createComment(' repeat ');
    element.parentNode!.insertBefore(anchor, element);
    element.removeAttribute(REPEAT);
    element.removeAttribute(KEY);

    const data: RepeatEntryData = {
        iterator,
        operator,
        collection,
        readsItems: match[6] !== undefined || match[8] !== undefined,
        filtered: match[8] !== undefined,
        itemFields: itemFieldsOf(match[3], [match[1], match[2]].filter((name): name is string => !!name), match[6], match[8] !== undefined ? iterator.variables : []),
        //moving the element into its own template removes it from the parent content
        item: compileNodes([element]),
        key,
        keyIsItemKey: key !== undefined && key.original.trim() === match[1],
    };
    //the iterator's own locals (used in filter) are not store paths of the enclosing scope, so the repeat binding
    //subscribes through a copy whose variables leave them out
    const locals = new Set([match[1], match[2], match[3]].filter((name): name is string => !!name));
    const subscribed: CompiledExpression = {
        ...iterator,
        variables: iterator.variables.filter((variable) => !locals.has(variable.split(/[.[]/)[0])),
    };
    return { nodePath, kind: REPEAT_KIND, parts: [subscribed], ...data };
};
