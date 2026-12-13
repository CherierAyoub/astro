import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { requireTeamAuth } from '../lib/auth.js';
import { getSyncedEvent, logAudit } from '../services/competition.js';
import { gradeQuestion } from '../services/grading.js';
import { loadTpfStamps, queryDatasetChart, queryDatasetRows } from '../services/dataset.js';

const router = express.Router();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(__dirname, '..', '..');
const HINTS_DIR = path.join(BACKEND_ROOT, 'data', 'hints');
const PARTICIPANT_CSV = path.join(BACKEND_ROOT, 'data', 'participant', 'ASTRODETECTIVE_Participant_Data_Q03_Q07_Q11_Q15.csv');

// Parses hints/hints.js (a JSON object assigned to window.HINTS) once and caches it.
let cachedHints = null;
function loadHints() {
  if (cachedHints) return cachedHints;
  const raw = fs.readFileSync(path.join(HINTS_DIR, 'hints.js'), 'utf-8');
  const start = raw.indexOf('{', raw.indexOf('window.HINTS'));
  const end = raw.lastIndexOf('}');
  cachedHints = JSON.parse(raw.slice(start, end + 1));
  return cachedHints;
}

async function teamHasPhaseUnlocked(teamId, phaseNumber) {
  const phase = await prisma.phase.findUnique({ where: { number: phaseNumber } });
  if (!phase) return false;
  const state = await prisma.teamPhaseState.findUnique({
    where: { teamId_phaseId: { teamId, phaseId: phase.id } },
  });
  if (!state || state.status === 'LOCKED') return false;
  if (phaseNumber === 1) return true;

  const earlierPhases = await prisma.phase.findMany({
    where: { number: { lt: phaseNumber } },
    select: { id: true },
  });
  const earlierStates = await prisma.teamPhaseState.findMany({
    where: { teamId, phaseId: { in: earlierPhases.map((item) => item.id) } },
    select: { status: true },
  });
  return earlierStates.length === earlierPhases.length
    && earlierStates.every((earlier) => earlier.status === 'SUBMITTED');
}

// Public/team competition clock
router.get('/competition/state', async (req, res, next) => {
  try {
    const state = await getSyncedEvent();
    res.json(state);
  } catch (err) {
    next(err);
  }
});

// Helper: build participant-safe evidence payload for structured evidence items
function getEvidencePayload(evidenceKey) {
  const tpf = loadTpfStamps();
  const payloads = {
    'EV-01-HDR': {
      kind: 'header_excerpt',
      fields: [
        { key: 'TIMESYS', value: 'TDB', note: 'Barycentric Dynamical Time' },
        { key: 'TIMEUNIT', value: 'd', note: 'Days' },
        { key: 'BJDREFI', value: '2454833', note: 'Kepler BJD integer offset' },
        { key: 'BJDREFF', value: '0.0', note: 'Kepler BJD fractional offset' },
        { key: 'FILEVER', value: '6.1', note: 'DR25 pipeline FITS format' },
        { key: 'EXPOSURE', value: '1800 s (~29.424 min)', note: 'Long-Cadence integration' },
        { key: 'QUARTERS', value: 'Q0–Q17 (18 quarters)', note: 'Full mission baseline' },
      ],
    },
    'EV-01-CAT': {
      kind: 'catalogue_table',
      note: 'Real catalogue parameters (OBS-C1) alongside clearly labelled fictional distractor records.',
      rows: [
        { candidateId: 'OBS-C1', designation: 'KIC 8311864', spectralClass: 'G2V', teff: '5757 ± 85 K', logg: '4.32 ± 0.05', radius: '1.11 ± 0.10 R_sun', quarters: 'Q0–Q17', origin: 'Kepler Input Catalog / DR25' },
        { candidateId: 'OBS-C2', designation: 'OBS-SIM-M4', spectralClass: 'M4V', teff: '3450 ± 110 K', logg: '4.88 ± 0.08', radius: '0.28 ± 0.03 R_sun', quarters: 'Q1–Q4', origin: 'Fictional Distractor' },
        { candidateId: 'OBS-C3', designation: 'OBS-SIM-G8III', spectralClass: 'G8III', teff: '4820 ± 95 K', logg: '2.45 ± 0.12', radius: '10.4 ± 1.2 R_sun', quarters: 'Q0–Q17', origin: 'Fictional Distractor' },
        { candidateId: 'OBS-C4', designation: 'OBS-SIM-F2V', spectralClass: 'F2V', teff: '6890 ± 120 K', logg: '4.18 ± 0.06', radius: '1.52 ± 0.09 R_sun', quarters: 'Q3–Q9', origin: 'Fictional Distractor' },
      ],
    },
    'EV-02-DICT': {
      kind: 'data_dictionary',
      qualityBits: [
        { bit: 5, value: 32, meaning: 'Reaction wheel desaturation event' },
        { bit: 7, value: 128, meaning: 'Cosmic ray detected in optimal aperture' },
        { bit: 13, value: 8192, meaning: 'Cosmic ray detected in collateral pixel' },
        { bit: 15, value: 32768, meaning: 'Detector electronics anomaly / not in fine point' },
      ],
      notes: 'Compound SAP_QUALITY values are sums of active bit values (e.g. 32800 = 32768 + 32). Never silently interpolate missing-flux rows.',
    },
    'EV-03-XREF': {
      kind: 'cross_reference',
      kicId: 'KIC 8311864',
      koiId: 'K07016.01',
      keplerName: 'Kepler-452',
      provenance: 'NASA Exoplanet Archive Overview & DR25 KOI Table',
      caution: 'Do not mix ephemeris solutions across different pipeline releases without labelling provenance.',
    },
    'EV-03-EPH': {
      kind: 'event_fragments',
      workingEphemerisNote: 'Working parameters: T0 = 314.970 BKJD, P = 384.847556 d, Duration = 9.969 h.',
      fragments: [
        { id: 'EVT-Q3', quarter: 'Q3', tMidBkjd: 314.970000, uncertaintyDays: 0.015, cadences: 20 },
        { id: 'EVT-Q7', quarter: 'Q7', tMidBkjd: 699.817556, uncertaintyDays: 0.015, cadences: 20 },
        { id: 'EVT-Q11', quarter: 'Q11', tMidBkjd: 1084.665112, uncertaintyDays: 0.015, cadences: 20 },
        { id: 'EVT-Q15', quarter: 'Q15', tMidBkjd: 1469.512668, uncertaintyDays: 0.015, cadences: 20 },
      ],
    },
    'EV-04-DR25': {
      kind: 'dr25_metrics',
      reportDate: '2016-01-30',
      metrics: [
        { metric: 'Observed Transits', value: '4', context: 'Q3, Q7, Q11, Q15' },
        { metric: 'Maximum MES', value: '7.6', context: 'Bootstrap threshold = 7.7 (MES sits just below threshold)' },
        { metric: 'Transit Model-Fit SNR', value: '8.7', context: 'Distinct from MES; do not interchange' },
        { metric: 'Bootstrap FAP', value: '1.4334 × 10^-12', context: 'Conditional on pipeline bootstrap noise model' },
        { metric: 'Difference-Image Offset (KIC)', value: '1.687 ± 0.529 arcsec (3.19σ)', context: '3/4 good metrics (Q3 poor); TCERT flag CENT_FEW_DIFFS' },
        { metric: 'Odd-Even Depth / Epoch Sig.', value: '44.09% / 89.11%', context: 'Pipeline chi-square significances, not planet probabilities' },
        { metric: 'Secondary Event', value: 'MES = 3.6; depth 67.0 ± 19.6 ppm', context: 'Weak secondary diagnostic' },
        { metric: 'Rolling-Band Severity', value: '0 (all 4 transits)', context: 'No rolling-band flag triggered for these 4 events' },
        { metric: 'FPP Row (vespa / DR25)', value: 'fpp_prob = 0.0086; fpp_score = 0.99', context: 'fpp_score is DR25 shape score 1 - P(boxy) - P(long); Archive FPP reliability requires MES > 10' },
      ],
    },
    'EV-04-TPF': {
      kind: 'tpf_stamps',
      quarters: tpf,
      sapReconstruction: [
        { quarter: 'Q3', matchedCadences: 4137, medianAbsDiff: 0.00134, correlation: 0.999999999, optPixels: 8 },
        { quarter: 'Q7', matchedCadences: 4227, medianAbsDiff: 0.00140, correlation: 0.999999998, optPixels: 8 },
        { quarter: 'Q11', matchedCadences: 4514, medianAbsDiff: 0.00140, correlation: 0.999999999, optPixels: 8 },
        { quarter: 'Q15', matchedCadences: 4384, medianAbsDiff: 0.00140, correlation: 0.999999999, optPixels: 11 },
      ],
    },
    'EV-04-MULLALLY': {
      kind: 'literature_summary',
      items: [
        {
          source: 'NASA Exoplanet Archive',
          status: 'Confirmed / Controversial',
          summary: 'Lists Kepler-452 b in the confirmed planets table while explicitly flagging it as controversial.',
        },
        {
          source: 'Kepler DR25 TCERT / Robovetter',
          status: 'Planet Candidate',
          summary: 'Classifies KOI K07016.01 as a Planet Candidate with minor centroid flag CENT_FEW_DIFFS.',
        },
        {
          source: 'Jenkins et al. (2015), AJ 150, 56',
          status: 'Discovery Paper',
          summary: 'Excluded two poor difference images and reported 0.782 ± 0.33 arcsec (2.35σ) offset from target.',
        },
        {
          source: 'Mullally et al. (2018), AJ 155, 210',
          status: 'Reliability Critique',
          summary: 'Argued that purely statistical validation could not reach 99% reliability against instrumental artifacts for this low-SNR, long-period candidate.',
        },
      ],
    },
    'EV-05-SYNTH': {
      kind: 'synthesis_index',
      evidenceIds: ['EV-01-CAT', 'EV-02-LC', 'EV-03-EPH', 'EV-04-DR25', 'EV-04-TPF', 'EV-04-MULLALLY'],
    },
  };
  return payloads[evidenceKey] ?? null;
}

// List all 5 phases with team's current state (never exposes scores/correctness)
router.get('/phases', requireTeamAuth, async (req, res, next) => {
  try {
    const eventState = await getSyncedEvent();
    const phases = await prisma.phase.findMany({
      where: { published: true },
      orderBy: { number: 'asc' },
      include: {
        teamStates: { where: { teamId: req.team.id } },
        submissions: {
          where: { teamId: req.team.id, status: 'ACTIVE' },
          orderBy: { version: 'desc' },
          take: 1,
          select: { receiptCode: true, submittedAt: true, version: true },
        },
      },
    });

    let previousPhasesSubmitted = true;
    const items = phases.map((p) => {
      const state = p.teamStates[0];
      const sub = p.submissions[0];
      const rawStatus = state?.status ?? 'LOCKED';
      const effectiveStatus = eventState.status === 'NOT_STARTED' || !previousPhasesSubmitted
        ? 'LOCKED'
        : rawStatus;
      previousPhasesSubmitted = previousPhasesSubmitted && rawStatus === 'SUBMITTED';
      return {
        number: p.number,
        slug: p.slug,
        title: p.title,
        subtitle: p.subtitle,
        maxPoints: p.maxPoints,
        status: effectiveStatus,
        startedAt: state?.startedAt ?? null,
        submittedAt: state?.submittedAt ?? null,
        receiptCode: sub?.receiptCode ?? null,
      };
    });

    res.json({ event: eventState, phases: items });
  } catch (err) {
    next(err);
  }
});

// Get single unlocked phase (strictly public fields only)
router.get('/phases/:slug', requireTeamAuth, async (req, res, next) => {
  try {
    const eventState = await getSyncedEvent();
    if (eventState.status === 'NOT_STARTED') {
      return res.status(403).json({ error: 'Competition has not started yet.' });
    }
    const phase = await prisma.phase.findUnique({
      where: { slug: req.params.slug },
      include: {
        versions: { orderBy: { publishedAt: 'desc' }, take: 1 },
        evidence: { where: { visibility: 'PARTICIPANT' } },
        questions: {
          orderBy: { orderIndex: 'asc' },
          include: { options: { orderBy: { orderIndex: 'asc' } } },
        },
        teamStates: { where: { teamId: req.team.id } },
        submissions: {
          where: { teamId: req.team.id, status: 'ACTIVE' },
          orderBy: { version: 'desc' },
          take: 1,
          select: { receiptCode: true, submittedAt: true, version: true },
        },
      },
    });

    if (!phase) return res.status(404).json({ error: 'Phase not found.' });
    const teamState = phase.teamStates[0];
    if (!teamState || !(await teamHasPhaseUnlocked(req.team.id, phase.number))) {
      return res.status(403).json({ error: 'This phase is sealed until you submit the previous phase.' });
    }

    const drafts = await prisma.draftResponse.findMany({
      where: { teamId: req.team.id, phaseId: phase.id },
    });
    const draftMap = {};
    let lastSavedAt = null;
    for (const d of drafts) {
      draftMap[d.questionId] = JSON.parse(d.responseJson);
      if (!lastSavedAt || d.updatedAt > lastSavedAt) lastSavedAt = d.updatedAt;
    }

    const publicContent = phase.versions[0] ? JSON.parse(phase.versions[0].publicContentJson) : {};

    res.json({
      event: eventState,
      phase: {
        id: phase.id,
        number: phase.number,
        slug: phase.slug,
        title: phase.title,
        subtitle: phase.subtitle,
        maxPoints: phase.maxPoints,
        status: teamState.status,
        receiptCode: phase.submissions[0]?.receiptCode ?? null,
        submittedAt: phase.submissions[0]?.submittedAt ?? null,
        publicContent,
        evidence: phase.evidence.map((e) => ({
          evidenceKey: e.evidenceKey,
          title: e.title,
          category: e.category,
          fileType: e.fileType,
          description: e.description,
          provenance: JSON.parse(e.provenanceJson),
          checksum: e.checksum,
          payload: getEvidencePayload(e.evidenceKey),
        })),
        questions: phase.questions.map((q) => ({
          id: q.id,
          questionKey: q.questionKey,
          type: q.type,
          maxPoints: q.maxPoints,
          orderIndex: q.orderIndex,
          prompt: JSON.parse(q.promptJson),
          options: q.options.map((o) => ({ optionKey: o.optionKey, label: o.label })),
        })),
        drafts: draftMap,
        lastSavedAt,
      },
    });
  } catch (err) {
    next(err);
  }
});

// Autosave drafts
const draftSchema = z.object({
  responses: z.record(z.string(), z.any()),
});

router.put('/phases/:slug/draft', requireTeamAuth, async (req, res, next) => {
  try {
    const eventState = await getSyncedEvent();
    if (eventState.status !== 'RUNNING') {
      return res.status(403).json({ error: 'Drafts cannot be modified when the competition is not running.' });
    }

    const parsed = draftSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid draft payload.' });

    const phase = await prisma.phase.findUnique({
      where: { slug: req.params.slug },
      include: { questions: true, teamStates: { where: { teamId: req.team.id } } },
    });
    if (!phase) return res.status(404).json({ error: 'Phase not found.' });

    const teamState = phase.teamStates[0];
    if (!teamState || !(await teamHasPhaseUnlocked(req.team.id, phase.number))) {
      return res.status(403).json({ error: 'Phase is sealed until you submit the previous phase.' });
    }
    if (teamState.status === 'SUBMITTED') {
      return res.status(409).json({ error: 'Phase is already submitted and immutable.' });
    }

    const validQIds = new Set(phase.questions.map((q) => q.id));
    const entries = Object.entries(parsed.data.responses).filter(([qId]) => validQIds.has(qId));

    await prisma.$transaction(async (tx) => {
      if (teamState.status === 'AVAILABLE') {
        await tx.teamPhaseState.update({
          where: { id: teamState.id },
          data: { status: 'IN_PROGRESS', startedAt: new Date() },
        });
      }
      for (const [questionId, resp] of entries) {
        await tx.draftResponse.upsert({
          where: {
            teamId_phaseId_questionId: {
              teamId: req.team.id,
              phaseId: phase.id,
              questionId,
            },
          },
          update: { responseJson: JSON.stringify(resp) },
          create: {
            teamId: req.team.id,
            phaseId: phase.id,
            questionId,
            responseJson: JSON.stringify(resp),
          },
        });
      }
    });

    res.json({ savedAt: new Date().toISOString(), count: entries.length });
  } catch (err) {
    next(err);
  }
});

// Final phase submission (atomic, idempotent, neutral receipt only)
const submitSchema = z.object({
  idempotencyKey: z.string().trim().min(8).max(128).optional(),
  responses: z.record(z.string(), z.any()).optional(),
});

router.post('/phases/:slug/submit', requireTeamAuth, async (req, res, next) => {
  try {
    const eventState = await getSyncedEvent();
    if (eventState.status !== 'RUNNING') {
      return res.status(403).json({ error: 'Submissions are closed: competition is not running.' });
    }
    if (eventState.endsAt && new Date() >= new Date(eventState.endsAt)) {
      return res.status(403).json({ error: 'Global deadline has elapsed. Submissions are locked.' });
    }

    const parsed = submitSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: 'Invalid submission payload.' });

    const idempotencyKey = parsed.data.idempotencyKey || crypto.randomUUID();

    const phase = await prisma.phase.findUnique({
      where: { slug: req.params.slug },
      include: {
        questions: {
          orderBy: { orderIndex: 'asc' },
          include: { gradingRule: true },
        },
        teamStates: { where: { teamId: req.team.id } },
      },
    });
    if (!phase) return res.status(404).json({ error: 'Phase not found.' });

    // Check idempotency first
    const existingByKey = await prisma.submission.findUnique({
      where: {
        teamId_phaseId_idempotencyKey: {
          teamId: req.team.id,
          phaseId: phase.id,
          idempotencyKey,
        },
      },
    });
    if (existingByKey) {
      const nextPhase = await prisma.phase.findUnique({ where: { number: phase.number + 1 } });
      return res.json({
        receiptCode: existingByKey.receiptCode,
        teamId: req.team.id,
        teamName: req.team.teamName,
        phaseNumber: phase.number,
        phaseSlug: phase.slug,
        phaseTitle: phase.title,
        submittedAt: existingByKey.submittedAt.toISOString(),
        nextPhaseSlug: nextPhase?.slug ?? null,
      });
    }

    const teamState = phase.teamStates[0];
    if (!teamState || !(await teamHasPhaseUnlocked(req.team.id, phase.number))) {
      return res.status(403).json({ error: 'Phase is sealed until you submit the previous phase.' });
    }
    if (teamState.status === 'SUBMITTED') {
      return res.status(409).json({ error: 'Phase has already been submitted.' });
    }

    // Merge saved drafts with any final responses in body
    const drafts = await prisma.draftResponse.findMany({
      where: { teamId: req.team.id, phaseId: phase.id },
    });
    const mergedResponses = {};
    for (const d of drafts) {
      mergedResponses[d.questionId] = JSON.parse(d.responseJson);
    }
    if (parsed.data.responses) {
      for (const [qId, val] of Object.entries(parsed.data.responses)) {
        mergedResponses[qId] = val;
      }
    }

    const contentHash = crypto.createHash('sha256').update(JSON.stringify(mergedResponses)).digest('hex');
    const receiptCode = `OBS07-P${String(phase.number).padStart(2, '0')}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

    const prevCount = await prisma.submission.count({
      where: { teamId: req.team.id, phaseId: phase.id },
    });
    const nextVersion = prevCount + 1;

    const result = await prisma.$transaction(async (tx) => {
      const submission = await tx.submission.create({
        data: {
          teamId: req.team.id,
          phaseId: phase.id,
          receiptCode,
          contentHash,
          version: nextVersion,
          status: 'ACTIVE',
          idempotencyKey,
        },
      });

      let phaseTotal = 0;
      for (const q of phase.questions) {
        const rawResp = mergedResponses[q.id] ?? {};
        const graded = q.gradingRule
          ? gradeQuestion(q, q.gradingRule, rawResp)
          : { awardedPoints: 0, maxPoints: q.maxPoints, normalizedResponse: rawResp, trace: { noRule: true } };

        phaseTotal += graded.awardedPoints;

        await tx.submissionAnswer.create({
          data: {
            submissionId: submission.id,
            questionId: q.id,
            responseJson: JSON.stringify(rawResp),
            normalizedResponseJson: JSON.stringify(graded.normalizedResponse),
          },
        });

        await tx.questionScore.create({
          data: {
            submissionId: submission.id,
            questionId: q.id,
            awardedPoints: graded.awardedPoints,
            maxPoints: graded.maxPoints,
            gradingTracePrivate: JSON.stringify(graded.trace),
          },
        });
      }

      await tx.phaseScore.create({
        data: {
          teamId: req.team.id,
          phaseId: phase.id,
          submissionId: submission.id,
          score: Math.round(phaseTotal * 1000) / 1000,
          maxPoints: phase.maxPoints,
        },
      });

      await tx.teamPhaseState.update({
        where: { id: teamState.id },
        data: { status: 'SUBMITTED', submittedAt: submission.submittedAt },
      });

      const nextPhase = await tx.phase.findUnique({ where: { number: phase.number + 1 } });
      if (nextPhase) {
        const nextState = await tx.teamPhaseState.findUnique({
          where: { teamId_phaseId: { teamId: req.team.id, phaseId: nextPhase.id } },
        });
        if (nextState && nextState.status === 'LOCKED') {
          await tx.teamPhaseState.update({
            where: { id: nextState.id },
            data: { status: 'AVAILABLE' },
          });
        }
      }

      return { submission, nextPhaseSlug: nextPhase?.slug ?? null };
    });

    await logAudit({
      actorId: req.team.id,
      actorRole: 'TEAM',
      action: 'PHASE_SUBMITTED',
      targetType: 'Phase',
      targetId: phase.slug,
      metadata: { receiptCode: result.submission.receiptCode, version: nextVersion },
    });

    // STRICTLY NEUTRAL RECEIPT ONLY
    res.status(201).json({
      receiptCode: result.submission.receiptCode,
      teamId: req.team.id,
      teamName: req.team.teamName,
      phaseNumber: phase.number,
      phaseSlug: phase.slug,
      phaseTitle: phase.title,
      submittedAt: result.submission.submittedAt.toISOString(),
      nextPhaseSlug: result.nextPhaseSlug,
    });
  } catch (err) {
    next(err);
  }
});

// Neutral receipt lookup (team-scoped, no scores)
router.get('/receipts/:receiptCode', requireTeamAuth, async (req, res, next) => {
  try {
    const sub = await prisma.submission.findUnique({
      where: { receiptCode: req.params.receiptCode },
      include: { phase: true },
    });
    if (!sub || sub.teamId !== req.team.id) {
      return res.status(404).json({ error: 'Receipt not found.' });
    }
    const nextPhase = await prisma.phase.findUnique({ where: { number: sub.phase.number + 1 } });
    res.json({
      receiptCode: sub.receiptCode,
      teamId: req.team.id,
      teamName: req.team.teamName,
      phaseNumber: sub.phase.number,
      phaseSlug: sub.phase.slug,
      phaseTitle: sub.phase.title,
      submittedAt: sub.submittedAt.toISOString(),
      nextPhaseSlug: nextPhase?.slug ?? null,
    });
  } catch (err) {
    next(err);
  }
});

// Case Archive (only unlocked phases' PARTICIPANT assets)
router.get('/archive', requireTeamAuth, async (req, res, next) => {
  try {
    const eventState = await getSyncedEvent();
    const phases = await prisma.phase.findMany({ orderBy: { number: 'asc' }, select: { id: true, number: true } });
    const unlockedIds = eventState.status === 'NOT_STARTED' ? [] : (await Promise.all(
      phases.map(async (phase) => (await teamHasPhaseUnlocked(req.team.id, phase.number) ? phase.id : null)),
    )).filter(Boolean);

    const assets = await prisma.evidenceAsset.findMany({
      where: { visibility: 'PARTICIPANT', phaseId: { in: unlockedIds } },
      include: { phase: { select: { number: true, slug: true, title: true } } },
      orderBy: [{ phase: { number: 'asc' } }, { evidenceKey: 'asc' }],
    });

    res.json({
      assets: assets.map((a) => ({
        evidenceKey: a.evidenceKey,
        title: a.title,
        category: a.category,
        fileType: a.fileType,
        description: a.description,
        provenance: JSON.parse(a.provenanceJson),
        checksum: a.checksum,
        phase: a.phase,
      })),
    });
  } catch (err) {
    next(err);
  }
});

router.get('/archive/:evidenceKey', requireTeamAuth, async (req, res, next) => {
  try {
    const eventState = await getSyncedEvent();
    if (eventState.status === 'NOT_STARTED') {
      return res.status(403).json({ error: 'Archive is sealed until competition start.' });
    }

    const asset = await prisma.evidenceAsset.findUnique({
      where: { evidenceKey: req.params.evidenceKey },
      include: { phase: { select: { id: true, number: true, slug: true, title: true } } },
    });
    if (!asset || asset.visibility !== 'PARTICIPANT') {
      return res.status(404).json({ error: 'Evidence record not found.' });
    }

    if (!(await teamHasPhaseUnlocked(req.team.id, asset.phase.number))) {
      return res.status(403).json({ error: 'Evidence record belongs to a sealed phase.' });
    }

    res.json({
      evidenceKey: asset.evidenceKey,
      title: asset.title,
      category: asset.category,
      fileType: asset.fileType,
      description: asset.description,
      provenance: JSON.parse(asset.provenanceJson),
      checksum: asset.checksum,
      phase: asset.phase,
      payload: getEvidencePayload(asset.evidenceKey),
    });
  } catch (err) {
    next(err);
  }
});

// Visual Data Lab endpoints (requires Phase 02 unlocked)
async function requirePhase2Unlocked(req, res, next) {
  try {
    const eventState = await getSyncedEvent();
    if (eventState.status === 'NOT_STARTED') {
      return res.status(403).json({ error: 'Dataset is locked until competition starts.' });
    }
    if (!(await teamHasPhaseUnlocked(req.team.id, 2))) {
      return res.status(403).json({ error: 'Submit Phase 01 to unlock Phase 02 and access the Visual Data Lab.' });
    }
    next();
  } catch (err) {
    next(err);
  }
}

router.get('/datasets/:key/meta', requireTeamAuth, requirePhase2Unlocked, async (req, res, next) => {
  try {
    const ds = await prisma.dataset.findUnique({ where: { datasetKey: req.params.key } });
    if (!ds || ds.accessLevel !== 'PARTICIPANT') {
      return res.status(404).json({ error: 'Dataset not found.' });
    }
    res.json({
      datasetKey: ds.datasetKey,
      version: ds.version,
      title: ds.title,
      checksum: ds.checksum,
      schema: JSON.parse(ds.schemaJson),
      manifest: JSON.parse(ds.sourceManifest),
    });
  } catch (err) {
    next(err);
  }
});

router.get('/datasets/:key/rows', requireTeamAuth, requirePhase2Unlocked, async (req, res, next) => {
  try {
    if (req.params.key !== 'kepler452-q3-q7-q11-q15') {
      return res.status(404).json({ error: 'Dataset not found.' });
    }
    const result = queryDatasetRows({
      quarter: req.query.quarter,
      timeMin: req.query.timeMin,
      timeMax: req.query.timeMax,
      qualityFilter: req.query.qualityFilter,
      page: req.query.page,
      pageSize: req.query.pageSize,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.get('/datasets/:key/chart', requireTeamAuth, requirePhase2Unlocked, async (req, res, next) => {
  try {
    if (req.params.key !== 'kepler452-q3-q7-q11-q15') {
      return res.status(404).json({ error: 'Dataset not found.' });
    }
    const result = queryDatasetChart({
      quarter: req.query.quarter,
      timeMin: req.query.timeMin,
      timeMax: req.query.timeMax,
      qualityFilter: req.query.qualityFilter,
      fluxColumn: req.query.fluxColumn,
      maxPoints: req.query.maxPoints,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.get('/datasets/:key/tpf', requireTeamAuth, requirePhase2Unlocked, (req, res) => {
  res.json({ stamps: loadTpfStamps() });
});

// Participant CSV download (Phase 02 unlocked only; never served as a static file)
router.get('/datasets/:key/download', requireTeamAuth, requirePhase2Unlocked, (req, res) => {
  if (req.params.key !== 'kepler452-q3-q7-q11-q15') {
    return res.status(404).json({ error: 'Dataset not found.' });
  }
  res.download(PARTICIPANT_CSV, 'ASTRODETECTIVE_Participant_Data_Q03_Q07_Q11_Q15.csv');
});

// Participant-safe hint notebooks, released phase by phase
router.get('/phases/:slug/hints', requireTeamAuth, async (req, res, next) => {
  try {
    const eventState = await getSyncedEvent();
    if (eventState.status === 'NOT_STARTED') {
      return res.status(403).json({ error: 'Hints are sealed until competition start.' });
    }
    const phase = await prisma.phase.findUnique({ where: { slug: req.params.slug } });
    if (!phase) return res.status(404).json({ error: 'Phase not found.' });
    if (!(await teamHasPhaseUnlocked(req.team.id, phase.number))) {
      return res.status(403).json({ error: 'This phase is currently locked.' });
    }
    const list = loadHints()[String(phase.number)] || [];
    const hints = list.map((h) => {
      const copy = JSON.parse(JSON.stringify(h));
      if (copy.out?.src) copy.out.src = `/api/hints/img/${path.basename(copy.out.src)}`;
      return copy;
    });
    res.json({ phaseNumber: phase.number, hints });
  } catch (err) {
    next(err);
  }
});

router.get('/hints/img/:file', requireTeamAuth, async (req, res, next) => {
  try {
    const match = /^p([1-5])_[a-z0-9_]+\.svg$/.exec(req.params.file);
    if (!match) return res.status(404).json({ error: 'Not found.' });
    const eventState = await getSyncedEvent();
    if (eventState.status === 'NOT_STARTED') {
      return res.status(403).json({ error: 'Hints are sealed until competition start.' });
    }
    if (!(await teamHasPhaseUnlocked(req.team.id, Number(match[1])))) {
      return res.status(403).json({ error: 'This phase is currently locked.' });
    }
    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.sendFile(req.params.file, { root: path.join(HINTS_DIR, 'out') });
  } catch (err) {
    next(err);
  }
});

// Cosmic Vault server-side seal verification (does NOT reveal score)
router.post('/vault/seal', requireTeamAuth, async (req, res, next) => {
  try {
    const eventState = await getSyncedEvent();
    if (eventState.status === 'NOT_STARTED') {
      return res.status(403).json({ error: 'Competition has not started.' });
    }

    const states = await prisma.teamPhaseState.findMany({
      where: { teamId: req.team.id },
      include: { phase: true },
    });
    const allSubmitted = states.length === 5 && states.every((s) => s.status === 'SUBMITTED');
    if (!allSubmitted) {
      return res.status(400).json({ error: 'All five investigation phases must be submitted before sealing the Cosmic Vault.' });
    }

    const existingVault = await prisma.vaultAttempt.findFirst({
      where: { teamId: req.team.id },
      orderBy: { submittedAt: 'desc' },
    });
    if (existingVault) {
      return res.json({
        sealed: true,
        receiptCode: existingVault.receiptCode,
        submittedAt: existingVault.submittedAt.toISOString(),
        message: 'Case file sealed in Observatory 07 Cosmic Vault. Await organizer-triggered results reveal.',
      });
    }

    const receiptCode = `VAULT-07-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const attempt = await prisma.vaultAttempt.create({
      data: {
        teamId: req.team.id,
        validated: true,
        resultPrivate: JSON.stringify({ phasesCompleted: 5, sealedAt: new Date().toISOString() }),
        receiptCode,
      },
    });

    await logAudit({
      actorId: req.team.id,
      actorRole: 'TEAM',
      action: 'COSMIC_VAULT_SEALED',
      targetType: 'Team',
      targetId: req.team.id,
      metadata: { receiptCode },
    });

    res.status(201).json({
      sealed: true,
      receiptCode: attempt.receiptCode,
      submittedAt: attempt.submittedAt.toISOString(),
      message: 'Case file sealed in Observatory 07 Cosmic Vault. Await organizer-triggered results reveal.',
    });
  } catch (err) {
    next(err);
  }
});

// Post-reveal results (strictly locked until organizer triggers finalRevealAt)
router.get('/results', requireTeamAuth, async (req, res, next) => {
  try {
    const eventState = await getSyncedEvent();
    if (!eventState.resultsRevealed) {
      return res.status(403).json({ error: 'Final results have not been revealed by the organizers yet.' });
    }

    const teams = await prisma.team.findMany({
      where: { status: 'ACTIVE' },
      include: {
        members: { orderBy: { orderIndex: 'asc' } },
        phaseScores: { include: { phase: { select: { number: true, title: true, maxPoints: true } } } },
      },
    });

    const leaderboard = teams
      .map((t) => {
        const total = t.phaseScores.reduce((acc, ps) => acc + ps.score, 0);
        return {
          teamId: t.id,
          teamName: t.teamName,
          isSelf: t.id === req.team.id,
          totalScore: Math.round(total * 100) / 100,
          phases: t.phaseScores
            .sort((a, b) => a.phase.number - b.phase.number)
            .map((ps) => ({
              phaseNumber: ps.phase.number,
              phaseTitle: ps.phase.title,
              score: ps.score,
              maxPoints: ps.maxPoints,
            })),
        };
      })
      .sort((a, b) => b.totalScore - a.totalScore);

    // Assign standard competition ranks (ties share the same rank!)
    let currentRank = 1;
    for (let i = 0; i < leaderboard.length; i += 1) {
      if (i > 0 && leaderboard[i].totalScore < leaderboard[i - 1].totalScore) {
        currentRank = i + 1;
      }
      leaderboard[i].rank = currentRank;
      leaderboard[i].tied = leaderboard.filter((x) => x.totalScore === leaderboard[i].totalScore).length > 1;
    }

    res.json({
      event: eventState,
      leaderboard,
    });
  } catch (err) {
    next(err);
  }
});

export default router;
