'use strict';

const ENDPOINT = 'http://127.0.0.1:8790/api/v1/key-moments';

async function fetchKeyMoments(videoUrl, count, { signal, timeoutMs = 600000 } = {}) {
  const requestedCount = Number(count);
  if (!Number.isInteger(requestedCount) || requestedCount < 1 || requestedCount > 30) {
    throw new Error('Jumlah momen vid2context harus berupa bilangan bulat 1-30.');
  }

  const endpoint = new URL(ENDPOINT);
  endpoint.searchParams.set('url', String(videoUrl || ''));
  endpoint.searchParams.set('count', String(requestedCount));

  const controller = new AbortController();
  let timedOut = false;
  const abortRequest = () => controller.abort(signal && signal.reason);
  if (signal) {
    if (signal.aborted) abortRequest();
    else signal.addEventListener('abort', abortRequest, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetch(endpoint, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    const responseText = await response.text();
    let result;
    try {
      result = JSON.parse(responseText);
    } catch {
      throw new Error(`Respons vid2context bukan JSON (HTTP ${response.status}).`);
    }

    if (!response.ok) {
      const detail = String(result && (result.error || result.message) || '').trim();
      throw new Error(`vid2context HTTP ${response.status}${detail ? `: ${detail}` : ''}.`);
    }
    if (!result || !Array.isArray(result.moments)) {
      throw new Error('Respons vid2context tidak memiliki daftar moments yang valid.');
    }
    return result;
  } catch (err) {
    if (timedOut) {
      const timeoutError = new Error('Permintaan vid2context melewati batas waktu 10 menit.');
      timeoutError.code = 'VID2CONTEXT_TIMEOUT';
      throw timeoutError;
    }
    if (signal && signal.aborted) {
      const abortError = new Error('Permintaan vid2context dibatalkan.');
      abortError.code = 'ABORT_ERR';
      throw abortError;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', abortRequest);
  }
}

module.exports = { fetchKeyMoments };
