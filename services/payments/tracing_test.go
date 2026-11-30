package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	"go.opentelemetry.io/otel/trace"
)

func attrs(s sdktrace.ReadOnlySpan) map[attribute.Key]attribute.Value {
	m := map[attribute.Key]attribute.Value{}
	for _, kv := range s.Attributes() {
		m[kv.Key] = kv.Value
	}
	return m
}

func TestUnknownRouteIsJSON404(t *testing.T) {
	_, h, _ := newTestServer(t, defaultConfig(t))
	rec := do(h, "GET", "/nope", "", map[string]string{"X-Request-Id": "oggy-404"})
	if rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", rec.Code)
	}
	var body errorBody
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("not JSON: %q", rec.Body.String())
	}
	if body.Error.Code != "NOT_FOUND" || body.Error.RequestID != "oggy-404" {
		t.Errorf("body = %+v", body)
	}
}

func TestWrongMethodIsJSON405WithAllow(t *testing.T) {
	_, h, _ := newTestServer(t, defaultConfig(t))
	for path, allow := range map[string]string{"/internal/charge": "POST", "/healthz": "GET", "/metrics": "GET"} {
		method := "DELETE"
		rec := do(h, method, path, "", nil)
		if rec.Code != http.StatusMethodNotAllowed || rec.Header().Get("Allow") != allow {
			t.Errorf("%s %s: status %d, Allow %q", method, path, rec.Code, rec.Header().Get("Allow"))
		}
		var body errorBody
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || body.Error.Code != "METHOD_NOT_ALLOWED" {
			t.Errorf("%s %s: body %q", method, path, rec.Body.String())
		}
	}
	// The right method still reaches the real handler (the more specific pattern wins).
	if rec := do(h, "GET", "/healthz", "", nil); rec.Code != http.StatusOK {
		t.Errorf("GET /healthz = %d", rec.Code)
	}
	if rec := do(h, "HEAD", "/healthz", "", nil); rec.Code != http.StatusOK {
		t.Errorf("HEAD /healthz = %d (GET patterns also serve HEAD)", rec.Code)
	}
}

func TestMetricLabelsForUnmatchedAndWrongMethod(t *testing.T) {
	_, h, _ := newTestServer(t, defaultConfig(t))
	do(h, "GET", "/random/path", "", nil)
	do(h, "GET", "/internal/charge", "", nil)
	body := do(h, "GET", "/metrics", "", nil).Body.String()
	for _, want := range []string{
		`http_requests_total{code="404",route="unmatched"} 1`,
		`http_requests_total{code="405",route="GET /internal/charge"} 1`,
	} {
		if !strings.Contains(body, want) {
			t.Errorf("metrics missing %s", want)
		}
	}
	if strings.Contains(body, "random") {
		t.Error("a raw URL became a metric label")
	}
}

var hex32 = regexp.MustCompile(`^[0-9a-f]{32}$`)

func TestLogsCarryTraceID(t *testing.T) {
	_, h, logs := newTestServer(t, defaultConfig(t))
	do(h, "POST", "/internal/charge", chargeBody(testOrderID, 1000), nil)
	var found bool
	for _, l := range logLines(t, logs) {
		if l["msg"] == "charge processed" {
			found = true
			if id, _ := l["trace_id"].(string); !hex32.MatchString(id) || id == strings.Repeat("0", 32) {
				t.Errorf("trace_id = %q", l["trace_id"])
			}
			if _, ok := l["span_id"]; !ok {
				t.Error("no span_id")
			}
		}
	}
	if !found {
		t.Fatal("no charge log line")
	}
}

func TestContinuesTheCallersTrace(t *testing.T) {
	s, _, logs := newTestServer(t, defaultConfig(t))
	rec := tracetest.NewSpanRecorder()
	s.tracer = sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(rec)).Tracer("payments")
	h := s.Handler()

	const traceID, parentSpan = "4bf92f3577b34da6a3ce929d0e0e4736", "00f067aa0ba902b7"
	do(h, "POST", "/internal/charge", chargeBody(testOrderID, 1000), map[string]string{
		"traceparent":  "00-" + traceID + "-" + parentSpan + "-01",
		"X-Request-Id": "oggy-trace",
	})

	spans := rec.Ended()
	if len(spans) != 1 {
		t.Fatalf("%d spans, want 1", len(spans))
	}
	span := spans[0]
	if span.SpanContext().TraceID().String() != traceID {
		t.Errorf("trace ID %s, want the caller's %s", span.SpanContext().TraceID(), traceID)
	}
	if span.Parent().SpanID().String() != parentSpan {
		t.Errorf("parent %s, want the caller's span %s", span.Parent().SpanID(), parentSpan)
	}
	if span.Name() != "POST /internal/charge" || span.SpanKind() != trace.SpanKindServer {
		t.Errorf("name %q kind %v", span.Name(), span.SpanKind())
	}
	a := attrs(span)
	if a["request_id"].AsString() != "oggy-trace" || a["http.route"].AsString() != "POST /internal/charge" ||
		a["http.response.status_code"].AsInt64() != 200 || a["payment.status"].AsString() != "approved" ||
		a["order_id"].AsString() != testOrderID {
		t.Errorf("attributes = %v", a)
	}
	for _, l := range logLines(t, logs) {
		if l["msg"] == "charge processed" && l["trace_id"] != traceID {
			t.Errorf("log trace_id %v, want %s", l["trace_id"], traceID)
		}
	}
}

func TestFailureAndLatencyShowOnTheSpan(t *testing.T) {
	cfg := defaultConfig(t)
	cfg.FailureRate = 1
	cfg.Latency = 10 * time.Millisecond
	s, _, _ := newTestServer(t, cfg)
	rec := tracetest.NewSpanRecorder()
	s.tracer = sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(rec)).Tracer("payments")
	do(s.Handler(), "POST", "/internal/charge", chargeBody(testOrderID, 1000), nil)

	span := rec.Ended()[0]
	if span.Status().Code != codes.Error {
		t.Errorf("status %v, want Error for a 503", span.Status())
	}
	var events []string
	for _, e := range span.Events() {
		events = append(events, e.Name)
	}
	if strings.Join(events, ",") != "simulated latency,simulated payment provider failure" {
		t.Errorf("events = %v", events)
	}
}

func TestSpansReallyReachTheCollector(t *testing.T) {
	// A stand-in OpenTelemetry collector that records what is POSTed to it.
	var got []string
	var mu sync.Mutex
	collector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		got = append(got, r.Method+" "+r.URL.Path+" "+r.Header.Get("Content-Type"))
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer collector.Close()

	tp, err := newTracerProvider(t.Context(), func(k string) string {
		if k == "OTEL_EXPORTER_OTLP_ENDPOINT" {
			return collector.URL
		}
		return ""
	})
	if err != nil {
		t.Fatal(err)
	}
	_, span := tp.Tracer("payments").Start(t.Context(), "test span")
	span.End()
	if err := tp.Shutdown(t.Context()); err != nil { // flushes the batch
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(got) != 1 || got[0] != "POST /v1/traces application/x-protobuf" {
		t.Errorf("collector received %v", got)
	}
}

func TestNoExporterWithoutAnEndpoint(t *testing.T) {
	if u := tracesURL(func(string) string { return "" }); u != "" {
		t.Errorf("tracesURL = %q, want empty", u)
	}
	if u := tracesURL(func(k string) string {
		return map[string]string{"OTEL_EXPORTER_OTLP_ENDPOINT": "http://otel:4318/"}[k]
	}); u != "http://otel:4318/v1/traces" {
		t.Errorf("tracesURL = %q", u)
	}
}
