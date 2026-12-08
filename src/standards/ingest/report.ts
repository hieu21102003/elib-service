import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { IngestJobResult } from './ingester.js';
import { assertWorkDirOutsideRepo, type JobArtifactsBundle } from './schema.js';

export interface PilotCoverageChecklist {
  manyTables: boolean;
  multipageTables: boolean;
  borderlessTables: boolean;
  manyFormulas: boolean;
  oldFontOrBrokenDiacritics: boolean;
  twoColumnLayout: boolean;
  multipleEditionsSameCode: boolean;
  denseCitations: boolean;
  englishStandard: boolean;
  annexForewordCommentary: boolean;
}

export interface PilotReportInput {
  workDir: string;
  pipelineVersion: string;
  targetDatabaseName: string;
  bundles: readonly JobArtifactsBundle[];
  results: readonly IngestJobResult[];
  rerunVerified?: {
    checked: boolean;
    duplicateJobsCreated: number;
    duplicateContentRowsCreated: number;
  };
  recommendations?: {
    codeFixes: string[];
    libraryLimits: string[];
    sourceDataIssues: string[];
    userDecisionsNeeded: string[];
  };
}

export interface PilotReportData {
  generatedAt: string;
  pipelineVersion: string;
  targetDatabaseName: string;
  totals: {
    files: number;
    autoIngest: number;
    needsReview: number;
    reject: number;
    autoIngestRate: number;
    needsReviewRate: number;
    rejectRate: number;
  };
  timingsMs: {
    perFile: Array<{ sourceFilename: string; totalMs: number; stages: Record<string, number> }>;
    stageTotals: Record<string, number>;
  };
  commonStageErrors: Array<{
    stage: string;
    codeRaw: string | null;
    reason: string;
    pdfPage: number | null;
    clause: string | null;
    snippet: string | null;
  }>;
  chunkAndArtifactIssues: {
    splitChunks: Array<{ codeRaw: string | null; chunkKey: string; page: number; flags: string[] }>;
    oversizedChunks: Array<{ codeRaw: string | null; chunkKey: string; tokenCount: number; page: number }>;
    lowConfidenceTablesFormulas: Array<{
      codeRaw: string | null;
      artifactKey: string;
      kind: 'table' | 'formula';
      page: number;
      confidence: number | null;
      useOriginalImage: boolean;
    }>;
  };
  gatesSummary: {
    thresholdsVersion: string;
    thresholds: Record<string, unknown>;
    byGate: Record<string, { pass: number; warn: number; fail: number }>;
  };
  citationRates: {
    total: number;
    linked: number;
    linkedStub: number;
    unlinked: number;
    linkedRate: number;
    linkedStubRate: number;
    unlinkedRate: number;
  };
  dbVsJsonReconciliation: {
    jsonTotals: { pages: number; sections: number; chunks: number; tablesFormulas: number; citations: number };
    ingestedTotals: { pages: number; sections: number; chunks: number; tablesFormulas: number; citations: number };
  };
  rerunIdempotency: {
    checked: boolean;
    duplicateJobsCreated: number;
    duplicateContentRowsCreated: number;
  };
  unverifiedPilotCases: string[];
  recommendations: {
    codeFixes: string[];
    libraryLimits: string[];
    sourceDataIssues: string[];
    userDecisionsNeeded: string[];
  };
}

function pct(part: number, total: number): number {
  return total > 0 ? Number((part / total).toFixed(4)) : 0;
}

/**
 * Tổng hợp dữ liệu báo cáo pilot theo đầy đủ mục 7 của brief (KHÔNG chứa nội dung toàn văn,
 * KHÔNG đưa phần so sánh PyMuPDF).
 */
export function buildPilotReportData(input: PilotReportInput): PilotReportData {
  const { bundles, results } = input;
  const total = results.length;
  const autoIngest = results.filter((r) => r.decision === 'auto_ingest').length;
  const needsReview = results.filter((r) => r.decision === 'needs_review').length;
  const reject = results.filter((r) => r.decision === 'reject').length;

  const resultBySha = new Map(results.map((r) => [r.fileSha256, r]));
  const stageTotals: Record<string, number> = { T0: 0, T1: 0, T2: 0, T3: 0, T4: 0, T5: 0 };
  const perFileTimings = results.map((r) => {
    let sum = 0;
    for (const st of ['T0', 'T1', 'T2', 'T3', 'T4', 'T5'] as const) {
      const ms = r.manifestStageDurationsMs[st] ?? 0;
      stageTotals[st] += ms;
      sum += ms;
    }
    return { sourceFilename: r.sourceFilename, totalMs: sum, stages: { ...r.manifestStageDurationsMs } };
  });

  const commonStageErrors: PilotReportData['commonStageErrors'] = [];
  const splitChunks: PilotReportData['chunkAndArtifactIssues']['splitChunks'] = [];
  const oversizedChunks: PilotReportData['chunkAndArtifactIssues']['oversizedChunks'] = [];
  const lowConfidenceTablesFormulas: PilotReportData['chunkAndArtifactIssues']['lowConfidenceTablesFormulas'] = [];

  const byGate: Record<string, { pass: number; warn: number; fail: number }> = {
    G1: { pass: 0, warn: 0, fail: 0 },
    G2: { pass: 0, warn: 0, fail: 0 },
    G3: { pass: 0, warn: 0, fail: 0 },
    G4: { pass: 0, warn: 0, fail: 0 },
    G5: { pass: 0, warn: 0, fail: 0 },
    G6: { pass: 0, warn: 0, fail: 0 },
    G7: { pass: 0, warn: 0, fail: 0 }
  };

  let citTotal = 0;
  let citLinked = 0;
  let citStub = 0;
  let citUnlinked = 0;

  const jsonTotals = { pages: 0, sections: 0, chunks: 0, tablesFormulas: 0, citations: 0 };
  const ingestedTotals = { pages: 0, sections: 0, chunks: 0, tablesFormulas: 0, citations: 0 };

  let hasManyTables = false;
  let hasMultipageTables = false;
  let hasBorderlessTables = false;
  let hasManyFormulas = false;
  let hasBrokenFont = false;
  let hasTwoCol = false;
  let hasDenseCitations = false;
  let hasEnglish = false;
  let hasAnnexForeword = false;
  const codeBaseYears = new Map<string, Set<number>>();

  for (const b of bundles) {
    const r = resultBySha.get(b.manifest.file_sha256);
    const codeRaw = b.t0.selected_code_raw ?? b.t0.source_filename;

    if (r) {
      for (const gKey of ['G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7'] as const) {
        const g = r.quality.gates[gKey];
        byGate[gKey][g.status] += 1;
        if (g.status !== 'pass') {
          for (const reason of g.reasons) {
            commonStageErrors.push({
              stage: gKey === 'G1' ? 'T0/G1' : gKey === 'G2' || gKey === 'G3' ? 'T1' : gKey === 'G4' ? 'T3' : gKey === 'G5' ? 'T4' : 'T2/G6',
              codeRaw,
              reason,
              pdfPage: null,
              clause: null,
              snippet: null
            });
          }
        }
      }
      citTotal += r.quality.citationStats.total;
      citLinked += r.quality.citationStats.linked;
      citStub += r.quality.citationStats.linkedStub;
      citUnlinked += r.quality.citationStats.unlinked;

      if (r.decision === 'auto_ingest') {
        jsonTotals.pages += b.t1.pages.length;
        jsonTotals.sections += b.t3.sections.length;
        jsonTotals.chunks += b.t4.chunks.length;
        jsonTotals.tablesFormulas += b.t2.tables.length + b.t2.formulas.length;
        jsonTotals.citations += b.t3.citations.length;

        ingestedTotals.pages += r.counts.pages;
        ingestedTotals.sections += r.counts.sections;
        ingestedTotals.chunks += r.counts.chunks;
        ingestedTotals.tablesFormulas += r.counts.tablesFormulas;
        ingestedTotals.citations += r.counts.citations;
      }
    }

    for (const ch of b.t4.chunks) {
      if (ch.flags.includes('split_clause_subpart')) {
        splitChunks.push({ codeRaw, chunkKey: ch.chunk_key, page: ch.pdf_page_start, flags: ch.flags });
      }
      if (ch.flags.includes('exceeds_token_limit')) {
        oversizedChunks.push({
          codeRaw,
          chunkKey: ch.chunk_key,
          tokenCount: ch.token_count,
          page: ch.pdf_page_start
        });
      }
    }

    for (const tb of b.t2.tables) {
      if (tb.is_multipage) hasMultipageTables = true;
      if (tb.extraction_method === 'borderless_text') hasBorderlessTables = true;
      if ((tb.extraction_confidence ?? 1) < 0.75 || tb.use_original_image) {
        lowConfidenceTablesFormulas.push({
          codeRaw,
          artifactKey: tb.artifact_key,
          kind: 'table',
          page: tb.pdf_page_start,
          confidence: tb.extraction_confidence,
          useOriginalImage: tb.use_original_image
        });
      }
    }
    for (const fm of b.t2.formulas) {
      if ((fm.extraction_confidence ?? 1) < 0.75 || fm.use_original_image) {
        lowConfidenceTablesFormulas.push({
          codeRaw,
          artifactKey: fm.artifact_key,
          kind: 'formula',
          page: fm.pdf_page_start,
          confidence: fm.extraction_confidence,
          useOriginalImage: fm.use_original_image
        });
      }
    }

    if (b.t2.tables.length >= 3) hasManyTables = true;
    if (b.t2.formulas.length >= 3) hasManyFormulas = true;
    if (b.t1.summary.garbled_pages > 0 || b.t1.summary.broken_diacritic_pages > 0) hasBrokenFont = true;
    if (b.t2.pages.some((p) => p.is_two_column)) hasTwoCol = true;
    if (b.t3.citations.length >= 10) hasDenseCitations = true;
    if (b.t0.selected_title_en && !b.t0.selected_title_vi) hasEnglish = true;
    if (b.t3.sections.some((s) => s.section_role === 'annex' || s.section_role === 'foreword' || s.section_role === 'commentary')) {
      hasAnnexForeword = true;
    }
    if (b.t0.selected_code_raw && b.t0.selected_year) {
      const base = b.t0.selected_code_raw.replace(/[:\-]\d{4}.*$/, '').trim().toUpperCase();
      const set = codeBaseYears.get(base) ?? new Set<number>();
      set.add(b.t0.selected_year);
      codeBaseYears.set(base, set);
    }
  }

  const hasMultiEditions = [...codeBaseYears.values()].some((s) => s.size >= 2);
  const unverifiedPilotCases: string[] = [];
  if (!hasManyTables) unverifiedPilotCases.push('Nhiều bảng trong một file — chưa kiểm chứng vì pilot chưa có file tương ứng.');
  if (!hasMultipageTables) unverifiedPilotCases.push('Bảng nhiều trang — chưa kiểm chứng vì pilot chưa có file tương ứng.');
  if (!hasBorderlessTables) unverifiedPilotCases.push('Bảng không kẻ khung — chưa kiểm chứng vì pilot chưa có file tương ứng.');
  if (!hasManyFormulas) unverifiedPilotCases.push('Nhiều công thức — chưa kiểm chứng vì pilot chưa có file tương ứng.');
  if (!hasBrokenFont) unverifiedPilotCases.push('Font cũ / vỡ dấu tiếng Việt — chưa kiểm chứng vì pilot chưa có file tương ứng.');
  if (!hasTwoCol) unverifiedPilotCases.push('Bố cục hai cột — chưa kiểm chứng vì pilot chưa có file tương ứng.');
  if (!hasMultiEditions) unverifiedPilotCases.push('Cùng mã nhiều phiên bản/năm — chưa kiểm chứng vì pilot chưa có file tương ứng.');
  if (!hasDenseCitations) unverifiedPilotCases.push('Viện dẫn dày — chưa kiểm chứng vì pilot chưa có file tương ứng.');
  if (!hasEnglish) unverifiedPilotCases.push('Tiêu chuẩn tiếng Anh — chưa kiểm chứng vì pilot chưa có file tương ứng.');
  if (!hasAnnexForeword) unverifiedPilotCases.push('Phụ lục / lời nói đầu / giải thích — chưa kiểm chứng vì pilot chưa có file tương ứng.');

  const firstT5 = bundles[0]?.t5;

  return {
    generatedAt: new Date().toISOString(),
    pipelineVersion: input.pipelineVersion,
    targetDatabaseName: input.targetDatabaseName,
    totals: {
      files: total,
      autoIngest,
      needsReview,
      reject,
      autoIngestRate: pct(autoIngest, total),
      needsReviewRate: pct(needsReview, total),
      rejectRate: pct(reject, total)
    },
    timingsMs: {
      perFile: perFileTimings,
      stageTotals
    },
    commonStageErrors,
    chunkAndArtifactIssues: {
      splitChunks,
      oversizedChunks,
      lowConfidenceTablesFormulas
    },
    gatesSummary: {
      thresholdsVersion: firstT5?.thresholds_version ?? '1.0.0',
      thresholds: firstT5?.thresholds ?? {},
      byGate
    },
    citationRates: {
      total: citTotal,
      linked: citLinked,
      linkedStub: citStub,
      unlinked: citUnlinked,
      linkedRate: pct(citLinked, citTotal),
      linkedStubRate: pct(citStub, citTotal),
      unlinkedRate: pct(citUnlinked, citTotal)
    },
    dbVsJsonReconciliation: {
      jsonTotals,
      ingestedTotals
    },
    rerunIdempotency: input.rerunVerified ?? {
      checked: false,
      duplicateJobsCreated: 0,
      duplicateContentRowsCreated: 0
    },
    unverifiedPilotCases,
    recommendations: input.recommendations ?? {
      codeFixes: [],
      libraryLimits: ['Đánh giá cục bộ chỉ dùng pdfplumber + pypdfium2 (không thêm PyMuPDF/AGPL).'],
      sourceDataIssues: [],
      userDecisionsNeeded: []
    }
  };
}

export function renderPilotReportMarkdown(data: PilotReportData): string {
  const lines: string[] = [
    `# Báo cáo Pilot Standards RAG Chặng B (\`${data.pipelineVersion}\`)`,
    '',
    `- Thời điểm tạo: ${data.generatedAt}`,
    `- Database đích: \`${data.targetDatabaseName}\``,
    '',
    '## 1. Tổng quan quyết định (G1–G7)',
    '',
    `- Tổng số file pilot: **${data.totals.files}**`,
    `- \`auto_ingest\`: **${data.totals.autoIngest}** (${(data.totals.autoIngestRate * 100).toFixed(1)}%)`,
    `- \`needs_review\`: **${data.totals.needsReview}** (${(data.totals.needsReviewRate * 100).toFixed(1)}%)`,
    `- \`reject\`: **${data.totals.reject}** (${(data.totals.rejectRate * 100).toFixed(1)}%)`,
    '',
    '## 2. Thời gian xử lý theo tầng (ms)',
    '',
    `| Tầng | Tổng thời gian (ms) |`,
    '| --- | ---: |',
    ...Object.entries(data.timingsMs.stageTotals).map(([st, ms]) => `| ${st} | ${ms} |`),
    '',
    '## 3. Đối chiếu bản ghi nạp DB vs JSON (`auto_ingest`)',
    '',
    '| Loại bản ghi | JSON | Đã nạp DB |',
    '| --- | ---: | ---: |',
    `| Pages | ${data.dbVsJsonReconciliation.jsonTotals.pages} | ${data.dbVsJsonReconciliation.ingestedTotals.pages} |`,
    `| Sections | ${data.dbVsJsonReconciliation.jsonTotals.sections} | ${data.dbVsJsonReconciliation.ingestedTotals.sections} |`,
    `| Chunks | ${data.dbVsJsonReconciliation.jsonTotals.chunks} | ${data.dbVsJsonReconciliation.ingestedTotals.chunks} |`,
    `| Tables/Formulas | ${data.dbVsJsonReconciliation.jsonTotals.tablesFormulas} | ${data.dbVsJsonReconciliation.ingestedTotals.tablesFormulas} |`,
    `| Citations | ${data.dbVsJsonReconciliation.jsonTotals.citations} | ${data.dbVsJsonReconciliation.ingestedTotals.citations} |`,
    '',
    '## 4. Tỷ lệ viện dẫn & Chạy lại lần hai',
    '',
    `- Viện dẫn: tổng **${data.citationRates.total}** — \`linked\`: ${data.citationRates.linked}, \`linked_stub\`: ${data.citationRates.linkedStub}, \`unlinked\`: ${data.citationRates.unlinked}.`,
    `- Chạy lại lần hai: ${data.rerunIdempotency.checked ? `đã kiểm chứng (job trùng: ${data.rerunIdempotency.duplicateJobsCreated}, nội dung trùng: ${data.rerunIdempotency.duplicateContentRowsCreated})` : 'chưa chạy kiểm chứng rerun'}.`,
    '',
    '## 5. Vấn đề chunk / bảng / công thức & trường hợp chưa kiểm chứng',
    '',
    `- Chunk tách mục con: ${data.chunkAndArtifactIssues.splitChunks.length}`,
    `- Chunk vượt giới hạn token: ${data.chunkAndArtifactIssues.oversizedChunks.length}`,
    `- Bảng/công thức độ tin cậy thấp hoặc dùng ảnh gốc: ${data.chunkAndArtifactIssues.lowConfidenceTablesFormulas.length}`,
    ...(data.unverifiedPilotCases.length > 0
      ? data.unverifiedPilotCases.map((u) => `- ${u}`)
      : ['- Đã bao phủ đầy đủ các nhóm trường hợp khó của pilot.']),
    '',
    '## 6. Đề xuất cho vòng sau (chỉ đánh giá `pdfplumber` / `pypdfium2`)',
    '',
    ...data.recommendations.libraryLimits.map((x) => `- Giới hạn thư viện: ${x}`),
    ...data.recommendations.codeFixes.map((x) => `- Lỗi code cần sửa: ${x}`),
    ...data.recommendations.sourceDataIssues.map((x) => `- Dữ liệu nguồn: ${x}`),
    ...data.recommendations.userDecisionsNeeded.map((x) => `- Cần duyệt: ${x}`)
  ];
  return lines.join('\n') + '\n';
}

async function atomicWriteUtf8(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`
  );
  await writeFile(tmpPath, content, 'utf8');
  await rename(tmpPath, filePath);
}

/**
 * Ghi `pilot-report.md` và `pilot-report.json` ra `<work-dir>/reports/` ngoài repository.
 */
export async function writePilotReports(
  input: PilotReportInput
): Promise<{ reportJsonPath: string; reportMdPath: string; data: PilotReportData }> {
  const safeWorkDir = assertWorkDirOutsideRepo(input.workDir);
  const reportsDir = path.join(safeWorkDir, 'reports');
  const data = buildPilotReportData(input);
  const md = renderPilotReportMarkdown(data);

  const reportJsonPath = path.join(reportsDir, 'pilot-report.json');
  const reportMdPath = path.join(reportsDir, 'pilot-report.md');

  await atomicWriteUtf8(reportJsonPath, JSON.stringify(data, null, 2) + '\n');
  await atomicWriteUtf8(reportMdPath, md);

  return { reportJsonPath, reportMdPath, data };
}
