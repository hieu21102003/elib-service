import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { LocalDiskStorage } from '../storage/local-disk.js';

/**
 * Chuyển đổi file DOCX sang PDF full-text bằng LibreOffice headless (`soffice`):
 * - KHÔNG dùng shell string (`shell: false`).
 * - Mỗi lượt dùng user profile riêng trong `os.tmpdir()` (`-env:UserInstallation=...`)
 *   và đặt `HOME` trỏ về thư mục tạm đó để tránh xung đột lock hoặc lỗi quyền trong Docker.
 * - Có timeout rõ ràng (kill SIGKILL khi quá hạn).
 * - Lưu kết quả vào storage qua stream (`storage.save`) để an toàn khi `/tmp` và
 *   `STORAGE_ROOT` nằm trên hai filesystem khác nhau.
 */

export const PDF_MIME = 'application/pdf';
export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

const MAX_OUTPUT_BYTES = 64 * 1024;
const PDF_HEADER = '%PDF-';

export class LibreOfficeNotAvailableError extends Error {
  constructor(message = 'Máy chủ chưa cài LibreOffice (soffice) để chuyển đổi file DOCX') {
    super(message);
    this.name = 'LibreOfficeNotAvailableError';
  }
}

export class LibreOfficeTimeoutError extends Error {
  constructor(message = 'Hết thời gian xử lý LibreOffice khi chuyển đổi file DOCX sang PDF') {
    super(message);
    this.name = 'LibreOfficeTimeoutError';
  }
}

export interface LibreOfficeExecResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export type LibreOfficeRunner = (
  bin: string,
  args: string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv
) => Promise<LibreOfficeExecResult>;

export interface ConvertDocxToPdfOptions {
  libreofficePath?: string;
  timeoutMs: number;
  runner?: LibreOfficeRunner;
}

function assertSafeAbsPath(filePath: string, label: string): void {
  if (!filePath || !path.isAbsolute(filePath) || filePath.startsWith('-')) {
    throw new Error(`Đường dẫn ${label} không hợp lệ để truyền cho LibreOffice`);
  }
}

function sanitizeStderr(stderr: string, paths: string[]): string {
  let clean = stderr;
  for (const p of paths) {
    if (p) clean = clean.split(p).join('<path>');
  }
  return clean.replace(/\s+/g, ' ').trim().slice(0, 300);
}

function appendLimited(chunks: Buffer[], totalRef: { bytes: number }, chunk: Buffer): void {
  if (totalRef.bytes >= MAX_OUTPUT_BYTES) return;
  const remaining = MAX_OUTPUT_BYTES - totalRef.bytes;
  const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
  chunks.push(slice);
  totalRef.bytes += slice.length;
}

/**
 * Gọi tiến trình con LibreOffice không qua shell (`shell: false`), có timeout và
 * giới hạn bộ đệm stdout/stderr tối đa 64 KB mỗi luồng.
 */
export async function spawnLibreOffice(
  bin: string,
  args: string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv
): Promise<LibreOfficeExecResult> {
  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : 1;
  return await new Promise<LibreOfficeExecResult>((resolve, reject) => {
    let settled = false;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const stdoutSize = { bytes: 0 };
    const stderrSize = { bytes: 0 };

    const child = spawn(bin, args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...(env ? { env } : {}),
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // Tiến trình có thể đã thoát ngay trước khi kill.
      }
      reject(new LibreOfficeTimeoutError());
    }, effectiveTimeout);

    child.stdout?.on('data', (chunk: Buffer) => {
      appendLimited(stdoutChunks, stdoutSize, chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      appendLimited(stderrChunks, stderrSize, chunk);
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        reject(new LibreOfficeNotAvailableError());
        return;
      }
      reject(err);
    });

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve({
        exitCode: code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

async function assertValidPdfFile(filePath: string): Promise<void> {
  const st = await stat(filePath).catch(() => null);
  if (!st || !st.isFile() || st.size < PDF_HEADER.length) {
    throw new Error('File PDF do LibreOffice tạo ra không hợp lệ hoặc rỗng');
  }
  const fh = await open(filePath, 'r');
  try {
    const buf = Buffer.alloc(PDF_HEADER.length);
    const { bytesRead } = await fh.read(buf, 0, PDF_HEADER.length, 0);
    if (bytesRead < PDF_HEADER.length || buf.toString('latin1') !== PDF_HEADER) {
      throw new Error('File PDF do LibreOffice tạo ra không đúng định dạng %PDF-');
    }
  } finally {
    await fh.close();
  }
}

async function resolveGeneratedPdfPath(outDir: string, inputPath: string): Promise<string> {
  const expectedName = `${path.parse(inputPath).name}.pdf`;
  const expectedPath = path.join(outDir, expectedName);
  const expectedStat = await stat(expectedPath).catch(() => null);
  if (expectedStat?.isFile()) return expectedPath;

  const entries = await readdir(outDir);
  const firstPdf = entries.find((name) => name.toLowerCase().endsWith('.pdf'));
  if (!firstPdf) {
    throw new Error('LibreOffice kết thúc nhưng không tạo ra file PDF đầu ra');
  }
  return path.join(outDir, firstPdf);
}

/**
 * Chuyển đổi file DOCX tại `inputPath` sang PDF và lưu vào `destRelativePath` trong `storage`.
 */
export async function convertDocxToPdf(
  inputPath: string,
  storage: LocalDiskStorage,
  destRelativePath: string,
  opts: ConvertDocxToPdfOptions
): Promise<void> {
  assertSafeAbsPath(inputPath, 'inputPath');
  const bin = opts.libreofficePath?.trim() || 'soffice';
  const runner = opts.runner ?? spawnLibreOffice;

  const profileDir = await mkdtemp(path.join(os.tmpdir(), 'elib-lo-profile-'));
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'elib-lo-out-'));

  try {
    const args = [
      '--headless',
      '--nologo',
      '--nodefault',
      '--norestore',
      '--nolockcheck',
      `-env:UserInstallation=${pathToFileURL(profileDir).href}`,
      '--convert-to',
      'pdf:writer_pdf_Export',
      '--outdir',
      outDir,
      inputPath,
    ];
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: profileDir };
    const { exitCode, stderr } = await runner(bin, args, opts.timeoutMs, env);
    if (exitCode !== 0) {
      const detail = sanitizeStderr(stderr, [inputPath, outDir, profileDir]);
      throw new Error(
        `LibreOffice chuyển đổi DOCX sang PDF thất bại (mã ${exitCode})${detail ? `: ${detail}` : ''}`
      );
    }

    const pdfFilePath = await resolveGeneratedPdfPath(outDir, inputPath);
    await assertValidPdfFile(pdfFilePath);
    await storage.save(createReadStream(pdfFilePath), destRelativePath);
  } finally {
    await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(
      () => undefined
    );
    await rm(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(
      () => undefined
    );
  }
}
