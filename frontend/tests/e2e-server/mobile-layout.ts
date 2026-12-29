import {join} from 'node:path';
import {expect} from '@playwright/test';
import type {Locator, Page} from '@playwright/test';

const widthsPx = [320, 390];
const heightPx = 844;
const alignmentTolerancePx = 1;
type Capture = (page: Page, name: string, singleLine?: Locator) => Promise<void>;

async function expectSingleLine(labels: Locator, width: number): Promise<void> {
  await expect(labels.first()).toBeVisible();
  const wrapped = await labels.evaluateAll((elements: Element[]): string[] =>
    elements.filter((element: Element): boolean => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return range.getClientRects().length !== 1;
    }).map((element: Element): string => element.textContent ?? ''));
  expect.soft(wrapped, 'Разорванные подписи при ширине ' + width).toEqual([]);
}

export function mobileScreens(prefix = ''): Capture {
  return async (page: Page, name: string, singleLine?: Locator): Promise<void> => {
    const directory = process.env.BOTX_E2E_VISUAL_DIR;
    const main = page.locator('main');
    const original = page.viewportSize();
    await page.evaluate(async (): Promise<void> => {await document.fonts.ready;});
    for (const width of widthsPx) {
      await page.setViewportSize({width, height: heightPx});
      await main.evaluate((element: HTMLElement): void => element.scrollTo(0, 0));
      const inset = await main.evaluate((element: HTMLElement): number => {
        const style = getComputedStyle(element);
        return Math.min(parseFloat(style.paddingLeft), parseFloat(style.paddingRight));
      });
      expect(inset, name + ' · отступ содержимого от края').toBeGreaterThanOrEqual(15);
      expect(await main.evaluate((element: HTMLElement): number => element.scrollWidth - element.clientWidth), name).toBeLessThanOrEqual(0);
      expect(await page.evaluate((): number => document.documentElement.scrollWidth), name).toBeLessThanOrEqual(width);
      const misplaced = await page.locator('[data-icon="chevron-right"]:visible').evaluateAll((icons, tolerance) =>
        icons.flatMap((icon) => {
          const row = icon.closest('a, button');
          if (!row) return ['Стрелка вне ссылки или кнопки'];
          const style = getComputedStyle(row);
          const right = row.getBoundingClientRect().right - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth);
          const line = icon.parentElement!.getBoundingClientRect();
          const box = icon.getBoundingClientRect();
          const offset = (box.top + box.bottom - line.top - line.bottom) / 2;
          return Math.abs(right - box.right) > tolerance || Math.abs(offset) > tolerance ? [row.textContent] : [];
        }), alignmentTolerancePx);
      expect.soft(misplaced, name + ' · выравнивание стрелок при ширине ' + width).toEqual([]);
      if (singleLine) await expectSingleLine(singleLine, width);
      if (directory) await page.screenshot({path: join(directory, prefix + name + '-' + width + '.png'), animations: 'disabled'});
    }
    if (original) await page.setViewportSize(original);
  };
}
