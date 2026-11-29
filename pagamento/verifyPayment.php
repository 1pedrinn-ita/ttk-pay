<?php
/**
 * Endpoint para verificação de status de pagamento via polling
 * 
 * Este endpoint é chamado periodicamente pelo frontend para verificar
 * se o pagamento foi confirmado
 */

header('Content-Type: application/json');
header('Access-Control-Allow-Origin: *');
header('Access-Control-Allow-Methods: POST, OPTIONS');
header('Access-Control-Allow-Headers: Content-Type');

// Configurar timezone para horário de São Paulo (UTC-3)
date_default_timezone_set('America/Sao_Paulo');

// Trata requisições OPTIONS (CORS preflight)
if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') {
    http_response_code(200);
    exit;
}

// Verifica se é uma requisição POST
if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    http_response_code(405);
    echo json_encode(['error' => 'Method not allowed']);
    exit;
}

// Lê o corpo da requisição
$rawInput = file_get_contents('php://input');
$data = json_decode($rawInput, true);

// Valida se o JSON foi decodificado corretamente
if (json_last_error() !== JSON_ERROR_NONE) {
    http_response_code(400);
    echo json_encode(['error' => 'Invalid JSON']);
    exit;
}

// Extrai o ID da transação
$transactionId = $data['id'] ?? null;
$paymentId = $data['payment_id'] ?? null;

if (!$transactionId && !$paymentId) {
    http_response_code(400);
    echo json_encode(['error' => 'Transaction ID or Payment ID required']);
    exit;
}

try {
    // Tenta buscar do arquivo de transações (gerado pelo webhook)
    $transactionsFile = __DIR__ . '/transactions.json';
    $transactions = [];
    
    if (file_exists($transactionsFile)) {
        $transactions = json_decode(file_get_contents($transactionsFile), true) ?: [];
    }
    
    // Busca a transação pelo ID
    // Prioriza transaction_id (formato esperado: TXN-xxx)
    $transaction = null;
    $searchKey = $transactionId ?: $paymentId;
    
    if (!$searchKey) {
        http_response_code(400);
        echo json_encode(['error' => 'Transaction ID or Payment ID required']);
        exit;
    }
    
    // Busca direto pela chave (transaction_id é a chave no arquivo)
    if (isset($transactions[$searchKey])) {
        $transaction = $transactions[$searchKey];
    } else {
        // Tenta encontrar por transaction_id ou payment_id dentro dos valores
        foreach ($transactions as $key => $tx) {
            if (($tx['transaction_id'] ?? null) == $searchKey || 
                ($tx['payment_id'] ?? null) == $searchKey ||
                $key == $searchKey) {
                $transaction = $tx;
                break;
            }
        }
    }
    
    // Se não encontrou no arquivo local, tenta consultar a API Supabase diretamente
    if (!$transaction) {
        $transaction = checkPaymentViaAPI($transactionId, $paymentId);
    }
    
    if ($transaction) {
        // Determina o status
        $status = isset($transaction['status']) ? strtolower(trim($transaction['status'])) : 'pending';
        
        // Se já tem flag 'paid' no registro, usa ela (mais confiável)
        $isPaid = false;
        if (isset($transaction['paid'])) {
            $isPaid = (bool)$transaction['paid'];
        } else {
            // Se não tem flag 'paid', verifica pelo status usando a mesma lógica do webhook
            // Está pago APENAS se estiver na lista explícita de status pagos
            // Inclui COMPLETED da nova API Railway
            $paidStatuses = ['confirmado', 'pago', 'paid', 'completed', 'aprovado', 'approved', 'COMPLETED'];
            $statusUpper = strtoupper($status);
            if ($status !== null && (in_array($status, $paidStatuses) || in_array($statusUpper, $paidStatuses))) {
                $isPaid = true;
            }
        }
        
        // Mapeia status para formato esperado pelo frontend
        // Se está pago, sempre retorna 'paid'
        if ($isPaid) {
            $mappedStatus = 'paid';
        } else {
            $statusMap = [
                'pendente' => 'pending',
                'pending' => 'pending',
                'waiting_payment' => 'pending',
                'canceled' => 'canceled',
                'refunded' => 'refunded'
            ];
            $mappedStatus = $statusMap[$status] ?? $status;
        }
        
        http_response_code(200);
        echo json_encode([
            'success' => true,
            'status' => $mappedStatus,
            'paid' => $isPaid,
            'transaction' => [
                'id' => $transaction['transaction_id'] ?? null,
                'transaction_id' => $transaction['transaction_id'] ?? null,
                'payment_id' => $transaction['payment_id'] ?? null,
                'status' => $mappedStatus,
                'valor' => $transaction['valor'] ?? $transaction['amount'] ?? null,
                'amount' => $transaction['valor'] ?? $transaction['amount'] ?? null,
                'updated_at' => $transaction['updated_at'] ?? null
            ]
        ]);
    } else {
        // Transação não encontrada - ainda pendente
        http_response_code(200);
        echo json_encode([
            'success' => true,
            'status' => 'pending',
            'paid' => false,
            'message' => 'Transaction not found or still pending'
        ]);
    }
    
} catch (Exception $e) {
    http_response_code(500);
    echo json_encode([
        'error' => 'Internal server error',
        'message' => $e->getMessage()
    ]);
}

/**
 * Consulta o status do pagamento diretamente na API Railway
 * 
 * @param string|null $transactionId
 * @param string|null $paymentId (não usado na nova API, mantido para compatibilidade)
 * @return array|null
 */
function checkPaymentViaAPI($transactionId = null, $paymentId = null) {
    if (!$transactionId) {
        return null;
    }

    // Detecta se está em localhost/dev ou produção
    $isLocalhost = in_array($_SERVER['HTTP_HOST'] ?? '', ['localhost', '127.0.0.1', 'localhost:3000', 'localhost:8000']);
    
    // Usa função local do Netlify se em produção, ou tenta chamar diretamente se localhost
    if ($isLocalhost) {
        // Em localhost, fallback para arquivo de transações
        return null;
    }

    // Em produção, a função Netlify é chamada pelo frontend via JavaScript
    // Este arquivo é um fallback que pode ser chamado do backend se necessário
    // Por enquanto, apenas retorna null para que o frontend faça a verificação
    return null;
}

