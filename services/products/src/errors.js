// The contract's one error format (api/openapi.yaml, Error):
//   { "error": { "code": "NOT_FOUND", "message": "...", "requestId": "..." } }

export function sendError(reply, status, code, message) {
  return reply.code(status).send({ error: { code, message, requestId: reply.request.id } });
}
