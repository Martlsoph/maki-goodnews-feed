import { createHash } from 'node:crypto';

const TRACKING = /^(utm_.*|fbclid|gclid|dclid|msclkid|yclid|igshid|mc_cid|mc_eid|_ga|wt_mc|wt_zmc)$/i;

// Adresse ohne Tracking-Parameter und Anker; null, wenn es keine Webadresse ist.
export function cleanUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  u.hash = '';
  u.username = '';
  u.password = '';
  for (const key of [...u.searchParams.keys()]) if (TRACKING.test(key)) u.searchParams.delete(key);
  u.searchParams.sort();
  return u.toString();
}

// id = SHA-256 der normalisierten Adresse (http/https und Schrägstrich am Ende zählen nicht).
export function urlId(raw) {
  const clean = cleanUrl(raw);
  if (!clean) return null;
  const u = new URL(clean);
  const path = u.pathname.replace(/\/+$/, '');
  const key = `https://${u.host}${path}${u.search}`;
  return createHash('sha256').update(key).digest('hex');
}
