export class Logger {
  constructor(private namespace: string) {}

  info(message: string, data?: any) {
    console.log(`[${this.namespace}] ${message}`, data ? JSON.stringify(data) : '');
  }

  error(message: string, error?: any) {
    console.error(`[${this.namespace}] ${message}`, error || '');
  }

  warn(message: string, data?: any) {
    console.warn(`[${this.namespace}] ${message}`, data ? JSON.stringify(data) : '');
  }

  debug(message: string, data?: any) {
    if (process.env.DEBUG) {
      console.debug(`[${this.namespace}] ${message}`, data ? JSON.stringify(data) : '');
    }
  }
}