import {fireEvent, render, screen} from '@testing-library/react';
import {afterAll, expect, it, vi} from 'vitest';
import {Sheet, SheetClose} from './Sheet';

// In jsdom React subscribes to the prefixed event until AnimationEvent is available.
function finish(element: Element): void {
  const name = 'AnimationEvent' in window ? 'animationend' : 'webkitAnimationEnd';
  fireEvent(element, new Event(name, {bubbles: true}));
}

afterAll((): void => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
});

it('closes on the panel’s exit, ignoring entry and nested content animations', (): void => {
  vi.stubGlobal('matchMedia', (query: string): {matches: boolean} => ({matches: query.includes('no-preference')}));
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {configurable: true, value(this: HTMLDialogElement): void {this.open = true;}},
    close: {configurable: true, value(this: HTMLDialogElement): void {this.open = false;}},
  });
  const close = vi.fn();
  render(<Sheet headingId="title" onClose={close}>
    <h1 id="title">Выбрать ботов</h1>
    <SheetClose>Закрыть</SheetClose>
  </Sheet>);
  const panel = screen.getByRole('dialog').querySelector('[data-sheet-panel]')!;
  finish(panel);
  fireEvent.click(screen.getByText('Закрыть'));
  expect(screen.getByRole('dialog')).toHaveAttribute('data-closing', 'true');
  finish(screen.getByText('Выбрать ботов'));
  expect(close).not.toHaveBeenCalled();
  finish(panel);
  expect(close).toHaveBeenCalledTimes(1);
});
