package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
)

const maxBodyBytes = 16 << 10 // 16 KiB: a charge request is ~200 bytes

var uuidPattern = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

type chargeRequest struct {
	OrderID     string `json:"orderId"`
	AmountCents int64  `json:"amountCents"`
	Currency    string `json:"currency"`
	CustomerID  string `json:"customerId"`
}

type chargeResult struct {
	ChargeID      string `json:"chargeId"`
	OrderID       string `json:"orderId"`
	Status        string `json:"status"` // approved | declined
	DeclineReason string `json:"declineReason,omitempty"`
}

// validate returns "" if the request is valid, or a message saying what's wrong.
// The checks mirror ChargeRequest in api/internal.yaml.
func (c chargeRequest) validate() string {
	switch {
	case !uuidPattern.MatchString(c.OrderID):
		return "orderId must be a UUID"
	case c.AmountCents < 1:
		return "amountCents must be at least 1"
	case c.Currency != "USD":
		return "currency must be USD"
	case c.CustomerID == "" || len(c.CustomerID) > 128:
		return "customerId must be 1-128 characters"
	}
	return ""
}

// handleCharge implements POST /internal/charge.
func (s *Server) handleCharge(w http.ResponseWriter, r *http.Request) {
	log := loggerFrom(r.Context())

	req, msg := decodeCharge(w, r)
	if msg != "" {
		writeError(w, r, http.StatusBadRequest, "VALIDATION_FAILED", msg)
		return
	}
	log = log.With("order_id", req.OrderID, "user_id", req.CustomerID)
	span := trace.SpanFromContext(r.Context())
	span.SetAttributes(attribute.String("order_id", req.OrderID), attribute.Int64("amount_cents", req.AmountCents))

	// Demo knob 1: latency. Stop waiting if the caller gives up (orders has its
	// own timeout), so a slow payments pod doesn't pile up abandoned requests.
	if s.cfg.Latency > 0 {
		// Marked on the span, so the trace in Grafana shows WHY this step was slow.
		span.AddEvent("simulated latency", trace.WithAttributes(attribute.Int64("latency_ms", s.cfg.Latency.Milliseconds())))
		select {
		case <-time.After(s.cfg.Latency):
		case <-r.Context().Done():
			s.metrics.charges.WithLabelValues("cancelled").Inc()
			log.Warn("caller gave up while charge was delayed", "latency_ms", s.cfg.Latency.Milliseconds())
			return
		}
	}

	// Demo knob 2: random failures, like a flaky payment provider.
	if s.cfg.FailureRate > 0 && s.randomized() < s.cfg.FailureRate {
		s.metrics.charges.WithLabelValues("failed").Inc()
		log.Warn("simulated payment provider failure")
		span.AddEvent("simulated payment provider failure")
		writeError(w, r, http.StatusServiceUnavailable, "PAYMENT_PROVIDER_UNAVAILABLE", "payment provider unavailable, try again")
		return
	}

	res := decide(req, s.cfg.DeclineAboveCents)
	s.metrics.charges.WithLabelValues(res.Status).Inc()
	span.SetAttributes(attribute.String("payment.status", res.Status))
	log.Info("charge processed", "amount_cents", req.AmountCents, "status", res.Status, "charge_id", res.ChargeID)
	writeJSON(w, http.StatusOK, res)
}

// decodeCharge reads and validates the body. It rejects unknown fields,
// trailing data and bodies over maxBodyBytes.
func decodeCharge(w http.ResponseWriter, r *http.Request) (chargeRequest, string) {
	var req chargeRequest
	r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()

	if err := dec.Decode(&req); err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			return req, "request body too large"
		}
		return req, "request body must be a JSON object matching ChargeRequest"
	}
	if err := dec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return req, "request body must contain a single JSON object"
	}
	return req, req.validate()
}

// decide is deterministic: the same order always gets the same charge ID and
// the same answer, on any replica. So a retried charge (orders retrying after
// a timeout) can never charge twice, and payments needs no database.
func decide(req chargeRequest, declineAboveCents int64) chargeResult {
	sum := sha256.Sum256([]byte(strings.ToLower(req.OrderID)))
	res := chargeResult{
		ChargeID: "ch_" + hex.EncodeToString(sum[:8]),
		OrderID:  req.OrderID,
		Status:   "approved",
	}
	if req.AmountCents > declineAboveCents {
		res.Status = "declined"
		res.DeclineReason = "insufficient_funds"
	}
	return res
}
