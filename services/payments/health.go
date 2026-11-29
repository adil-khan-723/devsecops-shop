package main

import "net/http"

type health struct {
	Status string `json:"status"` // ok | not_ready
}

// handleHealthz is the liveness probe: "the process is running and can answer".
// It never checks dependencies. If it did, a database outage would make
// Kubernetes restart every pod, which fixes nothing and makes things worse.
func (s *Server) handleHealthz(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, health{Status: "ok"})
}

// handleReadyz is the readiness probe: "send me traffic". payments has no
// dependencies, so it's only "not ready" while starting or shutting down.
func (s *Server) handleReadyz(w http.ResponseWriter, _ *http.Request) {
	if !s.ready.Load() {
		writeJSON(w, http.StatusServiceUnavailable, health{Status: "not_ready"})
		return
	}
	writeJSON(w, http.StatusOK, health{Status: "ok"})
}
