/**
 * Módulo A - API Gateway (Node.js / Express)
 *
 * Unidad 3: se despliegan dos réplicas (gateway-1, gateway-2) detrás del
 * balanceador externo HAProxy. El gateway no se acopla a una instancia de B o
 * C: llama a los balanceadores internos (lb-interno-1 / lb-interno-2), que
 * distribuyen con Round Robin y retiran del pool las réplicas caídas.
 *
 * Tolerancia a fallos implementada aquí:
 *  - Timeouts por intento.
 *  - Reintentos con backoff exponencial + jitter, rotando entre balanceadores.
 *  - Circuit Breaker por servicio interno (CERRADO / ABIERTO / SEMI_ABIERTO).
 *  - Idempotencia: el gateway genera id_transaccion y fecha, por lo que un
 *    reintento no duplica la transacción ni la auditoría.
 *  - Auditoría diferida: si C no está disponible, la transacción ya confirmada
 *    se responde y la auditoría se reintenta en segundo plano.
 */
const express = require('express');
const crypto = require('crypto');
const http = require('http');
const os = require('os');

const app = express();
app.use(express.json({ limit: '100kb' }));
app.set('trust proxy', true);

const NODE_ID = process.env.NODE_ID || os.hostname();
const PUERTO = parseInt(process.env.PORT || '8080', 10);
const lista = (v, d) => (v || d).split(',').map((s) => s.trim()).filter(Boolean);

const B_URLS = lista(process.env.MODULO_B_URLS, 'http://lb-interno-1:5000,http://lb-interno-2:5000');
const C_URLS = lista(process.env.MODULO_C_URLS, 'http://lb-interno-1:6000,http://lb-interno-2:6000');
// nombre=url de la página de estadísticas CSV de cada HAProxy
const LB_STATS = lista(
  process.env.LB_STATS_URLS,
  'lb-externo=http://lb-externo:8404/stats;csv,lb-interno-1=http://lb-interno-1:8404/stats;csv,lb-interno-2=http://lb-interno-2:8404/stats;csv'
).map((par) => {
  const i = par.indexOf('=');
  return { nombre: par.slice(0, i), url: par.slice(i + 1) };
});

const TIMEOUT_MS = parseInt(process.env.TIMEOUT_MS || '6000', 10);
const MAX_INTENTOS = parseInt(process.env.MAX_INTENTOS || '4', 10);
const BACKOFF_BASE_MS = parseInt(process.env.BACKOFF_BASE_MS || '250', 10);
const CB_UMBRAL = parseInt(process.env.CB_UMBRAL_FALLOS || '5', 10);
const CB_APERTURA_MS = parseInt(process.env.CB_APERTURA_MS || '10000', 10);

const inicio = Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// Cliente HTTP (http.request nativo: fetch/undici bloquea el puerto 6000)
// ---------------------------------------------------------------------------
function httpJson(method, urlString, payload, timeoutMs = TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const data = payload === undefined ? null : JSON.stringify(payload);
    const headers = { Accept: 'application/json' };
    if (data !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(data);
    }
    const req = http.request(
      { hostname: url.hostname, port: url.port || 80, path: url.pathname + url.search, method, headers, agent: false },
      (resp) => {
        let raw = '';
        resp.setEncoding('utf8');
        resp.on('data', (c) => { raw += c; });
        resp.on('end', () => {
          let body = raw;
          try { body = raw ? JSON.parse(raw) : null; } catch (_) { /* texto plano (CSV) */ }
          resolve({ status: resp.statusCode, headers: resp.headers, body, raw });
        });
      }
    );
    req.on('error', (e) => reject(Object.assign(new Error(e.message), { retryable: true })));
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error(`timeout ${timeoutMs}ms`), { retryable: true })));
    if (data !== null) req.write(data);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Circuit Breaker
// ---------------------------------------------------------------------------
class CircuitBreaker {
  constructor(nombre) {
    this.nombre = nombre;
    this.estado = 'CERRADO';
    this.fallos = 0;
    this.abiertoHasta = 0;
    this.pruebaEnCurso = false;
    this.aperturas = 0;
    this.ultimoCambio = new Date().toISOString();
    this.ultimoError = null;
  }

  _cambiar(estado) {
    if (this.estado !== estado) {
      console.log(`[${NODE_ID}] Circuit breaker ${this.nombre}: ${this.estado} -> ${estado}`);
      this.estado = estado;
      this.ultimoCambio = new Date().toISOString();
    }
  }

  async ejecutar(fn) {
    if (this.estado === 'ABIERTO') {
      if (Date.now() < this.abiertoHasta) {
        throw Object.assign(new Error(`Circuit breaker ${this.nombre} ABIERTO`), { circuitoAbierto: true });
      }
      this._cambiar('SEMI_ABIERTO');
    }
    if (this.estado === 'SEMI_ABIERTO') {
      if (this.pruebaEnCurso) {
        throw Object.assign(new Error(`Circuit breaker ${this.nombre} SEMI_ABIERTO (prueba en curso)`), { circuitoAbierto: true });
      }
      this.pruebaEnCurso = true;
    }
    try {
      const r = await fn();
      this.fallos = 0;
      this._cambiar('CERRADO');
      return r;
    } catch (e) {
      if (e.retryable !== false) {
        this.fallos += 1;
        this.ultimoError = e.message;
        if (this.estado === 'SEMI_ABIERTO' || this.fallos >= CB_UMBRAL) {
          this.abiertoHasta = Date.now() + CB_APERTURA_MS;
          this.aperturas += 1;
          this._cambiar('ABIERTO');
        }
      }
      throw e;
    } finally {
      this.pruebaEnCurso = false;
    }
  }

  snapshot() {
    return {
      estado: this.estado,
      fallos_consecutivos: this.fallos,
      aperturas: this.aperturas,
      ultimo_cambio: this.ultimoCambio,
      ultimo_error: this.ultimoError,
    };
  }
}

const breakers = { modulo_b: new CircuitBreaker('modulo_b'), modulo_c: new CircuitBreaker('modulo_c') };
const URLS = { modulo_b: B_URLS, modulo_c: C_URLS };
let rr = 0;

/**
 * Llama a un servicio interno a través de los balanceadores internos con
 * reintentos (backoff exponencial + jitter) y circuit breaker.
 */
async function llamarServicio(servicio, method, path, payload, opciones = {}) {
  const urls = URLS[servicio];
  const offset = rr++ % urls.length;
  // Las consultas de monitoreo no pasan por el circuit breaker (no deben
  // abrirlo ni quedar bloqueadas por él) y usan menos intentos.
  const maxIntentos = opciones.monitoreo ? 2 : MAX_INTENTOS;
  let intentos = 0;
  const ejecutarIntentos = async () => {
    let ultimo;
    for (let i = 0; i < maxIntentos; i++) {
      intentos = i + 1;
      const base = urls[(offset + i) % urls.length];
      try {
        const r = await httpJson(method, base + path, payload);
        if (r.status >= 500) {
          const detalle = r.body && (r.body.detail || r.body.error) ? (r.body.detail || r.body.error) : r.raw;
          throw Object.assign(new Error(`${servicio} respondió ${r.status}: ${String(detalle).slice(0, 200)}`), { retryable: true, status: r.status });
        }
        if (r.status >= 400) {
          // Error del cliente: no se reintenta ni cuenta para el circuit breaker.
          throw Object.assign(new Error(`${servicio} rechazó la solicitud (${r.status})`), { retryable: false, status: r.status, body: r.body });
        }
        r.lb = base;
        return r;
      } catch (e) {
        ultimo = e;
        if (e.retryable === false) throw e;
        if (i < maxIntentos - 1) {
          await sleep(BACKOFF_BASE_MS * 2 ** i + Math.floor(Math.random() * 100));
        }
      }
    }
    throw ultimo;
  };
  const res = opciones.monitoreo ? await ejecutarIntentos() : await breakers[servicio].ejecutar(ejecutarIntentos);
  res.intentos = intentos;
  return res;
}

function codigoError(e) {
  if (e.circuitoAbierto) return 503;
  if (e.retryable === false && e.status) return e.status;
  if (e.status === 503) return 503;
  return 502;
}

// ---------------------------------------------------------------------------
// Auditoría diferida (si C falla después de confirmar en B)
// ---------------------------------------------------------------------------
const pendientes = new Map();

function programarAuditoria(evento, intento = 1) {
  pendientes.set(evento.id_transaccion, { evento, intento });
  const espera = Math.min(1000 * 2 ** (intento - 1), 30000);
  setTimeout(async () => {
    try {
      await llamarServicio('modulo_c', 'POST', '/eventos', evento);
      pendientes.delete(evento.id_transaccion);
      console.log(`[${NODE_ID}] Auditoría diferida registrada: ${evento.id_transaccion}`);
    } catch (e) {
      if (intento < 10) programarAuditoria(evento, intento + 1);
      else console.error(`[${NODE_ID}] Auditoría descartada tras 10 intentos: ${evento.id_transaccion}`);
    }
  }, espera).unref();
}

// ---------------------------------------------------------------------------
// Rutas
// ---------------------------------------------------------------------------
app.use((req, res, next) => {
  res.set('X-Gateway-Node', NODE_ID);
  next();
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok', nodo: NODE_ID, uptime_s: Math.round((Date.now() - inicio) / 1000) });
});
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', nodo: NODE_ID, uptime_s: Math.round((Date.now() - inicio) / 1000) });
});

app.post('/api/transacciones', async (req, res) => {
  const t0 = Date.now();
  const { cuenta_origen, monto, tipo } = req.body || {};

  if (!cuenta_origen || typeof cuenta_origen !== 'string' || typeof monto !== 'number' || !(monto > 0) || !tipo || typeof tipo !== 'string') {
    return res.status(400).json({
      error: 'Payload inválido. Se requiere cuenta_origen (string), monto (number > 0) y tipo (string).',
      nodos: { gateway: NODE_ID },
    });
  }

  const id_transaccion = UUID_RE.test(req.body.id_transaccion || '') ? req.body.id_transaccion : crypto.randomUUID();
  const fecha_creacion = new Date().toISOString();

  let respB;
  try {
    respB = await llamarServicio('modulo_b', 'POST', '/transacciones', { id_transaccion, cuenta_origen, monto, tipo, fecha_creacion });
  } catch (e) {
    console.error(`[${NODE_ID}] Error Módulo B: ${e.message}`);
    return res.status(codigoError(e)).json({
      error: 'No fue posible registrar la transacción',
      detalle: e.message,
      circuit_breaker: breakers.modulo_b.estado,
      nodos: { gateway: NODE_ID },
      latencia_ms: Date.now() - t0,
    });
  }
  const dataB = respB.body;

  const rawString = `${dataB.id_transaccion}-${cuenta_origen}-${monto}-${tipo}-${fecha_creacion}`;
  const evento = {
    id_transaccion: dataB.id_transaccion,
    cuenta_origen,
    tipo_operacion: tipo,
    monto,
    hash_operacion: crypto.createHash('sha256').update(rawString).digest('hex'),
    origen_ip: req.ip || req.socket.remoteAddress || 'desconocido',
    nodo_origen: NODE_ID,
    nodo_transaccional: dataB.nodo_b,
    timestamp_llegada: fecha_creacion,
  };

  let dataC;
  let intentosC = 0;
  try {
    const respC = await llamarServicio('modulo_c', 'POST', '/eventos', evento);
    dataC = respC.body;
    intentosC = respC.intentos;
  } catch (e) {
    console.error(`[${NODE_ID}] Auditoría pendiente (${e.message})`);
    programarAuditoria(evento);
    dataC = { estado_auditoria: 'PENDIENTE', detalle: e.message, hash_operacion: evento.hash_operacion };
  }

  return res.status(200).json({
    mensaje: dataC.estado_auditoria === 'REGISTRADO'
      ? 'Transacción procesada y auditada exitosamente'
      : 'Transacción confirmada; auditoría en cola de reintento',
    transaccion: dataB,
    auditoria: dataC,
    nodos: {
      gateway: NODE_ID,
      modulo_b: dataB.nodo_atendio || dataB.nodo_b,
      postgres: dataB.pg_nodo,
      particion_pg: dataB.particion_pg,
      modulo_c: dataC.nodo_c || null,
      particion_mongo: dataC.coleccion || null,
    },
    reintentos: { modulo_b: respB.intentos - 1, modulo_c: Math.max(intentosC - 1, 0) },
    latencia_ms: Date.now() - t0,
  });
});

async function proxyGet(servicio, path, res) {
  try {
    const r = await llamarServicio(servicio, 'GET', path);
    res.json(Object.assign({ gateway: NODE_ID }, r.body));
  } catch (e) {
    res.status(codigoError(e)).json({ error: e.message, gateway: NODE_ID });
  }
}

const limite = (q) => Math.min(Math.max(parseInt(q, 10) || 50, 1), 500);

app.get('/api/transacciones', (req, res) => {
  const cuenta = req.query.cuenta ? `&cuenta=${encodeURIComponent(req.query.cuenta)}` : '';
  proxyGet('modulo_b', `/transacciones?limit=${limite(req.query.limit)}${cuenta}`, res);
});
app.get('/api/auditoria', (req, res) => proxyGet('modulo_c', `/eventos?limit=${limite(req.query.limit)}`, res));

app.get('/api/stats', async (req, res) => {
  const [b, c] = await Promise.allSettled([
    llamarServicio('modulo_b', 'GET', '/stats', undefined, { monitoreo: true }),
    llamarServicio('modulo_c', 'GET', '/stats', undefined, { monitoreo: true }),
  ]);
  res.json({
    gateway: NODE_ID,
    transacciones: b.status === 'fulfilled' ? b.value.body : { error: b.reason.message },
    auditoria: c.status === 'fulfilled' ? c.value.body : { error: c.reason.message },
  });
});

app.get('/api/integridad', async (req, res) => {
  const prefijo = String(req.query.prefijo || '');
  if (!prefijo) return res.status(400).json({ error: 'prefijo requerido' });
  const q = `/integridad?prefijo=${encodeURIComponent(prefijo)}`;
  const mon = { monitoreo: true };
  const [b, c] = await Promise.allSettled([llamarServicio('modulo_b', 'GET', q, undefined, mon), llamarServicio('modulo_c', 'GET', q, undefined, mon)]);
  res.json({
    gateway: NODE_ID,
    prefijo,
    postgres: b.status === 'fulfilled' ? b.value.body : { error: b.reason.message },
    mongo: c.status === 'fulfilled' ? c.value.body : { error: c.reason.message },
    auditorias_pendientes_en_este_gateway: pendientes.size,
  });
});

// ---------------------------------------------------------------------------
// Estado del clúster (Health Dashboard)
// ---------------------------------------------------------------------------
function parsearCsvHaproxy(csv) {
  const lineas = String(csv || '').split('\n').filter((l) => l.trim());
  if (!lineas.length) return [];
  const cab = lineas[0].replace(/^#\s*/, '').split(',');
  const idx = (n) => cab.indexOf(n);
  const backends = {};
  for (const l of lineas.slice(1)) {
    const c = l.split(',');
    const px = c[idx('pxname')];
    const sv = c[idx('svname')];
    if (px === 'stats' || sv === 'FRONTEND' || px.startsWith('fe_')) continue;
    backends[px] = backends[px] || { backend: px, estado: 'DESCONOCIDO', servidores: [] };
    if (sv === 'BACKEND') {
      backends[px].estado = c[idx('status')];
      continue;
    }
    backends[px].servidores.push({
      nombre: sv,
      estado: c[idx('status')],
      check: c[idx('check_status')],
      check_ms: Number(c[idx('check_duration')]) || null,
      ultimo_cambio_s: Number(c[idx('lastchg')]) || 0,
      peticiones_total: Number(c[idx('stot')]) || 0,
      sesiones_actuales: Number(c[idx('scur')]) || 0,
      fallos_check: Number(c[idx('chkfail')]) || 0,
      caidas: Number(c[idx('chkdown')]) || 0,
      tiempo_caido_s: Number(c[idx('downtime')]) || 0,
    });
  }
  return Object.values(backends);
}

async function recolectarEstado() {
  const mon = { monitoreo: true };
  const tareas = [
    llamarServicio('modulo_b', 'GET', '/cluster', undefined, mon),
    llamarServicio('modulo_c', 'GET', '/cluster', undefined, mon),
    llamarServicio('modulo_b', 'GET', '/stats', undefined, mon),
    llamarServicio('modulo_c', 'GET', '/stats', undefined, mon),
    ...LB_STATS.map((lb) => httpJson('GET', lb.url, undefined, 1500)),
  ];
  const [pg, mongo, statsB, statsC, ...lbs] = await Promise.allSettled(tareas);
  const ok = (r) => (r.status === 'fulfilled' ? r.value.body : null);

  const pgBody = ok(pg);
  const miembrosPg = (pgBody && pgBody.patroni && pgBody.patroni.members) || [];
  const mongoBody = ok(mongo);

  return {
    gateway: NODE_ID,
    timestamp: new Date().toISOString(),
    balanceadores: LB_STATS.map((lb, i) => ({
      nombre: lb.nombre,
      disponible: lbs[i].status === 'fulfilled' && lbs[i].value.status === 200,
      backends: lbs[i].status === 'fulfilled' ? parsearCsvHaproxy(lbs[i].value.raw) : [],
    })),
    postgres: {
      disponible: !!(pgBody && pgBody.patroni),
      lider: (miembrosPg.find((m) => m.role === 'leader' || m.role === 'master') || {}).name || null,
      miembros: miembrosPg.map((m) => ({
        nombre: m.name, rol: m.role, estado: m.state, host: m.host, timeline: m.timeline, lag: m.lag === undefined ? null : m.lag,
      })),
      etcd: (pgBody && pgBody.etcd) || [],
      error: pg.status === 'rejected' ? pg.reason.message : null,
    },
    mongo: {
      disponible: !!mongoBody,
      set: mongoBody ? mongoBody.set : null,
      primario: mongoBody ? mongoBody.primario || null : null,
      miembros: mongoBody ? (mongoBody.miembros || []).map((m) => ({
        nombre: m.name, estado: m.stateStr, salud: m.health, uptime_s: m.uptime, sync_desde: m.syncSourceHost || null,
      })) : [],
      error: mongo.status === 'rejected' ? mongo.reason.message : null,
    },
    estadisticas: { transacciones: ok(statsB), auditoria: ok(statsC) },
    circuit_breakers: { modulo_b: breakers.modulo_b.snapshot(), modulo_c: breakers.modulo_c.snapshot() },
    auditorias_pendientes: pendientes.size,
  };
}

app.get('/api/estado', async (req, res) => {
  try {
    res.json(await recolectarEstado());
  } catch (e) {
    res.status(500).json({ error: e.message, gateway: NODE_ID });
  }
});

// Versión clave=valor para los scripts de caos (fácil de procesar con grep).
app.get('/api/estado/resumen', async (req, res) => {
  let e;
  try {
    e = await recolectarEstado();
  } catch (err) {
    return res.status(500).type('text/plain').send(`error=${err.message}\n`);
  }
  const l = [`gateway=${NODE_ID}`, `pg_lider=${e.postgres.lider || ''}`, `mongo_primario=${e.mongo.primario || ''}`];
  for (const m of e.postgres.miembros) l.push(`pg.${m.nombre}=${m.rol}|${m.estado}|lag=${m.lag}|tl=${m.timeline}`);
  for (const m of e.postgres.etcd) l.push(`etcd.${m.nombre}=${m.sano ? 'ok' : 'caido'}`);
  for (const m of e.mongo.miembros) l.push(`mongo.${m.nombre}=${m.estado}|${m.salud}`);
  for (const lb of e.balanceadores) {
    l.push(`lb.${lb.nombre}=${lb.disponible ? 'ok' : 'caido'}`);
    for (const b of lb.backends) for (const s of b.servidores) {
      l.push(`srv.${lb.nombre}.${b.backend}.${s.nombre}=${s.estado}|stot=${s.peticiones_total}`);
    }
  }
  l.push(`cb.modulo_b=${e.circuit_breakers.modulo_b.estado}`, `cb.modulo_c=${e.circuit_breakers.modulo_c.estado}`);
  l.push(`auditorias_pendientes=${e.auditorias_pendientes}`);
  const t = e.estadisticas.transacciones;
  const a = e.estadisticas.auditoria;
  l.push(`pg_total=${t ? t.total : ''}`, `mongo_total=${a ? a.total : ''}`);
  res.type('text/plain').send(l.join('\n') + '\n');
});

app.use((req, res) => res.status(404).json({ error: 'Ruta no encontrada', gateway: NODE_ID }));

const server = app.listen(PUERTO, '0.0.0.0', () => {
  console.log(`Módulo A (API Gateway ${NODE_ID}) escuchando en puerto ${PUERTO}`);
  console.log(`  Módulo B vía: ${B_URLS.join(', ')}`);
  console.log(`  Módulo C vía: ${C_URLS.join(', ')}`);
});
server.keepAliveTimeout = 65000;

process.on('SIGTERM', () => server.close(() => process.exit(0)));
