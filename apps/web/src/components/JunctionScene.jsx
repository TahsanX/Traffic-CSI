'use client';

/**
 * React wrapper around the Three.js junction scene.
 *
 * Three concerns live here rather than in the scene module:
 *   - lifecycle: build once, apply state on change, dispose on unmount
 *   - cost: park the render loop while the canvas is not being rendered
 *   - accessibility: a canvas is opaque to assistive technology, so the same
 *     information is published as text beside it
 */

import { useEffect, useRef, useState } from 'react';
import { createJunctionScene } from '../lib/junctionSceneGraph';

const SIGNAL_LABEL = { GREEN: 'green', YELLOW: 'yellow', RED: 'red' };

/** The scene, in words — this is what a screen reader actually gets. */
function describe(state) {
  if (!state) return 'Junction state is loading.';

  const directions = state.config?.phases?.flatMap((p) => p.directions) ?? [];

  const lamps = directions
    .map((d) => {
      const actual = state.actualSignals?.[d];
      const desired = state.desiredSignals?.[d];
      const count = state.queues?.[d]?.count ?? 0;
      const queue = `${count} ${count === 1 ? 'vehicle' : 'vehicles'} waiting`;

      if (actual == null) return `${d}: signal state unknown, ${queue}`;
      if (desired !== actual) {
        return `${d}: showing ${SIGNAL_LABEL[actual] ?? actual}, commanded to ${SIGNAL_LABEL[desired] ?? desired}, ${queue}`;
      }
      return `${d}: ${SIGNAL_LABEL[actual] ?? actual}, ${queue}`;
    })
    .join('. ');

  const mode = `Mode ${state.mode}, clearance state ${state.phaseState}`;
  const warn = state.diverged
    ? ' Desired and actual signals disagree; a command is in flight or the controller has not confirmed.'
    : '';

  return `${mode}.${warn} ${lamps}.`;
}

export default function JunctionScene({ state, className }) {
  const mountRef = useRef(null);
  const sceneRef = useRef(null);
  const [failed, setFailed] = useState(null);

  // Build once. The scene reads directions from state on every apply, so a
  // junction switch is handled inside the scene rather than by remounting.
  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;

    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

    let scene;
    try {
      scene = createJunctionScene(mount, { reducedMotion });
    } catch (err) {
      // WebGL can be unavailable (blocklisted driver, headless, too many live
      // contexts). The dashboard must keep working without the 3D view.
      setFailed(err.message ?? 'WebGL is unavailable');
      return;
    }

    sceneRef.current = scene;
    scene.start();

    // Park the loop when the browser is not rendering this element. The event
    // is tied to the browser's own rendering lifecycle, so the scene is ready
    // slightly before it is actually visible rather than after.
    //
    // It does not bubble in every implementation, so the listener is attached
    // directly to the element carrying content-visibility: auto.
    const onVisibility = (e) => (e.skipped ? scene.stop() : scene.start());
    mount.addEventListener('contentvisibilityautostatechange', onVisibility);

    // Where content-visibility is unsupported the event never fires, so fall
    // back to a rough approximation.
    let observer = null;
    if (!('contentVisibility' in document.documentElement.style)) {
      observer = new IntersectionObserver(
        ([entry]) => (entry.isIntersecting ? scene.start() : scene.stop()),
        { rootMargin: '200px' },
      );
      observer.observe(mount);
    }

    return () => {
      mount.removeEventListener('contentvisibilityautostatechange', onVisibility);
      observer?.disconnect();
      scene.dispose();
      sceneRef.current = null;
    };
  }, []);

  useEffect(() => {
    sceneRef.current?.applyState(state);
  }, [state]);

  if (failed) {
    return (
      <div className={className} data-scene-fallback>
        <p className="scene-fallback__title">3D view unavailable</p>
        <p className="scene-fallback__body">{failed}</p>
        <p className="scene-fallback__body">
          Signal state is shown in the Live Signals table below; nothing else is affected.
        </p>
      </div>
    );
  }

  return (
    <div className={className}>
      {/* content-visibility lets the browser skip rendering work for this
          element when it is far off-screen; contain-intrinsic-size keeps the
          layout from collapsing when it does. */}
      <div ref={mountRef} className="scene__canvas" role="img" aria-label="Junction signal diagram" />

      {/* The canvas itself is aria-hidden. This region carries the same
          information as text and announces changes, so the view is usable
          without seeing it. */}
      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {describe(state)}
      </p>
    </div>
  );
}
