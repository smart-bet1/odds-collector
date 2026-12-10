import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';

export const priceSchema = z
  .string()
  .regex(/^\d{1,5}(?:\.\d{1,4})?$/)
  .refine((value) => Number(value) >= 1.01);

const entities = new Map([
  ['&amp;', '&'],
  ['&nbsp;', ' '],
  ['&apos;', "'"],
  ['&quot;', '"'],
  ['&minus;', '−'],
]);

export const cellText = (html) =>
  html
    .replace(/<[^>]*>/g, '')
    .replace(/&(?:[a-z]+|#\d+);/gi, (entity) => {
      if (!entity.startsWith('&#')) return entities.get(entity) ?? entity;
      const value = Number(entity.slice(2, -1));
      return value <= 0x10ffff ? String.fromCodePoint(value) : entity;
    })
    .trim();

export const closingQuote = (raw) => {
  const value = cellText(raw);
  if (!value || /^[-–—]$/.test(value)) return;
  return priceSchema.parse(value);
};

export function createHtmlReader(source, fetchPage) {
  let nextRequestAt = 0;
  return async (url, signal, { allowNotFound = false } = {}) => {
    signal.throwIfAborted();
    while (nextRequestAt > Date.now()) {
      await delay(Math.min(60_000, nextRequestAt - Date.now()), undefined, {
        signal,
      });
    }
    nextRequestAt = Date.now() + 1_000;
    const response = await fetchPage(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      redirect: 'error',
    });
    if (response.status === 429 || response.status === 503) {
      const header = response.headers.get('retry-after') ?? '';
      const retryAt = /^\d+$/.test(header)
        ? Date.now() + Number(header) * 1_000
        : Date.parse(header);
      nextRequestAt = Math.max(Date.now() + 60_000, Number.isFinite(retryAt) ? retryAt : 0);
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (allowNotFound && response.status === 404) return;
      throw new Error(`${source} HTTP ${response.status} for ${url}`);
    }
    return response.text();
  };
}
