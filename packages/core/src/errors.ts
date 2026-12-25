/**
 * Every error code Macaron can report. Codes are part of the public contract: they may be added to, but
 * existing codes keep their meaning.
 */
export const ERROR_CODES = [
  'INVALID_ARGUMENT',
  'MISSING_ARGUMENT',
  'CONFIRMATION_REQUIRED',
  'CONFIG_INVALID',
  'FILE_NOT_FOUND',
  'FILE_WRITE_FAILED',
  'FILE_EXISTS',
  'FILE_TRANSFER_FAILED',
  'UNSUPPORTED_ARTIFACT',
  'SDK_NOT_FOUND',
  'TOOL_NOT_FOUND',
  'TOOL_FAILED',
  'JAVA_NOT_FOUND',
  'DOWNLOAD_FAILED',
  'CHECKSUM_MISMATCH',
  'LICENSES_NOT_ACCEPTED',
  'SDK_INSTALL_FAILED',
  'SDK_PACKAGE_NOT_FOUND',
  'SYSTEM_IMAGE_NOT_FOUND',
  'ENVIRONMENT_UNHEALTHY',
  'ADB_SERVER_FAILED',
  'NO_DEVICES',
  'DEVICE_NOT_FOUND',
  'DEVICE_UNAUTHORIZED',
  'DEVICE_OFFLINE',
  'DEVICE_NOT_READY',
  'DEVICE_WAIT_TIMEOUT',
  'DEVICE_CONNECTION_FAILED',
  'MULTIPLE_DEVICES',
  'EMULATOR_NOT_FOUND',
  'EMULATOR_EXISTS',
  'EMULATOR_RUNNING',
  'EMULATOR_NOT_RUNNING',
  'EMULATOR_CREATE_FAILED',
  'EMULATOR_START_FAILED',
  'EMULATOR_BOOT_TIMEOUT',
  'EMULATOR_STOP_FAILED',
  'SNAPSHOT_NOT_FOUND',
  'SNAPSHOT_FAILED',
  'PROJECT_NOT_FOUND',
  'PROJECT_AMBIGUOUS',
  'GRADLE_NOT_FOUND',
  'MODULE_NOT_FOUND',
  'MODULE_AMBIGUOUS',
  'VARIANT_NOT_FOUND',
  'VARIANT_AMBIGUOUS',
  'BUILD_FAILED',
  'ARTIFACT_NOT_FOUND',
  'TESTS_FAILED',
  'APP_NOT_FOUND',
  'APP_INSTALL_FAILED',
  'APP_UNINSTALL_FAILED',
  'APP_LAUNCH_FAILED',
  'APP_OPERATION_FAILED',
  'KEY_NOT_FOUND',
  'KEY_EXISTS',
  'KEY_AMBIGUOUS',
  'KEY_EXPIRED',
  'KEYSTORE_INVALID',
  'PASSWORD_REQUIRED',
  'PASSWORD_WRONG',
  'CREDENTIAL_STORE_UNAVAILABLE',
  'ALREADY_SIGNED',
  'SIGNATURE_INVALID',
  'SIGNING_FAILED',
  'PLAY_CREDENTIALS_REQUIRED',
  'PLAY_CREDENTIALS_INVALID',
  'PLAY_REQUEST_FAILED',
  'RELEASE_NOT_FOUND',
  'ROLLOUT_ACTIVE',
  'PERMISSION_DENIED',
  'NOT_ALLOWED',
  'PORT_RULE_NOT_FOUND',
  'PORT_UNAVAILABLE',
  'UPDATE_NOT_POSSIBLE',
  'SCREEN_CAPTURE_FAILED',
  'TOUCH_UNAVAILABLE',
  'UI_UNAVAILABLE',
  'ELEMENT_NOT_FOUND',
  'ELEMENT_AMBIGUOUS',
  'OPERATION_CANCELLED',
  'OPERATION_TIMEOUT',
  'INTERNAL_ERROR',
] as const;

export type MacaronErrorCode = (typeof ERROR_CODES)[number];

export interface MacaronErrorDetails {
  code: MacaronErrorCode;
  message: string;
  suggestion?: string;
  details?: Record<string, unknown>;
}

export interface MacaronErrorOptions {
  suggestion?: string;
  details?: Record<string, unknown>;
  cause?: unknown;
}

/** The only error type thrown on purpose by Macaron. */
export class MacaronError extends Error {
  override readonly name = 'MacaronError';
  readonly code: MacaronErrorCode;
  readonly suggestion: string | undefined;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: MacaronErrorCode, message: string, options: MacaronErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.suggestion = options.suggestion;
    this.details = options.details;
  }

  toJSON(): MacaronErrorDetails {
    return {
      code: this.code,
      message: this.message,
      ...(this.suggestion === undefined ? {} : { suggestion: this.suggestion }),
      ...(this.details === undefined ? {} : { details: this.details }),
    };
  }

  /** Wraps anything thrown into a MacaronError, leaving existing ones untouched. */
  static from(error: unknown): MacaronError {
    if (error instanceof MacaronError) return error;
    if (error instanceof Error && error.name === 'AbortError') {
      return new MacaronError('OPERATION_CANCELLED', 'The operation was cancelled.', { cause: error });
    }
    const message = error instanceof Error ? error.message : String(error);
    return new MacaronError('INTERNAL_ERROR', message, { cause: error });
  }
}

/** Converts an aborted signal into the error it represents: a timeout, a custom reason, or cancellation. */
export function abortError(signal: AbortSignal): MacaronError {
  const reason: unknown = signal.reason;
  if (reason instanceof MacaronError) return reason;
  if (reason instanceof Error && reason.name === 'TimeoutError') {
    return new MacaronError('OPERATION_TIMEOUT', 'The operation timed out.', { cause: reason });
  }
  return new MacaronError('OPERATION_CANCELLED', 'The operation was cancelled.', { cause: reason });
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError(signal);
}
