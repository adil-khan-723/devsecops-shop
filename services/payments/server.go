package main

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"
	"github.com/prometheus/client_golang/prometheus/promhttp"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/trace"
)

// Server holds the service's state and HTTP handlers.
type Server struct {
	cfg        Config
	log        *slog.Logger
	reg        *prometheus.Registry
	metrics    *metrics
	ready      atomic.Bool    // false while starting and while shutting down
	randomized func() float64 // returns [0,1); swapped in tests
	tracer     trace.Tracer   // run() swaps in one that exports spans
}

func NewServer(cfg Config, log *slog.Logger) *Server {
	reg := prometheus.NewRegistry()
	reg.MustRegister(
		collectors.NewGoCollector(),
		collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}),
	)
	return &Server{
		cfg:        cfg,
		log:        log,
		reg:        reg,
		metrics:    newMetrics(reg),
		randomized: randomFloat,
		// A tracer that creates real trace IDs (for the logs) but sends nothing.
		tracer: sdktrace.NewTracerProvider().Tracer("payments"),
	}
}

// Handler wires the routes and wraps them in the shared middleware.
// Order (outside → in): request ID → tracing → access log + metrics → panic recovery → routes.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	route(mux, "POST", "/internal/charge", s.handleCharge)
	route(mux, "GET", "/healthz", s.handleHealthz)
	route(mux, "GET", "/readyz", s.handleReadyz)
	route(mux, "GET", "/metrics", promhttp.HandlerFor(s.reg, promhttp.HandlerOpts{}).ServeHTTP)
	// Anything else gets the contract's JSON Error, not Go's plain-text "404 page not found".
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		writeError(w, r, http.StatusNotFound, "NOT_FOUND", "no such route")
	})
	return s.withRequestID(s.withTracing(s.withAccessLog(s.withRecovery(mux))))
}

// route registers "METHOD path", plus "path" for every other method, which
// answers 405 in the contract's JSON shape (Go's own 405 is plain text). Go's
// router prefers the more specific pattern, so the right method still reaches h.
func route(mux *http.ServeMux, method, path string, h http.HandlerFunc) {
	mux.HandleFunc(method+" "+path, h)
	mux.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Allow", method)
		writeError(w, r, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "method not allowed")
	})
}

// routeLabel is the matched route pattern ("POST /internal/charge"), never the
// raw path, so metrics can't be flooded with one label per random URL.
func routeLabel(r *http.Request) string {
	if r.Pattern == "" || r.Pattern == "/" {
		return "unmatched"
	}
	if !strings.Contains(r.Pattern, " ") {
		return r.Method + " " + r.Pattern // the 405 catch-alls are registered without a method
	}
	return r.Pattern
}

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

// newLogger writes one JSON object per line to w, with the project's field
// names: ts, level, service, msg (plus request_id etc. added per request).
func newLogger(w io.Writer, level slog.Level) *slog.Logger {
	h := slog.NewJSONHandler(w, &slog.HandlerOptions{
		Level: level,
		ReplaceAttr: func(groups []string, a slog.Attr) slog.Attr {
			if len(groups) == 0 {
				switch a.Key {
				case slog.TimeKey:
					a.Key = "ts"
				case slog.LevelKey:
					a.Value = slog.StringValue(strings.ToLower(a.Value.String()))
				}
			}
			return a
		},
	})
	return slog.New(h).With("service", "payments")
}

type ctxKey int

const (
	requestIDKey ctxKey = iota
	loggerKey
)

// loggerFrom returns the request's logger (already tagged with request_id).
func loggerFrom(ctx context.Context) *slog.Logger {
	if l, ok := ctx.Value(loggerKey).(*slog.Logger); ok {
		return l
	}
	return slog.Default()
}

func requestIDFrom(ctx context.Context) string {
	id, _ := ctx.Value(requestIDKey).(string)
	return id
}

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

// A caller-supplied request ID is only trusted if it looks like an ID. Anything
// else (too long, spaces, newlines that could forge log lines) is replaced.
var validRequestID = regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`)

// withRequestID reads X-Request-Id (set by API Gateway or by orders), generates
// one if it's missing or invalid, echoes it in the response, and puts it in the
// request context and logger.
func (s *Server) withRequestID(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := r.Header.Get("X-Request-Id")
		if !validRequestID.MatchString(id) {
			id = rand.Text()
		}
		w.Header().Set("X-Request-Id", id)
		ctx := context.WithValue(r.Context(), requestIDKey, id)
		ctx = context.WithValue(ctx, loggerKey, s.log.With("request_id", id))
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// statusRecorder remembers the status code a handler wrote.
type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (rec *statusRecorder) WriteHeader(code int) {
	if rec.status == 0 {
		rec.status = code
	}
	rec.ResponseWriter.WriteHeader(code)
}

func (rec *statusRecorder) Write(b []byte) (int, error) {
	if rec.status == 0 {
		rec.status = http.StatusOK
	}
	return rec.ResponseWriter.Write(b)
}

// withAccessLog logs one line per request and records the HTTP metrics.
// Health and metrics probes run every few seconds, so they log at debug level.
func (s *Server) withAccessLog(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		rec := &statusRecorder{ResponseWriter: w}
		next.ServeHTTP(rec, r)

		status := rec.status
		if status == 0 {
			status = http.StatusOK
			if r.Context().Err() != nil {
				status = 499 // the caller gave up before we answered (nginx convention)
			}
		}
		// r.Pattern is the matched route ("POST /internal/charge"), never the raw
		// path, so metrics can't be flooded with one label per random URL.
		route := routeLabel(r)
		elapsed := time.Since(start)
		s.metrics.requests.WithLabelValues(route, strconv.Itoa(status)).Inc()
		s.metrics.duration.WithLabelValues(route).Observe(elapsed.Seconds())

		level := slog.LevelInfo
		if strings.HasSuffix(route, "/healthz") || strings.HasSuffix(route, "/readyz") || strings.HasSuffix(route, "/metrics") {
			level = slog.LevelDebug
		}
		loggerFrom(r.Context()).Log(r.Context(), level, "request",
			"method", r.Method,
			"route", route,
			"status", status,
			"duration_ms", elapsed.Milliseconds(),
		)
	})
}

// withRecovery turns a panic into a logged 500 instead of a dropped connection.
// The panic value is logged, never sent to the caller.
func (s *Server) withRecovery(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if v := recover(); v != nil {
				if v == http.ErrAbortHandler {
					panic(v)
				}
				loggerFrom(r.Context()).Error("panic while handling request", "panic", v)
				writeError(w, r, http.StatusInternalServerError, "INTERNAL", "internal error")
			}
		}()
		next.ServeHTTP(w, r)
	})
}

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

type errorBody struct {
	Error errorDetail `json:"error"`
}

type errorDetail struct {
	Code      string `json:"code"`
	Message   string `json:"message"`
	RequestID string `json:"requestId"`
}

// writeError sends the shared Error shape from api/internal.yaml.
func writeError(w http.ResponseWriter, r *http.Request, status int, code, msg string) {
	writeJSON(w, status, errorBody{Error: errorDetail{
		Code:      code,
		Message:   msg,
		RequestID: requestIDFrom(r.Context()),
	}})
}

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

type metrics struct {
	requests *prometheus.CounterVec
	duration *prometheus.HistogramVec
	charges  *prometheus.CounterVec
}

func newMetrics(reg prometheus.Registerer) *metrics {
	m := &metrics{
		requests: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "http_requests_total",
			Help: "HTTP requests by route and status code.",
		}, []string{"route", "code"}),
		duration: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "http_request_duration_seconds",
			Help:    "HTTP request latency by route.",
			Buckets: []float64{.005, .01, .025, .05, .1, .25, .5, 1, 2.5, 5, 10, 30},
		}, []string{"route"}),
		charges: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "payments_charges_total",
			Help: "Charges by result: approved, declined, failed (simulated 503) or cancelled (caller gave up).",
		}, []string{"result"}),
	}
	reg.MustRegister(m.requests, m.duration, m.charges)
	return m
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// randomFloat returns a uniform number in [0,1) from crypto/rand. A weaker
// generator would do for failure injection, but using crypto/rand everywhere
// means security scanners have nothing to flag and nobody has to judge
// "is this use of math/rand safe?".
func randomFloat() float64 {
	var b [8]byte
	_, _ = rand.Read(b[:]) // never fails (documented since Go 1.24)
	return float64(binary.BigEndian.Uint64(b[:])>>11) / (1 << 53)
}
