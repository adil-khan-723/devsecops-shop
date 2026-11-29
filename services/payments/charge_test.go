package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus/testutil"
)

func TestChargeApproved(t *testing.T) {
	_, h, _ := newTestServer(t, defaultConfig(t))

	rec := do(h, "POST", "/internal/charge", chargeBody(testOrderID, 2599), nil)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body: %s", rec.Code, rec.Body)
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/json" {
		t.Errorf("Content-Type = %q", ct)
	}
	res := decodeJSON[chargeResult](t, rec)
	if res.Status != "approved" || res.OrderID != testOrderID || !strings.HasPrefix(res.ChargeID, "ch_") {
		t.Errorf("unexpected result: %+v", res)
	}
	if res.DeclineReason != "" {
		t.Errorf("approved charge has declineReason %q", res.DeclineReason)
	}
}

func TestChargeIsDeterministic(t *testing.T) {
	_, h, _ := newTestServer(t, defaultConfig(t))
	other := "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"

	first := decodeJSON[chargeResult](t, do(h, "POST", "/internal/charge", chargeBody(testOrderID, 100), nil))
	retry := decodeJSON[chargeResult](t, do(h, "POST", "/internal/charge", chargeBody(testOrderID, 100), nil))
	upper := decodeJSON[chargeResult](t, do(h, "POST", "/internal/charge", chargeBody(strings.ToUpper(testOrderID), 100), nil))
	different := decodeJSON[chargeResult](t, do(h, "POST", "/internal/charge", chargeBody(other, 100), nil))

	if first.ChargeID != retry.ChargeID || first.ChargeID != upper.ChargeID {
		t.Errorf("same order got different charge IDs: %s, %s, %s", first.ChargeID, retry.ChargeID, upper.ChargeID)
	}
	if first.ChargeID == different.ChargeID {
		t.Errorf("different orders got the same charge ID %s", first.ChargeID)
	}
}

func TestChargeDeclinedAboveLimit(t *testing.T) {
	cfg := defaultConfig(t)
	_, h, _ := newTestServer(t, cfg)

	atLimit := decodeJSON[chargeResult](t, do(h, "POST", "/internal/charge", chargeBody(testOrderID, cfg.DeclineAboveCents), nil))
	over := decodeJSON[chargeResult](t, do(h, "POST", "/internal/charge", chargeBody(testOrderID, cfg.DeclineAboveCents+1), nil))

	if atLimit.Status != "approved" {
		t.Errorf("charge at the limit: status %q, want approved", atLimit.Status)
	}
	if over.Status != "declined" || over.DeclineReason != "insufficient_funds" {
		t.Errorf("charge over the limit: %+v, want declined/insufficient_funds", over)
	}
}

func TestChargeValidation(t *testing.T) {
	tests := []struct {
		name string
		body string
	}{
		{"not JSON", `{"orderId":`},
		{"empty body", ``},
		{"array instead of object", `[]`},
		{"unknown field", `{"orderId":"` + testOrderID + `","amountCents":1,"currency":"USD","customerId":"c","status":"approved"}`},
		{"two objects", chargeBody(testOrderID, 1) + chargeBody(testOrderID, 1)},
		{"orderId not a UUID", chargeBody("order-1", 100)},
		{"orderId SQL injection", chargeBody("1' OR '1'='1", 100)},
		{"amount zero", chargeBody(testOrderID, 0)},
		{"amount negative", chargeBody(testOrderID, -5)},
		{"amount is a string", `{"orderId":"` + testOrderID + `","amountCents":"100","currency":"USD","customerId":"c"}`},
		{"wrong currency", `{"orderId":"` + testOrderID + `","amountCents":100,"currency":"EUR","customerId":"c"}`},
		{"missing customer", `{"orderId":"` + testOrderID + `","amountCents":100,"currency":"USD"}`},
		{"customer too long", `{"orderId":"` + testOrderID + `","amountCents":100,"currency":"USD","customerId":"` + strings.Repeat("x", 129) + `"}`},
		{"body too large", `{"orderId":"` + testOrderID + `","amountCents":100,"currency":"USD","customerId":"` + strings.Repeat("x", maxBodyBytes) + `"}`},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, h, _ := newTestServer(t, defaultConfig(t))
			rec := do(h, "POST", "/internal/charge", tt.body, nil)

			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400; body: %s", rec.Code, rec.Body)
			}
			e := decodeJSON[errorBody](t, rec)
			if e.Error.Code != "VALIDATION_FAILED" || e.Error.Message == "" {
				t.Errorf("unexpected error body: %+v", e)
			}
			if e.Error.RequestID == "" || e.Error.RequestID != rec.Header().Get("X-Request-Id") {
				t.Errorf("error requestId %q doesn't match header %q", e.Error.RequestID, rec.Header().Get("X-Request-Id"))
			}
		})
	}
}

func TestChargeSimulatedFailure(t *testing.T) {
	cfg := defaultConfig(t)
	cfg.FailureRate = 0.3
	s, h, _ := newTestServer(t, cfg)

	s.randomized = func() float64 { return 0.1 } // below the rate → fail
	rec := do(h, "POST", "/internal/charge", chargeBody(testOrderID, 100), nil)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503", rec.Code)
	}
	if e := decodeJSON[errorBody](t, rec); e.Error.Code != "PAYMENT_PROVIDER_UNAVAILABLE" {
		t.Errorf("code = %q", e.Error.Code)
	}

	s.randomized = func() float64 { return 0.9 } // above the rate → succeed
	if rec := do(h, "POST", "/internal/charge", chargeBody(testOrderID, 100), nil); rec.Code != http.StatusOK {
		t.Errorf("status = %d, want 200", rec.Code)
	}
}

func TestChargeLatency(t *testing.T) {
	cfg := defaultConfig(t)
	cfg.Latency = 100 * time.Millisecond
	_, h, _ := newTestServer(t, cfg)

	start := time.Now()
	rec := do(h, "POST", "/internal/charge", chargeBody(testOrderID, 100), nil)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}
	if elapsed := time.Since(start); elapsed < cfg.Latency {
		t.Errorf("answered after %v, want at least %v", elapsed, cfg.Latency)
	}
}

func TestChargeStopsWhenCallerGivesUp(t *testing.T) {
	cfg := defaultConfig(t)
	cfg.Latency = 10 * time.Second
	s, h, logs := newTestServer(t, cfg)

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	req := httptest.NewRequest("POST", "/internal/charge", strings.NewReader(chargeBody(testOrderID, 100))).WithContext(ctx)

	start := time.Now()
	h.ServeHTTP(httptest.NewRecorder(), req)

	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("handler kept waiting %v after the caller gave up", elapsed)
	}
	if got := testutil.ToFloat64(s.metrics.charges.WithLabelValues("cancelled")); got != 1 {
		t.Errorf("cancelled charges = %v, want 1", got)
	}
	if l := findLog(t, logs, "request"); l["status"] != float64(499) {
		t.Errorf("access log status = %v, want 499", l["status"])
	}
}

func TestChargeWrongMethod(t *testing.T) {
	_, h, _ := newTestServer(t, defaultConfig(t))
	if rec := do(h, "GET", "/internal/charge", "", nil); rec.Code != http.StatusMethodNotAllowed {
		t.Errorf("status = %d, want 405", rec.Code)
	}
}
