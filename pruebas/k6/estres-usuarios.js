// Escenario 4 - Estrés por demanda de usuarios.
// Usuarios virtuales que se comportan como operadores de la consola:
// leen el dashboard (estado del clúster + historial) y generan escrituras.
//
//   PERFIL=progresivo  (defecto) escalones de 25 a 400 VUs para encontrar el
//                      punto de quiebre. Cada escalón se etiqueta (etapa) y el
//                      resumen muestra error y p95 por etapa.
//   PERFIL=entregable2 perfil planificado en el 2º entregable: rampa de 2 min
//                      a 200 VUs, 3 min de estabilización y picos de 30 s
//                      cada 2 min (10 min en total).
import http from 'k6/http';
import { check, group, sleep } from 'k6';
import exec from 'k6/execution';
import { BASE_URL, crearTransaccion, umbralesDistribucion, resumen, TREND_STATS } from './lib.js';

const PERFIL = __ENV.PERFIL || 'progresivo';

const PERFILES = {
  progresivo: [
    { duration: '1m', target: 25 },
    { duration: '1m', target: 50 },
    { duration: '1m', target: 100 },
    { duration: '1m', target: 150 },
    { duration: '1m', target: 200 },
    { duration: '1m', target: 300 },
    { duration: '1m', target: 400 },
    { duration: '30s', target: 0 },
  ],
  entregable2: [
    { duration: '2m', target: 200 },
    { duration: '3m', target: 200 },
    { duration: '30s', target: 300 },
    { duration: '1m30s', target: 200 },
    { duration: '30s', target: 300 },
    { duration: '1m30s', target: 200 },
    { duration: '1m', target: 0 },
  ],
};
const ETAPAS = PERFILES[PERFIL] || PERFILES.progresivo;

const aSeg = (d) => {
  const re = /(\d+)(ms|s|m|h)/g;
  const unidades = { ms: 0.001, s: 1, m: 60, h: 3600 };
  let s = 0;
  let m;
  while ((m = re.exec(d)) !== null) s += Number(m[1]) * unidades[m[2]];
  return s;
};
const LIMITES = [];
ETAPAS.reduce((acc, e) => { LIMITES.push(acc + aSeg(e.duration)); return acc + aSeg(e.duration); }, 0);

function etapaActual() {
  const t = exec.instance.currentTestRunDuration / 1000;
  const i = LIMITES.findIndex((l) => t < l);
  const idx = i === -1 ? ETAPAS.length - 1 : i;
  return `${idx + 1}-${ETAPAS[idx].target}vu`;
}

const umbralesEtapa = {};
ETAPAS.forEach((e, i) => {
  const et = `${i + 1}-${e.target}vu`;
  umbralesEtapa[`http_req_failed{etapa:${et}}`] = ['rate>=0'];
  umbralesEtapa[`http_req_duration{etapa:${et}}`] = ['p(95)>=0'];
});

export const options = {
  scenarios: {
    usuarios: { executor: 'ramping-vus', startVUs: 0, stages: ETAPAS, gracefulRampDown: '20s' },
  },
  thresholds: Object.assign({
    http_req_failed: ['rate<0.10'],
    http_req_duration: ['p(95)<2000'],
  }, umbralesEtapa, umbralesDistribucion()),
  summaryTrendStats: TREND_STATS,
};

export default function () {
  const etapa = etapaActual();
  const tags = { etapa };
  group('dashboard (lecturas)', () => {
    const r1 = http.get(`${BASE_URL}/api/estado`, { tags: Object.assign({ op: 'lectura_estado' }, tags), timeout: '20s' });
    const r2 = http.get(`${BASE_URL}/api/transacciones?limit=20`, { tags: Object.assign({ op: 'lectura_historial' }, tags), timeout: '20s' });
    check(r1, { 'estado 200': (r) => r.status === 200 });
    check(r2, { 'historial 200': (r) => r.status === 200 });
  });
  group('escritura transaccional', () => {
    crearTransaccion(tags);
  });
  sleep(1 + Math.random());
}

export const handleSummary = resumen(`estres-${PERFIL}`);
