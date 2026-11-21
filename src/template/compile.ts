import { isReported, report } from '@punyts/core';
import type { CompiledExpression } from '@punyts/expression';
import { ATTRIBUTE_KIND, EVENT_KIND, TEXT_KIND, isEventAttribute } from '../binding/builtins.js';
import { getBindingKind, getBindingKinds } from '../binding/registry.js';
import type { BindingKind, PlanEntry } from '../binding/types.js';
import { TemplateCompileError } from '../errors.js';
import { compileRepeat } from '../binding/iterator.js';
import { STATE_ATTRIBUTE, isLocalExpression } from '../binding/state.js';
import { elapsed, TEMPLATE } from '../reporting.js';
import { compileChain } from './chain.js';
import { parseTemplate } from './parse.js';
import { tokenize } from './tokenize.js';

export interface CompiledTemplate {
    //content holds the static DOM; every {{ }} and on* attribute has been removed and every text expression has its
    //own empty text node
    template: HTMLTemplateElement;
    //bindings in document order
    plan: PlanEntry[];
}

//one compile per template string (per component class), never per instance
const compiledTemplates: Map<string, CompiledTemplate> = new Map();

//a start or end tag, with quoted attribute values kept whole so a ">" inside a value doesn't end the tag
const PATT_TAG = /<(?:"[^"]*"|'[^']*'|[^'">])*>/g;
const PATT_QUOTED = /"[^"]*"|'[^']*'/g;

/**
 * Throws a TemplateCompileError when {{ }} appears in an element or attribute name. The XML parser would reject the
 * "{" first with a less helpful message, so tags are checked on the source: any {{ left in a tag once its quoted
 * attribute values are removed sits in a name. Comments and declarations (<!...>) are skipped
 * @param source
 */
const assertNoExpressionInNames = (source: string) => {
    PATT_TAG.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = PATT_TAG.exec(source)) !== null) {
        const tag = match[0];
        if (tag.startsWith('<!') || !tag.replace(PATT_QUOTED, '').includes('{{')) {
            continue;
        }
        const line = source.slice(0, match.index).split(/\r\n|\r|\n/).length;
        throw new TemplateCompileError(
            `{{ }} is not allowed in an element or attribute name (line ${line}): ${tag}`,
            { line }
        );
    }
};

/**
 * Finds a specific kind for an attribute: registered kinds in registration order (event first among the built-ins),
 * excluding text and the generic attribute fallback, so kinds registered later (bind, if, repeat, mixin) are asked
 * before the fallback ever is
 * @param attr
 * @param element
 */
const findSpecificKind = (attr: Attr, element: Element): BindingKind | undefined => {
    for (const [name, kind] of getBindingKinds()) {
        if (name !== TEXT_KIND && name !== ATTRIBUTE_KIND && kind.match(attr, element)) {
            return kind;
        }
    }
    return undefined;
};

/**
 * True when a state attribute value is exactly one {{ }} holding one local variable name
 * @param value
 */
const isStateLocal = (value: string) => {
    const { parts, isSingleExpression } = tokenize(value);
    return isSingleExpression && isLocalExpression(parts[0] as CompiledExpression);
};

/**
 * Checks the attribute rules that hold whatever kind handles it
 * @param attr
 * @param nodePath
 */
const validateAttribute = (attr: Attr, nodePath: number[]) => {
    const hasExpression = attr.value.includes('{{');
    if (attr.name === STATE_ATTRIBUTE && hasExpression && !isStateLocal(attr.value)) {
        throw new TemplateCompileError(
            `{{ }} is not allowed in the state attribute except one iterator local such as {{ $v }}: it takes a literal path (${attr.value})`,
            { nodePath }
        );
    }
    if (isEventAttribute(attr.name) && !(hasExpression && tokenize(attr.value).isSingleExpression)) {
        throw new TemplateCompileError(
            `${attr.name}="${attr.value}" must be exactly one {{ }} expression; inline handler text is not allowed`,
            { nodePath }
        );
    }
};

/**
 * Records plan entries for an element's attributes and removes every {{ }} and on* attribute from the content.
 * Two passes: specific kinds first (event, bind, later if/repeat/mixin), which may claim sibling attributes, then the
 * generic attribute kind for whatever {{ }} attributes are left and unclaimed
 * @param element
 * @param nodePath
 * @param template
 * @param plan
 */
const compileAttributes = (element: Element, nodePath: number[], template: HTMLTemplateElement, plan: PlanEntry[]) => {
    //snapshots: attributes are removed while iterating, and kinds may need a sibling's original value
    const held = heldBack.get(element) ?? [];
    const attrs = [...Array.from(element.attributes), ...held];
    const attributes = attrs.map(({ name, value }) => ({ name, value }));
    const handled: Set<Attr> = new Set();
    const claimed: Set<string> = new Set();

    const compileWith = (kind: BindingKind, attr: Attr) => {
        const hasExpression = attr.value.includes('{{');
        const parts = hasExpression ? tokenize(attr.value).parts : [attr.value];
        const entry = kind.compile({ node: element, element, attr, nodePath, parts, template, attributes });
        plan.push(entry);
        for (const name of entry.claims ?? []) {
            claimed.add(name);
        }
        if (kind.removeAttribute) {
            element.removeAttribute(attr.name);
        }
    };

    for (const attr of attrs) {
        validateAttribute(attr, nodePath);
        const kind = findSpecificKind(attr, element);
        if (kind) {
            compileWith(kind, attr);
            handled.add(attr);
        }
    }

    const fallback = getBindingKind(ATTRIBUTE_KIND)!;
    for (const attr of attrs) {
        //a held-back static style still has to reach the element, so it binds as a literal through the CSSOM
        if (!handled.has(attr) && !claimed.has(attr.name) && (fallback.match(attr, element) || held.includes(attr))) {
            compileWith(fallback, attr);
        }
        //never leave placeholder text or handler source in the content: a clone entering a live document must not
        //fetch src="{{ ... }}" or build an inline handler from it
        if (attr.value.includes('{{') || isEventAttribute(attr.name)) {
            element.removeAttribute(attr.name);
        }
    }
};

/**
 * Replaces a text node holding {{ }} with one text node per part (literals keep their text, each expression gets an
 * empty node), records a text entry per expression and returns how many nodes now stand in its place
 * @param text
 * @param parentPath
 * @param index
 * @param template
 * @param plan
 */
const compileText = (text: Text, parentPath: number[], index: number, template: HTMLTemplateElement, plan: PlanEntry[]) => {
    const { parts } = tokenize(text.data);
    const parent = text.parentNode!;
    const textKind = getBindingKind(TEXT_KIND)!;

    parts.forEach((part, offset) => {
        const node = text.ownerDocument.createTextNode(typeof part === 'string' ? part : '');
        parent.insertBefore(node, text);
        if (typeof part !== 'string') {
            plan.push(textKind.compile({ node, nodePath: [...parentPath, index + offset], parts: [part], template, attributes: [] }));
        }
    });
    parent.removeChild(text);
    return parts.length;
};

/**
 * Walks the children of parent in document order, recording plan entries; element entries come before their
 * children's, so parents attach first
 * @param parent
 * @param parentPath
 * @param template
 * @param plan
 */
const compileChildren = (parent: Node, parentPath: number[], template: HTMLTemplateElement, plan: PlanEntry[]) => {
    let index = 0;
    while (index < parent.childNodes.length) {
        const node = parent.childNodes[index];
        const nodePath = [...parentPath, index];

        if (node.nodeType === Node.TEXT_NODE && (node as Text).data.includes('{{')) {
            index += compileText(node as Text, parentPath, index, template, plan);
            continue;
        }
        if (node.nodeType === Node.ELEMENT_NODE) {
            //an if/ifelse/else chain becomes one anchor comment (still at this index) plus nested branch templates
            //a repeat element becomes one anchor comment plus a nested item template (a chain member's repeat is
            //compiled inside its branch template, so if is evaluated first)
            const structuralEntry = compileChain(node as Element, nodePath, compileNodes)
                ?? compileRepeat(node as Element, nodePath, compileNodes);
            if (structuralEntry) {
                plan.push(structuralEntry);
                index++;
                continue;
            }
            compileAttributes(node as Element, nodePath, template, plan);
            compileChildren(node, nodePath, template, plan);
        }
        index++;
    }
};

const XHTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
const XMLNS_NAMESPACE = 'http://www.w3.org/2000/xmlns/';

//the document compiled templates are built in, never the live one
let inertDocument: Document | undefined;
//per built element: its on* and style attributes, held back as detached Attr nodes for compileAttributes. A browser
//checks either against the Content-Security-Policy as soon as an HTML or SVG element carries it, in any document
const heldBack: WeakMap<Element, Attr[]> = new WeakMap();

const isGuardedAttribute = (attr: Attr) => attr.namespaceURI === null && (isEventAttribute(attr.name) || attr.name.toLowerCase() === 'style');

/**
 * Builds the HTML (or, with an explicit xmlns, SVG or MathML) node for a parsed XML node in the given document,
 * holding back the guarded attributes; CDATA becomes text, since an HTML document has no CDATA sections
 * @param node
 * @param document
 */
const buildNode = (node: Node, document: Document): Node => {
    if (node.nodeType === Node.CDATA_SECTION_NODE) {
        return document.createTextNode((node as CDATASection).data);
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
        return document.importNode(node, false);
    }
    const source = node as Element;
    const element = document.createElementNS(source.namespaceURI ?? XHTML_NAMESPACE, source.prefix ? `${source.prefix}:${source.localName}` : source.localName);
    const held: Attr[] = [];
    for (const attr of Array.from(source.attributes)) {
        if (attr.namespaceURI === XMLNS_NAMESPACE) {
            continue;
        }
        if (isGuardedAttribute(attr)) {
            const copy = document.createAttribute(attr.name);
            copy.value = attr.value;
            held.push(copy);
            continue;
        }
        element.setAttributeNS(attr.namespaceURI, attr.name, attr.value);
    }
    if (held.length) {
        heldBack.set(element, held);
    }
    for (const child of Array.from(source.childNodes)) {
        element.appendChild(buildNode(child, document));
    }
    return element;
};

/**
 * Compiles nodes that already belong to the HTML document (moved into a new template) into a CompiledTemplate.
 * Used for whole templates and for the nested branch templates of structural bindings; not cached
 * @param nodes
 */
export const compileNodes = (nodes: readonly Node[]): CompiledTemplate => {
    const template = document.createElement('template');
    for (const node of nodes) {
        template.content.appendChild(node);
    }
    const plan: PlanEntry[] = [];
    compileChildren(template.content, [], template, plan);
    return { template, plan };
};

/**
 * Compiles a template string once into a <template> whose content is the static DOM and a binding plan of
 * node paths; later calls with the same string return the identical cached object
 * @param source
 * @throws TemplateParseError for malformed XHTML
 * @throws TemplateCompileError for script/style, {{ }} in names or in state, or a malformed on* attribute or chain
 */
export const compileTemplate = (source: string): CompiledTemplate => {
    const cached = compiledTemplates.get(source);
    if (cached) {
        if (isReported(TEMPLATE)) {
            report(TEMPLATE, 'Served a compiled template from the cache', { bindings: cached.plan.length, length: source.length, event: 'cached' });
        }
        return cached;
    }

    const start = isReported(TEMPLATE) ? performance.now() : undefined;
    assertNoExpressionInNames(source);
    //the parsed nodes live in an XML document; build their HTML counterparts in an inert document, never the live one
    inertDocument ??= document.implementation.createHTMLDocument('');
    const inert = inertDocument;
    const compiled = compileNodes(parseTemplate(source).map((element) => buildNode(element, inert)));
    compiledTemplates.set(source, compiled);
    if (start !== undefined) {
        report(TEMPLATE, 'Compiled a template with %s bindings in %s', { bindings: compiled.plan.length, ms: elapsed(start), length: source.length, event: 'compiled' });
    }
    return compiled;
};

export { ATTRIBUTE_KIND, EVENT_KIND, TEXT_KIND };
