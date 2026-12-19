'use client';

import { useEffect } from 'react';

/**
 * Progressive scroll effects for the whole page, without a library:
 *
 * - a scroll-progress bar driven by one CSS variable (`--scroll`), and
 * - reveal-on-scroll for every `[data-reveal]` element: the observer only
 *   toggles `is-visible`; the CSS owns the motion (opacity and transform, so
 *   no layout thrash).
 *
 * With `prefers-reduced-motion` everything is revealed at once. Without
 * JavaScript the `@media (scripting: none)` rule in globals.css keeps the
 * content visible, so nothing here is load-bearing.
 */
export function ScrollEffects() {
  useEffect(() => {
    const root = document.documentElement;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const onScroll = () => {
      const max = root.scrollHeight - window.innerHeight;
      root.style.setProperty('--scroll', String(max > 0 ? window.scrollY / max : 0));
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });

    const targets = Array.from(document.querySelectorAll<HTMLElement>('[data-reveal]'));

    if (reduce || typeof IntersectionObserver === 'undefined') {
      for (const element of targets) {
        element.classList.add('is-visible');
      }
      return () => window.removeEventListener('scroll', onScroll);
    }

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            entry.target.classList.add('is-visible');
            observer.unobserve(entry.target);
          }
        }
      },
      { threshold: 0.12, rootMargin: '0px 0px -36px 0px' },
    );
    for (const element of targets) {
      observer.observe(element);
    }

    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', onScroll);
    };
  }, []);

  return <div className="scroll-progress" aria-hidden="true" />;
}
