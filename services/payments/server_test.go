package main

import (
	"net/http"
	"strings"
	"testing"
)

func TestRequestIDEchoed(t *testing.T) {
	_, h, logs := newTestServer(t, defaultConfig(t))

	rec := do(h, "POST", "/internal/charge", chargeBody(testOrderID, 100), map[string]string{"X-Request-Id": "gw-Abc_123.x"})

	if got := rec.Header().Get("X-Request-Id"); got != "gw-Abc_123.x" {
		t.Errorf("response X-Request-Id = %q, want the caller's ID", got)
	}
	if l := findLog(t, logs, "charge processed"); l["request_id"] != "gw-Abc_123.x" {
		t.Errorf("log request_id = %v", l["request_id"])
	}
}

func TestRequestIDGeneratedWhenMissingOrInvalid(t *testing.T) {
	for name, incoming := range map[string]string{
		"missing":      "",
		"newline":      "abc\n{\"msg\":\"forged log line\"}",
		"space":        "abc def",
		"too long":     strings.Repeat("a", 129),
		"html":         "<script>",
		"unicode dash": "abc–123",
	} {
		t.Run(name, func(t *testing.T) {
			_, h, _ := newTestServer(t, defaultConfig(t))
			rec := do(h, "GET", "/healthz", "", map[string]string{"X-Request-Id": incoming})

			got := rec.Header().Get("X-Request-Id")
			if got == incoming || !validRequestID.MatchString(got) {
				t.Errorf("X-Request-Id = %q; want a freshly generated ID", got)
			}
		})
	}
}

func TestLogsAreStructuredJSON(t *testing.T) {
	_, h, logs := newTestServer(t, defaultConfig(t))
	do(h, "POST", "/internal/charge", chargeBody(testOrderID, 100), map[string]string{"X-Request-Id": "req-1"})

	access := findLog(t, logs, "request")
	for key, want := range map[string]any{
		"service":    "payments",
		"level":      "info",
		"request_id": "req-1",
		"route":      "POST /internal/charge",
		"method":     "POST",
		"status":     float64(200),
	} {
		if access[key] != want {
			t.Errorf("access log %s = %v, want %v", key, access[key], want)
		}
	}
	if _, ok := access["ts"]; !ok {
		t.Error("access log has no ts field")
	}

	charge := findLog(t, logs, "charge processed")
	if charge["user_id"] != "oggy-customer-sub" || charge["order_id"] != testOrderID {
		t.Errorf("charge log missing user_id/order_id: %v", charge)
	}
}

func TestProbesLogAtDebugLevel(t *testing.T) {
	_, h, logs := newTestServer(t, defaultConfig(t))
	do(h, "GET", "/readyz", "", nil)

	if l := findLog(t, logs, "request"); l["level"] != "debug" {
		t.Errorf("probe logged at %v, want debug", l["level"])
	}
}

func TestHealthz(t *testing.T) {
	s, h, _ := newTestServer(t, defaultConfig(t))
	s.ready.Store(false) // liveness doesn't care about readiness

	rec := do(h, "GET", "/healthz", "", nil)
	if rec.Code != http.StatusOK || decodeJSON[health](t, rec).Status != "ok" {
		t.Errorf("healthz = %d %s", rec.Code, rec.Body)
	}
}

func TestReadyz(t *testing.T) {
	s, h, _ := newTestServer(t, defaultConfig(t))

	if rec := do(h, "GET", "/readyz", "", nil); rec.Code != http.StatusOK {
		t.Errorf("ready server: readyz = %d, want 200", rec.Code)
	}

	s.ready.Store(false) // what happens during shutdown
	rec := do(h, "GET", "/readyz", "", nil)
	if rec.Code != http.StatusServiceUnavailable || decodeJSON[health](t, rec).Status != "not_ready" {
		t.Errorf("shutting-down server: readyz = %d %s, want 503 not_ready", rec.Code, rec.Body)
	}
}

func TestMetricsEndpoint(t *testing.T) {
	_, h, _ := newTestServer(t, defaultConfig(t))
	do(h, "POST", "/internal/charge", chargeBody(testOrderID, 100), nil)
	do(h, "GET", "/no/such/route/12345", "", nil)

	rec := do(h, "GET", "/metrics", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("metrics status = %d", rec.Code)
	}
	body := rec.Body.String()
	for _, want := range []string{
		`payments_charges_total{result="approved"} 1`,
		`http_requests_total{code="200",route="POST /internal/charge"} 1`,
		`http_requests_total{code="404",route="unmatched"} 1`, // raw paths never become labels
		`go_goroutines`,
	} {
		if !strings.Contains(body, want) {
			t.Errorf("metrics output missing %q", want)
		}
	}
	if strings.Contains(body, "12345") {
		t.Error("a raw request path leaked into the metric labels")
	}
}

func TestPanicBecomes500WithoutLeakingDetails(t *testing.T) {
	s, _, logs := newTestServer(t, defaultConfig(t))
	boom := http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		panic("db password is hunter2")
	})
	h := s.withRequestID(s.withRecovery(boom))

	rec := do(h, "GET", "/", "", nil)

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500", rec.Code)
	}
	if e := decodeJSON[errorBody](t, rec); e.Error.Code != "INTERNAL" {
		t.Errorf("code = %q", e.Error.Code)
	}
	if strings.Contains(rec.Body.String(), "hunter2") {
		t.Error("panic details leaked into the response")
	}
	if l := findLog(t, logs, "panic while handling request"); l["level"] != "error" {
		t.Errorf("panic logged at %v, want error", l["level"])
	}
}

func TestRandomFloatRange(t *testing.T) {
	for range 10_000 {
		if f := randomFloat(); f < 0 || f >= 1 {
			t.Fatalf("randomFloat() = %v, want [0,1)", f)
		}
	}
}
