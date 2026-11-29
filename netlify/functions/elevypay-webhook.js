const API_BASE_URL = "https://app.elevypay.com/api/v1";
const VALID_STATUSES = new Set(["pending", "approved", "refunded", "failed"]);
const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8" };
const { getOrder, saveOrder } = require("./elevypay-order-store");

function response(statusCode, body) {
  return { statusCode, headers: JSON_HEADERS, body: JSON.stringify(body) };
}

exports.handler = async function handler(event) {
  if (event.httpMethod !== "POST") return response(405, { message: "Method not allowed" });

  const apiKey = process.env.ELEVYPAY_API_KEY;
  if (!apiKey) return response(500, { message: "ElevyPay is not configured" });

  try {
    const rawBody = event.body || "{}";
    let body;
    try {
      body = JSON.parse(
        event.isBase64Encoded ? Buffer.from(rawBody, "base64").toString("utf8") : rawBody
      );
    } catch {
      return response(400, { message: "Request body must be valid JSON" });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return response(400, { message: "Webhook body must be an object" });
    }
    const transactionId = String(body.transaction_id || "");
    const status = String(body.status || "").toLowerCase();
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(transactionId)) {
      return response(400, { message: "transaction_id is invalid" });
    }
    if (!VALID_STATUSES.has(status) || body.payment_method !== "pix" ||
        !Number.isSafeInteger(body.amount) || body.amount <= 0) {
      return response(400, { message: "Webhook transaction fields are invalid" });
    }

    // Reconcile every delivery against ElevyPay's authenticated status endpoint.
    // This makes retries idempotent without trusting the unsigned webhook payload.
    const providerResponse = await fetch(
      `${API_BASE_URL}/check_status.php?id=${encodeURIComponent(transactionId)}`,
      { headers: { "X-API-Key": apiKey, "Content-Type": "application/json" } }
    );
    let providerBody;
    try {
      providerBody = await providerResponse.json();
    } catch {
      return response(502, { message: "ElevyPay returned an invalid status response" });
    }
    const providerStatus = String(providerBody.status || "").toLowerCase();
    if (!providerResponse.ok || providerBody.success !== true || !VALID_STATUSES.has(providerStatus)) {
      return response(502, { message: "Could not verify webhook transaction with ElevyPay" });
    }
    if (String(providerBody.transaction_id) !== transactionId) {
      return response(409, { message: "Webhook transaction id does not match ElevyPay" });
    }

    const order = await getOrder(transactionId);
    if (!order) return response(404, { message: "Order was not found" });
    if (order.payment_method !== "pix" || Number(order.amount) !== body.amount) {
      return response(409, { message: "Webhook does not match the stored order" });
    }

    const alreadyCurrent = order.status === providerStatus;
    if (!alreadyCurrent) {
      await saveOrder({
        ...order,
        status: providerStatus,
        updated_at: new Date().toISOString(),
        ...(providerBody.paid_at ? { paid_at: providerBody.paid_at } : {}),
      });
    }

    if (process.env.NODE_ENV !== "production") {
      console.info("ElevyPay webhook reconciled", { transactionId, status: providerStatus });
    }
    return response(200, {
      success: true,
      transaction_id: transactionId,
      status: providerStatus,
      idempotent: alreadyCurrent || status !== providerStatus,
    });
  } catch (error) {
    if (process.env.NODE_ENV !== "production") console.error("ElevyPay webhook error:", error.message);
    return response(502, { message: "Could not verify or store ElevyPay webhook" });
  }
};
