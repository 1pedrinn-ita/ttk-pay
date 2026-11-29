/**
 * API centralizada para verificação de pagamento
 *
 * Este arquivo pode ser incluído em qualquer página de pagamento
 * e sempre usará os endpoints centralizados
 */

(function () {
  "use strict";

  // Detecta o caminho base baseado na estrutura de pastas
  function getBasePath() {
    const path = window.location.pathname;

    // Remove a barra inicial e divide o path
    const parts = path.split("/").filter((p) => p);

    // Se está em uma subpasta (upsell1/pagamento/, upsell2/pagamento/, etc)
    if (path.includes("/upsell") && path.includes("/pagamento/")) {
      // Conta quantos níveis acima precisa subir para chegar na raiz
      // Exemplo: /TikTokPay/upsell1/pagamento/index.html
      // parts = ['TikTokPay', 'upsell1', 'pagamento', 'index.html']
      // Precisa subir 2 níveis (../..) para chegar em TikTokPay/
      // Depois adiciona 'pagamento/'
      const upsellIndex = parts.findIndex((p) => p.startsWith("upsell"));
      if (upsellIndex !== -1) {
        // Se está em upsellX/pagamento/, precisa subir 2 níveis
        return "../../pagamento/";
      }
    }

    // Se está em uma pasta upsell (sem /pagamento/)
    // Exemplo: /TikTokPay/upsell/index.html ou /TikTokPay/upsell1/index.html
    if (path.includes("/upsell") && !path.includes("/pagamento/")) {
      // Precisa subir 1 nível (../) para chegar na raiz
      // Depois adiciona 'pagamento/'
      return "../pagamento/";
    }

    // Se está na pasta pagamento raiz (não dentro de upsell)
    // Exemplo: /TikTokPay/pagamento/index.html
    if (path.includes("/pagamento/") && !path.includes("/upsell")) {
      return "";
    }

    // Fallback: assume que está na raiz e precisa ir para pagamento/
    return "pagamento/";
  }

  const BASE_PATH = getBasePath();

  const ELEVYPAY_CONFIG = {
    baseUrl: "/.netlify/functions/elevypay",
    defaultAmountCents: 1990,
  };
  const ACTIVE_CHECKOUT_KEY = "elevypay:active-checkout";
  let checkoutLockPromise = null;

  function getElevyPayProxyUrl() {
    return ELEVYPAY_CONFIG.baseUrl;
  }

  function readStoredOrder(key) {
    try {
      return JSON.parse(localStorage.getItem(key) || "null");
    } catch {
      return null;
    }
  }

  function writeStoredOrder(key, order) {
    try {
      localStorage.setItem(key, JSON.stringify(order));
      return true;
    } catch (error) {
      console.warn("Não foi possível persistir o pedido PIX neste navegador.", error);
      return false;
    }
  }

  async function withCheckoutLock(callback) {
    if (window.navigator?.locks?.request) {
      return window.navigator.locks.request("elevypay-active-checkout", callback);
    }

    while (checkoutLockPromise) await checkoutLockPromise;
    let releaseLock;
    checkoutLockPromise = new Promise((resolve) => {
      releaseLock = resolve;
    });
    try {
      return await callback();
    } finally {
      releaseLock();
      checkoutLockPromise = null;
    }
  }

  async function requestCheckoutSession() {
    const response = await fetch(getElevyPayProxyUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "checkout-session" }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.checkout_session_id) {
      throw new Error(payload.message || `HTTP ${response.status}`);
    }
    return { checkout_session_id: payload.checkout_session_id, terminal: false };
  }

  async function getActiveCheckout() {
    return withCheckoutLock(async () => {
      const activeCheckout = readStoredOrder(ACTIVE_CHECKOUT_KEY);
      if (activeCheckout?.checkout_session_id && !activeCheckout.terminal) {
        return activeCheckout;
      }

      const newCheckout = await requestCheckoutSession();
      if (!writeStoredOrder(ACTIVE_CHECKOUT_KEY, newCheckout)) {
        throw new Error("Não foi possível salvar a sessão de pagamento neste navegador.");
      }
      return newCheckout;
    });
  }

  async function rotateCheckoutSession(currentSessionId) {
    return withCheckoutLock(async () => {
      let activeCheckout = readStoredOrder(ACTIVE_CHECKOUT_KEY);
      if (
        activeCheckout?.checkout_session_id &&
        activeCheckout.checkout_session_id !== currentSessionId &&
        !activeCheckout.terminal
      ) {
        return activeCheckout;
      }

      if (activeCheckout) {
        activeCheckout.terminal = true;
        writeStoredOrder(ACTIVE_CHECKOUT_KEY, activeCheckout);
      }
      activeCheckout = await requestCheckoutSession();
      if (!writeStoredOrder(ACTIVE_CHECKOUT_KEY, activeCheckout)) {
        throw new Error("Não foi possível salvar a sessão de pagamento neste navegador.");
      }
      return activeCheckout;
    });
  }

  window.ELEVYPAY_CONFIG = ELEVYPAY_CONFIG;

  window.elevypayBuildPaymentPayload = function ({
    amount,
    title,
    client,
    utmString = "",
  }) {
    const normalizedAmount = Number(amount ?? ELEVYPAY_CONFIG.defaultAmountCents / 100);
    const value = Number(Number(normalizedAmount || 0).toFixed(2));
    const amountInCents = Math.round(value * 100);

    const payloadBody = {
      amount: amountInCents,
      description: title || "Pagamento",
      customer: {
        name: client?.name || "Cliente",
        document: (client?.document || "00000000000").replace(/\D/g, ""),
        email: client?.email || "cliente@example.com",
        phone: (client?.phone || "11900000000").replace(/\D/g, ""),
      },
    };

    if (utmString) {
      const params = new URLSearchParams(utmString);
      const tracking = {};
      for (const [key, value] of params) {
        tracking[key] = value;
      }
      if (Object.keys(tracking).length > 0) {
        payloadBody.tracking = tracking;
      }
    }

    return payloadBody;
  };

  window.elevypayCreatePixPayment = async function (paymentData) {
    let activeCheckout = await getActiveCheckout();
    let mismatchRetried = false;

    for (let attempt = 0; attempt < 60; attempt += 1) {
      const paymentRequest = {
        ...paymentData,
        checkout_session_id: activeCheckout.checkout_session_id,
      };
      const response = await fetch(getElevyPayProxyUrl(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(paymentRequest),
      });

      const contentType = response.headers.get("content-type") || "";
      const payload = contentType.includes("application/json")
        ? await response.json()
        : await response.text();

      if (response.status === 202 && payload?.status === "creating") {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }
      if (response.status === 409 && payload?.code === "CHECKOUT_SESSION_MISMATCH" && !mismatchRetried) {
        activeCheckout = await rotateCheckoutSession(activeCheckout.checkout_session_id);
        mismatchRetried = true;
        continue;
      }
      if (!response.ok) {
        throw new Error(
          payload?.message || payload?.errorDescription || payload?.details?.message || `HTTP ${response.status}`
        );
      }

      const order = readStoredOrder(ACTIVE_CHECKOUT_KEY) || activeCheckout;
      order.checkout_session_id = activeCheckout.checkout_session_id;
      order.response = payload;
      order.transaction_id = payload.transaction_id || payload.transactionId || payload.id;
      order.pix_code = payload.pix_code || payload.pixCode || payload.qr_code || payload.qrCode;
      order.pix_qr_code = payload.pix_qr_code || payload.pixQrCode || "";
      writeStoredOrder(ACTIVE_CHECKOUT_KEY, order);
      return payload;
    }

    throw new Error("A cobrança PIX deste pedido ainda está sendo criada. Tente novamente em instantes.");
  };

  window.elevypayGetTransaction = async function (transactionId) {
    if (!transactionId) throw new Error("transactionId is required");
    const params = new URLSearchParams({ action: "transaction", id: transactionId });

    const response = await fetch(
      `${getElevyPayProxyUrl()}?${params.toString()}`,
      {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
        },
      }
    );

    const contentType = response.headers.get("content-type") || "";
    const payload = contentType.includes("application/json")
      ? await response.json()
      : await response.text();

    if (!response.ok) {
      throw new Error(
        payload?.message ||
          payload?.errorDescription ||
          payload?.details?.message ||
          `HTTP ${response.status}`
      );
    }

    const status = String(payload?.status || "").toLowerCase();
    if (["approved", "failed", "expired", "canceled", "cancelled", "rejected", "declined", "refunded"].includes(status)) {
      try {
        const order = readStoredOrder(ACTIVE_CHECKOUT_KEY);
        if (
          order && String(order.transaction_id) === String(transactionId)
        ) {
          order.terminal = true;
          writeStoredOrder(ACTIVE_CHECKOUT_KEY, order);
        }
      } catch (error) {
        console.warn("Não foi possível atualizar o pedido PIX local.", error);
      }
    }
    return payload;
  };

  window.normalizeElevyPayPixResponse = function (data) {
    if (!data || typeof data !== "object") {
      return { transactionId: null, pixCode: "", pixQrCode: "", raw: data };
    }

    const normalized = { ...data };
    const transactionId = data.transaction_id || data.id || data.transactionId || null;
    const pixCode = data.pix_code || data.pixCode || data.qr_code || data.qrCode || "";
    const pixQrCode = data.pix_qr_code || data.pixQrCode || "";

    return {
      ...normalized,
      transactionId,
      pixCode,
      pixQrCode,
    };
  };


  /**
   * Normaliza resposta da ElevyPay para verificação de status
   * @param {Object|Array} data - Resposta da API
   * @returns {Object}
   */
  function normalizeElevyPayTransaction(data) {
    const tx = Array.isArray(data) ? data[0] : data;
    if (!tx || typeof tx !== "object") {
      return { status: "pending", paid: false, transaction: null, raw: data };
    }

    const status = String(tx.status || "pending").toLowerCase();
    const paid = window.isPaymentPaid({ status, paid: false });

    return {
      success: true,
      status: paid ? "paid" : status,
      paid,
      transaction: {
        id: tx.id || tx.transaction_id || null,
        transaction_id: tx.id || tx.transaction_id || null,
        external_id: tx.external_id || null,
        status,
        amount: tx.amount || null,
        updated_at: tx.updated_at || null,
      },
      raw: tx,
    };
  }

  /**
   * Verifica o status de um pagamento via ElevyPay (Netlify Function)
   * @param {string} transactionId - ID da transação
   * @param {string|null} paymentId - ID do pagamento (opcional, legado)
   * @returns {Promise} Promise com os dados do pagamento
   */
  window.verifyPayment = function (transactionId, paymentId = null) {
    const lookupId = transactionId || paymentId;

    console.log("📤 Verificando pagamento via ElevyPay:", lookupId);

    return window
      .elevypayGetTransaction(lookupId)
      .then((data) => {
        const normalized = normalizeElevyPayTransaction(data);
        console.log("📥 Resposta da verificação ElevyPay:", normalized);
        return normalized;
      })
      .catch((error) => {
        console.error("❌ Erro ao verificar pagamento:", error);
        throw error;
      });
  };

  /**
   * Verifica se o pagamento está pago
   * @param {Object} data - Dados retornados pela verificação
   * @returns {boolean}
   */
  window.isPaymentPaid = function (data) {
    return (
      data.paid === true ||
      data.status === "completed" ||
      data.status === "COMPLETED" ||
      data.status === "paid" ||
      data.status === "PAID" ||
      data.status === "approved" ||
      data.status === "APPROVED" ||
      data.status === "confirmado" ||
      data.status === "CONFIRMADO" ||
      data.status === "aprovado" ||
      data.status === "APROVADO" ||
      data.status === "pago" ||
      data.status === "PAGO"
    );
  };

  /**
   * Identifica qual produto/upsell baseado na URL
   * @returns {string} Identificador do produto (ex: 'upsell1', 'upsell3', 'pagamento')
   */
  function identifyProductFromUrl() {
    const path = window.location.pathname;
    const match = path.match(/\/upsell(\d+)\//);
    if (match) {
      return "upsell" + match[1];
    }
    // Detecta upsell sem número (pasta upsell/)
    if (path.match(/\/upsell\//) && !path.match(/\/upsell\d+\//)) {
      return "upsell";
    }
    if (path.includes("/pagamento/") && !path.includes("/upsell")) {
      return "pagamento";
    }
    return "pagamento"; // fallback
  }

  /**
   * Extrai ttclid da URL ou de outras fontes
   * @returns {string|null} TikTok Click ID ou null
   */
  function getTtclidFromUrl() {
    // 1. Tenta da URL atual
    const urlParams = new URLSearchParams(window.location.search);
    let ttclid = urlParams.get("ttclid") || urlParams.get("click_id") || null;

    // 2. Se não encontrou na URL, tenta do localStorage (pode ter sido salvo anteriormente)
    if (!ttclid) {
      try {
        const storedUtm = localStorage.getItem("utm_params");
        if (storedUtm) {
          const utmData = JSON.parse(storedUtm);
          ttclid = utmData.ttclid || utmData.click_id || null;
        }
      } catch (e) {
        // Ignora erros de parsing
      }
    }

    // 3. Tenta do sessionStorage também
    if (!ttclid) {
      try {
        const sessionUtm = sessionStorage.getItem("utm_params");
        if (sessionUtm) {
          const utmData = JSON.parse(sessionUtm);
          ttclid = utmData.ttclid || utmData.click_id || null;
        }
      } catch (e) {
        // Ignora erros de parsing
      }
    }

    return ttclid;
  }

  /**
   * Mapeia identificador de produto para content_id do TikTok
   * @param {string} productIdentifier - Identificador do produto
   * @returns {string} Content ID do TikTok
   */
  function getContentIdForProduct(productIdentifier) {
    const productMap = {
      pagamento: "tiktokpay_main",
      upsell: "tiktokpay_upsell",
      upsell1: "tiktokpay_upsell1",
      upsell3: "tiktokpay_upsell3",
      upsell4: "tiktokpay_upsell4",
      upsell5: "tiktokpay_upsell5",
      upsell6: "tiktokpay_upsell6",
      upsell7: "tiktokpay_upsell7",
      upsell8: "tiktokpay_upsell8",
      upsell9: "tiktokpay_upsell9",
      upsell10: "tiktokpay_upsell10",
    };
    return productMap[productIdentifier] || "tiktokpay_main";
  }

  /**
   * Função para hash SHA-256 (para dados PII)
   * @param {string} message - Mensagem para hash
   * @returns {Promise<string>} Hash SHA-256 em hexadecimal
   */
  async function sha256(message) {
    const msgBuffer = new TextEncoder().encode(message);
    const hashBuffer = await crypto.subtle.digest("SHA-256", msgBuffer);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    const hashHex = hashArray
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    return hashHex;
  }

  /**
   * Identifica usuário com dados PII (hash SHA-256)
   * @param {Object} options - Opções do evento
   * @param {string} [options.email] - Email do cliente (será hasheado)
   * @param {string} [options.phone_number] - Telefone do cliente (será hasheado)
   * @param {string} [options.external_id] - ID externo do cliente (será hasheado)
   */
  window.trackTikTokIdentify = async function (options) {
    // Garante que ttq existe (pode ser array ou objeto)
    if (typeof window.ttq === "undefined") {
      window.ttq = [];
    }

    const identifyData = {};

    if (options.email) {
      try {
        identifyData.email = await sha256(options.email.toLowerCase().trim());
      } catch (error) {
        console.error("Erro ao fazer hash do email:", error);
      }
    }

    if (options.phone_number) {
      try {
        // Remove caracteres não numéricos antes de fazer hash
        const phone = options.phone_number.replace(/\D/g, "");
        identifyData.phone_number = await sha256(phone);
      } catch (error) {
        console.error("Erro ao fazer hash do telefone:", error);
      }
    }

    if (options.external_id) {
      try {
        identifyData.external_id = await sha256(
          String(options.external_id).trim()
        );
      } catch (error) {
        console.error("Erro ao fazer hash do external_id:", error);
      }
    }

    if (Object.keys(identifyData).length > 0) {
      // Função para disparar o identify
      function dispatchIdentify() {
        if (
          typeof window.ttq !== "undefined" &&
          typeof window.ttq.identify === "function"
        ) {
          window.ttq.identify(identifyData);
          console.log("✅ TikTok Identify enviado:", identifyData);
        } else {
          // Se identify não existe ainda, adiciona à fila
          window.ttq.push(["identify", identifyData]);
          console.log("✅ TikTok Identify adicionado à fila:", identifyData);
        }
      }

      // Tenta usar ready() se disponível, senão dispara diretamente
      if (
        typeof window.ttq !== "undefined" &&
        typeof window.ttq.ready === "function"
      ) {
        window.ttq.ready(function () {
          dispatchIdentify();
        });
      } else {
        // Dispara diretamente (funciona tanto na fila quanto quando carregado)
        dispatchIdentify();
      }
    }
  };

  /**
   * Mapeia content_id para content_name (nome do produto)
   * @param {string} contentId - Content ID do produto
   * @returns {string} Nome do produto
   */
  function getContentNameForProduct(contentId) {
    const nameMap = {
      tiktokpay_main: "Taxa de confirmação de identidade",
      tiktokpay_upsell: "Imposto sobre Operações Financeiras (IOF)",
      tiktokpay_upsell1: "Taxa de transferência de saldo",
      tiktokpay_upsell3: "Tarifa simbólica anti-fraude",
      tiktokpay_upsell4: "Antecipação de saque",
      tiktokpay_upsell5: "Liberação de bônus extra",
      tiktokpay_upsell6: "Proteção anti-reversão",
      tiktokpay_upsell7: "Recebimento imediato",
      tiktokpay_upsell8: "Liberação de saldo retido em revisão",
      tiktokpay_upsell9: "Garantia total de liberação",
      tiktokpay_upsell10: "Conversão em saldo duplicado",
    };
    return nameMap[contentId] || "Produto TikTokPay";
  }

  /**
   * Aguarda o pixel TikTok estar completamente carregado
   * @param {number} maxWait - Tempo máximo de espera em ms (padrão: 5000ms)
   * @returns {Promise} Promise que resolve quando o pixel está carregado
   */
  function waitForTikTokPixel(maxWait = 5000) {
    return new Promise(function (resolve, reject) {
      const startTime = Date.now();

      function checkPixel() {
        // Verifica se o script do pixel foi carregado
        const scriptLoaded = document.querySelector(
          'script[src*="analytics.tiktok.com/i18n/pixel/events.js"]'
        );

        // Verifica se ttq.track está disponível como função
        const trackAvailable =
          typeof window.ttq !== "undefined" &&
          typeof window.ttq.track === "function";

        if (trackAvailable || scriptLoaded) {
          console.log("✅ Pixel TikTok detectado como carregado");
          resolve();
          return;
        }

        // Verifica timeout
        if (Date.now() - startTime > maxWait) {
          console.warn(
            "⚠️ Timeout aguardando pixel TikTok, mas continuando mesmo assim..."
          );
          resolve(); // Resolve mesmo assim para não bloquear
          return;
        }

        // Tenta novamente após 100ms
        setTimeout(checkPixel, 100);
      }

      checkPixel();
    });
  }

  /**
   * Dispara evento InitiateCheckout do TikTok Pixel via navegador
   * @param {Object} options - Opções do evento
   * @param {string} options.transactionId - ID da transação
   * @param {number} options.amount - Valor em reais
   * @param {Object} options.customer - Dados do cliente {email, phone, name, document}
   * @param {string} [options.contentId] - Content ID do produto (opcional, será detectado automaticamente)
   * @param {string} [options.contentName] - Nome do produto (opcional, será detectado automaticamente)
   */
  window.trackTikTokInitiateCheckout = function (options) {
    // Garante que ttq existe (pode ser array ou objeto)
    if (typeof window.ttq === "undefined") {
      window.ttq = [];
    }

    // Identifica produto automaticamente se não fornecido
    const productIdentifier = identifyProductFromUrl();
    const contentId =
      options.contentId || getContentIdForProduct(productIdentifier);
    const contentName =
      options.contentName || getContentNameForProduct(contentId);

    // Captura ttclid para incluir no evento
    const ttclid = getTtclidFromUrl();

    const eventData = {
      contents: [
        {
          content_id: contentId,
          content_type: "product",
          content_name: contentName,
        },
      ],
      value: parseFloat(options.amount) || 0,
      currency: options.currency || "BRL",
    };

    // Adiciona ttclid se disponível (TikTok Pixel aceita propriedades customizadas)
    if (ttclid) {
      eventData.properties = eventData.properties || {};
      eventData.properties.ttclid = ttclid;
      console.log("🔗 ttclid incluído no InitiateCheckout:", ttclid);
    } else {
      console.warn("⚠️ ttclid não encontrado na URL ou storage");
    }

    console.log("📊 Disparando TikTok InitiateCheckout:", eventData);
    console.log("🔍 Estado do ttq:", {
      existe: typeof window.ttq !== "undefined",
      tipo: typeof window.ttq,
      temTrack: typeof window.ttq.track,
      temReady: typeof window.ttq.ready,
      isArray: Array.isArray(window.ttq),
    });

    // Função para disparar o evento
    function dispatchEvent() {
      try {
        // Verifica se ttq.track é uma função (pixel carregou)
        if (
          typeof window.ttq !== "undefined" &&
          typeof window.ttq.track === "function"
        ) {
          // Pixel carregou, usa track() diretamente
          window.ttq.track("InitiateCheckout", eventData);
          console.log(
            "✅ TikTok InitiateCheckout enviado via track():",
            eventData
          );
          console.log("✅ Verifique no Pixel Helper se o evento apareceu!");
          return true;
        } else if (Array.isArray(window.ttq)) {
          // Pixel ainda não carregou, adiciona à fila
          window.ttq.push(["track", "InitiateCheckout", eventData]);
          console.log(
            "✅ TikTok InitiateCheckout adicionado à fila (será processado quando pixel carregar):",
            eventData
          );
          console.log("📋 Fila atual:", window.ttq);
          return true;
        } else {
          // Caso especial: ttq existe mas não é array nem tem track
          console.warn(
            "⚠️ ttq existe mas não tem formato esperado, tentando push..."
          );
          if (typeof window.ttq.push === "function") {
            window.ttq.push(["track", "InitiateCheckout", eventData]);
            console.log(
              "✅ TikTok InitiateCheckout adicionado via push():",
              eventData
            );
            return true;
          } else {
            // Último recurso: tenta criar array e adicionar
            window.ttq = window.ttq || [];
            window.ttq.push(["track", "InitiateCheckout", eventData]);
            console.log(
              "✅ TikTok InitiateCheckout adicionado (fallback):",
              eventData
            );
            return true;
          }
        }
      } catch (error) {
        console.error("❌ Erro ao disparar InitiateCheckout:", error);
        console.error("Stack:", error.stack);
        // Fallback: tenta adicionar à fila mesmo com erro
        try {
          if (typeof window.ttq === "undefined") {
            window.ttq = [];
          }
          window.ttq.push(["track", "InitiateCheckout", eventData]);
          console.log(
            "✅ TikTok InitiateCheckout adicionado à fila (fallback após erro):",
            eventData
          );
          return true;
        } catch (e) {
          console.error("❌ Erro crítico ao adicionar à fila:", e);
          return false;
        }
      }
    }

    // Estratégia múltipla para garantir que o evento seja disparado
    let eventDispatched = false;

    // 1. Primeiro, adiciona à fila imediatamente (sempre funciona)
    console.log("⚡ Adicionando evento à fila imediatamente...");
    eventDispatched = dispatchEvent();

    // 2. Aguarda pixel carregar e tenta disparar diretamente
    waitForTikTokPixel(3000).then(function () {
      // Tenta usar ready() se disponível
      if (
        typeof window.ttq !== "undefined" &&
        typeof window.ttq.ready === "function"
      ) {
        console.log("⏳ Aguardando pixel carregar via ready()...");
        window.ttq.ready(function () {
          console.log(
            "✅ Pixel carregado via ready()! Disparando evento diretamente..."
          );
          // Dispara diretamente também para garantir
          if (
            typeof window.ttq !== "undefined" &&
            typeof window.ttq.track === "function"
          ) {
            try {
              window.ttq.track("InitiateCheckout", eventData);
              console.log(
                "✅ InitiateCheckout disparado diretamente via track()!"
              );
            } catch (e) {
              console.error("❌ Erro ao disparar diretamente:", e);
            }
          }
        });
      } else {
        // Se ready() não existe, tenta disparar diretamente se track() estiver disponível
        if (
          typeof window.ttq !== "undefined" &&
          typeof window.ttq.track === "function"
        ) {
          try {
            window.ttq.track("InitiateCheckout", eventData);
            console.log(
              "✅ InitiateCheckout disparado diretamente via track()!"
            );
          } catch (e) {
            console.error("❌ Erro ao disparar diretamente:", e);
          }
        }
      }
    });

    // Se tem dados do cliente, também identifica
    if (options.customer) {
      window.trackTikTokIdentify({
        email: options.customer.email,
        phone_number: options.customer.phone,
        external_id: options.customer.document,
      });
    }
  };

  /**
   * Dispara evento Purchase do TikTok Pixel via navegador
   * @param {Object} options - Opções do evento
   * @param {string} options.transactionId - ID da transação
   * @param {number} options.amount - Valor em reais
   * @param {Object} [options.customer] - Dados do cliente {email, phone, name, document}
   * @param {string} [options.contentId] - Content ID do produto (opcional, será detectado automaticamente)
   * @param {string} [options.contentName] - Nome do produto (opcional, será detectado automaticamente)
   */
  window.trackTikTokPurchase = function (options) {
    // Garante que ttq existe (pode ser array ou objeto)
    if (typeof window.ttq === "undefined") {
      window.ttq = [];
    }

    // Identifica produto automaticamente se não fornecido
    const productIdentifier = identifyProductFromUrl();
    const contentId =
      options.contentId || getContentIdForProduct(productIdentifier);
    const contentName =
      options.contentName || getContentNameForProduct(contentId);

    // Captura ttclid para incluir no evento
    const ttclid = getTtclidFromUrl();

    const eventData = {
      contents: [
        {
          content_id: contentId,
          content_type: "product",
          content_name: contentName,
        },
      ],
      value: parseFloat(options.amount) || 0,
      currency: options.currency || "BRL",
    };

    // Adiciona ttclid se disponível (TikTok Pixel aceita propriedades customizadas)
    if (ttclid) {
      eventData.properties = eventData.properties || {};
      eventData.properties.ttclid = ttclid;
      console.log("🔗 ttclid incluído no Purchase:", ttclid);
    } else {
      console.warn("⚠️ ttclid não encontrado na URL ou storage");
    }

    console.log("📊 Disparando TikTok Purchase:", eventData);
    console.log("🔍 Estado do ttq:", {
      existe: typeof window.ttq !== "undefined",
      tipo: typeof window.ttq,
      temTrack: typeof window.ttq.track,
      temReady: typeof window.ttq.ready,
      isArray: Array.isArray(window.ttq),
    });

    // Função para disparar o evento
    function dispatchEvent() {
      try {
        // Se ttq.track existe como função, usa diretamente
        if (
          typeof window.ttq !== "undefined" &&
          typeof window.ttq.track === "function"
        ) {
          window.ttq.track("Purchase", eventData);
          console.log("✅ TikTok Purchase enviado via track():", eventData);
          console.log("✅ Verifique no Pixel Helper se o evento apareceu!");
          return true;
        } else {
          // Se não, adiciona à fila (funciona quando pixel ainda não carregou)
          window.ttq.push(["track", "Purchase", eventData]);
          console.log("✅ TikTok Purchase adicionado à fila:", eventData);
          return true;
        }
      } catch (error) {
        console.error("❌ Erro ao disparar Purchase:", error);
        // Fallback: tenta adicionar à fila mesmo com erro
        try {
          window.ttq.push(["track", "Purchase", eventData]);
          console.log(
            "✅ TikTok Purchase adicionado à fila (fallback):",
            eventData
          );
          return true;
        } catch (e) {
          console.error("❌ Erro crítico ao adicionar à fila:", e);
          return false;
        }
      }
    }

    // Estratégia múltipla para garantir que o evento seja disparado
    let eventDispatched = false;

    // Verifica se o pixel já está carregado
    const pixelJaCarregado =
      typeof window.ttq !== "undefined" &&
      typeof window.ttq.track === "function";

    if (pixelJaCarregado) {
      // Pixel já está carregado - dispara diretamente imediatamente
      console.log("⚡ Pixel já carregado! Disparando Purchase diretamente...");
      eventDispatched = dispatchEvent();
    } else {
      // Pixel ainda não carregou - adiciona à fila primeiro
      console.log(
        "⚡ Pixel ainda não carregou. Adicionando Purchase à fila..."
      );
      eventDispatched = dispatchEvent();

      // Aguarda pixel carregar e dispara diretamente também para garantir
      waitForTikTokPixel(2000).then(function () {
        if (
          typeof window.ttq !== "undefined" &&
          typeof window.ttq.track === "function"
        ) {
          try {
            window.ttq.track("Purchase", eventData);
            console.log(
              "✅ Purchase disparado diretamente após pixel carregar!"
            );
          } catch (e) {
            console.error("❌ Erro ao disparar após carregar:", e);
          }
        }
      });
    }

    // Se tem dados do cliente, também identifica
    if (options.customer) {
      window.trackTikTokIdentify({
        email: options.customer.email,
        phone_number: options.customer.phone,
        external_id: options.customer.document,
      });
    }
  };

  console.log("✅ Payment API carregada. Base path:", BASE_PATH);
})();
