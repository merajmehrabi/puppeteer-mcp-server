import winston from 'winston';
import 'winston-daily-rotate-file';
import os from 'os';
import path from 'path';
import fs from 'fs';

// MCP clients may start the server in a read-only directory such as /, so log under the home directory
let logsDir: string;
try {
  logsDir = path.join(os.homedir(), '.puppeteer-mcp-server', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.accessSync(logsDir, fs.constants.W_OK);
} catch {
  // Containers and service users may have no writable home
  logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'puppeteer-mcp-server-'));
}

// Configure Winston logger
export const logger = winston.createLogger({
  level: 'debug',
  format: winston.format.combine(
    winston.format.timestamp({
      format: 'YYYY-MM-DD HH:mm:ss.SSS'
    }),
    winston.format.errors({ stack: true }),
    winston.format.splat(),
    winston.format.json()
  ),
  defaultMeta: { service: 'mcp-puppeteer' },
  transports: [
    // Write to rotating log files only to avoid interfering with MCP protocol
    new winston.transports.DailyRotateFile({
      filename: path.join(logsDir, 'mcp-puppeteer-%DATE%.log'),
      datePattern: 'YYYY-MM-DD',
      zippedArchive: true,
      maxSize: '20m',
      maxFiles: '14d',
      format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.json()
      )
    })
  ]
});

// Log unhandled errors
process.on('uncaughtException', (error) => {
  logger.error('Uncaught Exception:', error);
  process.exit(1);
});

process.on('unhandledRejection', (error) => {
  logger.error('Unhandled Rejection:', error);
});
