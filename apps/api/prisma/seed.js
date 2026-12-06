/**
 * Seed: creates Junction A so a reviewer has something to look at immediately.
 *
 * Junction B is deliberately NOT seeded — creating it through the UI form is
 * part of the demo, and it is the thing that proves no geometry is hardcoded.
 */

import 'dotenv/config';

import { prisma } from '../src/infra/prisma.js';
import * as repo from '../src/models/junctionRepo.js';

const JUNCTION_A = {
  id: 'JUNCTION_A',
  name: 'Junction A — Main Corridor',
  config: {
    phases: [
      { id: 'NS', directions: ['NORTH', 'SOUTH'] },
      { id: 'EW', directions: ['EAST', 'WEST'] },
    ],
  },
};

async function main() {
  const exists = await repo.junctionExists(JUNCTION_A.id);
  if (exists) {
    console.log(`[seed] ${JUNCTION_A.id} already exists — nothing to do.`);
    return;
  }

  await repo.createJunction(JUNCTION_A);
  console.log(`[seed] created ${JUNCTION_A.id} (${JUNCTION_A.name})`);
  console.log('[seed] phases: NS = NORTH+SOUTH, EW = EAST+WEST');
  console.log('[seed] create Junction B from the operator console to see dynamic configuration.');
}

main()
  .catch((err) => {
    console.error('[seed] failed:', err.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
