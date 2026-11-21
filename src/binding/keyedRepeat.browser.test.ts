import { createStore } from '@punyts/state';
import { Scope } from '../scope/Scope.js';
import { compileTemplate } from '../template/compile.js';
import { instantiate } from '../template/instantiate.js';

const BUTTONS = '<div><button repeat="{{ $k,$i,$v in $.items }}" key="{{ $v.id }}">{{ $v.id }}</button></div>';

describe('keyed repeat in Chromium', () => {
    afterEach(() => document.body.replaceChildren());

    it('should keep the focus in an item it moves', () => {
        // Arrange: a reversal leaves one item in place, so every other one moves
        const store = createStore<any>({ items: ['a', 'b', 'c', 'd'].map((id) => ({ id })) });
        const instance = instantiate(compileTemplate(BUTTONS), new Scope(store, '$'));
        const root = document.body.appendChild(instance.fragment.firstChild as Element);
        const buttons = Array.from(root.children) as HTMLButtonElement[];
        buttons[3]!.focus();
        let blurred = 0;
        buttons.forEach((button) => button.addEventListener('blur', () => blurred++));

        // Act
        store.set('$.items', ['d', 'c', 'b', 'a'].map((id) => ({ id })));

        // Assert
        expect(Array.from(root.children).map((child) => child.textContent)).toEqual(['d', 'c', 'b', 'a']);
        expect(root.firstElementChild).toBe(buttons[3]);
        expect(document.activeElement).toBe(buttons[3]);
        expect(blurred).toBe(0);
    });
});
