// The API's logs into the telemetry store (#1250). The platform's OTel bootstrap registers an OTLP log exporter and
// forwards PINO records to it; this API logs through Nest's ConsoleLogger instead, so without this nothing reached the
// LoggerProvider and GreptimeDB never created `opentelemetry_logs`.
//
// stdout is unchanged: every line is printed exactly as ConsoleLogger prints it, then emitted once through the global
// OTel logs API. With telemetry off the global provider is the no-op; with it on, the platform's runtime gate still
// decides whether anything leaves the process. The text is the same text stdout gets: the URL rewrites of the
// *.log-redaction.ts hooks run before any request is logged, and the collector's `attributes/redact` still applies.
import { ConsoleLogger, type LogLevel } from '@nestjs/common';
import { logs, SeverityNumber, type Logger as OtelLogger } from '@opentelemetry/api-logs';
import { inspect } from 'node:util';

/** OTel severity per Nest level. */
export const NEST_SEVERITY: Record<LogLevel, { number: SeverityNumber; text: string }> = {
  verbose: { number: SeverityNumber.TRACE, text: 'TRACE' },
  debug: { number: SeverityNumber.DEBUG, text: 'DEBUG' },
  log: { number: SeverityNumber.INFO, text: 'INFO' },
  warn: { number: SeverityNumber.WARN, text: 'WARN' },
  error: { number: SeverityNumber.ERROR, text: 'ERROR' },
  fatal: { number: SeverityNumber.FATAL, text: 'FATAL' },
};

const INSTRUMENTATION_SCOPE = 'nest';

function bodyOf(message: unknown): string {
  if (typeof message === 'string') return message;
  if (message instanceof Error) return message.message;
  return inspect(message, { depth: 5, breakLength: Infinity });
}

/** ConsoleLogger that also emits each record through the OTel logs API. */
export class TelemetryConsoleLogger extends ConsoleLogger {
  private otel: OtelLogger | null = null;

  // Resolved lazily: the logger is built before Nest boots, after the SDK registered its provider (src/instrumentation.ts).
  private otelLogger(): OtelLogger {
    this.otel ??= logs.getLogger(INSTRUMENTATION_SCOPE);
    return this.otel;
  }

  protected override printMessages(
    messages: unknown[],
    context = '',
    logLevel: LogLevel = 'log',
    writeStreamType?: 'stdout' | 'stderr',
    errorStack?: unknown,
  ): void {
    super.printMessages(messages, context, logLevel, writeStreamType, errorStack);
    try {
      const severity = NEST_SEVERITY[logLevel] ?? NEST_SEVERITY.log;
      for (const message of messages) {
        const attributes: Record<string, string> = {};
        if (context) attributes['log.context'] = context;
        const stack = typeof errorStack === 'string' ? errorStack : message instanceof Error ? message.stack : undefined;
        if (stack) attributes['exception.stacktrace'] = stack;
        if (message instanceof Error) attributes['exception.type'] = message.name;
        this.otelLogger().emit({
          severityNumber: severity.number,
          severityText: severity.text,
          body: bodyOf(message),
          attributes,
        });
      }
    } catch {
      // Telemetry never breaks logging.
    }
  }
}
