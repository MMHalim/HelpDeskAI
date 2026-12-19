/**
 * Step-by-step procedure tracking.
 *
 * Models drift when they must remember on their own which documented step
 * comes next, so the engine tracks it: one article is followed per session,
 * `state.kbStepsCompleted` counts the steps already given, and every reply is
 * told the single step it must give.
 */
import type { TroubleshootingState } from '@helpdesk/shared';
import type {
  KnowledgeArticleContext,
  ProcedurePlan,
  TroubleshootingOption,
} from '../ai/types.js';

/** Buttons shown under every documented step. */
export const STEP_OPTIONS: TroubleshootingOption[] = [
  { label: '✅ Solved', value: 'Yes, that solved the issue.' },
  { label: '❌ Not yet', value: 'No, the issue is still there.' },
];

function normalize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

const TEAM_HANDLE = /(?<![\w@])@[a-z0-9][a-z0-9._-]*[a-z0-9]/gi;

/** Slack handles (`@be-team`) a step's instruction tells the bot to mention. */
export function teamHandles(step: { instruction: string } | null | undefined): string[] {
  return step ? [...new Set(step.instruction.match(TEAM_HANDLE) ?? [])] : [];
}

/**
 * A step whose instruction names a Slack handle is a message the bot posts to
 * that team. It is sent as plain text, because Slack only turns `@handle`
 * text into a real mention outside of blocks (`link_names`), so it has no buttons.
 */
export function isTeamNotificationStep(step: { instruction: string } | null | undefined): boolean {
  return teamHandles(step).length > 0;
}

/**
 * Chooses the article to follow and the step this reply must give.
 * An administrator's pinned article wins, then the article already being
 * followed, then the best-ranked retrieved article that has structured steps.
 */
export function planProcedure(
  articles: KnowledgeArticleContext[],
  state: TroubleshootingState,
  pinnedArticleId: string | null,
): ProcedurePlan | null {
  const withSteps = articles.filter((article) => article.steps.length > 0);
  if (withSteps.length === 0) return null;

  const article =
    withSteps.find((candidate) => candidate.id === pinnedArticleId) ??
    withSteps.find((candidate) => candidate.title === state.kbLastArticleTitle) ??
    withSteps[0]!;

  const steps = [...article.steps].sort((a, b) => a.position - b.position);
  const continuing = article.title === state.kbLastArticleTitle;
  const given = continuing ? Math.max(0, Math.min(state.kbStepsCompleted, steps.length)) : 0;

  return {
    articleId: article.id,
    articleTitle: article.title,
    totalSteps: steps.length,
    stepNumber: given + 1,
    step: steps[given] ?? null,
    previousStep: given > 0 ? (steps[given - 1] ?? null) : null,
    escalationInstructions: article.escalationInstructions,
  };
}

/**
 * Updates the step counters after a reply. When the model chose to help with
 * the previous step again (the agent could not do it, or asked about it), the
 * count does not move, so that step is never silently skipped.
 */
export function advanceProcedure(
  plan: ProcedurePlan,
  nextStepTitle: string | null,
): Pick<TroubleshootingState, 'kbTotalSteps' | 'kbStepsCompleted' | 'kbLastArticleTitle' | 'currentStep'> {
  const base = { kbTotalSteps: plan.totalSteps, kbLastArticleTitle: plan.articleTitle };
  const asked = nextStepTitle ? normalize(nextStepTitle) : '';
  const repeatedPrevious =
    plan.previousStep !== null &&
    asked !== '' &&
    asked === normalize(plan.previousStep.title) &&
    (plan.step === null || asked !== normalize(plan.step.title));

  if (repeatedPrevious) {
    return {
      ...base,
      kbStepsCompleted: plan.stepNumber - 1,
      currentStep: `Step ${plan.stepNumber - 1}: ${plan.previousStep!.title}`,
    };
  }
  if (plan.step) {
    return {
      ...base,
      kbStepsCompleted: plan.stepNumber,
      currentStep: `Step ${plan.stepNumber}: ${plan.step.title}`,
    };
  }
  return { ...base, kbStepsCompleted: plan.totalSteps, currentStep: '' };
}

/** The prompt block that pins the model to the next documented step. */
export function formatProcedure(plan: ProcedurePlan): string {
  const header = `REQUIRED PROCEDURE: "${plan.articleTitle}" (id: ${plan.articleId}), ${plan.totalSteps} documented steps.`;

  if (!plan.step) {
    return [
      header,
      `Every documented step (1-${plan.totalSteps}) has already been given to the agent.`,
      '- If the agent says the issue is fixed, confirm resolution.',
      '- Otherwise do NOT invent new steps: escalate, following the article escalation instructions.',
      plan.escalationInstructions ? `Article escalation instructions: ${plan.escalationInstructions}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  const step = plan.step;
  const lines = [
    header,
    `Steps already given: ${plan.stepNumber - 1}. The step to give NOW is Step ${plan.stepNumber} of ${plan.totalSteps}:`,
    `Step ${plan.stepNumber}: ${step.title}`,
    `Instruction: ${step.instruction}`,
  ];

  const handles = teamHandles(step);
  if (handles.length > 0) {
    if (step.expectedResult) lines.push(`Expected result: ${step.expectedResult}`);
    lines.push(
      'RULES FOR THIS REPLY:',
      `- This step is a message YOU post in this thread to ${handles.join(' and ')}. Do not ask the agent to do anything.`,
      `- Start the message with ${handles.join(' ')} written exactly like that (keep the @ and the spelling) so Slack notifies the team.`,
      '- Then summarise the issue for the team using the conversation: what the agent is trying to do, the exact error, every step already tried and its result, and anything the instruction above asks for. Use short bullet points and do not invent details you were not told.',
      '- End by telling the agent that the team has been notified and will follow up in this thread.',
      `- Set "nextStepTitle" to "${step.title}", "usedDocumentation" to true, include "${plan.articleId}" in "kbArticleIds", and set "options" to [].`,
      '- If the agent\'s latest message says the issue is fixed, confirm resolution instead.',
    );
    return lines.join('\n');
  }
  if (step.expectedResult) lines.push(`Expected result: ${step.expectedResult}`);
  if (step.failureResult) lines.push(`If it fails: ${step.failureResult}`);
  if (step.escalationInstructions) lines.push(`Escalate when: ${step.escalationInstructions}`);
  lines.push(
    'RULES FOR THIS REPLY:',
    `- Give exactly Step ${plan.stepNumber} above, keeping its meaning and every detail of the instruction. Do not skip it, merge it with another step, reorder steps, or add steps of your own.`,
    '- Do not mention or preview any later step.',
    `- Write it under the heading "### Step ${plan.stepNumber}: ${step.title}", then end with one question asking whether it solved the issue.`,
    `- Set "nextStepTitle" to "${step.title}", "usedDocumentation" to true and include "${plan.articleId}" in "kbArticleIds".`,
    `- Set "options" to exactly [{"label":"${STEP_OPTIONS[0]!.label}","value":"${STEP_OPTIONS[0]!.value}"},{"label":"${STEP_OPTIONS[1]!.label}","value":"${STEP_OPTIONS[1]!.value}"}].`,
    '- If the agent\'s latest message says the issue is fixed, confirm resolution instead of giving this step.',
  );
  if (plan.previousStep) {
    lines.push(
      `- If the agent could not do the previous step ("${plan.previousStep.title}") or asks a question about it, help with that step instead and set "nextStepTitle" to "${plan.previousStep.title}".`,
    );
  }
  if (step.requiresAdminApproval) {
    lines.push('- This step needs administrator approval: tell the agent to contact IT to perform it instead of doing it themselves.');
  }
  if (step.isDestructive) {
    lines.push('- This step is destructive: warn the agent about its impact before they do it.');
  }
  return lines.join('\n');
}
