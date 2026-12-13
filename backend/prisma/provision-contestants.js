import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const contestantsPath = path.join(__dirname, '..', 'data', 'dummy-participants.json');

function validateRoster(contestants) {
  const teamIds = new Set();
  const teamNames = new Set();
  const accessCodes = new Set();

  for (const team of contestants) {
    if (!team.teamId || !team.teamName || !team.accessCode || !Array.isArray(team.members) || team.members.length !== 3) {
      throw new Error(`Roster entry ${team.teamNumber ?? '(unknown)'} must have an ID, name, access code, and exactly three members.`);
    }
    if (teamIds.has(team.teamId) || teamNames.has(team.teamName.toLowerCase()) || accessCodes.has(team.accessCode)) {
      throw new Error(`Roster entry ${team.teamNumber} duplicates a team ID, name, or access code.`);
    }
    teamIds.add(team.teamId);
    teamNames.add(team.teamName.toLowerCase());
    accessCodes.add(team.accessCode);
  }
}

async function main() {
  const contestants = JSON.parse(fs.readFileSync(contestantsPath, 'utf8'));
  validateRoster(contestants);
  const phases = await prisma.phase.findMany({ orderBy: { number: 'asc' }, select: { id: true, number: true } });
  if (!phases.length) throw new Error('No challenge phases found. Run the challenge seed before provisioning contestants.');

  const prepared = await Promise.all(contestants.map(async (team) => ({
    ...team,
    teamCodeHash: await bcrypt.hash(team.accessCode, 10),
    teamCodeMask: `OBS07-••••-${team.accessCode.split('-').at(-1)}`,
  })));

  const result = await prisma.$transaction(async (tx) => {
    const existingTeams = await tx.team.findMany({ include: { members: { orderBy: { orderIndex: 'asc' } } } });
    const event = await tx.competitionEvent.findFirst();
    const plans = [];

    for (const team of prepared) {
      const byId = existingTeams.find((existing) => existing.id === team.teamId);
      const byName = existingTeams.find((existing) => existing.teamName.toLowerCase() === team.teamName.toLowerCase());
      const existing = byName || byId;

      if (!existing) {
        const codeAlreadyUsed = await Promise.any(
          existingTeams.map((candidate) => bcrypt.compare(team.accessCode, candidate.teamCodeHash)),
        ).catch(() => false);
        if (codeAlreadyUsed) throw new Error(`The access code for ${team.teamName} already belongs to a different team.`);
        plans.push({ kind: 'create', team });
        continue;
      }

      const codeMatches = await bcrypt.compare(team.accessCode, existing.teamCodeHash);
      const memberNames = existing.members.map((member) => member.fullName);
      const expectedNames = team.members;
      const rosterMatches = existing.teamName === team.teamName
        && existing.members.length === 3
        && memberNames.every((name, index) => name === expectedNames[index]);

      if (byId && byId !== existing && byId.teamName !== team.teamName) {
        throw new Error(`Team ID ${team.teamId} is already assigned to ${byId.teamName}.`);
      }
      if (byName && byId && byName.id !== byId.id) {
        throw new Error(`Team ${team.teamName} conflicts with the existing roster IDs.`);
      }
      if (!codeMatches || !rosterMatches || existing.status !== 'ACTIVE') {
        throw new Error(`Existing team ${team.teamName} does not match this roster. No changes were made.`);
      }
      plans.push({ kind: 'existing', team });
    }

    for (const plan of plans.filter((entry) => entry.kind === 'create')) {
      const { team } = plan;
      await tx.team.create({
        data: {
          id: team.teamId,
          teamName: team.teamName,
          teamCodeHash: team.teamCodeHash,
          teamCodeMask: team.teamCodeMask,
          status: 'ACTIVE',
          members: {
            create: team.members.map((fullName, index) => ({
              fullName,
              email: team.emails?.[fullName] ?? null,
              orderIndex: index + 1,
            })),
          },
          phaseStates: {
            create: phases.map((phase) => ({
              phaseId: phase.id,
              status: event?.status === 'RUNNING' && phase.number === 1 ? 'AVAILABLE' : 'LOCKED',
            })),
          },
        },
      });
    }

    return {
      created: plans.filter((entry) => entry.kind === 'create').length,
      alreadyProvisioned: plans.filter((entry) => entry.kind === 'existing').length,
    };
  }, { maxWait: 10000, timeout: 30000 });

  console.log(`Contestant roster ready: ${result.created} created, ${result.alreadyProvisioned} already present.`);
}

main()
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
