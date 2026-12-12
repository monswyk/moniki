import { type DestinationStream, type Logger, pino } from 'pino';
import type { AppConfig } from './config.js';

/** Paths redacted from every log record so credentials never reach the log output. */
const REDACT_PATHS = ['req.headers.authorization', 'req.headers.cookie', '*.password', '*.token'];

/** Creates the application logger: pino JSON on stdout (or `destination`, used by tests). */
export function createLogger(config: AppConfig, destination?: DestinationStream): Logger {
  return pino(
    {
      level: config.logLevel,
      redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    },
    destination,
  );
}
