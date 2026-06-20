const STAGE_PATTERNS = [
  { stage: 'Finding album…', patterns: [/fetch albums page/i, /^candidate:/i, /invalid profile URL/i] },
  { stage: 'Loading photos…', patterns: [/pagination page/i, /tab pagination/i, /validate /i, /graphql/i] },
  { stage: 'Finishing up…', patterns: [/grid parsed/i, /chosen album/i, /chosen from embedded/i, /total fetch time/i] },
];

export function deriveProgressStage(debug) {
  if (!debug?.steps?.length) {
    return { stage: 'Starting…', detail: '' };
  }

  const lastStep = debug.steps[debug.steps.length - 1];
  let stage = 'Loading profile photos…';

  for (const entry of STAGE_PATTERNS) {
    if (entry.patterns.some((pattern) => pattern.test(lastStep))) {
      stage = entry.stage;
      break;
    }
  }

  return { stage, detail: lastStep };
}
