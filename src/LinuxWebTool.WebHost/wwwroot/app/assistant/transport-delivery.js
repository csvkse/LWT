// Browser tool delivery deduplication, diagnostics, receipt ack & confirmation.
export function createDeliveryTracker({ call, sessionUrl, withClientQuery, submitToolResult }) {
  const deliveries = new Map();
  const diagnostics = [];

  function trace(event, stage, status = 0) {
    diagnostics.push({ at: Date.now(), deliveryId: event?.deliveryId || '', stage, status });
    if (diagnostics.length > 128) diagnostics.shift();
  }

  function dedupe(sessionId, event, fn) {
    const key = JSON.stringify([sessionId, event.deliveryId || event.turnId || '', event.callId]);
    if (deliveries.has(key)) return deliveries.get(key);
    const task = Promise.resolve().then(fn);
    deliveries.set(key, task);
    if (deliveries.size > 256) deliveries.delete(deliveries.keys().next().value);
    return task;
  }

  async function ackReceived(sessionId, event) {
    const seen = await call(
      withClientQuery(sessionUrl(sessionId, 'tool-received'), { deliveryId: event.deliveryId }),
      { method: 'POST', timeoutMs: 2000, suppressErrorToast: true },
    );
    return { ok: Boolean(seen?.ok && seen.data?.state === 'RECEIVED'), status: seen?.status || 0 };
  }

  async function sendAndConfirm(event, body, ok, data, error) {
    const { sessionId, deliveryId } = event;
    trace(event, 'execution_end');
    const response = await submitToolResult(sessionId, body);
    trace(event, 'post', response?.status);
    let accepted = response?.ok && response.status === 202 && response.data?.accepted === true;
    if (!accepted && deliveryId && ![401, 403, 409].includes(response?.status)) {
      const receipt = await call(
        withClientQuery(sessionUrl(sessionId, 'tool-receipt'), { deliveryId }),
        { method: 'GET', timeoutMs: 2000, suppressErrorToast: true },
      );
      accepted = receipt?.ok && receipt.data?.state === 'ACCEPTED';
    }
    trace(event, accepted ? 'confirmed' : 'unconfirmed');
    return accepted
      ? (ok ? { ok, data } : { ok, error })
      : {
        ok: false,
        error: { code: 'TOOL_RESULT_UNCONFIRMED', message: '服务端未确认收到结果。请先核对状态，避免重复操作。' },
        localOk: ok,
        localError: error,
      };
  }

  return {
    trace,
    dedupe,
    ackReceived,
    sendAndConfirm,
    getDiagnostics: () => diagnostics.map((item) => ({ ...item })),
  };
}
