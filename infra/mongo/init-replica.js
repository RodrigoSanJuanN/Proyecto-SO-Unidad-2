// Inicializa (una sola vez) el Replica Set rs0 de 3 nodos y espera a que
// exista un PRIMARY. Es idempotente: si ya está inicializado no hace nada.
const config = {
  _id: 'rs0',
  members: [
    { _id: 0, host: 'mongo-1:27017', priority: 1 },
    { _id: 1, host: 'mongo-2:27017', priority: 1 },
    { _id: 2, host: 'mongo-3:27017', priority: 1 },
  ],
  settings: {
    // Detección rápida de caída del primario (por defecto 10 s).
    electionTimeoutMillis: 5000,
    heartbeatIntervalMillis: 2000,
  },
};

try {
  rs.status();
  print('Replica Set rs0 ya estaba inicializado');
} catch (e) {
  if (e.codeName === 'NotYetInitialized' || e.code === 94) {
    printjson(rs.initiate(config));
  } else {
    throw e;
  }
}

let intentos = 0;
while (intentos < 90) {
  try {
    const st = rs.status();
    const primario = st.members.find((m) => m.stateStr === 'PRIMARY');
    if (primario) {
      print(`PRIMARY elegido: ${primario.name}`);
      quit(0);
    }
  } catch (e) { /* aún iniciando */ }
  sleep(1000);
  intentos++;
}
print('No se eligió PRIMARY a tiempo');
quit(1);
