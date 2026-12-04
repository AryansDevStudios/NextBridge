/**
 * Shared Cloudflare Edge Worker Cluster Pool (6 unified accounts: adsbackend01 - adsbackend06)
 * Distributes API, PDF, and video proxy traffic across all 6 workers so no single account
 * exhausts its daily request quota, with automatic failover across all 6.
 */

export const CLOUDFLARE_WORKERS = [
  'https://nextbridgeapi.adsbackend01.workers.dev',
  'https://nextbridgeapi.adsbackend02.workers.dev',
  'https://nextbridgeapi.adsbackend03.workers.dev',
  'https://nextbridgeapi.adsbackend04.workers.dev',
  'https://nextbridgeapi.adsbackend05.workers.dev',
  'https://nextbridgeapi.adsbackend06.workers.dev',
];

let roundRobinCursor = Math.floor(Math.random() * CLOUDFLARE_WORKERS.length);

/**
 * Returns the next worker URL in round-robin order across all 6 accounts.
 */
export function getNextWorkerBase() {
  const url = CLOUDFLARE_WORKERS[roundRobinCursor % CLOUDFLARE_WORKERS.length];
  roundRobinCursor = (roundRobinCursor + 1) % CLOUDFLARE_WORKERS.length;
  return url;
}

/**
 * Returns all 6 worker URLs rotated starting from the current round-robin cursor
 * so every request distributes load evenly and can fail over through all 6 accounts.
 */
export function getRotatedWorkers(extraFallbacks = []) {
  const start = roundRobinCursor;
  roundRobinCursor = (roundRobinCursor + 1) % CLOUDFLARE_WORKERS.length;
  const ordered = [];
  for (let i = 0; i < CLOUDFLARE_WORKERS.length; i++) {
    ordered.push(CLOUDFLARE_WORKERS[(start + i) % CLOUDFLARE_WORKERS.length]);
  }
  for (const fb of extraFallbacks) {
    if (fb && !ordered.includes(fb)) ordered.push(fb);
  }
  return ordered;
}
