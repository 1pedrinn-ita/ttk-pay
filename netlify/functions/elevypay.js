const API_BASE_URL = "https://app.elevypay.com/api/v1";
const STORE_ID = 220;
const VALID_STATUSES = new Set(["pending", "approved", "refunded", "failed"]);
const { getOrder, saveOrder } = require("./elevypay-order-store");
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

function jsonResponse(statusCode, body) {
  return {
    statusCode,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
    body: JSON.stringify(body),
  };
}

function getApiKey() {
  const key = process.env.ELEVYPAY_API_KEY;
  if (!key) throw new Error("ELEVYPAY_API_KEY is not configured");
  return key;
}

async function callElevyPay(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      "X-API-Key": getApiKey(),
      ...(options.headers || {}),
    },
  });
  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error("ElevyPay returned an invalid response");
  }
  if (!response.ok || data.success === false) {
    const error = new Error(data.message || data.error || `ElevyPay HTTP ${response.status}`);
    error.statusCode = response.ok ? 502 : 502;
    throw error;
  }
  return data;
}

function getWebhookUrl() {
  const configuredUrl = process.env.ELEVYPAY_WEBHOOK_URL;
  if (configuredUrl) return configuredUrl;

  const siteUrl = process.env.URL || process.env.DEPLOY_PRIME_URL;
  if (!siteUrl) throw new Error("Set ELEVYPAY_WEBHOOK_URL or Netlify URL to configure the webhook");
  return `${siteUrl.replace(/\/$/, "")}/.netlify/functions/elevypay-webhook`;
}

function parseRequestBody(event) {
  try {
    const body = event.body || "{}";
    return JSON.parse(event.isBase64Encoded ? Buffer.from(body, "base64").toString("utf8") : body);
  } catch {
    const error = new Error("Request body must be valid JSON");
    error.statusCode = 400;
    throw error;
  }
}

function validatePayment(payload) {
  const customer = payload.customer;
  if (!Number.isSafeInteger(payload.amount) || payload.amount <= 0) {
    throw Object.assign(new Error("amount must be a positive integer in cents"), { statusCode: 400 });
  }
  if (!customer || typeof customer !== "object") {
    throw Object.assign(new Error("customer is required"), { statusCode: 400 });
  }
  const name = typeof customer.name === "string" ? customer.name.trim() : "";
  const email = typeof customer.email === "string" ? customer.email.trim() : "";
  const document = typeof customer.document === "string" ? customer.document.replace(/\D/g, "") : "";
  const phone = typeof customer.phone === "string" ? customer.phone.replace(/\D/g, "") : "";
  if (!name || name.length > 150 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw Object.assign(new Error("customer name or email is invalid"), { statusCode: 400 });
  }
  if (![11, 14].includes(document.length) || phone.length < 10 || phone.length > 13) {
    throw Object.assign(new Error("customer document or phone is invalid"), { statusCode: 400 });
  }
  const description = typeof payload.description === "string" ? payload.description.trim() : "Pagamento";
  if (!description || description.length > 255) {
    throw Object.assign(new Error("description is invalid"), { statusCode: 400 });
  }
  return { amount: payload.amount, description, customer: { name, email, document, phone } };
}

async function getTransactionStatus(transactionId) {
  if (!transactionId || !/^[A-Za-z0-9_-]{1,100}$/.test(String(transactionId))) {
    throw Object.assign(new Error("transaction id is invalid"), { statusCode: 400 });
  }
  return callElevyPay(
    `${API_BASE_URL}/check_status.php?id=${encodeURIComponent(transactionId)}`,
    { method: "GET" }
  );
}

exports.handler = async function handler(event) {
  if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers: CORS_HEADERS, body: "" };

  try {
    if (event.httpMethod === "POST") {
      const body = parseRequestBody(event);
      const payment = validatePayment(body.payload || body);
      const data = await callElevyPay(`${API_BASE_URL}/transaction.php`, {
        method: "POST",
        body: JSON.stringify({
          ...payment,
          store_id: STORE_ID,
          payment_method: "pix",
          postback_url: getWebhookUrl(),
        }),
      });
      if (!data.transaction_id || !data.pix_code || !data.pix_qr_code) {
        return jsonResponse(502, { message: "ElevyPay response is missing transaction or PIX details" });
      }
      const status = String(data.status || "pending").toLowerCase();
      if (!VALID_STATUSES.has(status)) {
        return jsonResponse(502, { message: "ElevyPay returned an unsupported transaction status" });
      }
      await saveOrder({
        transaction_id: String(data.transaction_id),
        amount: payment.amount,
        payment_method: "pix",
        status,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      return jsonResponse(200, data);
    }

    if (event.httpMethod === "GET") {
      const query = event.queryStringParameters || {};
      if (query.action !== "transaction") return jsonResponse(400, { message: "action=transaction is required" });
      const data = await getTransactionStatus(query.id || query.transactionId);
      if (!VALID_STATUSES.has(String(data.status || "").toLowerCase())) {
        return jsonResponse(502, { message: "ElevyPay returned an unsupported transaction status" });
      }
      const transactionId = String(query.id || query.transactionId);
      const order = await getOrder(transactionId);
      if (order && order.status !== data.status) {
        await saveOrder({ ...order, status: data.status, updated_at: new Date().toISOString() });
      }
      return jsonResponse(200, data);
    }

    return jsonResponse(405, { message: "Method not allowed" });
  } catch (error) {
    if (process.env.NODE_ENV !== "production") console.error("ElevyPay function error:", error.message);
    return jsonResponse(error.statusCode || 502, { message: error.message || "ElevyPay request failed" });
  }
};
