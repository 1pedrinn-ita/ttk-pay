<?php
/**
 * Webhook endpoint para receber notificações de pagamento
 * 
 * Suporta duas APIs:
 * - API Supabase (estrutura antiga)
 * - API Railway (estrutura nova)
 * 
 * Este endpoint recebe notificações quando um pagamento PIX é confirmado
 */

header('Content-Type: application/json');
header('Access-Control-Allow-Origin: *');
header('Access-Control-Allow-Methods: POST');
header('Access-Control-Allow-Headers: Content-Type');

// Configurar timezone para horário de São Paulo (UTC-3)
date_default_timezone_set('America/Sao_Paulo');

// Log de requisições recebidas (para debug)
function logWebhook($message, $data = null) {
    $logFile = __DIR__ . '/webhook_log.txt';
    $timestamp = date('Y-m-d H:i:s');
    $logMessage = "[$timestamp] $message";
    if ($data) {
        $logMessage .= "\n" . json_encode($data, JSON_PRETTY_PRINT);
    }
    $logMessage .= "\n---\n";
    file_put_contents($logFile, $logMessage, FILE_APPEND);
}

/**
 * Extrai ttclid do utmQuery (pode vir como JSON string ou query string)
 * @param string|null $utmQuery - utmQuery que pode ser JSON string ou query string
 * @return string|null - ttclid extraído ou null se não encontrado
 */
function extractTtclidFromUtmQuery($utmQuery) {
    if (empty($utmQuery)) {
        return null;
    }
    
    // Tenta decodificar como JSON primeiro (formato usado quando PIX é criado)
    $decoded = json_decode($utmQuery, true);
    if (json_last_error() === JSON_ERROR_NONE && is_array($decoded)) {
        return $decoded['ttclid'] ?? null;
    }
    
    // Se não for JSON, tenta como query string
    if (preg_match('/ttclid=([^&\s]+)/', $utmQuery, $matches)) {
        return urldecode($matches[1]);
    }
    
    return null;
}

// Verifica se é uma requisição POST
if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    http_response_code(405);
    echo json_encode(['error' => 'Method not allowed']);
    exit;
}

// Lê o corpo da requisição
$rawInput = file_get_contents('php://input');
$payload = json_decode($rawInput, true);

logWebhook('Webhook recebido', [
    'headers' => getallheaders(),
    'payload' => $payload,
    'raw_input' => $rawInput
]);

// Valida se o payload foi decodificado corretamente
if (json_last_error() !== JSON_ERROR_NONE) {
    logWebhook('Erro ao decodificar JSON: ' . json_last_error_msg());
    http_response_code(400);
    echo json_encode(['error' => 'Invalid JSON']);
    exit;
}

try {
    // Extrai informações do webhook
    // Suporta duas estruturas:
    // 
    // 1. Estrutura antiga (API Supabase):
    // {
    //   "transaction_id": "TXN-1764171019021-781F6B",
    //   "vendor_id": "29632edd-53b1-4290-8be8-0906ac17eb65",
    //   "status": "pendente",
    //   "valor": 21.67,
    //   "descricao": "Taxa de confirmação de identidade",
    //   "cliente_nome": "Juan Venancio",
    //   "cliente_email": "juan.venancio@icloud.com",
    //   "cliente_documento": "43136603800",
    //   "created_at": "2025-11-26T15:30:19.412279+00:00"
    // }
    //
    // 2. Estrutura nova (API Railway):
    // {
    //   "_id": {"$oid": "ec1ced6b-b9dc-42f8-9591-88b9e5075d41"},
    //   "status": "COMPLETED",
    //   "amount": 200,
    //   "customer": {
    //     "name": "Juan Venancio",
    //     "email": "juanvdsm@gmail.com",
    //     "phone": "11952345788",
    //     "document": "43136603800"
    //   },
    //   "items": {
    //     "title": "Receitas Caseiras",
    //     "price": 200,
    //     "quantity": 1
    //   },
    //   "utm": "utm_source=FB&ttclid=...",
    //   "paymentMethod": "PIX"
    // }
    
    // Extrai transactionId (suporta ambas estruturas)
    $transactionId = null;
    if (isset($payload['transaction_id'])) {
        // Estrutura antiga
        $transactionId = $payload['transaction_id'];
    } elseif (isset($payload['transactionId'])) {
        // Estrutura nova (campo direto)
        $transactionId = $payload['transactionId'];
    } elseif (isset($payload['_id']['$oid'])) {
        // Estrutura nova (MongoDB ObjectId)
        $transactionId = $payload['_id']['$oid'];
    } elseif (isset($payload['_id']) && is_string($payload['_id'])) {
        // Estrutura nova (_id como string simples)
        $transactionId = $payload['_id'];
    }
    
    // Extrai vendorId (apenas estrutura antiga)
    $vendorId = $payload['vendor_id'] ?? null;
    
    // Extrai status (suporta ambas estruturas)
    $status = isset($payload['status']) ? trim($payload['status']) : null;
    $statusLower = $status !== null ? strtolower($status) : '';
    
    // Extrai valor/amount (suporta ambas estruturas)
    $valor = $payload['valor'] ?? $payload['amount'] ?? null;
    
    // Extrai descrição (suporta ambas estruturas)
    $descricao = $payload['descricao'] ?? $payload['items']['title'] ?? null;
    
    // Extrai dados do cliente (suporta ambas estruturas)
    if (isset($payload['customer'])) {
        // Estrutura nova
        $clienteNome = $payload['customer']['name'] ?? null;
        $clienteEmail = $payload['customer']['email'] ?? null;
        $clienteDocumento = $payload['customer']['document'] ?? null;
        $clienteTelefone = $payload['customer']['phone'] ?? null;
    } else {
        // Estrutura antiga
        $clienteNome = $payload['cliente_nome'] ?? null;
        $clienteEmail = $payload['cliente_email'] ?? null;
        $clienteDocumento = $payload['cliente_documento'] ?? null;
        $clienteTelefone = null;
    }
    
    // Extrai created_at (apenas estrutura antiga)
    $createdAt = $payload['created_at'] ?? null;
    
    // Valida se tem transactionId (obrigatório)
    if (!$transactionId) {
        logWebhook('Erro: transaction_id/transactionId/_id não encontrado no payload', [
            'payload_keys' => array_keys($payload),
            'payload_sample' => json_encode($payload)
        ]);
        http_response_code(400);
        echo json_encode(['error' => 'transaction_id, transactionId or _id is required']);
        exit;
    }
    
    // Lógica: verifica se o status indica pagamento confirmado
    // Inclui COMPLETED da nova API Railway (em maiúsculas)
    $paidStatuses = ['confirmado', 'pago', 'paid', 'completed', 'aprovado', 'approved', 'COMPLETED'];
    
    // Está pago APENAS se estiver na lista explícita de status pagos
    // Não considerar outros status como "canceled", "expired", "failed", etc. como pagos
    $isPaid = false;
    if ($status !== null) {
        // Verifica tanto em minúsculas quanto em maiúsculas
        $statusUpper = strtoupper($status);
        if (in_array($statusLower, $paidStatuses) || in_array($statusUpper, $paidStatuses)) {
            $isPaid = true;
        }
    }
    
    // Carrega transações existentes
    $transactionsFile = __DIR__ . '/transactions.json';
    $transactions = [];
    
    if (file_exists($transactionsFile)) {
        $transactions = json_decode(file_get_contents($transactionsFile), true) ?: [];
    }
    
    // Extrai ttclid de múltiplas fontes
    $ttclid = null;
    $ttclidSource = null;
    
    // 1. Tenta recuperar utmQuery salvo quando PIX foi criado
    $utmQueryFile = __DIR__ . '/utm_queries.json';
    if (file_exists($utmQueryFile)) {
        $utmQueries = json_decode(file_get_contents($utmQueryFile), true) ?: [];
        logWebhook('Tentando recuperar utmQuery salvo', [
            'transaction_id' => $transactionId,
            'arquivo_existe' => true,
            'chaves_disponiveis' => array_keys($utmQueries),
            'tem_transaction_id' => isset($utmQueries[$transactionId])
        ]);
        
        if (isset($utmQueries[$transactionId]['utmQuery'])) {
            $savedUtmQuery = $utmQueries[$transactionId]['utmQuery'];
            logWebhook('utmQuery encontrado no arquivo', [
                'transaction_id' => $transactionId,
                'utmQuery' => $savedUtmQuery
            ]);
            
            // Tenta extrair ttclid do utmQuery salvo
            $extractedTtclid = extractTtclidFromUtmQuery($savedUtmQuery);
            if ($extractedTtclid) {
                $ttclid = $extractedTtclid;
                $ttclidSource = 'utm_queries_json';
                logWebhook('ttclid extraído do utmQuery salvo', [
                    'transaction_id' => $transactionId,
                    'ttclid' => $ttclid
                ]);
            } else {
                logWebhook('ttclid NÃO encontrado no utmQuery salvo', [
                    'transaction_id' => $transactionId,
                    'utmQuery' => $savedUtmQuery
                ]);
            }
        } else {
            logWebhook('utmQuery NÃO encontrado para transaction_id', [
                'transaction_id' => $transactionId,
                'chaves_disponiveis' => array_keys($utmQueries)
            ]);
        }
    } else {
        logWebhook('Arquivo utm_queries.json não existe', [
            'transaction_id' => $transactionId,
            'caminho' => $utmQueryFile
        ]);
    }
    
    // 2. Tenta extrair diretamente do payload
    if (!$ttclid && isset($payload['ttclid']) && !empty($payload['ttclid'])) {
        $ttclid = $payload['ttclid'];
        $ttclidSource = 'payload_direto';
    }
    
    // 3. Tenta extrair do utmQuery (pode vir como JSON string ou query string)
    if (!$ttclid && isset($payload['utmQuery']) && !empty($payload['utmQuery'])) {
        $extractedTtclid = extractTtclidFromUtmQuery($payload['utmQuery']);
        if ($extractedTtclid) {
            $ttclid = $extractedTtclid;
            $ttclidSource = 'utmQuery';
        }
    }
    
    // 4. Tenta extrair do metadata.utmQuery (se existir)
    if (!$ttclid && isset($payload['metadata']['utmQuery']) && !empty($payload['metadata']['utmQuery'])) {
        $extractedTtclid = extractTtclidFromUtmQuery($payload['metadata']['utmQuery']);
        if ($extractedTtclid) {
            $ttclid = $extractedTtclid;
            $ttclidSource = 'metadata_utmQuery';
        }
    }
    
    // 5. Tenta extrair do utm (query string) - NOVA API RAILWAY
    if (!$ttclid && isset($payload['utm']) && is_string($payload['utm'])) {
        if (preg_match('/ttclid=([^&\s]+)/', $payload['utm'], $matches)) {
            $ttclid = urldecode($matches[1]);
            $ttclidSource = 'utm_query_string';
            logWebhook('ttclid extraído do utm (nova API Railway)', [
                'transaction_id' => $transactionId,
                'ttclid' => $ttclid
            ]);
        }
    }
    
    // 6. Recupera ttclid salvo da transação existente (se já foi salvo anteriormente)
    if (!$ttclid && isset($transactions[$transactionId]['ttclid']) && !empty($transactions[$transactionId]['ttclid'])) {
        $ttclid = $transactions[$transactionId]['ttclid'];
        $ttclidSource = 'transactions_json';
    }
    
    logWebhook('Processando webhook', [
        'transaction_id' => $transactionId,
        'vendor_id' => $vendorId,
        'status' => $status,
        'status_lower' => $statusLower,
        'valor' => $valor,
        'is_paid' => $isPaid,
        'cliente_nome' => $clienteNome,
        'motivo' => $isPaid ? 'Status está na lista de pagos' : 'Status não está na lista de pagos',
        'ttclid' => $ttclid,
        'ttclid_source' => $ttclidSource,
        'ttclid_encontrado' => !empty($ttclid)
    ]);
    
    // Atualiza ou adiciona transação usando transaction_id como chave
    // Salva ttclid quando transação é criada (mesmo que status seja "pendente")
    $transactions[$transactionId] = [
        'transaction_id' => $transactionId,
        'vendor_id' => $vendorId,
        'status' => $status,
        'status_lower' => $statusLower, // Salva também em minúsculas para facilitar busca
        'valor' => $valor,
        'amount' => $valor, // Mantém compatibilidade
        'descricao' => $descricao,
        'cliente_nome' => $clienteNome,
        'cliente_email' => $clienteEmail,
        'cliente_documento' => $clienteDocumento,
        'cliente_telefone' => $clienteTelefone ?? null, // Novo campo da API Railway
        'created_at' => $createdAt,
        'updated_at' => date('Y-m-d H:i:s'),
        'paid' => $isPaid,
        'ttclid' => $ttclid, // Salva ttclid junto com a transação
        'ttclid_source' => $ttclidSource, // Salva origem do ttclid para debug
        'payload' => $payload, // Guarda payload completo para referência
        'api_version' => isset($payload['_id']) || isset($payload['customer']) ? 'railway' : 'supabase' // Identifica qual API enviou
    ];
    
    file_put_contents($transactionsFile, json_encode($transactions, JSON_PRETTY_PRINT));
    
    logWebhook('Transação salva/atualizada', [
        'transaction_id' => $transactionId,
        'status' => $status,
        'paid' => $isPaid
    ]);
    
    // Aqui você pode adicionar ações adicionais quando o pagamento for confirmado:
    // Verificação extra: só dispara Purchase se status NÃO for "processando"
    if ($isPaid && $statusLower !== 'processando') {
        logWebhook('PAGAMENTO CONFIRMADO!', [
            'transaction_id' => $transactionId,
            'valor' => $valor,
            'cliente' => $clienteNome,
            'status' => $status,
            'status_lower' => $statusLower
        ]);
        
        // Nota: Evento Purchase do TikTok Pixel agora é disparado via navegador
        // quando o usuário acessa a página de confirmação de pagamento
    }
    
    // Exemplos de ações que você pode fazer:
    // 1. Enviar email de confirmação
    // 2. Atualizar banco de dados
    // 3. Notificar outros sistemas
    // 4. Processar reembolso automático
    
    // Resposta de sucesso para o webhook
    http_response_code(200);
    echo json_encode([
        'success' => true,
        'message' => 'Webhook recebido com sucesso',
        'transaction_id' => $transactionId,
        'status' => $status,
        'paid' => $isPaid
    ]);
    
} catch (Exception $e) {
    logWebhook('Erro ao processar webhook: ' . $e->getMessage(), [
        'trace' => $e->getTraceAsString()
    ]);
    
    http_response_code(500);
    echo json_encode([
        'error' => 'Internal server error',
        'message' => $e->getMessage()
    ]);
}

