/* eslint-disable */
import { serviceWorkerFetchListener } from 'sync-message';
import { clientsClaim, skipWaiting } from 'workbox-core';
import { ExpirationPlugin } from 'workbox-expiration';
import { precacheAndRoute, cleanupOutdatedCaches } from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';
import { CacheableResponsePlugin } from 'workbox-cacheable-response';
import { StaleWhileRevalidate, NetworkFirst, NetworkOnly } from 'workbox-strategies';

const uiQueues = new Map();

function getUiQueue(runId) {
  let q = uiQueues.get(runId);
  if (!q) {
    q = { events: [], waitResolve: null, timer: null };
    uiQueues.set(runId, q);
  }
  return q;
}

function handleUiBridgeFetch(event) {
  const url = new URL(event.request.url);
  if (!url.pathname.startsWith('/__pytogether_ui__/')) return false;

  event.respondWith((async () => {
    try {
      const body = await event.request.json();
      const runId = body?.runId;
      if (!runId) {
        return new Response(JSON.stringify({ events: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.pathname.endsWith('/clear')) {
        const old = uiQueues.get(runId);
        if (old?.timer) clearTimeout(old.timer);
        if (old?.waitResolve) old.waitResolve([]);
        uiQueues.delete(runId);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.pathname.endsWith('/push')) {
        const incoming = Array.isArray(body.events) ? body.events : [];
        const q = getUiQueue(runId);
        if (q.waitResolve && incoming.length > 0) {
          const resolve = q.waitResolve;
          q.waitResolve = null;
          if (q.timer) {
            clearTimeout(q.timer);
            q.timer = null;
          }
          resolve(incoming);
        } else if (incoming.length > 0) {
          q.events.push(...incoming);
          if (q.events.length > 500) {
            q.events.splice(0, q.events.length - 500);
          }
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.pathname.endsWith('/poll')) {
        const waitMs = Math.max(0, Number(body?.waitMs) || 0);
        const q = getUiQueue(runId);
        if (q.events.length > 0 || waitMs <= 0) {
          const events = q.events.splice(0, q.events.length);
          return new Response(JSON.stringify({ events }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const events = await new Promise((resolve) => {
          if (q.waitResolve) {
            q.waitResolve([]);
            if (q.timer) clearTimeout(q.timer);
          }
          q.waitResolve = resolve;
          q.timer = setTimeout(() => {
            q.waitResolve = null;
            q.timer = null;
            resolve([]);
          }, waitMs);
        });
        return new Response(JSON.stringify({ events }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    } catch {
      // fall through
    }
    return new Response(JSON.stringify({ events: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  })());
  return true;
}

const handleSyncMessageFetch = serviceWorkerFetchListener();

addEventListener('fetch', (event) => {
  if (handleUiBridgeFetch(event)) return;
  if (handleSyncMessageFetch(event)) return;
});

clientsClaim();
skipWaiting();

precacheAndRoute(self.__WB_MANIFEST);
cleanupOutdatedCaches();

registerRoute(
  ({ url }) => 
    url.pathname.includes('/auth/') ||
    url.pathname.startsWith('/socket.io/') ||
    url.pathname.startsWith('/ws/'),
  new NetworkOnly()
);

registerRoute(
  ({ url }) => url.pathname.startsWith('/groups/') || url.pathname.startsWith('/api/'),
  new NetworkFirst({
    cacheName: 'live-api-data',
    networkTimeoutSeconds: 5,
    plugins: [
      new ExpirationPlugin({ maxEntries: 50, maxAgeSeconds: 300 }),
      new CacheableResponsePlugin({ statuses: [0, 200] }),
    ],
  })
);

registerRoute(
  ({url}) => {
    const urlString = url.toString();
    return (
      urlString.startsWith('https://cdn.jsdelivr.net/') ||
      url.pathname.startsWith('/ide/') ||
      url.pathname.startsWith('/playground/') ||
      url.pathname.startsWith('/snippet/') ||
      (url.hostname.includes('pytogether.org') && !url.pathname.startsWith('/api/')) || 
      url.hostname.includes('localhost') ||
      url.hostname.includes('127.0.0.1') ||
      url.hostname.includes(import.meta.env.VITE_DOMAIN)
    );
  },
  new StaleWhileRevalidate({
    cacheName: 'static-assets',
    plugins: [
      new ExpirationPlugin({maxEntries: 50}),
      new CacheableResponsePlugin({statuses: [0, 200]}),
    ],
  }),
);