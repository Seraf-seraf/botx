import type {Page} from '@playwright/test';

interface Slide {
  duration: number;
  frames: string[];
}

// Capture the real CSS animation at start. The next Playwright call can
// easily run after the browser has discarded a completed animation.
export async function slide(page: Page, selector: string, action: () => Promise<void>): Promise<Slide> {
  await page.locator(selector).evaluate(async (node: Element): Promise<void> => {
    await Promise.allSettled(node.getAnimations().map((animation: Animation): Promise<Animation> => animation.finished));
  });
  const observation = await page.evaluateHandle((target: string) => ({
    result: new Promise<Slide>((resolve, reject): void => {
      function start(event: AnimationEvent): void {
        if (!(event.target instanceof HTMLElement) || !event.target.matches(target)) return;
        const node = event.target;
        document.removeEventListener('animationstart', start, true);
        const effect = node.getAnimations().find((animation: Animation): boolean =>
          animation instanceof CSSAnimation && animation.animationName === event.animationName)?.effect;
        if (!(effect instanceof KeyframeEffect)) {
          reject(Error('Missing keyframes for ' + event.animationName));
          return;
        }
        const frames = effect.getKeyframes().map((frame: ComputedKeyframe): string => String(frame.transform));
        function finish(end: AnimationEvent): void {
          if (end.target !== node || end.animationName !== event.animationName) return;
          node.removeEventListener('animationend', finish);
          resolve({duration: end.elapsedTime, frames});
        }
        node.addEventListener('animationend', finish);
      }
      document.addEventListener('animationstart', start, true);
    }),
  }), selector);
  try {
    await action();
    return await observation.evaluate(({result}) => result);
  } finally {
    await observation.dispose();
  }
}
