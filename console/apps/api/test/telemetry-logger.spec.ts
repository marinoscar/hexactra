import { logs, SeverityNumber, type LogRecord, type Logger, type LoggerProvider } from '@opentelemetry/api-logs';

import { TelemetryConsoleLogger } from '../src/telemetry-logger';

// #1250: the API's Nest logs reach the OTel logs API (and so the telemetry store), and stdout is unchanged.
describe('TelemetryConsoleLogger (#1250)', () => {
  const records: LogRecord[] = [];
  const provider: LoggerProvider = {
    getLogger: (): Logger => ({ emit: (record: LogRecord) => void records.push(record), enabled: () => true }),
  };
  let stdout: jest.SpyInstance;
  let stderr: jest.SpyInstance;

  beforeAll(() => {
    logs.setGlobalLoggerProvider(provider);
  });
  afterAll(() => {
    logs.disable();
  });
  beforeEach(() => {
    records.length = 0;
    stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(() => {
    stdout.mockRestore();
    stderr.mockRestore();
  });

  const logger = () => new TelemetryConsoleLogger({ logLevels: ['verbose', 'debug', 'log', 'warn', 'error', 'fatal'] });

  it.each([
    ['verbose', SeverityNumber.TRACE, 'TRACE'],
    ['debug', SeverityNumber.DEBUG, 'DEBUG'],
    ['log', SeverityNumber.INFO, 'INFO'],
    ['warn', SeverityNumber.WARN, 'WARN'],
    ['fatal', SeverityNumber.FATAL, 'FATAL'],
  ] as const)('emits %s with its severity and context, and still prints it', (level, number, text) => {
    logger()[level]('hello', 'Ctx');
    expect(records).toEqual([{ severityNumber: number, severityText: text, body: 'hello', attributes: { 'log.context': 'Ctx' } }]);
    expect(stdout.mock.calls.map(([line]) => String(line)).join('')).toContain('hello');
  });

  it('emits an error with its stack and prints it to stderr', () => {
    logger().error('boom', 'Error: boom\n    at x (y.ts:1:1)', 'Ctx');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ severityNumber: SeverityNumber.ERROR, body: 'boom' });
    expect(records[0].attributes).toMatchObject({ 'log.context': 'Ctx', 'exception.stacktrace': expect.stringContaining('at x') });
    expect(stderr.mock.calls.map(([line]) => String(line)).join('')).toContain('boom');
  });

  it('emits nothing for a level that is switched off', () => {
    new TelemetryConsoleLogger({ logLevels: ['error'] }).log('quiet', 'Ctx');
    expect(records).toHaveLength(0);
  });

  it('turns an object message into text', () => {
    logger().log({ a: 1 }, 'Ctx');
    expect(records[0].body).toBe('{ a: 1 }');
  });

  it('never throws when the telemetry logger does', () => {
    logs.disable();
    logs.setGlobalLoggerProvider({ getLogger: () => ({ emit: () => { throw new Error('exporter down'); }, enabled: () => true }) });
    expect(() => logger().log('still fine', 'Ctx')).not.toThrow();
    logs.disable();
    logs.setGlobalLoggerProvider(provider);
  });
});
