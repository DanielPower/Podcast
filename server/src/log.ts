/** Minimal structured logging to stdout, one line per event. */
function write(level: string, area: string, message: string): void {
  console.log(`${new Date().toISOString()} ${level} [${area}] ${message}`);
}

export const log = {
  info: (area: string, message: string) => write('INFO', area, message),
  warn: (area: string, message: string) => write('WARN', area, message),
  error: (area: string, message: string) => write('ERROR', area, message),
};
