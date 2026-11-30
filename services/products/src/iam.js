// IAM database authentication (DB_AUTH_MODE=iam, on AWS RDS).
//
// No database password exists. Instead, a token is made for each new
// connection: a URL signed with the pod's own AWS credentials (EKS Pod
// Identity gives each service account its own IAM role). It's signed locally,
// without a network call, and RDS checks the signature with IAM. It expires
// after 15 minutes and only works for this one user on this one database host.
// The role may only `rds-db:connect` as products_app (Terraform, P4.4/P4.5).

/** Returns a function that makes a fresh token on every call. */
export async function rdsTokenSource({ host, port, user, region }) {
  // Loaded only in iam mode: the AWS SDK isn't needed (or wanted) locally.
  const { Signer } = await import('@aws-sdk/rds-signer');
  // No credentials given: the SDK finds them itself (Pod Identity's endpoint,
  // environment, ...), refreshes them before they expire, and caches them.
  const signer = new Signer({ hostname: host, port, username: user, region });
  return () => signer.getAuthToken();
}
