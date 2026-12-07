export type McpOAuthErrorCode =
  | 'invalid_request'
  | 'invalid_client'
  | 'invalid_grant'
  | 'unauthorized_client'
  | 'unsupported_grant_type'
  | 'unsupported_response_type'
  | 'invalid_scope'
  | 'invalid_target'
  | 'invalid_token'
  | 'invalid_redirect_uri'
  | 'invalid_client_metadata'
  | 'access_denied'
  | 'server_error'
  | 'temporarily_unavailable';

export class McpOAuthError extends Error {
  readonly code: McpOAuthErrorCode;
  readonly status: number;
  readonly publicDescription: string;

  constructor(code: McpOAuthErrorCode, publicDescription: string, status = 400) {
    super(publicDescription);
    this.name = 'McpOAuthError';
    this.code = code;
    this.status = status;
    this.publicDescription = publicDescription;
  }
}

export type McpToolErrorCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'APPROVAL_REQUIRED'
  | 'APPROVAL_EXPIRED'
  | 'APPROVAL_ALREADY_USED'
  | 'INVALID_PAYLOAD'
  | 'INVALID_REFERENCE'
  | 'VALIDATION_ERROR'
  | 'CONFLICT'
  | 'NOT_FOUND'
  | 'RATE_LIMITED'
  | 'INTERNAL_ERROR';

export class McpToolError extends Error {
  readonly status: number;
  readonly publicMessage: string;
  readonly retryAfterSeconds?: number;
  readonly code?: McpToolErrorCode;

  constructor(publicMessage: string, status = 400, retryAfterSeconds?: number, code?: McpToolErrorCode) {
    super(publicMessage);
    this.name = 'McpToolError';
    this.status = status;
    this.publicMessage = publicMessage;
    this.retryAfterSeconds = retryAfterSeconds;
    this.code = code;
  }
}
