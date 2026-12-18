// Scripts every page of the headless browser gets before its own, ported from
// teapilot's web/page/webrtc.ts and pointer.ts. They report through the
// `__tcNotice` binding (headless.ts turns notices into log lines).

/**
 * WebRTC sends UDP straight from the browser, so the page's peer connections are
 * kept off private and loopback addresses: remote candidates and ICE servers
 * there are dropped, and each one dropped is reported. A peer on the same
 * network can still connect from its side; only what this page is told to reach
 * is filtered.
 */
export const WEBRTC_GUARD_JS = String.raw`(() => {
  const Native = globalThis.RTCPeerConnection;
  if (!Native || Native.__tc) return;
  const notice = (kind, detail) => { try { globalThis.__tcNotice(JSON.stringify({ kind, detail })); } catch {} };
  const isPrivate = value => {
    const host = String(value).replace(/^\[|\]$/g, '').toLowerCase();
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.localhost')) return true;
    if (host.startsWith('::ffff:') && host.includes('.')) return isPrivate(host.slice(7));
    const v4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
    if (v4) { const a = +v4[1], b = +v4[2]; return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127); }
    return host.includes(':') && (host === '::' || host === '::1' || /^f[cd]/.test(host) || /^fe[89ab]/.test(host));
  };
  const candidateHost = line => String(line).replace(/^a=/, '').trim().split(/\s+/)[4];
  const dropped = host => { notice('candidate', host); return false; };
  const keepLine = line => { if (!/^a=candidate:/.test(line)) return true; const host = candidateHost(line); return !host || !isPrivate(host) || dropped(host); };
  const servers = config => {
    if (!config || !Array.isArray(config.iceServers)) return config;
    const iceServers = config.iceServers.map(server => ({ ...server, urls: [].concat(server.urls ?? server.url ?? []).filter(url => {
      const host = /^(?:stuns?|turns?):\[?([^\]?:/]+)/i.exec(String(url))?.[1];
      if (host && isPrivate(host)) { notice('server', host); return false; }
      return true;
    }) })).filter(server => server.urls.length);
    return { ...config, iceServers };
  };
  class Replacement extends Native {
    constructor(config, ...rest) { super(servers(config), ...rest); }
    setConfiguration(config) { return super.setConfiguration(servers(config)); }
    setRemoteDescription(description, ...rest) {
      if (description && typeof description.sdp === 'string') description = { type: description.type, sdp: description.sdp.split(/\r?\n/).filter(keepLine).join('\r\n') };
      return super.setRemoteDescription(description, ...rest);
    }
    addIceCandidate(candidate, ...rest) {
      const line = typeof candidate === 'string' ? candidate : candidate && candidate.candidate;
      const host = line && candidateHost(line);
      if (host && isPrivate(host)) { notice('candidate', host); return Promise.resolve(); }
      return super.addIceCandidate(candidate, ...rest);
    }
  }
  Object.defineProperty(Replacement, '__tc', { value: true });
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) if (globalThis[name]) Object.defineProperty(globalThis, name, { value: Replacement, writable: true, configurable: true });
})();`;

/**
 * A real pointer lock confines the operating system's cursor to the browser
 * window: on Windows that is the cursor of whoever sits at the computer, even
 * with the browser headless. Pages get an emulated lock instead: the element is
 * reported locked, pointerlockchange fires as it would, and Escape releases it.
 */
export const POINTER_LOCK_SHIM_JS = `(() => {
  const request = Element.prototype.requestPointerLock;
  if (!request || request.__tc) return;
  let locked = null;
  const current = () => locked && locked.isConnected ? locked : null;
  const changed = () => queueMicrotask(() => document.dispatchEvent(new Event('pointerlockchange', { bubbles: true })));
  const lock = function () { if (locked !== this) { locked = this; changed(); } return Promise.resolve(); };
  Object.defineProperty(lock, '__tc', { value: true });
  Element.prototype.requestPointerLock = lock;
  Document.prototype.exitPointerLock = function () { if (locked) { locked = null; changed(); } };
  Object.defineProperty(Document.prototype, 'pointerLockElement', { configurable: true, get: current });
  if (globalThis.ShadowRoot) Object.defineProperty(ShadowRoot.prototype, 'pointerLockElement', { configurable: true, get() { const element = current(); return element && element.getRootNode() === this ? element : null; } });
  addEventListener('keydown', event => { if (event.key === 'Escape' && locked) document.exitPointerLock(); }, true);
})();`;

/** A WebRTC notice as a log line, worded as teapilot reports a refused connection. */
export function noticeText(payload: string): string | null {
  let kind: unknown;
  let detail: unknown;
  try {
    ({ kind, detail } = JSON.parse(payload) as { kind?: unknown; detail?: unknown });
  } catch {
    return null;
  }
  const where = String(detail ?? "").slice(0, 100);
  if (kind === "candidate") return `webrtc ${where} refused: private and local addresses are never reached; a peer there can still connect from its side`;
  if (kind === "server") return `webrtc server ${where} refused: private and local addresses are never reached`;
  return null;
}
