const { createHash, randomUUID } = require("crypto");
const API_BASE_URL = "https://app.elevypay.com/api/v1";
const STORE_ID = 220;
const VALID_STATUSES = new Set([
  "pending", "approved", "refunded", "failed", "expired", "canceled", "cancelled", "rejected", "declined",
]);
const {
  getOrder,
  getOrderByIdWithMetadata,
  reserveOrder,
  createCheckoutSession: createCheckoutSessionRecord,
  saveOrder,
} = require("./elevypay-order-store");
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

function redactForLog(value, key = "", sensitiveValues = []) {
  if (/api.?key|authorization|secret|token|product.?hash|customer|name|email|document|phone|pix|qr.?code|copy.?paste/i.test(key)) {
    return "[REDACTED]";
  }
  if (Array.isArray(value)) return value.map((item) => redactForLog(item, "", sensitiveValues));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([entryKey, entryValue]) => [
        entryKey,
        redactForLog(entryValue, entryKey, sensitiveValues),
      ])
    );
  }
  if (typeof value === "string") {
    return sensitiveValues
      .filter((sensitiveValue) => typeof sensitiveValue === "string" && sensitiveValue.length > 0)
      .reduce((safeValue, sensitiveValue) => safeValue.split(sensitiveValue).join("[REDACTED]"), value)
      .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[REDACTED_EMAIL]")
      .replace(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g, "[REDACTED_DOCUMENT]")
      .replace(/\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/g, "[REDACTED_DOCUMENT]")
      .replace(/\b(?:\+?55)?\s?\(?\d{2}\)?\s?\d{4,5}-?\d{4}\b/g, "[REDACTED_PHONE]");
  }
  return value;
}

function getPaymentLogSummary(payload) {
  const customer = payload && payload.customer && typeof payload.customer === "object"
    ? payload.customer
    : {};
  const document = typeof customer.document === "string" ? customer.document : "";
  const phone = typeof customer.phone === "string" ? customer.phone : "";
  const email = typeof customer.email === "string" ? customer.email.trim() : "";
  return {
    amount: payload?.amount,
    payment_method: payload?.payment_method || "pix",
    description: payload?.description || null,
    customer: {
      namePresent: typeof customer.name === "string" && Boolean(customer.name.trim()),
      emailValid: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email),
      documentDigitsOnly: /^\d+$/.test(document),
      documentDigits: document.length,
      phoneDigitsOnly: /^\d+$/.test(phone),
      phoneDigits: phone.length,
    },
  };
}

function getRequestLogSummary(event) {
  const rawBody = event.body || "";
  let parsedBody = {};
  try {
    const body = event.isBase64Encoded
      ? Buffer.from(rawBody, "base64").toString("utf8")
      : rawBody;
    parsedBody = body ? JSON.parse(body) : {};
  } catch {
    parsedBody = {};
  }
  const bodyObject = parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)
    ? parsedBody
    : {};
  return {
    method: event.httpMethod,
    path: event.path,
    bodyBytes: Buffer.byteLength(rawBody),
    bodyKeys: Object.keys(bodyObject),
    action: bodyObject.action || null,
    checkout_session_id: bodyObject.checkout_session_id || null,
  };
}

async function callElevyPay(url, options = {}) {
  const requestBody = typeof options.body === "string"
    ? (() => {
        try {
          return JSON.parse(options.body);
        } catch {
          return "[unparseable request body]";
        }
      })()
    : options.body;
  const customer = requestBody && typeof requestBody === "object" ? requestBody.customer : null;
  const sensitiveLogValues = [
    process.env.ELEVYPAY_API_KEY,
    process.env.ELEVYPAY_PRODUCT_HASH,
    customer?.name,
    customer?.email,
    customer?.document,
    customer?.phone,
  ];
  console.info("[ElevyPay diagnostic] outbound request", {
    url,
    method: options.method || "GET",
    payload: redactForLog(requestBody),
    payment: getPaymentLogSummary(requestBody),
    apiKeyConfigured: Boolean(process.env.ELEVYPAY_API_KEY),
  });
  if (url === `${API_BASE_URL}/transaction.php`) {
    const payload = requestBody && typeof requestBody === "object" && !Array.isArray(requestBody)
      ? requestBody
      : {};
    console.log("[ElevyPay request diagnostic]", {
      hasApiKey: Boolean(process.env.ELEVYPAY_API_KEY),
      apiKeyLength: process.env.ELEVYPAY_API_KEY?.length || 0,
      payloadKeys: Object.keys(payload),
      hasProductHash: Boolean(payload.productHash),
      productHashConfigured: Boolean(process.env.ELEVYPAY_PRODUCT_HASH),
      productHashLength: process.env.ELEVYPAY_PRODUCT_HASH?.length || 0,
      amount: payload.amount,
      paymentMethod: payload.payment_method,
    });
  }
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
    const errorMessage = "ElevyPay returned an invalid response";
    console.error("[ElevyPay response diagnostic]", {
      httpStatus: response.status,
      responseBody: redactForLog(text, "", sensitiveLogValues),
      errorMessage,
      productHashConfigured: Boolean(process.env.ELEVYPAY_PRODUCT_HASH),
      productHashLength: process.env.ELEVYPAY_PRODUCT_HASH?.length || 0,
    });
    const error = new Error(errorMessage);
    error.logMessage = errorMessage;
    throw error;
  }
  const providerErrorMessage = !response.ok || data.success === false
    ? data.message || data.error || `ElevyPay HTTP ${response.status}`
    : null;
  const safeErrorMessage = providerErrorMessage
    ? redactForLog(providerErrorMessage, "", sensitiveLogValues)
    : null;
  console.info("[ElevyPay response diagnostic]", {
    httpStatus: response.status,
    responseBody: redactForLog(data, "", sensitiveLogValues),
    errorMessage: safeErrorMessage,
    productHashConfigured: Boolean(process.env.ELEVYPAY_PRODUCT_HASH),
    productHashLength: process.env.ELEVYPAY_PRODUCT_HASH?.length || 0,
  });
  if (providerErrorMessage) {
    const error = new Error(providerErrorMessage);
    error.statusCode = response.ok ? 502 : 502;
    error.logMessage = safeErrorMessage;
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

async function createCheckoutSession() {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const checkoutSessionId = randomUUID();
    const session = {
      checkout_session_id: checkoutSessionId,
      order_id: checkoutSessionId,
      status: "created",
      created_at: new Date().toISOString(),
    };
    const result = await createCheckoutSessionRecord(session);
    if (result.modified) {
      return jsonResponse(201, { checkout_session_id: checkoutSessionId });
    }
  }
  return jsonResponse(503, { message: "Could not allocate a checkout session" });
}

function getCustomerFingerprint(customer) {
  const identity = `${customer.document}:${customer.email.toLowerCase()}`;
  return createHash("sha256").update(identity).digest("hex");
}

function isReservationExpired(order) {
  const createdAt = Date.parse(order.created_at || "");
  return !Number.isFinite(createdAt) || Date.now() - createdAt > 2 * 60 * 1000;
}

function getReusablePayment(order) {
  if (order.transaction_id && order.pix_code && order.pix_qr_code) {
    return jsonResponse(200, {
      transaction_id: order.transaction_id,
      pix_code: order.pix_code,
      pix_qr_code: order.pix_qr_code,
      status: order.status,
      reused: true,
    });
  }
  if (order.transaction_id) {
    const createdAt = Date.parse(order.created_at || "");
    if (Number.isFinite(createdAt) && Date.now() - createdAt > 2 * 60 * 1000) {
      return jsonResponse(502, {
        code: "PIX_DETAILS_UNAVAILABLE",
        transaction_id: order.transaction_id,
        message: "ElevyPay created the transaction but PIX details are unavailable",
      });
    }
  }
  return jsonResponse(202, { status: "creating", checkout_session_id: order.checkout_session_id });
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

  console.info("[ElevyPay diagnostic] function entry", {
    ...getRequestLogSummary(event),
    apiKeyConfigured: Boolean(process.env.ELEVYPAY_API_KEY),
    idempotencySecretConfigured: Boolean(process.env.ORDER_IDEMPOTENCY_SECRET),
    webhookUrlConfigured: Boolean(process.env.ELEVYPAY_WEBHOOK_URL),
    netlifyUrlConfigured: Boolean(process.env.URL || process.env.DEPLOY_PRIME_URL),
  });
  try {
    if (event.httpMethod === "POST") {
      const body = parseRequestBody(event);
      if (body.action === "checkout-session") {
        return await createCheckoutSession();
      }

      const payment = validatePayment(body.payload || body);
      const sessionId = String(body.checkout_session_id || "");
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId)) {
        return jsonResponse(400, { message: "checkout_session_id is required and must be valid" });
      }
      const existingEntry = await getOrderByIdWithMetadata(sessionId);
      console.info("[ElevyPay diagnostic] checkout session lookup", {
        checkout_session_id: sessionId,
        found: Boolean(existingEntry?.data),
      });
      if (!existingEntry?.data) {
        return jsonResponse(404, { message: "Checkout session was not found" });
      }

      const existingOrder = existingEntry.data;
      const customerFingerprint = getCustomerFingerprint(payment.customer);
      if (
        (existingOrder.amount != null && Number(existingOrder.amount) !== payment.amount) ||
        (existingOrder.description && existingOrder.description !== payment.description) ||
        (existingOrder.payment_method && existingOrder.payment_method !== "pix") ||
        (existingOrder.customer_fingerprint && existingOrder.customer_fingerprint !== customerFingerprint)
      ) {
        return jsonResponse(409, {
          code: "CHECKOUT_SESSION_MISMATCH",
          message: "This checkout session is already associated with another purchase",
        });
      }

      if (existingOrder.transaction_id) return getReusablePayment(existingOrder);
      if (existingOrder.status === "creating" && !isReservationExpired(existingOrder)) {
        return getReusablePayment(existingOrder);
      }

      const reservationOrder = {
        ...existingOrder,
        order_id: sessionId,
        checkout_session_id: sessionId,
        status: "creating",
        payment_method: "pix",
        amount: payment.amount,
        description: payment.description,
        customer_fingerprint: customerFingerprint,
        created_at: new Date().toISOString(),
      };
      const reservation = await reserveOrder(reservationOrder, existingEntry.etag);
      if (!reservation.modified) {
        const latestEntry = await getOrderByIdWithMetadata(sessionId);
        if (!latestEntry?.data) return jsonResponse(404, { message: "Checkout session was not found" });
        const latestOrder = latestEntry.data;
        if (
          Number(latestOrder.amount) !== payment.amount ||
          latestOrder.description !== payment.description ||
          latestOrder.customer_fingerprint !== customerFingerprint
        ) {
          return jsonResponse(409, {
            code: "CHECKOUT_SESSION_MISMATCH",
            message: "This checkout session is already associated with another purchase",
          });
        }
        return getReusablePayment(latestOrder);
      }

      const transactionEndpoint = `${API_BASE_URL}/transaction.php`;
      const transactionPayload = {
        ...payment,
        productHash: process.env.ELEVYPAY_PRODUCT_HASH,
        reference: sessionId,
        store_id: STORE_ID,
        payment_method: "pix",
        postback_url: getWebhookUrl(),
      };
      const requestBody = JSON.stringify(transactionPayload);
      const data = await callElevyPay(transactionEndpoint, {
        method: "POST",
        body: requestBody,
      });
      console.info("[ElevyPay] nova cobrança criada", {
        orderId: sessionId,
        transactionId: data.transaction_id ? String(data.transaction_id) : null,
      });
      if (!data.transaction_id || !data.pix_code || !data.pix_qr_code) {
        if (data.transaction_id) {
          await saveOrder({
            ...reservationOrder,
            transaction_id: String(data.transaction_id),
            status: "pending",
            updated_at: new Date().toISOString(),
          }, { preserveTerminalStatus: true });
        }
        return jsonResponse(502, { message: "ElevyPay response is missing transaction or PIX details" });
      }
      const status = String(data.status || "pending").toLowerCase();
      if (!VALID_STATUSES.has(status)) {
        await saveOrder({
          ...reservationOrder,
          transaction_id: String(data.transaction_id),
          pix_code: data.pix_code,
          pix_qr_code: data.pix_qr_code,
          status: "pending",
          updated_at: new Date().toISOString(),
        }, { preserveTerminalStatus: true });
        return jsonResponse(502, { message: "ElevyPay returned an unsupported transaction status" });
      }
      const savedOrder = await saveOrder({
        ...reservationOrder,
        transaction_id: String(data.transaction_id),
        pix_code: data.pix_code,
        pix_qr_code: data.pix_qr_code,
        status,
        updated_at: new Date().toISOString(),
      }, { preserveTerminalStatus: true });
      return jsonResponse(200, { ...data, status: savedOrder.status });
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
    console.error("[ElevyPay diagnostic] captured error", {
      name: error.name,
      message: error.logMessage || redactForLog(error.message),
      statusCode: error.statusCode || null,
    });
    return jsonResponse(error.statusCode || 502, { message: error.message || "ElevyPay request failed" });
  }
};
