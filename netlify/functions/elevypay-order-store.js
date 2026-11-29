const STORE_NAME = "elevypay-orders";
const TERMINAL_STATUSES = new Set([
  "approved", "refunded", "failed", "expired", "canceled", "cancelled", "rejected", "declined",
]);

async function getOrderStore() {
  const { getStore } = await import("@netlify/blobs");
  return getStore({
    name: STORE_NAME,
    siteID: process.env.NETLIFY_SITE_ID,
    token: process.env.NETLIFY_AUTH_TOKEN,
    region: process.env.NETLIFY_BLOBS_REGION || "us-east-2",
  });
}

async function getOrder(transactionId) {
  const store = await getOrderStore();
  const order = await store.get(`transaction:${transactionId}`, { type: "json", consistency: "strong" });
  return order || store.get(String(transactionId), { type: "json", consistency: "strong" });
}

async function getOrderByIdWithMetadata(sessionId) {
  const store = await getOrderStore();
  return store.getWithMetadata(`order:${sessionId}`, { type: "json", consistency: "strong" });
}

async function getOrderById(sessionId) {
  const store = await getOrderStore();
  return store.get(`order:${sessionId}`, { type: "json", consistency: "strong" });
}

async function createCheckoutSession(session) {
  const store = await getOrderStore();
  return store.setJSON(`order:${session.checkout_session_id}`, session, { onlyIfNew: true });
}

async function reserveOrder(order, etag) {
  const store = await getOrderStore();
  const options = etag ? { onlyIfMatch: etag } : { onlyIfNew: true };
  return store.setJSON(`order:${order.checkout_session_id}`, order, options);
}

async function getPendingWebhook(transactionId) {
  const store = await getOrderStore();
  return store.get(`webhook-pending:${transactionId}`, { type: "json", consistency: "strong" });
}

async function savePendingWebhook(webhook) {
  const store = await getOrderStore();
  await store.setJSON(`webhook-pending:${webhook.transaction_id}`, webhook);
}

async function deletePendingWebhook(transactionId) {
  const store = await getOrderStore();
  await store.delete(`webhook-pending:${transactionId}`);
}

async function writeConditionally(store, key, updates, preserveTerminalStatus) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const current = await store.getWithMetadata(key, { type: "json", consistency: "strong" });
    const next = current ? { ...current.data, ...updates } : updates;
    if (
      preserveTerminalStatus && current && TERMINAL_STATUSES.has(current.data.status) &&
      updates.status === "pending"
    ) {
      next.status = current.data.status;
    }
    const options = current ? { onlyIfMatch: current.etag } : { onlyIfNew: true };
    const result = await store.setJSON(key, next, options);
    if (result.modified) return next;
  }
  throw new Error(`Could not conditionally update ${key}`);
}

async function saveOrder(order, options = {}) {
  const store = await getOrderStore();
  const sessionId = String(order.checkout_session_id || order.order_id || "");
  if (!sessionId) throw new Error("checkout_session_id is required to save an order");

  let saved = await writeConditionally(
    store,
    `order:${sessionId}`,
    order,
    Boolean(options.preserveTerminalStatus)
  );
  if (saved.transaction_id) {
    saved = await writeConditionally(
      store,
      `transaction:${saved.transaction_id}`,
      saved,
      Boolean(options.preserveTerminalStatus)
    );

    if (options.consumePendingWebhook !== false) {
      const pendingWebhook = await getPendingWebhook(saved.transaction_id);
      if (
        pendingWebhook && Number(pendingWebhook.amount) === Number(saved.amount) &&
        pendingWebhook.payment_method === saved.payment_method
      ) {
        saved = await saveOrder({
          ...saved,
          status: pendingWebhook.status,
          updated_at: pendingWebhook.updated_at,
          ...(pendingWebhook.paid_at ? { paid_at: pendingWebhook.paid_at } : {}),
        }, { consumePendingWebhook: false });
        await deletePendingWebhook(saved.transaction_id);
      }
    }
  }
  return saved;
}

module.exports = {
  createCheckoutSession,
  deletePendingWebhook,
  getOrder,
  getOrderById,
  getOrderByIdWithMetadata,
  getPendingWebhook,
  reserveOrder,
  saveOrder,
  savePendingWebhook,
};
