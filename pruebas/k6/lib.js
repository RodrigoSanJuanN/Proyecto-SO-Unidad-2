// Utilidades comunes para los escenarios k6.
import http from 'k6/http';
import { check } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';
import { textSummary } from 'https://jslib.k6.io/k6-summary/0.0.2/index.js';

export const BASE_URL = __ENV.BASE_URL || 'http://lb-externo:8080';
export const RUN_ID = __ENV.RUN_ID || `K6${Date.now()}`;

export const txOk = new Counter('tx_ok');
export const txError = new Counter('tx_error');
export const tx5xx = new Rate('tx_5xx');
export const txLatencia = new Trend('tx_latencia', true);
export const txReintentos = new Counter('tx_reintentos_internos');
export const repartoGateway = new Counter('reparto_gateway');
export const repartoB = new Counter('reparto_modulo_b');
export const repartoC = new Counter('reparto_modulo_c');
export const repartoPg = new Counter('reparto_postgres');

const TIPOS = ['TRANSFERENCIA', 'DEPOSITO', 'RETIRO', 'PAGO'];
const HEADERS = { headers: { 'Content-Type': 'application/json' }, timeout: '20s' };

/** Envía una transacción y registra métricas y qué réplicas la atendieron. */
export function crearTransaccion(tags = {}) {
  const payload = JSON.stringify({
    cuenta_origen: `${RUN_ID}-${__VU}-${__ITER}`,
    monto: Math.round(Math.random() * 99000 + 100) / 100,
    tipo: TIPOS[Math.floor(Math.random() * TIPOS.length)],
  });
  const res = http.post(`${BASE_URL}/api/transacciones`, payload, Object.assign({ tags: Object.assign({ op: 'escritura' }, tags) }, HEADERS));
  const ok = check(res, {
    'tx status 200': (r) => r.status === 200,
    'tx con id': (r) => !!(r.json('transaccion.id_transaccion')),
  });
  txLatencia.add(res.timings.duration, tags);
  tx5xx.add(res.status >= 500 || res.status === 0, tags);
  if (ok) {
    txOk.add(1, tags);
    const n = res.json('nodos') || {};
    repartoGateway.add(1, { nodo: String(n.gateway) });
    repartoB.add(1, { nodo: String(n.modulo_b) });
    repartoPg.add(1, { nodo: String(n.postgres) });
    if (n.modulo_c) repartoC.add(1, { nodo: String(n.modulo_c) });
    const re = res.json('reintentos') || {};
    txReintentos.add((re.modulo_b || 0) + (re.modulo_c || 0));
  } else {
    txError.add(1, tags);
  }
  return res;
}

/** Submétricas por réplica para que el resumen muestre la distribución de carga. */
export function umbralesDistribucion() {
  const t = {};
  for (const g of ['gateway-1', 'gateway-2']) t[`reparto_gateway{nodo:${g}}`] = ['count>=0'];
  for (const i of [1, 2, 3]) {
    t[`reparto_modulo_b{nodo:modulo-b-${i}}`] = ['count>=0'];
    t[`reparto_modulo_c{nodo:modulo-c-${i}}`] = ['count>=0'];
  }
  for (const p of ['pg-1', 'pg-2']) t[`reparto_postgres{nodo:${p}}`] = ['count>=0'];
  return t;
}

export const TREND_STATS = ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'];

/**
 * handleSummary: imprime el resumen estándar y además guarda
 *   /resultados/<nombre>-<RUN_ID>.json  (resumen completo)
 *   /resultados/<nombre>-<RUN_ID>.txt   (métricas planas clave=valor, para los scripts)
 */
export function resumen(nombre) {
  return (data) => {
    const plano = [`run_id=${RUN_ID}`];
    for (const [metrica, m] of Object.entries(data.metrics)) {
      for (const [k, v] of Object.entries(m.values || {})) plano.push(`${metrica}.${k}=${v}`);
    }
    const base = `/resultados/${nombre}-${RUN_ID}`;
    return {
      stdout: textSummary(data, { indent: ' ', enableColors: true }),
      [`${base}.json`]: JSON.stringify(data, null, 2),
      [`${base}.txt`]: plano.join('\n') + '\n',
    };
  };
}
