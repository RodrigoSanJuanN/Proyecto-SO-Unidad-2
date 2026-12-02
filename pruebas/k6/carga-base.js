// Carga constante de escrituras. Se usa como LÍNEA BASE y como tráfico
// activo de fondo durante las pruebas de caos (caída de nodos / red).
//   RATE      transacciones por segundo (defecto 20)
//   DURACION  duración (defecto 2m)
import { crearTransaccion, umbralesDistribucion, resumen, TREND_STATS } from './lib.js';

const RATE = parseInt(__ENV.RATE || '20', 10);
const DURACION = __ENV.DURACION || '2m';
const NOMBRE = __ENV.NOMBRE || 'carga-base';

export const options = {
  scenarios: {
    carga_constante: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: DURACION,
      preAllocatedVUs: Math.max(20, RATE * 2),
      maxVUs: Math.max(100, RATE * 10),
    },
  },
  thresholds: Object.assign({
    http_req_failed: ['rate<0.05'],
    tx_latencia: ['p(95)<1000', 'p(99)<3000'],
  }, umbralesDistribucion()),
  summaryTrendStats: TREND_STATS,
};

export default function () {
  crearTransaccion();
}

export const handleSummary = resumen(NOMBRE);
