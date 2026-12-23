import type { MacaronErrorCode } from '@sugarcoat.sh/macaron-core';

export const EXIT_CODES = {
  0: 'Success.',
  1: 'The operation failed.',
  2: 'Invalid usage: a wrong or missing argument, or missing confirmation.',
  3: 'Something is missing from the environment, such as the SDK or a tool.',
  4: 'The target was not found, is ambiguous or is not in a usable state.',
  5: 'The operation timed out.',
  130: 'Cancelled.',
} as const;

export type ExitCode = keyof typeof EXIT_CODES;

const CODES: Partial<Record<MacaronErrorCode, ExitCode>> = {
  INVALID_ARGUMENT: 2,
  MISSING_ARGUMENT: 2,
  CONFIRMATION_REQUIRED: 2,
  NOT_ALLOWED: 2,
  CONFIG_INVALID: 2,
  FILE_NOT_FOUND: 2,
  FILE_EXISTS: 2,
  UNSUPPORTED_ARTIFACT: 2,
  PROJECT_NOT_FOUND: 2,
  PROJECT_AMBIGUOUS: 2,
  MODULE_NOT_FOUND: 2,
  MODULE_AMBIGUOUS: 2,
  VARIANT_NOT_FOUND: 2,
  VARIANT_AMBIGUOUS: 2,
  LICENSES_NOT_ACCEPTED: 2,
  KEY_NOT_FOUND: 2,
  KEY_EXISTS: 2,
  KEY_AMBIGUOUS: 2,
  KEYSTORE_INVALID: 2,
  PASSWORD_REQUIRED: 2,
  PASSWORD_WRONG: 2,
  ALREADY_SIGNED: 2,
  SDK_NOT_FOUND: 3,
  TOOL_NOT_FOUND: 3,
  JAVA_NOT_FOUND: 3,
  GRADLE_NOT_FOUND: 3,
  SYSTEM_IMAGE_NOT_FOUND: 3,
  SDK_PACKAGE_NOT_FOUND: 3,
  ENVIRONMENT_UNHEALTHY: 3,
  CREDENTIAL_STORE_UNAVAILABLE: 3,
  ADB_SERVER_FAILED: 3,
  NO_DEVICES: 4,
  DEVICE_NOT_FOUND: 4,
  DEVICE_UNAUTHORIZED: 4,
  DEVICE_OFFLINE: 4,
  DEVICE_NOT_READY: 4,
  MULTIPLE_DEVICES: 4,
  EMULATOR_NOT_FOUND: 4,
  EMULATOR_NOT_RUNNING: 4,
  EMULATOR_RUNNING: 4,
  APP_NOT_FOUND: 4,
  SNAPSHOT_NOT_FOUND: 4,
  PORT_RULE_NOT_FOUND: 4,
  ELEMENT_NOT_FOUND: 4,
  ELEMENT_AMBIGUOUS: 4,
  DEVICE_WAIT_TIMEOUT: 5,
  EMULATOR_BOOT_TIMEOUT: 5,
  OPERATION_TIMEOUT: 5,
  OPERATION_CANCELLED: 130,
};

export function exitCodeFor(code: MacaronErrorCode): ExitCode {
  return CODES[code] ?? 1;
}
