<?php
/**
 * Endpoint para salvar utmQuery quando PIX é criado
 * 
 * Este endpoint recebe transactionId e utmQuery e salva em arquivo JSON
 * para ser recuperado depois no webhook
 */

header('Content-Type: application/json');
header('Access-Control-Allow-Origin: *');
header('Access-Control-Allow-Methods: POST');
header('Access-Control-Allow-Headers: Content-Type');

// Configurar timezone para horário de São Paulo (UTC-3)
date_default_timezone_set('America/Sao_Paulo');

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    http_response_code(405);
    echo json_encode(['error' => 'Method not allowed']);
    exit;
}

$input = json_decode(file_get_contents('php://input'), true);
$transactionId = $input['transactionId'] ?? null;
$utmQuery = $input['utmQuery'] ?? null;

if (!$transactionId || !$utmQuery) {
    http_response_code(400);
    echo json_encode(['error' => 'transactionId and utmQuery are required']);
    exit;
}

$file = __DIR__ . '/utm_queries.json';
$queries = [];

if (file_exists($file)) {
    $queries = json_decode(file_get_contents($file), true) ?: [];
}

$queries[$transactionId] = [
    'utmQuery' => $utmQuery,
    'savedAt' => date('Y-m-d H:i:s')
];

file_put_contents($file, json_encode($queries, JSON_PRETTY_PRINT));

echo json_encode(['success' => true, 'transactionId' => $transactionId]);

