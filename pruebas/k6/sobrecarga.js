// Escenario 3 - Sobrecarga de transacciones.
// Envío sostenido de un alto volumen de escrituras concurrentes para saturar
// los pools de conexiones y la replicación (PostgreSQL síncrono + Mongo
// w:majority). Todas las cuentas llevan el prefijo RUN_ID para verificar
// después la integridad (sin pérdida de transacciones confirmadas).
//   MAX_RATE  tasa objetivo máxima en tx/s (defecto 150)
import { crearTransaccion, umbralesDistribucion, resumen, TREND_STATS } from './lib.js';

const MAX = parseInt(__ENV.MAX_RATE || '150', 10);

export const options = {
  scenarios: {
    sobrecarga: {
      executor: 'ramping-arrival-rate',
      startRate: 10,
      timeUnit: '1s',
      preAllocatedVUs: 200,
      maxVUs: 1000,
      stages: [
        { target: Math.round(MAX / 3), duration: '30s' },
        { target: MAX, duration: '1m' },
        { target: MAX, duration: '2m' },
        { target: Math.round(MAX * 1.5), duration: '30s' },
        { target: Math.round(MAX * 1.5), duration: '1m' },
        { target: 0, duration: '30s' },
      ],
    },
  },
  thresholds: Object.assign({
    tx_5xx: ['rate<0.05'],
    tx_latencia: ['p(95)<2000'],
  }, umbralesDistribucion()),
  summaryTrendStats: TREND_STATS,
};

export default function () {
  crearTransaccion();
}

export const handleSummary = resumen('sobrecarga');
