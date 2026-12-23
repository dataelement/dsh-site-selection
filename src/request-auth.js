// DSH Desktop 0.15+ passes the authenticated peer to the HTTP handler.
// A supplied but invalid peer must never fall back to legacy authentication.
export function requestRejection(connection, req, peer) {
  if (peer !== undefined) {
    if (peer?.signal?.aborted !== false) return 401
    return peer.principal?.kind === 'owner' ? undefined : 403
  }

  // Older hosts call the handler with only (req, res).
  if (typeof connection?.requestRejection !== 'function') return 503
  try {
    const status = connection.requestRejection(req)
    if (status === undefined || status === 401 || status === 403) return status
  } catch {
    return 503
  }
  return 503
}
