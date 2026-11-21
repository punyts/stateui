import { addListener, clearListeners, setCategories } from '@punyts/core';
import { createStore } from '@punyts/state';
import { mount, unmount } from './component/context.js';
import { defineComponent } from './component/define.js';
import './node/SuiNode.js';

interface Received {
    category: string;
    message: string;
    details: Record<string, unknown>;
}

describe('stateui reports (happy-dom)', () => {
    let received: Received[];

    beforeEach(() => {
        received = [];
        setCategories(['stateui.*']);
        addListener((_timestamp, category, message, details) => {
            received.push({ category, message, details: details as Record<string, unknown> });
        }, ['stateui.*']);
    });

    afterEach(() => {
        document.body.replaceChildren();
        setCategories(['info', 'error', 'stack']);
        clearListeners();
    });

    it('should report renders, lifecycle, reconciles, bindings and templates with paths, counts and durations, and no value', () => {
        // Arrange
        defineComponent({
            tag: 'report-list',
            template: '<ul><li repeat="{{ $k,$i,$v in $.items }}" key="{{ $v.id }}">{{ $v.secret }}</li></ul>',
        });
        defineComponent({ tag: 'report-card', template: '<p title="{{ $.secret }}">{{ $.secret }}</p>' });
        const store = createStore<any>({
            list: { items: [{ id: 'a', secret: 'value-one' }, { id: 'b', secret: 'value-two' }] },
            node: { component: 'card', secret: 'value-three' },
        });
        const host = document.body.appendChild(document.createElement('div'));
        host.appendChild(document.createElement('report-list')).setAttribute('state', '$.list');
        host.appendChild(document.createElement('sui-node')).setAttribute('state', '$.node');

        // Act
        mount(host, store, '$', { resolver: (component) => (component === 'card' ? 'report-card' : undefined) });
        store.state.list.items.push({ id: 'c', secret: 'value-four' });
        host.querySelector('report-list')!.remove();
        unmount(host);

        // Assert
        const of = (category: string) => received.filter((entry) => entry.category === category);
        const listRender = of('stateui.render').find((entry) => entry.details.tag === 'report-list');
        expect(listRender?.details).toMatchObject({ path: '$.list', ms: expect.any(Number) });
        expect(listRender?.message).toContain('Rendered tag=report-list at path=$.list');
        const nodeRender = of('stateui.render').find((entry) => entry.details.tag === 'sui-node');
        expect(nodeRender?.details).toMatchObject({ component: 'card', child: 'report-card', path: '$.node', ms: expect.any(Number) });
        const events = of('stateui.component').map((entry) => `${entry.details.tag} ${entry.details.event}`);
        expect(events).toEqual(expect.arrayContaining(['report-list connected', 'report-list disposed', 'report-list disconnected', 'sui-node disposed']));
        const reconciles = of('stateui.repeat');
        expect(reconciles.map((entry) => entry.details)).toEqual([
            expect.objectContaining({ created: 2, reused: 0, moved: 0, removed: 0, keyed: true, path: '$.list', nodePath: [0, 0] }),
            expect.objectContaining({ created: 1, reused: 2, moved: 0, removed: 0, keyed: true }),
        ]);
        expect(of('stateui.bind').some((entry) => entry.details.event === 'created' && entry.details.kind === 'text')).toBe(true);
        expect(of('stateui.bind').some((entry) => entry.details.event === 'applied' && entry.details.kind === 'attribute')).toBe(true);
        expect(of('stateui.template').some((entry) => entry.details.event === 'instantiated' && typeof entry.details.ms === 'number')).toBe(true);
        expect(JSON.stringify(received)).not.toMatch(/value-(one|two|three|four)/);
    });

    it('should report a compiled template once and a cache hit for the same source', async () => {
        // Arrange
        const { compileTemplate } = await import('./template/compile.js');
        const source = '<b data-unique="report-cache">{{ $.x }}</b>';

        // Act
        compileTemplate(source);
        compileTemplate(source);

        // Assert
        expect(received.filter((entry) => entry.category === 'stateui.template').map((entry) => entry.details.event)).toEqual(['compiled', 'cached']);
    });
});
