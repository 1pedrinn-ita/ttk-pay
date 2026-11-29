const STORE_NAME = "elevypay-orders";

async function getOrderStore() {
  const { getStore } = await import("@netlify/blobs");
  return getStore({
    name: STORE_NAME,
    region: process.env.NETLIFY_BLOBS_REGION || "us-east-2",
  });
}

async function getOrder(transactionId) {
  const store = await getOrderStore();
  return store.get(transactionId, { type: "json" });
}

async function saveOrder(order) {
  const store = await getOrderStore();
  await store.setJSON(String(order.transaction_id), order);
}

module.exports = { getOrder, saveOrder };
