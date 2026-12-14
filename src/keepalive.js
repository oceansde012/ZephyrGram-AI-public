/** Self-ping so Render's free tier does not spin the service down after ~15 min idle. */
export function keepaliveTarget(config) {
  if (config.keepaliveDisabled || !config.keepaliveUrl) return null;
  let u;
  try { u = new URL(config.keepaliveUrl); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  // Must be the public URL: pinging localhost would not count as inbound traffic.
  if (['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(u.hostname) || u.hostname.endsWith('.localhost')) return null;
  return `${u.origin}/healthz`;
}

export function startKeepalive(config, log, fetchImpl = globalThis.fetch) {
  const target = keepaliveTarget(config);
  if (!target) return null;
  const tick = async () => {
    try {
      const res = await fetchImpl(target, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) log.warn({ status: res.status }, 'keepalive ping not ok');
    } catch (err) {
      log.warn({ err: err.message }, 'keepalive ping failed');
    }
  };
  const timer = setInterval(tick, config.keepaliveIntervalMs);
  timer.unref();
  log.info({ target, everyMs: config.keepaliveIntervalMs }, 'keepalive enabled');
  return { timer, tick, target, stop: () => clearInterval(timer) };
}
