import 'dotenv/config';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { createPool } from '../db.js';
import { extractDbNameFromUrl } from '../legal/db-safety.js';
import {
  assertStageATablesPresent,
  ingestStandardJob,
  type IngestJobResult
} from '../standards/ingest/ingester.js';
import { writePilotReports } from '../standards/ingest/report.js';
import {
  assertWorkDirOutsideRepo,
  DEFAULT_PIPELINE_VERSION,
  loadAndValidateJobBundle,
  type JobArtifactsBundle
} from '../standards/ingest/schema.js';

export interface IngestStandardsCliArgs {
  workDir: string;
  databaseUrl?: string;
  pipelineVersion: string;
  dryRun: boolean;
  writeReport: boolean;
  verifyRerun: boolean;
}

export function parseIngestStandardsArgs(argv: string[]): IngestStandardsCliArgs {
  let workDir: string | undefined;
  let databaseUrl: string | undefined;
  let pipelineVersion = DEFAULT_PIPELINE_VERSION;
  let dryRun = false;
  let writeReport = false;
  let verifyRerun = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--work-dir') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) throw new Error('Thiếu giá trị cho --work-dir.');
      workDir = next;
    } else if (a === '--database-url') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) throw new Error('Thiếu giá trị cho --database-url.');
      databaseUrl = next;
    } else if (a === '--pipeline-version') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) throw new Error('Thiếu giá trị cho --pipeline-version.');
      pipelineVersion = next;
    } else if (a === '--dry-run') {
      dryRun = true;
    } else if (a === '--write-report') {
      writeReport = true;
    } else if (a === '--verify-rerun') {
      verifyRerun = true;
    } else {
      throw new Error(`Tham số không hỗ trợ: ${a}`);
    }
  }

  if (!workDir) {
    throw new Error(
      'Thiếu --work-dir <thư mục ngoài repo>. Ví dụ: npm run ingest:standards -- --work-dir /path/outside/repo --dry-run'
    );
  }

  return {
    workDir,
    databaseUrl,
    pipelineVersion,
    dryRun,
    writeReport,
    verifyRerun
  };
}

export async function discoverJobDirs(
  safeWorkDir: string,
  pipelineVersion: string
): Promise<string[]> {
  const jobsRoot = path.join(safeWorkDir, 'jobs');
  if (!existsSync(jobsRoot)) return [];
  const entries = (await readdir(jobsRoot, { withFileTypes: true }))
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  const dirs: string[] = [];
  for (const shaDir of entries) {
    const candidate = path.join(jobsRoot, shaDir, pipelineVersion);
    if (existsSync(path.join(candidate, 'manifest.json'))) {
      dirs.push(candidate);
    }
  }
  return dirs;
}

export interface RunIngestStandardsOutput {
  targetDatabaseName: string;
  workDir: string;
  pipelineVersion: string;
  dryRun: boolean;
  results: IngestJobResult[];
  rerunVerified?: {
    checked: boolean;
    duplicateJobsCreated: number;
    duplicateContentRowsCreated: number;
  };
  reportPaths?: {
    reportJsonPath: string;
    reportMdPath: string;
  };
}

export async function runIngestStandards(
  pool: pg.Pool,
  args: IngestStandardsCliArgs,
  targetDatabaseName: string
): Promise<RunIngestStandardsOutput> {
  const safeWorkDir = assertWorkDirOutsideRepo(args.workDir);
  await assertStageATablesPresent(pool);

  const jobDirs = await discoverJobDirs(safeWorkDir, args.pipelineVersion);
  const bundles: JobArtifactsBundle[] = [];
  for (const dir of jobDirs) {
    bundles.push(await loadAndValidateJobBundle(dir));
  }

  const results: IngestJobResult[] = [];
  for (const bundle of bundles) {
    results.push(await ingestStandardJob(pool, bundle, { dryRun: args.dryRun }));
  }

  let rerunVerified: RunIngestStandardsOutput['rerunVerified'];
  if (args.verifyRerun && !args.dryRun && bundles.length > 0) {
    let duplicateJobsCreated = 0;
    let duplicateContentRowsCreated = 0;
    for (const bundle of bundles) {
      const r2 = await ingestStandardJob(pool, bundle, { dryRun: false });
      if (r2.action === 'ingested') {
        duplicateJobsCreated += 1;
        duplicateContentRowsCreated +=
          r2.counts.pages + r2.counts.sections + r2.counts.chunks + r2.counts.tablesFormulas + r2.counts.citations;
      }
    }
    rerunVerified = {
      checked: true,
      duplicateJobsCreated,
      duplicateContentRowsCreated
    };
  }

  let reportPaths: RunIngestStandardsOutput['reportPaths'];
  if (args.writeReport) {
    const written = await writePilotReports({
      workDir: safeWorkDir,
      pipelineVersion: args.pipelineVersion,
      targetDatabaseName,
      bundles,
      results,
      rerunVerified
    });
    reportPaths = {
      reportJsonPath: written.reportJsonPath,
      reportMdPath: written.reportMdPath
    };
  }

  return {
    targetDatabaseName,
    workDir: safeWorkDir,
    pipelineVersion: args.pipelineVersion,
    dryRun: args.dryRun,
    results,
    rerunVerified,
    reportPaths
  };
}

async function main(): Promise<void> {
  const args = parseIngestStandardsArgs(process.argv.slice(2));
  const safeWorkDir = assertWorkDirOutsideRepo(args.workDir);
  // Bắt buộc chỉ định rõ database pilot/test: không fallback về config để tránh nạp nhầm production.
  const dbUrl = args.databaseUrl?.trim() || process.env.TEST_DATABASE_URL?.trim();
  if (!dbUrl) {
    throw new Error(
      'Thiếu database đích. Hãy truyền --database-url <pilot-test-db-url> hoặc đặt TEST_DATABASE_URL.'
    );
  }
  const dbName = extractDbNameFromUrl(dbUrl) ?? '(unknown)';
  console.log(
    `[ingest:standards] Target DB="${dbName}", workDir="${safeWorkDir}", pipelineVersion="${args.pipelineVersion}", dryRun=${args.dryRun}`
  );

  const pool = createPool(dbUrl);
  try {
    const output = await runIngestStandards(pool, args, dbName);
    console.log(
      JSON.stringify(
        {
          targetDatabaseName: output.targetDatabaseName,
          pipelineVersion: output.pipelineVersion,
          dryRun: output.dryRun,
          processed: output.results.length,
          decisions: {
            auto_ingest: output.results.filter((r) => r.decision === 'auto_ingest').length,
            needs_review: output.results.filter((r) => r.decision === 'needs_review').length,
            reject: output.results.filter((r) => r.decision === 'reject').length
          },
          rerunVerified: output.rerunVerified ?? null,
          reportPaths: output.reportPaths ?? null
        },
        null,
        2
      )
    );
  } finally {
    await pool.end();
  }
}

if (
  process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])
) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
