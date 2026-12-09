import type { ResolvedCitation, ResolveStandardResult } from './resolver.js';
import type { GateResult, QualityDecision, T5Artifact } from './schema.js';

export interface CombinedQualityResult {
  decision: QualityDecision;
  gates: Record<'G1' | 'G2' | 'G3' | 'G4' | 'G5' | 'G6' | 'G7', GateResult>;
  reasons: string[];
  citationStats: {
    total: number;
    linked: number;
    linkedStub: number;
    unlinked: number;
  };
}

/**
 * Kết hợp kết quả T5 từ Python với kiểm tra resolver DB (G1) và thống kê liên kết viện dẫn (G7).
 * Quyết định cuối cùng luôn nằm chặt trong `auto_ingest | needs_review | reject`.
 */
export function evaluateIngestQuality(
  t5: T5Artifact,
  resolution: ResolveStandardResult,
  crossHashConflict: boolean,
  resolvedCitations: readonly ResolvedCitation[]
): CombinedQualityResult {
  const gates: Record<'G1' | 'G2' | 'G3' | 'G4' | 'G5' | 'G6' | 'G7', GateResult> = {
    G1: { ...t5.gates.G1, metrics: { ...t5.gates.G1.metrics }, reasons: [...t5.gates.G1.reasons] },
    G2: { ...t5.gates.G2, metrics: { ...t5.gates.G2.metrics }, reasons: [...t5.gates.G2.reasons] },
    G3: { ...t5.gates.G3, metrics: { ...t5.gates.G3.metrics }, reasons: [...t5.gates.G3.reasons] },
    G4: { ...t5.gates.G4, metrics: { ...t5.gates.G4.metrics }, reasons: [...t5.gates.G4.reasons] },
    G5: { ...t5.gates.G5, metrics: { ...t5.gates.G5.metrics }, reasons: [...t5.gates.G5.reasons] },
    G6: { ...t5.gates.G6, metrics: { ...t5.gates.G6.metrics }, reasons: [...t5.gates.G6.reasons] },
    G7: { ...t5.gates.G7, metrics: { ...t5.gates.G7.metrics }, reasons: [...t5.gates.G7.reasons] }
  };

  gates.G1.metrics.resolver_outcome = resolution.outcome;
  if (resolution.outcome === 'needs_review') {
    if (gates.G1.status === 'pass') gates.G1.status = 'warn';
    if (!gates.G1.reasons.includes(resolution.reason)) {
      gates.G1.reasons.push(resolution.reason);
    }
  }
  if (crossHashConflict) {
    if (gates.G1.status === 'pass') gates.G1.status = 'warn';
    gates.G1.metrics.cross_hash_conflict = true;
    gates.G1.reasons.push('conflict_different_file_hash');
  }

  let linked = 0;
  let linkedStub = 0;
  let unlinked = 0;
  for (const c of resolvedCitations) {
    if (c.linkStatus === 'linked') linked += 1;
    else if (c.linkStatus === 'linked_stub') linkedStub += 1;
    else unlinked += 1;
  }
  const totalCitations = resolvedCitations.length;
  gates.G7.metrics = {
    ...gates.G7.metrics,
    citation_count: totalCitations,
    linked_count: linked,
    linked_stub_count: linkedStub,
    unlinked_count: unlinked,
    unlinked_ratio: totalCitations > 0 ? Number((unlinked / totalCitations).toFixed(4)) : 0
  };

  const allStatuses = Object.values(gates).map((g) => g.status);
  let decision: QualityDecision;
  if (allStatuses.includes('fail') || t5.decision === 'reject') {
    decision = 'reject';
  } else if (
    allStatuses.includes('warn') ||
    t5.decision === 'needs_review' ||
    resolution.outcome === 'needs_review' ||
    crossHashConflict
  ) {
    decision = 'needs_review';
  } else {
    decision = 'auto_ingest';
  }

  const reasons = Object.entries(gates).flatMap(([k, g]) => g.reasons.map((r) => `${k}:${r}`));

  return {
    decision,
    gates,
    reasons,
    citationStats: {
      total: totalCitations,
      linked,
      linkedStub,
      unlinked
    }
  };
}
