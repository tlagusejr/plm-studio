import { useLayoutEffect, useState, type FocusEvent, type KeyboardEvent } from 'react';
import { translate, useCurrentLocale } from '../../../i18n/I18nContext';

function move(el: HTMLElement, position: number) {
  el.scrollLeft = Math.max(0, Math.min(position, el.scrollWidth - el.clientWidth));
}

function reveal(strip: HTMLElement, tab: Element) {
  const left = strip.getBoundingClientRect().left + strip.clientLeft;
  const bounds = tab.getBoundingClientRect();
  const before = Math.floor(bounds.left - left);
  const after = Math.ceil(bounds.right - left - strip.clientWidth);
  if (before < 0 || after > 0) move(strip, strip.scrollLeft + (before < 0 ? before : after));
}

function direction(el: HTMLElement) {
  const max = el.scrollWidth - el.clientWidth;
  if (max <= 0 || !el.clientWidth) return null;
  if (el.scrollLeft < 0.5) return 'right';
  return el.scrollLeft >= max - 0.5 ? 'left' : 'both';
}

export function useHorizontalScroll(kind: 'tabs' | 'gantt', content: unknown) {
  const locale = useCurrentLocale();
  const [surface, ref] = useState<HTMLDivElement | null>(null);
  const [edge, setEdge] = useState<ReturnType<typeof direction>>(null);

  useLayoutEffect(() => {
    if (!surface) {
      setEdge(null);
      return;
    }
    const measure = () => {
      // Reveal focus on geometry changes, never in response to a swipe.
      const focused = document.activeElement;
      if (kind === 'tabs' && focused?.parentElement === surface) reveal(surface, focused);
      setEdge(direction(surface));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(surface);
    for (const child of surface.children) observer.observe(child);
    // Absolute month and progress labels may widen the scroll area without resizing the canvas.
    if (kind === 'gantt') {
      for (const label of surface.querySelectorAll('[data-gantt-label]')) observer.observe(label);
    }
    return () => observer.disconnect();
  }, [surface, kind, content, locale]);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    const el = event.currentTarget;
    const step = Math.max(1, Math.floor(el.clientWidth * 0.8));
    switch (event.key) {
      case 'ArrowLeft': move(el, el.scrollLeft - step); break;
      case 'ArrowRight': move(el, el.scrollLeft + step); break;
      case 'Home': move(el, 0); break;
      case 'End': move(el, el.scrollWidth); break;
      default: return;
    }
    event.preventDefault();
    setEdge(direction(el));
  }

  function onFocus(event: FocusEvent<HTMLDivElement>) {
    if (event.target === event.currentTarget) return;
    reveal(event.currentTarget, event.target);
    setEdge(direction(event.currentTarget));
  }

  return {
    ref, onFocus, onKeyDown,
    onScroll: () => surface && setEdge(direction(surface)),
    hint: edge && translate(locale, `projectScroll.${kind}.${edge}`),
  };
}
