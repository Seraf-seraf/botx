import type {Page} from '@playwright/test';

export async function pressTelegramBack(page: Page): Promise<void> {
  await page.evaluate((): void => {
    if (!('backClick' in window) || typeof window.backClick !== 'function') {
      throw Error('Telegram BackButton was not installed');
    }
    window.backClick();
  });
}
