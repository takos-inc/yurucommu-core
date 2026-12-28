-- One configured Takosumi identity provider per instance. Do not infer a
-- previous provider from an actor's subject, a URL, or current settings.
CREATE TABLE IF NOT EXISTS takosumi_oidc_issuer (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  issuer TEXT NOT NULL CHECK (length(issuer) BETWEEN 1 AND 2048)
);
