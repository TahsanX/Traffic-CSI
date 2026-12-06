'use client';

/**
 * Live junction state over Server-Sent Events.
 *
 * EventSource gives us reconnection for free, which matters here because the
 * most interesting thing a reviewer can do is kill the API mid-transition and
 * watch it come back.  The hook exposes `connected` so the UI can show an
 * honest "backend offline" banner rather than silently freezing on stale data.
 */

import { useEffect, useRef, useState, useCallback } from 'react';
import { API_URL, getJunction } from '../lib/api';

const MAX_FEED = 60;

export function useJunctionStream(junctionId) {
  const [state, setState] = useState(null);
  const [feed, setFeed] = useState([]);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState(null);
  const sourceRef = useRef(null);

  // One-shot refresh, used after an action and as a fallback if SSE is blocked.
  const refresh = useCallback(async () => {
    if (!junctionId) return;
    try {
      setState(await getJunction(junctionId));
      setError(null);
    } catch (err) {
      setError(err);
    }
  }, [junctionId]);

  useEffect(() => {
    if (!junctionId) {
      setState(null);
      setFeed([]);
      return;
    }

    setState(null);
    setFeed([]);
    setError(null);

    const es = new EventSource(`${API_URL}/api/junctions/${junctionId}/stream`);
    sourceRef.current = es;

    es.addEventListener('open', () => {
      setConnected(true);
      setError(null);
    });

    // The server sends the current state immediately on connect, so a fresh
    // tab is never blank while it waits for something to happen.
    es.addEventListener('snapshot', (e) => {
      setState(JSON.parse(e.data));
      setConnected(true);
    });

    es.addEventListener('state', (e) => {
      setState(JSON.parse(e.data));
      setConnected(true);
    });

    es.addEventListener('audit', (e) => {
      const row = JSON.parse(e.data);
      setFeed((prev) => [{ ...row, key: `${row.at}-${row.eventType}-${prev.length}` }, ...prev].slice(0, MAX_FEED));
    });

    es.addEventListener('error', () => {
      // EventSource retries on its own; reflect the gap rather than tearing down.
      setConnected(false);
    });

    return () => {
      es.close();
      sourceRef.current = null;
      setConnected(false);
    };
  }, [junctionId]);

  return { state, feed, connected, error, refresh };
}
