/**
 * Service-layer error taxonomy. Every error carries an HTTP status, a stable
 * machine code and a translated message at the HTTP boundary
 * (see src/server/http/routes.ts). Messages on the class itself are English
 * developer-facing text and never sent to the client.
 */
export type ServiceErrorCode =
  | 'validation_error'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'internal_error'
  | 'invalid_credentials'
  | 'invalid_token'
  | 'session_required'
  | 'token_read_only'
  | 'too_many_requests'
  | 'password_mismatch'
  | 'last_admin'
  | 'already_member'
  | 'group_name_taken'
  | 'email_taken'
  | 'invalid_principal'
  | 'key_taken'
  | 'invalid_move_target'
  | 'file_too_large'
  | 'invalid_invitation'
  | 'restore_parent_missing'
  | 'restore_busy'
  | 'version_conflict'
  | 'vaults_disabled'
  | 'name_taken'
  | 'invalid_diagram'
  | 'speech_unavailable'
  | 'speech_rejected';

/** One field-level problem found while validating input against a Zod schema. */
export interface FieldIssue {
  /** Dot-joined path to the offending field, e.g. `data.title`. */
  path: string;
  message: string;
}

/** Base class for all errors the service pipeline understands. */
export class ServiceError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: ServiceErrorCode,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** Input failed schema validation (HTTP 400). */
export class ValidationError extends ServiceError {
  constructor(readonly issues: FieldIssue[]) {
    super('Input validation failed', 400, 'validation_error');
  }
}

/** The caller is anonymous but the service requires a user (HTTP 401). */
export class UnauthorizedError extends ServiceError {
  constructor(message = 'Authentication required') {
    super(message, 401, 'unauthorized');
  }
}

/** An authenticated user lacks the required permission (HTTP 403). */
export class ForbiddenError extends ServiceError {
  constructor(message = 'Not allowed') {
    super(message, 403, 'forbidden');
  }
}

/** Login credentials matched no user (HTTP 401). One message for unknown
 * email and wrong password: the response must not reveal which emails exist
 * (docs/spec/03, card 10). */
export class InvalidCredentialsError extends ServiceError {
  constructor(message = 'Invalid credentials') {
    super(message, 401, 'invalid_credentials');
  }
}

/** A bearer API token that is unknown, revoked, expired or bound to a
 * disabled tenant (HTTP 401). One answer for all four states: the response
 * must not reveal which tokens exist (card 10b). */
export class InvalidTokenError extends ServiceError {
  constructor(message = 'Invalid API token') {
    super(message, 401, 'invalid_token');
  }
}

/** The action needs a signed-in session; an API token caller is refused
 * (HTTP 403). Tokens must not mint or move sessions around (card 10b). */
export class SessionRequiredError extends ServiceError {
  constructor(message = 'A signed-in session is required') {
    super(message, 403, 'session_required');
  }
}

/** A `read` API token invoked a service that changes data (HTTP 403,
 * card F4). The refusal is about the token's access level, not the caller's
 * role — it fires whatever role the token's owner holds. */
export class TokenReadOnlyError extends ServiceError {
  constructor(message = 'This API token is read-only') {
    super(message, 403, 'token_read_only');
  }
}

/** Too many failed login attempts from one client (HTTP 429). */
export class TooManyRequestsError extends ServiceError {
  constructor(message = 'Login rate limit exceeded') {
    super(message, 429, 'too_many_requests');
  }
}

/** The `current` password of `account.changePassword` does not match the
 * stored hash (HTTP 400). The caller is authenticated — this is a wrong
 * payload field, not an authentication failure (card 11b). */
export class PasswordMismatchError extends ServiceError {
  constructor(message = 'Current password does not match') {
    super(message, 400, 'password_mismatch');
  }
}

/** Removing or demoting the last remaining tenant admin would lock tenant
 * administration out (HTTP 409, card 11b). */
export class LastAdminError extends ServiceError {
  constructor(message = 'The last tenant admin cannot be removed or demoted') {
    super(message, 409, 'last_admin');
  }
}

/** The invited user is already a member of this tenant (HTTP 409, card 11b). */
export class AlreadyMemberError extends ServiceError {
  constructor(message = 'Already a member of this tenant') {
    super(message, 409, 'already_member');
  }
}

/** A group name is already used by another group of this tenant (HTTP 409,
 * card 11c). Group name uniqueness is enforced here, not by the schema. */
export class GroupNameTakenError extends ServiceError {
  constructor(message = 'A group with this name already exists in the tenant') {
    super(message, 409, 'group_name_taken');
  }
}

/** The chosen e-mail address already belongs to another user (HTTP 409,
 * card E2). `users.email` is instance-wide with a unique index (docs/spec/03
 * — one identity, possibly many tenants), so instance-wide uniqueness is the
 * strictest correct form of "unique per tenant". */
export class EmailTakenError extends ServiceError {
  constructor(message = 'This email address is already in use') {
    super(message, 409, 'email_taken');
  }
}

/** The permission grant addresses a principal that does not belong to the
 * current tenant — an unknown user, a non-member or an unknown group
 * (HTTP 400, card 11c). */
export class InvalidPrincipalError extends ServiceError {
  constructor(message = 'The principal does not belong to this tenant') {
    super(message, 400, 'invalid_principal');
  }
}

/** A node move addresses a target that the hierarchy forbids (docs/spec/03:
 * space has no move target, project only into an space, book
 * only into a project, chapter only into a book, page into a book, chapter
 * or page) or would create a page cycle (HTTP 400, card 14b). */
export class InvalidMoveTargetError extends ServiceError {
  constructor(message = 'The node cannot be moved to this target') {
    super(message, 400, 'invalid_move_target');
  }
}

/** The requested key is already used in its uniqueness scope — per tenant
 * for spaces, per space for projects (HTTP 409, card 12). Key
 * uniqueness spans soft-deleted rows, mirroring the database constraint. */
export class KeyTakenError extends ServiceError {
  constructor(message = 'This key is already taken') {
    super(message, 409, 'key_taken');
  }
}

/** An uploaded file exceeds MAX_UPLOAD_MB (HTTP 413, card 21). */
export class FileTooLargeError extends ServiceError {
  constructor(message = 'The file exceeds the upload limit') {
    super(message, 413, 'file_too_large');
  }
}

/** The invitation token of `invitations.accept` is unknown, expired or
 * already used (HTTP 400, card U11). One answer for all three states: the
 * response must not reveal which tokens exist or what state they are in —
 * same non-disclosure doctrine as login and API tokens. */
export class InvalidInvitationError extends ServiceError {
  constructor(message = 'The invitation link is invalid, expired or has been used') {
    super(message, 400, 'invalid_invitation');
  }
}

/** A restore whose scope node is gone would have to be recreated, but the
 * parent recorded in the manifest's `scope.path` does not exist either
 * (HTTP 409, docs/spec/11 section 7 point 5). */
export class RestoreParentMissingError extends ServiceError {
  constructor(message = 'The original parent of the restored node does not exist') {
    super(message, 409, 'restore_parent_missing');
  }
}

/** Another restore job is already running on this instance; restores run
 * strictly one at a time (HTTP 409, docs/spec/11 section 7). */
export class RestoreBusyError extends ServiceError {
  constructor(message = 'A restore is already running') {
    super(message, 409, 'restore_busy');
  }
}

/** The addressed service or domain object does not exist (HTTP 404). */
export class NotFoundError extends ServiceError {
  constructor(message = 'Not found') {
    super(message, 404, 'not_found');
  }
}

/** The request conflicts with current state, e.g. a duplicate name (HTTP 409). */
export class ConflictError extends ServiceError {
  constructor(message: string, details?: unknown) {
    super(message, 409, 'conflict', details);
  }
}

/** An agent write arrived with a stale view of the page: `base_version` no
 * longer matches `pages.version` or `base_hash` no longer matches the live
 * content (card D4, docs/spec/06 "Content format"). HTTP 409; `details`
 * carries the current version so the caller can re-read and retry. */
export class VersionConflictError extends ServiceError {
  constructor(
    readonly currentVersion: number,
    /** Display name of the author of the newer content, when the writer of
     * the losing change may see it (card V8: the vault editor names the
     * person who won the race). `details.changed_by` stays absent without it. */
    readonly changedBy?: string | null,
  ) {
    super(
      `The page changed since it was read (current version ${currentVersion}); re-read it and retry.`,
      409,
      'version_conflict',
      {
        current_version: currentVersion,
        ...(changedBy === null || changedBy === undefined ? {} : { changed_by: changedBy }),
      },
    );
  }
}

/** The tenant switched its vaults off (docs/spec/13 §1, card V3): every
 * vault endpoint answers this while `vaultsEnabled` is not `true` (HTTP 403). */
export class VaultsDisabledError extends ServiceError {
  constructor(message = 'Vaults are switched off for this tenant') {
    super(message, 403, 'vaults_disabled');
  }
}

/** A live folder or file already carries this name (case-insensitively) in
 * the target folder (docs/spec/13 §2, card V3; HTTP 409). */
export class NameTakenError extends ServiceError {
  constructor(message = 'A node with this name already exists in this folder') {
    super(message, 409, 'name_taken');
  }
}

/** A diagram source failed validation or could not be laid out (HTTP 400,
 * card D5, docs/spec/12 "Validation and layout"). Nothing is stored for it.
 * `details` carries the optional technical context: parse `line`/`column`
 * and the `element_ids` the layout could not place. */
export class InvalidDiagramError extends ServiceError {
  readonly line?: number;
  readonly column?: number;
  readonly elementIds?: string[];

  constructor(
    message: string,
    context: { line?: number; column?: number; elementIds?: string[] } = {},
  ) {
    super(message, 400, 'invalid_diagram');
    this.line = context.line;
    this.column = context.column;
    this.elementIds = context.elementIds;
    const details = {
      ...(context.line !== undefined ? { line: context.line } : {}),
      ...(context.column !== undefined ? { column: context.column } : {}),
      ...(context.elementIds !== undefined ? { element_ids: context.elementIds } : {}),
    };
    if (Object.keys(details).length > 0) {
      (this as { details: unknown }).details = details;
    }
  }
}

/** A handler returned data its own output schema rejects (HTTP 500).
 * This is a programming error: the client gets the generic internal error. */
export class OutputValidationError extends ServiceError {
  constructor(
    readonly serviceName: string,
    readonly issues: FieldIssue[],
  ) {
    super(`Output validation failed for service "${serviceName}"`, 500, 'internal_error');
  }
}

/** The speech endpoint is off, unreachable, timed out or answered 5xx
 * (card D9, HTTP 503). The endpoint's own body never reaches the client. */
export class SpeechUnavailableError extends ServiceError {
  constructor(message = 'Speech transcription is currently unavailable') {
    super(message, 503, 'speech_unavailable');
  }
}

/** The speech endpoint answered 4xx: it rejected the recording or the
 * request (card D9, HTTP 502). */
export class SpeechRejectedError extends ServiceError {
  constructor(message = 'The speech endpoint rejected the recording') {
    super(message, 502, 'speech_rejected');
  }
}

/** Flattens a Zod v4 error into path/message pairs for the API envelope. */
export function toFieldIssues(error: {
  issues: readonly { path: readonly (string | number | symbol)[]; message: string }[];
}): FieldIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.map((segment) => String(segment)).join('.'),
    message: issue.message,
  }));
}
