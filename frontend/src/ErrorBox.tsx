import { ApiError } from './api';

/** An error, always with its request ID when there is one: quoting it lets
 * support find the exact logs and trace for this request. */
export function ErrorBox({ error, children }: { error: unknown; children?: React.ReactNode }) {
  const e = error instanceof ApiError ? error : null;
  const message = error instanceof Error ? error.message : 'Something went wrong.';
  return (
    <div role="alert" className="error">
      <p>{message}</p>
      {e && (
        <p className="error-meta">
          {e.code}
          {e.requestId && (
            <>
              {' · '}Request ID <code data-testid="request-id">{e.requestId}</code>
            </>
          )}
        </p>
      )}
      {children}
    </div>
  );
}
