package main

import (
	"context"
	"net/http"
	"strings"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/trace"
)

// Tracing (OpenTelemetry). A trace is one request's journey through every
// service; each service adds a "span" (a timed step). orders sends a
// `traceparent` header when it calls us, so our span joins orders' trace and
// Grafana shows the whole request, including how long the charge took.
//
// There is always a real tracer, so every request gets a trace ID for its log
// lines. Spans are only SENT somewhere when OTEL_EXPORTER_OTLP_ENDPOINT (or
// OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) is set, e.g. http://otel-lgtm:4318.

// newTracerProvider builds the tracer provider. Shut it down on exit, so the
// last spans are flushed.
func newTracerProvider(ctx context.Context, getenv func(string) string) (*sdktrace.TracerProvider, error) {
	opts := []sdktrace.TracerProviderOption{
		sdktrace.WithResource(resource.NewSchemaless(attribute.String("service.name", "payments"))),
	}
	if url := tracesURL(getenv); url != "" {
		// The URL is passed explicitly, so "whether" and "where" both come from
		// getenv (left alone, the exporter reads the process environment itself).
		exporter, err := otlptracehttp.New(ctx, otlptracehttp.WithEndpointURL(url))
		if err != nil {
			return nil, err
		}
		opts = append(opts, sdktrace.WithBatcher(exporter)) // sends spans in batches, in the background
	}
	return sdktrace.NewTracerProvider(opts...), nil
}

// tracesURL reads the standard OTLP variables: a traces-specific URL, or the
// base endpoint + /v1/traces. "" means "don't export".
func tracesURL(getenv func(string) string) string {
	if u := getenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"); u != "" {
		return u
	}
	if u := getenv("OTEL_EXPORTER_OTLP_ENDPOINT"); u != "" {
		return strings.TrimRight(u, "/") + "/v1/traces"
	}
	return ""
}

// W3C Trace Context: the standard `traceparent` header every service speaks.
var propagator = propagation.TraceContext{}

// withTracing starts this request's server span (continuing the caller's
// trace if a `traceparent` came in) and adds trace_id / span_id to the
// request's logger, so a log line leads straight to its trace.
func (s *Server) withTracing(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx := propagator.Extract(r.Context(), propagation.HeaderCarrier(r.Header))
		ctx, span := s.tracer.Start(ctx, r.Method,
			trace.WithSpanKind(trace.SpanKindServer),
			trace.WithAttributes(
				attribute.String("http.request.method", r.Method),
				attribute.String("url.path", r.URL.Path),
				attribute.String("request_id", requestIDFrom(ctx)), // search Tempo by our request ID
			))
		defer span.End()

		sc := span.SpanContext()
		ctx = context.WithValue(ctx, loggerKey, loggerFrom(ctx).With("trace_id", sc.TraceID().String(), "span_id", sc.SpanID().String()))
		rec := &statusRecorder{ResponseWriter: w}
		req := r.WithContext(ctx)
		next.ServeHTTP(rec, req)

		// Name the span after the route pattern, known only after routing.
		route := routeLabel(req)
		span.SetName(route)
		status := rec.status
		if status == 0 {
			status = http.StatusOK
		}
		span.SetAttributes(attribute.String("http.route", route), attribute.Int("http.response.status_code", status))
		if status >= 500 {
			span.SetStatus(codes.Error, http.StatusText(status))
		}
	})
}
