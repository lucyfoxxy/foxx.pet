import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import initBlogChapters from '../initBlogChapters.js';

const chapters = [
  { id: 'one', title: 'Chapter One' },
  { id: 'two', title: 'Chapter Two' },
];

const setupDom = () => {
  document.body.innerHTML = `
    <div id="blog-chapters-data" hidden></div>
    <div id="blog-chapter-target">
      <section id="one">First</section>
      <section id="two">Second</section>
    </div>
    <h2 data-chapter-title></h2>
    <button data-chapter-prev></button>
    <button data-chapter-next></button>
    <nav>
      <a data-chapter="one">One</a>
      <a data-chapter="two">Two</a>
    </nav>
  `;
  document.getElementById('blog-chapters-data')!.dataset.chapters = JSON.stringify(chapters);
};

beforeAll(() => {
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => cb(0));
  Object.defineProperty(document, 'readyState', { value: 'complete', configurable: true });
  // @ts-expect-error - jsdom lacks scrollTo
  Element.prototype.scrollTo = vi.fn();
});

beforeEach(() => {
  setupDom();
});

describe('initBlogChapters lifecycle', () => {
  it('reinitializes after navigation without accumulating listeners', () => {
    const replaceStateSpy = vi.spyOn(window.history, 'replaceState');
    initBlogChapters();
    expect(document.getElementById('one')!.hidden).toBe(false);
    expect(document.getElementById('two')!.hidden).toBe(true);

    setupDom();
    document.dispatchEvent(new Event('astro:page-load'));
    document.dispatchEvent(new Event('astro:page-load'));
    replaceStateSpy.mockClear();

    document.querySelector('[data-chapter="two"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(replaceStateSpy).toHaveBeenCalledTimes(1);
    expect(document.getElementById('one')!.hidden).toBe(true);
    expect(document.getElementById('two')!.hidden).toBe(false);
    replaceStateSpy.mockRestore();
  });
});
