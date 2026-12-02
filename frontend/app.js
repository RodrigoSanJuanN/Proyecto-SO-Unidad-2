/* Nexo Bank Ops Center - SPA en JavaScript vanilla.
 * Cliente oficial (operación de transacciones) y panel de monitoreo del
 * sistema distribuido. Consume la API del gateway a través del balanceador
 * externo (misma URL de origen, ruta /api/...). */
(() => {
  'use strict';

  const API = '/api';
  const POLL_ESTADO_MS = 2000;
  const POLL_DATOS_MS = 3000;
  const VENTANA_METRICAS_MS = 60000;
  const CLAVE_EVENTOS = 'nexo_eventos_v1';

  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v === null || v === undefined ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const corto = (s, n = 8) => (s ? String(s).slice(0, n) + '…' : '');
  const hora = (iso) => (iso ? new Date(iso).toLocaleTimeString('es-CL', { hour12: false }) : '');
  const fechaHora = (iso) => (iso ? new Date(iso).toLocaleString('es-CL', { hour12: false }) : '');

  // --------------------------------------------------------------- Router ---
  function mostrarVista() {
    const vista = (location.hash || '#dashboard').slice(1);
    document.querySelectorAll('.vista').forEach((v) => v.classList.toggle('activa', v.id === `vista-${vista}`));
    document.querySelectorAll('nav a').forEach((a) => a.classList.toggle('activo', a.dataset.vista === vista));
  }
  window.addEventListener('hashchange', mostrarVista);

  // --------------------------------------------------- Métricas cliente ---
  const muestras = []; // {t, ms, ok}
  function registrarMuestra(ms, ok) {
    const ahora = Date.now();
    muestras.push({ t: ahora, ms, ok });
    while (muestras.length && muestras[0].t < ahora - VENTANA_METRICAS_MS) muestras.shift();
  }
  function percentil(valores, p) {
    if (!valores.length) return null;
    const v = [...valores].sort((a, b) => a - b);
    return v[Math.min(v.length - 1, Math.ceil((p / 100) * v.length) - 1)];
  }

  async function api(method, path, body) {
    const t0 = performance.now();
    let resp;
    try {
      resp = await fetch(API + path, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
        cache: 'no-store',
      });
    } catch (e) {
      return { ok: false, status: 0, ms: performance.now() - t0, data: { error: e.message }, gateway: null };
    }
    let data = null;
    try { data = await resp.json(); } catch (_) { /* sin cuerpo */ }
    return { ok: resp.ok, status: resp.status, ms: performance.now() - t0, data, gateway: resp.headers.get('X-Gateway-Node') };
  }

  // -------------------------------------------------------------- Eventos ---
  let eventos = [];
  try { eventos = JSON.parse(localStorage.getItem(CLAVE_EVENTOS) || '[]'); } catch (_) { eventos = []; }

  function agregarEvento(tipo, nivel, texto) {
    eventos.unshift({ t: new Date().toISOString(), tipo, nivel, texto });
    eventos = eventos.slice(0, 400);
    localStorage.setItem(CLAVE_EVENTOS, JSON.stringify(eventos));
    pintarEventos();
  }

  function pintarEventos() {
    const filtro = $('filtro-eventos').value;
    const lista = eventos.filter((e) => !filtro || e.tipo === filtro);
    $('timeline').innerHTML = lista.length
      ? lista.map((e) => `<li><span class="hora">${esc(fechaHora(e.t))}</span><span class="etiqueta ${esc(e.nivel)}">${esc(e.tipo.toUpperCase())}</span><span>${esc(e.texto)}</span></li>`).join('')
      : '<li class="vacio">Sin eventos registrados.</li>';
    $('eventos-recientes').innerHTML = eventos.length
      ? eventos.slice(0, 8).map((e) => `<li><span class="etiqueta ${esc(e.nivel)}">${esc(hora(e.t))}</span> ${esc(e.texto)}</li>`).join('')
      : '<li class="vacio">Sin eventos.</li>';
  }
  $('filtro-eventos').addEventListener('change', pintarEventos);
  $('btn-limpiar').addEventListener('click', () => { eventos = []; localStorage.removeItem(CLAVE_EVENTOS); pintarEventos(); });

  // ------------------------------------------ Detección de cambios (diff) ---
  let previo = null;
  const cbPorGateway = {};
  let gatewayCaido = false;

  function snapshot(e) {
    const s = { servidores: {}, pgLider: e.postgres.lider, pgMiembros: {}, mongoPrimario: e.mongo.primario, mongoMiembros: {}, etcd: {}, lbs: {} };
    for (const lb of e.balanceadores) {
      s.lbs[lb.nombre] = lb.disponible;
      for (const b of lb.backends) for (const sv of b.servidores) {
        s.servidores[`${lb.nombre}/${sv.nombre}`] = sv.estado.startsWith('UP') ? 'UP' : sv.estado.split(' ')[0];
      }
    }
    for (const m of e.postgres.miembros) s.pgMiembros[m.nombre] = `${m.rol}/${m.estado}`;
    for (const m of e.mongo.miembros) s.mongoMiembros[m.nombre] = m.estado;
    for (const m of e.postgres.etcd) s.etcd[m.nombre] = m.sano;
    return s;
  }

  function detectarCambios(e) {
    const s = snapshot(e);
    // Circuit breakers (estado propio de cada gateway)
    for (const [svc, cb] of Object.entries(e.circuit_breakers)) {
      const k = `${e.gateway}/${svc}`;
      if (cbPorGateway[k] && cbPorGateway[k].estado !== cb.estado) {
        agregarEvento('circuito', cb.estado === 'CERRADO' ? 'ok' : 'warn', `Circuit breaker ${svc} en ${e.gateway}: ${cbPorGateway[k].estado} → ${cb.estado}`);
      }
      cbPorGateway[k] = Object.assign({ gateway: e.gateway, servicio: svc, visto: Date.now() }, cb);
    }
    if (!previo) { previo = s; return; }

    for (const [k, est] of Object.entries(s.servidores)) {
      const antes = previo.servidores[k];
      if (antes && antes !== est) {
        const [lb, srv] = k.split('/');
        if (est === 'UP') agregarEvento('recuperacion', 'ok', `${srv} reincorporado al pool de ${lb}`);
        else if (antes === 'UP') agregarEvento('caida', 'error', `${srv} retirado del pool de ${lb} (${est})`);
      }
    }
    for (const [lb, disp] of Object.entries(s.lbs)) {
      if (previo.lbs[lb] !== undefined && previo.lbs[lb] !== disp) {
        agregarEvento(disp ? 'recuperacion' : 'caida', disp ? 'ok' : 'error', `Balanceador ${lb} ${disp ? 'disponible' : 'no responde'}`);
      }
    }
    if (s.pgLider && previo.pgLider && s.pgLider !== previo.pgLider) {
      agregarEvento('failover', 'warn', `FAILOVER PostgreSQL (Patroni): líder ${previo.pgLider} → ${s.pgLider}`);
    } else if (!s.pgLider && previo.pgLider) {
      agregarEvento('caida', 'error', `PostgreSQL sin líder (antes ${previo.pgLider}); Patroni en elección`);
    } else if (s.pgLider && !previo.pgLider) {
      agregarEvento('failover', 'ok', `PostgreSQL con líder ${s.pgLider}`);
    }
    for (const [n, est] of Object.entries(s.pgMiembros)) {
      if (previo.pgMiembros[n] && previo.pgMiembros[n] !== est) agregarEvento('failover', 'info', `Patroni ${n}: ${previo.pgMiembros[n]} → ${est}`);
      if (!previo.pgMiembros[n] && Object.keys(previo.pgMiembros).length) agregarEvento('recuperacion', 'ok', `Patroni ${n} se unió al clúster (${est})`);
    }
    for (const n of Object.keys(previo.pgMiembros)) {
      if (!s.pgMiembros[n] && Object.keys(s.pgMiembros).length) agregarEvento('caida', 'error', `Patroni ${n} salió del clúster`);
    }
    if (s.mongoPrimario && previo.mongoPrimario && s.mongoPrimario !== previo.mongoPrimario) {
      agregarEvento('failover', 'warn', `ELECCIÓN MongoDB rs0: primario ${previo.mongoPrimario} → ${s.mongoPrimario}`);
    } else if (!s.mongoPrimario && previo.mongoPrimario) {
      agregarEvento('caida', 'error', `MongoDB sin PRIMARY (antes ${previo.mongoPrimario}); elección en curso`);
    } else if (s.mongoPrimario && !previo.mongoPrimario) {
      agregarEvento('failover', 'ok', `MongoDB eligió PRIMARY ${s.mongoPrimario}`);
    }
    for (const [n, est] of Object.entries(s.mongoMiembros)) {
      const antes = previo.mongoMiembros[n];
      if (antes && antes !== est && !(est === 'PRIMARY' || antes === 'PRIMARY')) {
        agregarEvento(est.includes('not reachable') || est === '(not reachable/healthy)' ? 'caida' : 'recuperacion',
          est === 'SECONDARY' ? 'ok' : 'error', `MongoDB ${n}: ${antes} → ${est}`);
      }
    }
    for (const [n, sano] of Object.entries(s.etcd)) {
      if (previo.etcd[n] !== undefined && previo.etcd[n] !== sano) agregarEvento(sano ? 'recuperacion' : 'caida', sano ? 'ok' : 'error', `etcd ${n} ${sano ? 'recuperado' : 'caído'}`);
    }
    previo = s;
  }

  // -------------------------------------------------------- Estado/Salud ---
  let ultimoEstado = null;
  const historiaTps = [];

  const claseEstado = (estado) => {
    const e = String(estado || '').toUpperCase();
    if (e.startsWith('UP') || ['PRIMARY', 'SECONDARY', 'REPLICA', 'SYNC_STANDBY', 'LEADER', 'RUNNING', 'STREAMING', 'OK', 'CERRADO'].includes(e)) return 'ok';
    if (e.startsWith('NOLB') || e.includes('SEMI') || e === 'STARTING' || e === 'STARTUP2' || e === 'RECOVERING') return 'warn';
    return 'error';
  };

  function tarjetaNodo(nombre, estado, datos) {
    const cls = claseEstado(estado);
    return `<div class="nodo ${cls}"><div class="nombre"><span>${esc(nombre)}</span><span class="etiqueta ${cls}">${esc(estado)}</span></div>${datos.map((d) => `<div class="dato">${esc(d)}</div>`).join('')}</div>`;
  }

  function contarNodos(e) {
    const nodos = [];
    const ext = e.balanceadores.find((l) => l.nombre === 'lb-externo');
    nodos.push({ n: 'lb-externo', ok: !!(ext && ext.disponible) });
    for (const lb of e.balanceadores.filter((l) => l.nombre.startsWith('lb-interno'))) nodos.push({ n: lb.nombre, ok: lb.disponible });
    if (ext) for (const b of ext.backends) for (const s of b.servidores) nodos.push({ n: s.nombre, ok: s.estado.startsWith('UP') });
    // Réplicas B/C: UP si al menos un balanceador interno las ve UP
    const internos = {};
    for (const lb of e.balanceadores.filter((l) => l.nombre.startsWith('lb-interno'))) {
      for (const b of lb.backends) for (const s of b.servidores) internos[s.nombre] = internos[s.nombre] || s.estado.startsWith('UP');
    }
    for (const [n, ok] of Object.entries(internos)) nodos.push({ n, ok });
    for (const m of e.postgres.miembros) nodos.push({ n: m.nombre, ok: ['running', 'streaming'].includes(m.estado) });
    for (const n of ['pg-1', 'pg-2']) if (!e.postgres.miembros.find((m) => m.nombre === n)) nodos.push({ n, ok: false });
    for (const m of e.postgres.etcd) nodos.push({ n: m.nombre, ok: m.sano });
    for (const m of e.mongo.miembros) nodos.push({ n: m.nombre.split(':')[0], ok: m.salud === 1 });
    return nodos;
  }

  function pintarSalud(e) {
    const nodos = contarNodos(e);
    const ok = nodos.filter((n) => n.ok).length;
    $('nodos-ok').textContent = ok;
    $('nodos-total').textContent = nodos.length;
    $('nodos-mini').innerHTML = nodos.map((n) => `<span class="chip"><span class="punto ${n.ok ? 'ok' : 'error'}"></span>${esc(n.n)}</span>`).join('');

    const ext = e.balanceadores.find((l) => l.nombre === 'lb-externo');
    $('resumen-salud').innerHTML = [
      ['Gateway que respondió', e.gateway],
      ['Nodos saludables', `${ok} / ${nodos.length}`],
      ['Líder PostgreSQL', e.postgres.lider || 'SIN LÍDER'],
      ['Primario MongoDB', e.mongo.primario || 'SIN PRIMARY'],
      ['Auditorías pendientes (gw)', e.auditorias_pendientes],
    ].map(([k, v]) => `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('');

    $('salud-externo').innerHTML = ext && ext.disponible
      ? ext.backends.map((b) => `<h3>${esc(b.backend)} <span class="etiqueta ${claseEstado(b.estado)}">${esc(b.estado)}</span></h3><div class="nodos">${
        b.servidores.map((s) => tarjetaNodo(s.nombre, s.estado, [`check: ${s.check || '-'} ${s.check_ms !== null ? `(${s.check_ms} ms)` : ''}`, `peticiones: ${s.peticiones_total}`, `caídas: ${s.caidas} · último cambio hace ${s.ultimo_cambio_s}s`])).join('')}</div>`).join('')
      : '<p class="vacio">lb-externo no responde a las estadísticas.</p>';

    const internos = e.balanceadores.filter((l) => l.nombre.startsWith('lb-interno'));
    $('salud-interno').innerHTML = internos.map((lb) => `<h3>${esc(lb.nombre)} <span class="etiqueta ${lb.disponible ? 'ok' : 'error'}">${lb.disponible ? 'DISPONIBLE' : 'CAÍDO'}</span></h3>${
      lb.backends.map((b) => `<div class="nodos">${b.servidores.map((s) => tarjetaNodo(s.nombre, s.estado, [`${b.backend} · check ${s.check || '-'}`, `peticiones: ${s.peticiones_total} · activas: ${s.sesiones_actuales}`])).join('')}</div>`).join('<div style="height:8px"></div>')}`).join('');

    $('pg-lider').textContent = e.postgres.lider ? `líder: ${e.postgres.lider}` : 'sin líder';
    $('salud-pg').innerHTML = e.postgres.miembros.length
      ? `<div class="nodos">${e.postgres.miembros.map((m) => tarjetaNodo(m.nombre, m.rol === 'leader' || m.rol === 'master' ? 'PRIMARY' : (m.rol || '').toUpperCase(), [`estado: ${m.estado}`, `timeline: ${m.timeline ?? '-'}`, `lag: ${m.lag ?? 0} bytes`])).join('')}</div>`
      : `<p class="vacio">Sin datos de Patroni ${esc(e.postgres.error || '')}</p>`;
    $('salud-etcd').innerHTML = e.postgres.etcd.map((m) => `<span class="chip"><span class="punto ${m.sano ? 'ok' : 'error'}"></span>${esc(m.nombre)}</span>`).join('') || '<span class="vacio">--</span>';

    $('mongo-primario').textContent = e.mongo.primario ? `primario: ${e.mongo.primario}` : 'sin primario';
    $('salud-mongo').innerHTML = e.mongo.miembros.length
      ? `<div class="nodos">${e.mongo.miembros.map((m) => tarjetaNodo(m.nombre, m.estado, [`health: ${m.salud}`, `uptime: ${m.uptime_s ?? '-'} s`, m.sync_desde ? `replica desde: ${m.sync_desde}` : 'replica desde: -'])).join('')}</div>`
      : `<p class="vacio">Sin datos del Replica Set ${esc(e.mongo.error || '')}</p>`;

    const cbs = Object.values(cbPorGateway).sort((a, b) => (a.gateway + a.servicio).localeCompare(b.gateway + b.servicio));
    $('salud-cb').innerHTML = `<div class="nodos">${cbs.map((c) => tarjetaNodo(`${c.gateway} → ${c.servicio}`, c.estado, [`fallos consecutivos: ${c.fallos_consecutivos}`, `aperturas: ${c.aperturas}`, `visto hace ${Math.round((Date.now() - c.visto) / 1000)} s`])).join('')}</div>`;

    pintarDistribucion(e);
  }

  function filasBarras(items, max) {
    return items.map((i) => `<div class="barra-fila"><span>${esc(i.n)}</span><div class="barra ${i.ok === false ? 'caido' : ''}"><div style="width:${max ? Math.round((i.v / max) * 100) : 0}%"></div></div><span class="mono">${esc(i.v)}</span></div>`).join('');
  }

  function pintarDistribucion(e) {
    const grupos = { 'Gateways (lb-externo)': {}, 'Módulo B': {}, 'Módulo C': {} };
    for (const lb of e.balanceadores) for (const b of lb.backends) {
      const g = b.backend === 'be_gateways' ? 'Gateways (lb-externo)' : b.backend === 'be_modulo_b' ? 'Módulo B' : b.backend === 'be_modulo_c' ? 'Módulo C' : null;
      if (!g) continue;
      for (const s of b.servidores) {
        const it = grupos[g][s.nombre] || { n: s.nombre, v: 0, ok: false };
        it.v += s.peticiones_total;
        it.ok = it.ok || s.estado.startsWith('UP');
        grupos[g][s.nombre] = it;
      }
    }
    $('distribucion').innerHTML = Object.entries(grupos).map(([g, m]) => {
      const items = Object.values(m);
      const max = Math.max(0, ...items.map((i) => i.v));
      return `<div><h3>${esc(g)}</h3>${filasBarras(items, max) || '<span class="vacio">--</span>'}</div>`;
    }).join('');

    const tx = e.estadisticas.transacciones;
    if (tx && tx.particiones_con_datos) {
      const mapa = Object.fromEntries((tx.particiones_definidas || []).map((p) => [p, 0]));
      for (const p of tx.particiones_con_datos) mapa[p.particion] = p.filas;
      const items = Object.entries(mapa).map(([n, v]) => ({ n, v }));
      $('part-pg').innerHTML = filasBarras(items, Math.max(0, ...items.map((i) => i.v)));
    }
    const au = e.estadisticas.auditoria;
    if (au && au.particiones) {
      const items = au.particiones.map((p) => ({ n: p.particion, v: p.documentos }));
      $('part-mongo').innerHTML = filasBarras(items, Math.max(0, ...items.map((i) => i.v)));
    }
  }

  function pintarKpis(e) {
    const tx = e && e.estadisticas.transacciones;
    if (tx && typeof tx.tps_10s === 'number') {
      $('kpi-tps').textContent = tx.tps_10s.toFixed(1);
      historiaTps.push(tx.tps_10s);
      if (historiaTps.length > 90) historiaTps.shift();
      const max = Math.max(1, ...historiaTps);
      const pts = historiaTps.map((v, i) => `${(i / 89) * 600},${78 - (v / max) * 72}`).join(' ');
      $('grafico-tps').innerHTML = `<polyline points="${pts}"></polyline>`;
    }
    const ahora = Date.now();
    const ventana = muestras.filter((m) => m.t >= ahora - VENTANA_METRICAS_MS);
    if (ventana.length) {
      const oks = ventana.filter((m) => m.ok).length;
      $('kpi-exito').textContent = `${((oks / ventana.length) * 100).toFixed(1)}`;
      $('kpi-exito-sub').textContent = `${oks}/${ventana.length} peticiones de esta consola (60 s)`;
      const lat = ventana.map((m) => m.ms);
      $('kpi-p95').textContent = Math.round(percentil(lat, 95));
      $('kpi-p99').textContent = Math.round(percentil(lat, 99));
    }
  }

  function marcarConexion(ok, texto) {
    $('conexion-punto').className = `punto ${ok ? 'ok' : 'error'}`;
    $('conexion-texto').textContent = texto;
    $('toast').hidden = ok;
  }

  async function pollEstado() {
    const r = await api('GET', '/estado');
    registrarMuestra(r.ms, r.ok);
    if (r.ok && r.data) {
      if (gatewayCaido) agregarEvento('recuperacion', 'ok', 'API Gateway disponible nuevamente');
      gatewayCaido = false;
      ultimoEstado = r.data;
      marcarConexion(true, `vía ${r.data.gateway} · ${Math.round(r.ms)} ms`);
      detectarCambios(r.data);
      pintarSalud(r.data);
    } else {
      if (!gatewayCaido) agregarEvento('caida', 'error', `API Gateway no disponible (HTTP ${r.status || 'sin conexión'})`);
      gatewayCaido = true;
      marcarConexion(false, 'gateway no disponible');
    }
    pintarKpis(ultimoEstado);
    setTimeout(pollEstado, POLL_ESTADO_MS);
  }

  async function pollDatos() {
    const [tx, au] = await Promise.all([api('GET', '/transacciones?limit=50'), api('GET', '/auditoria?limit=50')]);
    if (tx.ok && tx.data) {
      $('hist-origen').textContent = `leído desde ${tx.data.leido_desde} (${tx.data.rol_nodo_lectura}) · servido por ${tx.data.nodo_atendio} vía ${tx.data.gateway}`;
      $('tabla-transacciones').innerHTML = (tx.data.items || []).length ? tx.data.items.map((t) => `<tr>
        <td class="mono" title="${esc(t.id_transaccion)}">${esc(corto(t.id_transaccion))}</td><td>${esc(t.cuenta_origen)}</td>
        <td>${esc(Number(t.monto).toLocaleString('es-CL', { minimumFractionDigits: 2 }))}</td><td>${esc(t.tipo)}</td>
        <td><span class="etiqueta info">${esc(t.nodo_b)}</span></td><td>${esc(fechaHora(t.timestamp))}</td></tr>`).join('')
        : '<tr><td colspan="6" class="vacio">Sin transacciones.</td></tr>';
    }
    if (au.ok && au.data) {
      $('aud-origen').textContent = `lectura ${au.data.preferencia_lectura} · servido por ${au.data.nodo_atendio} vía ${au.data.gateway}`;
      $('tabla-auditoria').innerHTML = (au.data.items || []).length ? au.data.items.map((a) => `<tr>
        <td class="mono" title="${esc(a.id_transaccion)}">${esc(corto(a.id_transaccion))}</td>
        <td class="mono" title="${esc(a.hash_operacion)}">${esc(corto(a.hash_operacion, 12))}</td>
        <td>${esc(a.nodo_origen)}</td><td>${esc(a.nodo_transaccional)}</td>
        <td><span class="etiqueta info">${esc(a.nodo_auditoria)}</span></td><td>p${esc(a.particion)}</td><td>${esc(fechaHora(a.registrado_en))}</td></tr>`).join('')
        : '<tr><td colspan="7" class="vacio">Sin eventos de auditoría.</td></tr>';
    }
    setTimeout(pollDatos, POLL_DATOS_MS);
  }

  // ------------------------------------------------------------ Operación ---
  let contadorLog = 0;
  function registrarEnLog(r) {
    contadorLog += 1;
    const d = r.data || {};
    const n = d.nodos || {};
    const re = d.reintentos || {};
    const fila = document.createElement('tr');
    fila.innerHTML = `<td>${contadorLog}</td><td>${esc(hora(new Date().toISOString()))}</td>
      <td><span class="etiqueta ${r.ok ? 'ok' : 'error'}">${r.status || 'ERR'}</span></td><td>${Math.round(r.ms)}</td>
      <td>${esc(n.gateway || r.gateway || '-')}</td><td>${esc(n.modulo_b || '-')}</td><td>${esc(n.postgres || '-')}</td>
      <td>${esc(n.modulo_c || (d.auditoria && d.auditoria.estado_auditoria === 'PENDIENTE' ? 'PENDIENTE' : '-'))}</td>
      <td>${esc(n.particion_mongo || '-')}</td><td>${esc(re.modulo_b ?? '-')}/${esc(re.modulo_c ?? '-')}</td>`;
    const tbody = $('tabla-log');
    tbody.insertBefore(fila, tbody.firstChild);
    while (tbody.children.length > 500) tbody.removeChild(tbody.lastChild);
  }

  async function enviarTransaccion(payload) {
    const r = await api('POST', '/transacciones', payload);
    registrarMuestra(r.ms, r.ok);
    registrarEnLog(r);
    return r;
  }

  $('form-tx').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    const r = await enviarTransaccion({ cuenta_origen: f.get('cuenta_origen'), monto: Number(f.get('monto')), tipo: f.get('tipo') });
    $('respuesta-tx').textContent = `HTTP ${r.status} · ${Math.round(r.ms)} ms\n\n${JSON.stringify(r.data, null, 2)}`;
  });

  let detener = false;
  $('btn-detener').addEventListener('click', () => { detener = true; });
  $('form-rafaga').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    const total = Math.min(2000, Math.max(1, Number(f.get('cantidad'))));
    const concurrencia = Math.min(50, Math.max(1, Number(f.get('concurrencia'))));
    const pausa = Math.max(0, Number(f.get('pausa')));
    const prefijo = String(f.get('prefijo') || 'RAFAGA').slice(0, 40);
    const id = `${prefijo}-${Date.now().toString(36).toUpperCase()}`;
    const tipos = ['TRANSFERENCIA', 'DEPOSITO', 'RETIRO', 'PAGO'];
    detener = false;
    $('btn-rafaga').disabled = true;
    $('btn-detener').disabled = false;
    let enviados = 0; let ok = 0; let err = 0; const lat = []; const porGateway = {};
    const t0 = performance.now();
    const pintar = () => {
      const seg = (performance.now() - t0) / 1000;
      $('barra-rafaga').style.width = `${(enviados / total) * 100}%`;
      $('resumen-rafaga').innerHTML = [
        ['Enviadas', `${enviados}/${total}`], ['Exitosas', ok], ['Fallidas', err],
        ['TPS logrado', (ok / Math.max(seg, 0.001)).toFixed(1)], ['p95 (ms)', lat.length ? Math.round(percentil(lat, 95)) : '--'],
        ['Por gateway', Object.entries(porGateway).map(([g, n]) => `${g}:${n}`).join(' ') || '--'],
      ].map(([k, v]) => `<div>${esc(k)}<b>${esc(v)}</b></div>`).join('');
    };
    const hilo = async () => {
      while (!detener && enviados < total) {
        const i = enviados++;
        const r = await enviarTransaccion({
          cuenta_origen: `${id}-${String(i).padStart(5, '0')}`,
          monto: Math.round((Math.random() * 99000 + 1000)) / 100,
          tipo: tipos[i % tipos.length],
        });
        lat.push(r.ms);
        if (r.ok) ok++; else err++;
        const g = (r.data && r.data.nodos && r.data.nodos.gateway) || r.gateway || '?';
        porGateway[g] = (porGateway[g] || 0) + 1;
        pintar();
        if (pausa) await new Promise((res) => setTimeout(res, pausa));
      }
    };
    agregarEvento('recuperacion', 'info', `Ráfaga ${id} iniciada: ${total} transacciones, concurrencia ${concurrencia}`);
    await Promise.all(Array.from({ length: concurrencia }, hilo));
    agregarEvento(err ? 'caida' : 'recuperacion', err ? 'warn' : 'ok', `Ráfaga ${id} terminada: ${ok} ok / ${err} errores`);
    pintar();
    $('btn-rafaga').disabled = false;
    $('btn-detener').disabled = true;
  });

  // --------------------------------------------------------------- Inicio ---
  mostrarVista();
  pintarEventos();
  pollEstado();
  pollDatos();
})();
