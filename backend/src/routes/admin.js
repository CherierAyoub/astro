import crypto from 'node:crypto';
import express from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { requireAdminAuth } from '../lib/auth.js';
import { getSyncedEvent, logAudit } from '../services/competition.js';

const router = express.Router();
router.use(requireAdminAuth);

const resetEventSchema = z.object({ confirmation: z.literal('RESET EVENT DATA') });

router.get('/overview', async (req, res, next) => {
  try {
    const event = await getSyncedEvent();
    const [teams, phases, submissionsCount, vaultCount] = await Promise.all([
      prisma.team.findMany({
        orderBy: { createdAt: 'asc' },
        include: {
          members: { orderBy: { orderIndex: 'asc' } },
          phaseStates: { include: { phase: { select: { number: true, slug: true, title: true } } } },
          phaseScores: true,
        },
      }),
      prisma.phase.findMany({ orderBy: { number: 'asc' } }),
      prisma.submission.count({ where: { status: 'ACTIVE' } }),
      prisma.vaultAttempt.count(),
    ]);

    const progressMatrix = teams.map((t) => {
      let previousPhasesSubmitted = true;
      return {
        teamId: t.id,
        teamName: t.teamName,
        status: t.status,
        memberCount: t.members.length,
        phases: phases.map((p) => {
          const st = t.phaseStates.find((s) => s.phaseId === p.id);
          const rawStatus = st?.status ?? 'LOCKED';
          const status = !previousPhasesSubmitted ? 'LOCKED' : rawStatus;
          previousPhasesSubmitted = previousPhasesSubmitted && rawStatus === 'SUBMITTED';
          return {
            phaseNumber: p.number,
            phaseSlug: p.slug,
            status,
            submittedAt: st?.submittedAt ?? null,
          };
        }),
        totalScore: Math.round(t.phaseScores.reduce((acc, ps) => acc + ps.score, 0) * 100) / 100,
      };
    });

    res.json({
      event,
      stats: {
        totalTeams: teams.length,
        activeTeams: teams.filter((t) => t.status === 'ACTIVE').length,
        activeSubmissions: submissionsCount,
        vaultSealedCount: vaultCount,
      },
      phases: phases.map((p) => ({ number: p.number, slug: p.slug, title: p.title, maxPoints: p.maxPoints })),
      progressMatrix,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/competition/reset', async (req, res, next) => {
  try {
    const parsed = resetEventSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Type RESET EVENT DATA to confirm this operation.' });
    }

    const resetSummary = await prisma.$transaction(async (tx) => {
      const [submissions, questionScores, phaseScores, drafts, vaultAttempts, teamSessions, oldAuditEntries] = await Promise.all([
        tx.submission.count(),
        tx.questionScore.count(),
        tx.phaseScore.count(),
        tx.draftResponse.count(),
        tx.vaultAttempt.count(),
        tx.teamSession.count(),
        tx.auditLog.count(),
      ]);

      await tx.questionScore.deleteMany();
      await tx.phaseScore.deleteMany();
      await tx.submission.deleteMany();
      await tx.draftResponse.deleteMany();
      await tx.vaultAttempt.deleteMany();
      await tx.teamSession.deleteMany();
      await tx.teamPhaseState.updateMany({
        data: { status: 'LOCKED', startedAt: null, submittedAt: null },
      });

      const event = await tx.competitionEvent.findFirst();
      if (event) {
        await tx.competitionEvent.update({
          where: { id: event.id },
          data: {
            status: 'NOT_STARTED',
            startsAt: null,
            endsAt: null,
            startedBy: null,
            finalRevealAt: null,
          },
        });
      }

      await tx.auditLog.create({
        data: {
          actorId: req.admin.id,
          actorRole: req.admin.role,
          action: 'RESET_EVENT_DATA',
          targetType: 'CompetitionEvent',
          targetId: event?.id ?? 'event',
          metadataJson: JSON.stringify({
            submissions,
            questionScores,
            phaseScores,
            drafts,
            vaultAttempts,
            teamSessions,
            previousAuditEntries: oldAuditEntries,
            retained: ['teams', 'team members', 'admin users', 'challenge content'],
          }),
        },
      });

      return { submissions, questionScores, phaseScores, drafts, vaultAttempts, teamSessions };
    });

    res.json({ message: 'Event data reset. Team roster and challenge content were retained.', resetSummary });
  } catch (err) {
    next(err);
  }
});

router.post('/competition/start', async (req, res, next) => {
  try {
    const current = await getSyncedEvent();
    if (current.status !== 'NOT_STARTED') {
      return res.status(409).json({ error: `Cannot start event from state ${current.status}.` });
    }

    const now = new Date();
    const endsAt = new Date(now.getTime() + current.durationSeconds * 1000);

    const updated = await prisma.$transaction(async (tx) => {
      const event = await tx.competitionEvent.update({
        where: { id: current.id },
        data: {
          status: 'RUNNING',
          startsAt: now,
          endsAt,
          startedBy: req.admin.username,
        },
      });
      const firstPhase = await tx.phase.findUnique({ where: { number: 1 }, select: { id: true } });
      if (firstPhase) {
        await tx.teamPhaseState.updateMany({
          where: { phaseId: firstPhase.id, status: 'LOCKED' },
          data: { status: 'AVAILABLE' },
        });
      }
      return event;
    });

    await logAudit({
      actorId: req.admin.id,
      actorRole: req.admin.role,
      action: 'COMPETITION_STARTED',
      targetType: 'CompetitionEvent',
      targetId: updated.id,
      metadata: { startsAt: now.toISOString(), endsAt: endsAt.toISOString() },
    });

    res.json(await getSyncedEvent());
  } catch (err) {
    next(err);
  }
});

router.post('/competition/end', async (req, res, next) => {
  try {
    const current = await getSyncedEvent();
    if (current.status !== 'RUNNING') {
      return res.status(409).json({ error: 'Competition is not currently running.' });
    }
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : 'Organizer closed competition';
    const updated = await prisma.competitionEvent.update({
      where: { id: current.id },
      data: { status: 'ENDED', endsAt: new Date() },
    });
    await logAudit({
      actorId: req.admin.id,
      actorRole: req.admin.role,
      action: 'COMPETITION_ENDED_MANUAL',
      targetType: 'CompetitionEvent',
      targetId: updated.id,
      reason,
    });
    res.json(await getSyncedEvent());
  } catch (err) {
    next(err);
  }
});

router.post('/results/reveal', async (req, res, next) => {
  try {
    const current = await getSyncedEvent();
    if (current.resultsRevealed) {
      return res.status(409).json({ error: 'Results have already been revealed.' });
    }
    const now = new Date();
    const updated = await prisma.competitionEvent.update({
      where: { id: current.id },
      data: { finalRevealAt: now },
    });
    await logAudit({
      actorId: req.admin.id,
      actorRole: req.admin.role,
      action: 'RESULTS_REVEALED',
      targetType: 'CompetitionEvent',
      targetId: updated.id,
      reason: typeof req.body?.reason === 'string' ? req.body.reason.trim() : 'Organizer approved final reveal',
    });
    res.json(await getSyncedEvent());
  } catch (err) {
    next(err);
  }
});

// Team Management
function generateTeamCode() {
  const token = crypto.randomBytes(4).toString('hex').toUpperCase();
  return {
    raw: `OBS07-${token.slice(0, 4)}-${token.slice(4)}`,
    mask: `OBS07-••••-${token.slice(4)}`,
  };
}

const createTeamSchema = z.object({
  teamName: z.string().trim().min(2).max(80),
  members: z.array(z.string().trim().min(2).max(100)).length(3),
});

router.get('/teams', async (req, res, next) => {
  try {
    const teams = await prisma.team.findMany({
      orderBy: { createdAt: 'asc' },
      include: {
        members: { orderBy: { orderIndex: 'asc' } },
        phaseStates: { include: { phase: { select: { number: true, slug: true } } } },
        phaseScores: true,
      },
    });
    res.json({
      teams: teams.map((t) => ({
        id: t.id,
        teamName: t.teamName,
        codeMask: t.teamCodeMask,
        status: t.status,
        createdAt: t.createdAt,
        members: t.members,
        submittedCount: t.phaseStates.filter((s) => s.status === 'SUBMITTED').length,
        totalScore: Math.round(t.phaseScores.reduce((a, b) => a + b.score, 0) * 100) / 100,
      })),
    });
  } catch (err) {
    next(err);
  }
});

router.post('/teams', async (req, res, next) => {
  try {
    const parsed = createTeamSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Team name and exactly 3 member names are required.' });
    }
    const { raw, mask } = generateTeamCode();
    const codeHash = await bcrypt.hash(raw, 10);
    const phases = await prisma.phase.findMany({ orderBy: { number: 'asc' } });
    const event = await getSyncedEvent();

    const created = await prisma.team.create({
      data: {
        teamName: parsed.data.teamName,
        teamCodeHash: codeHash,
        teamCodeMask: mask,
        status: 'ACTIVE',
        members: {
          create: parsed.data.members.map((fullName, idx) => ({ fullName, orderIndex: idx + 1 })),
        },
        phaseStates: {
          create: phases.map((p) => ({
            phaseId: p.id,
            status: event.status === 'RUNNING' && p.number === 1 ? 'AVAILABLE' : 'LOCKED',
          })),
        },
      },
      include: { members: { orderBy: { orderIndex: 'asc' } } },
    });

    await logAudit({
      actorId: req.admin.id,
      actorRole: req.admin.role,
      action: 'TEAM_CREATED',
      targetType: 'Team',
      targetId: created.id,
      metadata: { teamName: created.teamName },
    });

    res.status(201).json({
      team: {
        id: created.id,
        teamName: created.teamName,
        codeMask: created.teamCodeMask,
        status: created.status,
        members: created.members,
      },
      issuedAccessCodeOnce: raw,
    });
  } catch (err) {
    if (err.code === 'P2002') {
      return res.status(409).json({ error: 'A team with that name already exists.' });
    }
    next(err);
  }
});

router.post('/teams/:teamId/reset-code', async (req, res, next) => {
  try {
    const team = await prisma.team.findUnique({ where: { id: req.params.teamId } });
    if (!team) return res.status(404).json({ error: 'Team not found.' });

    const { raw, mask } = generateTeamCode();
    const codeHash = await bcrypt.hash(raw, 10);
    await prisma.team.update({
      where: { id: team.id },
      data: { teamCodeHash: codeHash, teamCodeMask: mask },
    });
    await prisma.teamSession.deleteMany({ where: { teamId: team.id } });

    await logAudit({
      actorId: req.admin.id,
      actorRole: req.admin.role,
      action: 'TEAM_CODE_RESET',
      targetType: 'Team',
      targetId: team.id,
    });

    res.json({ teamId: team.id, codeMask: mask, issuedAccessCodeOnce: raw });
  } catch (err) {
    next(err);
  }
});

router.patch('/teams/:teamId/status', async (req, res, next) => {
  try {
    const status = req.body?.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE';
    const team = await prisma.team.update({
      where: { id: req.params.teamId },
      data: { status },
    });
    if (status === 'INACTIVE') {
      await prisma.teamSession.deleteMany({ where: { teamId: team.id } });
    }
    await logAudit({
      actorId: req.admin.id,
      actorRole: req.admin.role,
      action: 'TEAM_STATUS_CHANGED',
      targetType: 'Team',
      targetId: team.id,
      metadata: { status },
    });
    res.json({ id: team.id, status: team.status });
  } catch (err) {
    next(err);
  }
});

router.get('/teams/:teamId', async (req, res, next) => {
  try {
    const team = await prisma.team.findUnique({
      where: { id: req.params.teamId },
      include: {
        members: { orderBy: { orderIndex: 'asc' } },
        phaseStates: {
          include: { phase: { select: { number: true, slug: true, title: true, maxPoints: true } } },
          orderBy: { phase: { number: 'asc' } },
        },
        submissions: {
          orderBy: { submittedAt: 'desc' },
          include: {
            phase: { select: { number: true, slug: true, title: true } },
            phaseScore: true,
          },
        },
        vaultAttempts: { orderBy: { submittedAt: 'desc' } },
      },
    });
    if (!team) return res.status(404).json({ error: 'Team not found.' });
    res.json({
      team: {
        id: team.id,
        teamName: team.teamName,
        codeMask: team.teamCodeMask,
        status: team.status,
        createdAt: team.createdAt,
        members: team.members,
        phaseStates: team.phaseStates.map((state, index, states) => ({
          ...state,
          status: states.slice(0, index).every((earlier) => earlier.status === 'SUBMITTED')
            ? state.status
            : 'LOCKED',
        })),
        submissions: team.submissions,
        vaultAttempts: team.vaultAttempts,
      },
    });
  } catch (err) {
    next(err);
  }
});

// Submissions & Private Grading Inspector
router.get('/submissions', async (req, res, next) => {
  try {
    const submissions = await prisma.submission.findMany({
      orderBy: { submittedAt: 'desc' },
      include: {
        team: { select: { id: true, teamName: true } },
        phase: { select: { number: true, slug: true, title: true, maxPoints: true } },
        phaseScore: true,
      },
    });
    res.json({ submissions });
  } catch (err) {
    next(err);
  }
});

router.get('/submissions/:submissionId', async (req, res, next) => {
  try {
    const submission = await prisma.submission.findUnique({
      where: { id: req.params.submissionId },
      include: {
        team: { select: { id: true, teamName: true, teamCodeMask: true } },
        phase: { select: { number: true, slug: true, title: true, maxPoints: true } },
        phaseScore: true,
        answers: {
          include: {
            question: {
              select: {
                id: true,
                questionKey: true,
                type: true,
                promptJson: true,
                maxPoints: true,
                orderIndex: true,
                options: {
                  orderBy: { orderIndex: 'asc' },
                  select: { optionKey: true, label: true },
                },
              },
            },
          },
        },
        questionScores: true,
      },
    });
    if (!submission) return res.status(404).json({ error: 'Submission not found.' });

    const items = submission.answers
      .sort((a, b) => a.question.orderIndex - b.question.orderIndex)
      .map((ans) => {
        const qs = submission.questionScores.find((q) => q.questionId === ans.questionId);
        return {
          questionKey: ans.question.questionKey,
          type: ans.question.type,
          prompt: JSON.parse(ans.question.promptJson),
          options: ans.question.options,
          rawResponse: JSON.parse(ans.responseJson),
          normalizedResponse: JSON.parse(ans.normalizedResponseJson),
          awardedPoints: qs?.awardedPoints ?? 0,
          maxPoints: qs?.maxPoints ?? ans.question.maxPoints,
          gradingTracePrivate: qs ? JSON.parse(qs.gradingTracePrivate) : null,
        };
      });

    res.json({
      submission: {
        id: submission.id,
        receiptCode: submission.receiptCode,
        submittedAt: submission.submittedAt,
        version: submission.version,
        status: submission.status,
        team: {
          id: submission.team.id,
          teamName: submission.team.teamName,
          codeMask: submission.team.teamCodeMask,
        },
        phase: submission.phase,
        score: submission.phaseScore?.score ?? 0,
        maxPoints: submission.phase.maxPoints,
        items,
      },
    });
  } catch (err) {
    next(err);
  }
});

// Audited Phase Reopen
const reopenSchema = z.object({
  teamId: z.string().min(1),
  reason: z.string().trim().min(5).max(500),
});

router.post('/phases/:slug/reopen', async (req, res, next) => {
  try {
    const parsed = reopenSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'teamId and a detailed reason (min 5 chars) are required.' });
    }
    const phase = await prisma.phase.findUnique({ where: { slug: req.params.slug } });
    if (!phase) return res.status(404).json({ error: 'Phase not found.' });

    const state = await prisma.teamPhaseState.findUnique({
      where: { teamId_phaseId: { teamId: parsed.data.teamId, phaseId: phase.id } },
    });
    if (!state || state.status !== 'SUBMITTED') {
      return res.status(409).json({ error: 'Phase is not currently in SUBMITTED state for this team.' });
    }

    await prisma.$transaction(async (tx) => {
      await tx.submission.updateMany({
        where: { teamId: parsed.data.teamId, phaseId: phase.id, status: 'ACTIVE' },
        data: { status: 'SUPERSEDED' },
      });
      await tx.phaseScore.deleteMany({
        where: { teamId: parsed.data.teamId, phaseId: phase.id },
      });
      await tx.teamPhaseState.update({
        where: { id: state.id },
        data: { status: 'IN_PROGRESS', submittedAt: null },
      });
    });

    await logAudit({
      actorId: req.admin.id,
      actorRole: req.admin.role,
      action: 'PHASE_REOPENED',
      targetType: 'TeamPhaseState',
      targetId: `${parsed.data.teamId}:${phase.slug}`,
      reason: parsed.data.reason,
    });

    res.json({ ok: true, teamId: parsed.data.teamId, phaseSlug: phase.slug, status: 'IN_PROGRESS' });
  } catch (err) {
    next(err);
  }
});

// Organizer-only live leaderboard
router.get('/scores', async (req, res, next) => {
  try {
    const event = await getSyncedEvent();
    const teams = await prisma.team.findMany({
      include: {
        members: { orderBy: { orderIndex: 'asc' } },
        phaseScores: { include: { phase: { select: { number: true, title: true, maxPoints: true } } } },
        vaultAttempts: { take: 1, orderBy: { submittedAt: 'desc' } },
      },
    });

    const board = teams
      .map((t) => {
        const totalScore = Math.round(t.phaseScores.reduce((acc, ps) => acc + ps.score, 0) * 100) / 100;
        return {
          teamId: t.id,
          teamName: t.teamName,
          status: t.status,
          members: t.members.map((m) => m.fullName),
          totalScore,
          vaultSealed: t.vaultAttempts.length > 0,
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

    let rank = 1;
    for (let i = 0; i < board.length; i += 1) {
      if (i > 0 && board[i].totalScore < board[i - 1].totalScore) rank = i + 1;
      board[i].rank = rank;
      board[i].tied = board.filter((x) => x.totalScore === board[i].totalScore).length > 1;
    }

    res.json({ event, leaderboard: board });
  } catch (err) {
    next(err);
  }
});

router.get('/audit-log', async (req, res, next) => {
  try {
    const logs = await prisma.auditLog.findMany({
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    res.json({ logs });
  } catch (err) {
    next(err);
  }
});

// CSV Exports
function csvCell(val) {
  const s = String(val ?? '');
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

router.get('/export/results.csv', async (req, res, next) => {
  try {
    const teams = await prisma.team.findMany({
      orderBy: { teamName: 'asc' },
      include: {
        members: { orderBy: { orderIndex: 'asc' } },
        phaseScores: { include: { phase: true } },
      },
    });
    const header = ['Team ID', 'Team Name', 'Members', 'P1 (15)', 'P2 (25)', 'P3 (20)', 'P4 (25)', 'P5 (15)', 'Total (100)'];
    const rows = [header.join(',')];
    for (const t of teams) {
      const byP = {};
      for (const ps of t.phaseScores) byP[ps.phase.number] = ps.score;
      const total = Object.values(byP).reduce((a, b) => a + b, 0);
      rows.push([
        t.id,
        t.teamName,
        t.members.map((m) => m.fullName).join(' | '),
        byP[1] ?? 0,
        byP[2] ?? 0,
        byP[3] ?? 0,
        byP[4] ?? 0,
        byP[5] ?? 0,
        Math.round(total * 100) / 100,
      ].map(csvCell).join(','));
    }

    await logAudit({
      actorId: req.admin.id,
      actorRole: req.admin.role,
      action: 'EXPORT_RESULTS_CSV',
      targetType: 'Export',
      targetId: 'results.csv',
    });

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="astrodetective_results.csv"');
    res.send(rows.join('\n'));
  } catch (err) {
    next(err);
  }
});

router.get('/export/submissions.csv', async (req, res, next) => {
  try {
    const subs = await prisma.submission.findMany({
      orderBy: { submittedAt: 'asc' },
      include: {
        team: true,
        phase: true,
        phaseScore: true,
      },
    });
    const header = ['Submission ID', 'Receipt Code', 'Team Name', 'Phase', 'Version', 'Status', 'Score', 'Max Points', 'Submitted At'];
    const rows = [header.join(',')];
    for (const s of subs) {
      rows.push([
        s.id,
        s.receiptCode,
        s.team.teamName,
        `P${s.phase.number} - ${s.phase.title}`,
        s.version,
        s.status,
        s.phaseScore?.score ?? 0,
        s.phase.maxPoints,
        s.submittedAt.toISOString(),
      ].map(csvCell).join(','));
    }

    await logAudit({
      actorId: req.admin.id,
      actorRole: req.admin.role,
      action: 'EXPORT_SUBMISSIONS_CSV',
      targetType: 'Export',
      targetId: 'submissions.csv',
    });

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="astrodetective_submissions.csv"');
    res.send(rows.join('\n'));
  } catch (err) {
    next(err);
  }
});

export default router;
