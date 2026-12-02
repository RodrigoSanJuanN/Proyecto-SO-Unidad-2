// Módulo C - Servicio de Auditoría (Go + MongoDB Replica Set)
//
// Unidad 3: servicio stateless replicado (modulo-c-1..3). Se conecta al
// Replica Set rs0 (mongo-1, mongo-2, mongo-3) con write concern "majority",
// por lo que una auditoría confirmada sobrevive a la caída del primario. El
// driver oficial detecta la elección de un nuevo primario y redirige las
// operaciones sin reiniciar el contenedor.
//
// Escalabilidad: particionamiento lógico por hash del id de transacción
// (FNV-1a mod N) en N colecciones eventos_auditoria_p0..pN-1, equivalente a
// una Hashed Shard Key { id_transaccion: "hashed" }.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"log"
	"net/http"
	"os"
	"regexp"
	"sort"
	"strconv"
	"sync"
	"time"

	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/bson/primitive"
	"go.mongodb.org/mongo-driver/mongo"
	"go.mongodb.org/mongo-driver/mongo/options"
	"go.mongodb.org/mongo-driver/mongo/readpref"
)

type EventoAuditoria struct {
	ID                primitive.ObjectID `bson:"_id,omitempty" json:"id_auditoria"`
	IDTransaccion     string             `bson:"id_transaccion" json:"id_transaccion"`
	CuentaOrigen      string             `bson:"cuenta_origen" json:"cuenta_origen"`
	TipoOperacion     string             `bson:"tipo_operacion" json:"tipo_operacion"`
	Monto             float64            `bson:"monto" json:"monto"`
	HashOperacion     string             `bson:"hash_operacion" json:"hash_operacion"`
	OrigenIP          string             `bson:"origen_ip" json:"origen_ip"`
	NodoOrigen        string             `bson:"nodo_origen" json:"nodo_origen"`
	NodoTransaccional string             `bson:"nodo_transaccional" json:"nodo_transaccional"`
	TimestampLlegada  string             `bson:"timestamp_llegada" json:"timestamp_llegada"`
	NodoAuditoria     string             `bson:"nodo_auditoria" json:"nodo_auditoria"`
	Particion         int                `bson:"particion" json:"particion"`
	RegistradoEn      time.Time          `bson:"registrado_en" json:"registrado_en"`
}

var (
	nodeID         string
	cliente        *mongo.Client
	db             *mongo.Database
	numParticiones = 4
)

func coleccion(p int) *mongo.Collection {
	return db.Collection(fmt.Sprintf("eventos_auditoria_p%d", p))
}

// particionDe aplica la función hash sobre la clave de partición.
func particionDe(id string) int {
	h := fnv.New32a()
	h.Write([]byte(id))
	return int(h.Sum32() % uint32(numParticiones))
}

func responderJSON(w http.ResponseWriter, status int, v interface{}) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-Nodo", nodeID)
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func errorJSON(w http.ResponseWriter, status int, msg string) {
	responderJSON(w, status, map[string]interface{}{"error": msg, "nodo": nodeID})
}

func registrarEvento(w http.ResponseWriter, r *http.Request) {
	var evento EventoAuditoria
	if err := json.NewDecoder(r.Body).Decode(&evento); err != nil {
		errorJSON(w, http.StatusBadRequest, "Payload JSON inválido")
		return
	}
	if evento.IDTransaccion == "" {
		errorJSON(w, http.StatusBadRequest, "id_transaccion es obligatorio")
		return
	}

	evento.ID = primitive.NilObjectID
	evento.NodoAuditoria = nodeID
	evento.Particion = particionDe(evento.IDTransaccion)
	evento.RegistradoEn = time.Now().UTC()
	col := coleccion(evento.Particion)

	// Upsert idempotente: un reintento del gateway no duplica la auditoría.
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()

	var res *mongo.UpdateResult
	var err error
	for intento := 0; intento < 4; intento++ {
		res, err = col.UpdateOne(ctx,
			bson.M{"id_transaccion": evento.IDTransaccion},
			bson.M{"$setOnInsert": evento},
			options.Update().SetUpsert(true))
		if err == nil || ctx.Err() != nil || mongo.IsDuplicateKeyError(err) {
			break
		}
		// Backoff exponencial mientras el Replica Set elige nuevo primario.
		espera := time.Duration(200*(1<<intento)) * time.Millisecond
		select {
		case <-time.After(espera):
		case <-ctx.Done():
		}
	}
	if err != nil && !mongo.IsDuplicateKeyError(err) {
		errorJSON(w, http.StatusServiceUnavailable, "MongoDB no disponible: "+err.Error())
		return
	}

	var mongoID interface{}
	duplicada := true
	if res != nil && res.UpsertedID != nil {
		mongoID = res.UpsertedID
		duplicada = false
	}

	responderJSON(w, http.StatusCreated, map[string]interface{}{
		"estado_auditoria":     "REGISTRADO",
		"mongo_id":             mongoID,
		"hash_operacion":       evento.HashOperacion,
		"nodo_c":               nodeID,
		"particion":            evento.Particion,
		"coleccion":            col.Name(),
		"repetida_idempotente": duplicada,
	})
}

func listarEventos(w http.ResponseWriter, r *http.Request) {
	limite := 50
	if v, err := strconv.Atoi(r.URL.Query().Get("limit")); err == nil && v > 0 && v <= 500 {
		limite = v
	}
	ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
	defer cancel()

	// Lectura distribuida: se prefieren los secundarios del Replica Set.
	opts := options.Find().SetSort(bson.D{{Key: "registrado_en", Value: -1}}).SetLimit(int64(limite))
	todos := make([]EventoAuditoria, 0, limite*numParticiones)
	var mu sync.Mutex
	var wg sync.WaitGroup
	var primerError error
	for p := 0; p < numParticiones; p++ {
		wg.Add(1)
		go func(p int) {
			defer wg.Done()
			col := db.Collection(fmt.Sprintf("eventos_auditoria_p%d", p),
				options.Collection().SetReadPreference(readpref.SecondaryPreferred()))
			cur, err := col.Find(ctx, bson.M{}, opts)
			var parcial []EventoAuditoria
			if err == nil {
				err = cur.All(ctx, &parcial)
			}
			mu.Lock()
			defer mu.Unlock()
			if err != nil && primerError == nil {
				primerError = err
			}
			todos = append(todos, parcial...)
		}(p)
	}
	wg.Wait()
	if primerError != nil && len(todos) == 0 {
		errorJSON(w, http.StatusServiceUnavailable, "Lectura no disponible: "+primerError.Error())
		return
	}
	sort.Slice(todos, func(i, j int) bool { return todos[i].RegistradoEn.After(todos[j].RegistradoEn) })
	if len(todos) > limite {
		todos = todos[:limite]
	}
	responderJSON(w, http.StatusOK, map[string]interface{}{
		"nodo_atendio":       nodeID,
		"preferencia_lectura": "secondaryPreferred",
		"items":              todos,
	})
}

func estadisticas(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
	defer cancel()
	particiones := make([]map[string]interface{}, 0, numParticiones)
	var total int64
	for p := 0; p < numParticiones; p++ {
		n, err := coleccion(p).EstimatedDocumentCount(ctx)
		if err != nil {
			errorJSON(w, http.StatusServiceUnavailable, err.Error())
			return
		}
		total += n
		particiones = append(particiones, map[string]interface{}{
			"particion": fmt.Sprintf("eventos_auditoria_p%d", p), "documentos": n,
		})
	}
	responderJSON(w, http.StatusOK, map[string]interface{}{
		"nodo_atendio": nodeID, "total": total, "particiones": particiones,
		"clave_particion": "hash_fnv1a(id_transaccion) mod " + strconv.Itoa(numParticiones),
	})
}

func integridad(w http.ResponseWriter, r *http.Request) {
	prefijo := r.URL.Query().Get("prefijo")
	if prefijo == "" {
		errorJSON(w, http.StatusBadRequest, "prefijo requerido")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 6*time.Second)
	defer cancel()
	filtro := bson.M{"cuenta_origen": bson.M{"$regex": "^" + regexp.QuoteMeta(prefijo)}}
	var total int64
	for p := 0; p < numParticiones; p++ {
		n, err := coleccion(p).CountDocuments(ctx, filtro)
		if err != nil {
			errorJSON(w, http.StatusServiceUnavailable, err.Error())
			return
		}
		total += n
	}
	responderJSON(w, http.StatusOK, map[string]interface{}{"prefijo": prefijo, "documentos": total})
}

// estadoCluster devuelve los miembros del Replica Set (replSetGetStatus).
func estadoCluster(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	var raw bson.M
	err := cliente.Database("admin").RunCommand(ctx, bson.D{{Key: "replSetGetStatus", Value: 1}},
		options.RunCmd().SetReadPreference(readpref.Nearest())).Decode(&raw)
	if err != nil {
		errorJSON(w, http.StatusServiceUnavailable, "replSetGetStatus: "+err.Error())
		return
	}
	miembros := []map[string]interface{}{}
	primario := ""
	if lista, ok := raw["members"].(bson.A); ok {
		for _, m := range lista {
			var doc bson.M
			switch v := m.(type) {
			case bson.M:
				doc = v
			case bson.D:
				doc = bson.M{}
				for _, e := range v {
					doc[e.Key] = e.Value
				}
			default:
				continue
			}
			item := map[string]interface{}{}
			for _, k := range []string{"name", "stateStr", "health", "uptime", "optimeDate", "syncSourceHost", "self"} {
				if v, ok := doc[k]; ok {
					item[k] = v
				}
			}
			if doc["stateStr"] == "PRIMARY" {
				primario, _ = doc["name"].(string)
			}
			miembros = append(miembros, item)
		}
	}
	responderJSON(w, http.StatusOK, map[string]interface{}{
		"nodo_atendio": nodeID,
		"set":          raw["set"],
		"primario":     primario,
		"miembros":     miembros,
	})
}

func health(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	if err := cliente.Ping(ctx, readpref.Nearest()); err != nil {
		responderJSON(w, http.StatusServiceUnavailable, map[string]interface{}{
			"status": "degradado", "nodo": nodeID, "error": err.Error()})
		return
	}
	responderJSON(w, http.StatusOK, map[string]interface{}{"status": "ok", "nodo": nodeID})
}

func crearIndices() {
	for {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		var err error
		for p := 0; p < numParticiones && err == nil; p++ {
			_, err = coleccion(p).Indexes().CreateMany(ctx, []mongo.IndexModel{
				{Keys: bson.D{{Key: "id_transaccion", Value: 1}}, Options: options.Index().SetUnique(true)},
				{Keys: bson.D{{Key: "id_transaccion", Value: "hashed"}}},
				{Keys: bson.D{{Key: "registrado_en", Value: -1}}},
				{Keys: bson.D{{Key: "cuenta_origen", Value: 1}}},
			})
		}
		cancel()
		if err == nil {
			log.Printf("[%s] Índices verificados en %d particiones", nodeID, numParticiones)
			return
		}
		log.Printf("[%s] Esperando Replica Set para crear índices: %v", nodeID, err)
		time.Sleep(3 * time.Second)
	}
}

func soloMetodo(metodo string, h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != metodo {
			errorJSON(w, http.StatusMethodNotAllowed, "Método no permitido")
			return
		}
		h(w, r)
	}
}

func main() {
	nodeID = os.Getenv("NODE_ID")
	if nodeID == "" {
		nodeID, _ = os.Hostname()
	}
	if v, err := strconv.Atoi(os.Getenv("PARTICIONES")); err == nil && v > 0 {
		numParticiones = v
	}
	mongoURI := os.Getenv("MONGO_URI")
	if mongoURI == "" {
		mongoURI = "mongodb://mongo-1:27017,mongo-2:27017,mongo-3:27017/?replicaSet=rs0&w=majority&retryWrites=true"
	}

	var err error
	cliente, err = mongo.Connect(context.Background(), options.Client().
		ApplyURI(mongoURI).
		SetServerSelectionTimeout(4*time.Second).
		SetConnectTimeout(2*time.Second).
		SetHeartbeatInterval(2*time.Second))
	if err != nil {
		log.Fatalf("Error configurando cliente MongoDB: %v", err)
	}
	db = cliente.Database("auditoria_db")
	go crearIndices()

	mux := http.NewServeMux()
	mux.HandleFunc("/eventos", func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodPost:
			registrarEvento(w, r)
		case http.MethodGet:
			listarEventos(w, r)
		default:
			errorJSON(w, http.StatusMethodNotAllowed, "Método no permitido")
		}
	})
	mux.HandleFunc("/stats", soloMetodo(http.MethodGet, estadisticas))
	mux.HandleFunc("/integridad", soloMetodo(http.MethodGet, integridad))
	mux.HandleFunc("/cluster", soloMetodo(http.MethodGet, estadoCluster))
	mux.HandleFunc("/health", health)

	srv := &http.Server{Addr: "0.0.0.0:6000", Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	log.Printf("Módulo C (%s) escuchando en puerto 6000", nodeID)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}
