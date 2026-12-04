import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import Modal from './Modal';

let container: HTMLDivElement;
let root: Root;

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const tab = async (shiftKey = false) => {
  await act(async () => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true }),
    );
  });
};

const byText = (text: string) =>
  Array.from(document.body.querySelectorAll('button')).find(
    candidate => candidate.textContent === text,
  )!;

describe('Modal focus trap', () => {
  test('controls inside a disabled fieldset are left out of the trap', async () => {
    // eslint-disable-next-line testing-library/no-unnecessary-act
    await act(async () => {
      root.render(
        <Modal title="Busy" onClose={() => undefined}>
          <button type="button">First</button>
          <fieldset disabled>
            <button type="button">Inside</button>
            <input aria-label="Inside input" />
          </fieldset>
        </Modal>,
      );
    });
    const close = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Close"]',
    )!;

    // The first focusable in the body is not inside the disabled fieldset.
    expect(document.activeElement).toBe(byText('First'));
    // Tab from the last enabled control wraps to the first.
    await tab();
    expect(document.activeElement).toBe(close);
    // Shift+Tab from the first wraps to the last enabled control.
    await tab(true);
    expect(document.activeElement).toBe(byText('First'));
  });

  test('Shift+Tab from the panel stays inside the dialog', async () => {
    // eslint-disable-next-line testing-library/no-unnecessary-act
    await act(async () => {
      root.render(
        <Modal
          title="Mark complete"
          onClose={() => undefined}
          footer={
            <>
              <button type="button">Cancel</button>
              <button type="button">Confirm</button>
            </>
          }
        >
          <p>Nothing focusable in the body.</p>
        </Modal>,
      );
    });
    const panel = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(document.activeElement).toBe(panel);

    const event = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      panel.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(byText('Confirm'));
  });
});
