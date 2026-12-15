'use client';

import { ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';

// room kept between a bubble and the side of the screen
const SCREEN_MARGIN_PX = 8;

// Hover on a mouse, tap on a touch screen: the trigger toggles it and anything else closes it
export function Tooltip({ content, children, className = '' }: { content: ReactNode; children: ReactNode; className?: string }) {
  const [isOpen, setIsOpen] = useState(false);
  // how far the bubble moves off the trigger's center to stay on screen, its arrow still pointing at the trigger
  const [shiftPx, setShiftPx] = useState(0);
  const triggerRef = useRef<HTMLSpanElement>(null);
  const bubbleRef = useRef<HTMLSpanElement>(null);
  // what pressed the trigger last: a mouse opens the bubble on hover, a finger or a pen taps it open and shut
  const pointerTypeRef = useRef('mouse');

  // measured before the bubble is painted, so it never shows cut off
  useLayoutEffect(() => {
    if (!isOpen || !bubbleRef.current) {
      setShiftPx(0);
      return;
    }
    const { left, right } = bubbleRef.current.getBoundingClientRect();
    const maxRight = document.documentElement.clientWidth - SCREEN_MARGIN_PX;
    setShiftPx(left < SCREEN_MARGIN_PX ? SCREEN_MARGIN_PX - left : right > maxRight ? maxRight - right : 0);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const close = (event: Event) => {
      if (event.type === 'keydown' && (event as KeyboardEvent).key !== 'Escape') return;
      if (event.type === 'pointerdown' && triggerRef.current?.contains(event.target as Node)) return;
      setIsOpen(false);
    };
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', close);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [isOpen]);

  return (
    <span
      ref={triggerRef}
      className={`relative inline-flex ${className}`}
      // a tap also fires mouse events before its click, which would open the bubble only for the click to shut it
      onPointerEnter={event => {
        if (event.pointerType === 'mouse') setIsOpen(true);
      }}
      onPointerLeave={event => {
        if (event.pointerType === 'mouse') setIsOpen(false);
      }}
      onPointerDown={event => {
        pointerTypeRef.current = event.pointerType;
      }}
      onClick={event => {
        event.stopPropagation();
        if (pointerTypeRef.current !== 'mouse') setIsOpen(open => !open);
      }}
    >
      {children}
      {isOpen && (
        <span
          ref={bubbleRef}
          role="tooltip"
          style={shiftPx ? { marginLeft: shiftPx } : undefined}
          className="absolute bottom-full left-1/2 z-50 mb-1.5 w-max max-w-[220px] -translate-x-1/2 rounded-lg border border-border bg-container px-2.5 py-1.5 text-center text-xs font-normal leading-snug text-foreground normal-case shadow-xl whitespace-normal"
        >
          {content}
          <span
            style={shiftPx ? { left: `calc(50% - ${shiftPx}px)` } : undefined}
            className="absolute left-1/2 top-full h-2 w-2 -translate-x-1/2 -translate-y-1 rotate-45 border-b border-r border-border bg-container"
          />
        </span>
      )}
    </span>
  );
}
