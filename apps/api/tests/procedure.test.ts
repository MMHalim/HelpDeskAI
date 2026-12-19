import { describe, expect, it } from 'vitest';
import type { KnowledgeArticleContext } from '../src/modules/ai/types.js';
import { advanceProcedure, formatProcedure, isTeamNotificationStep, planProcedure } from '../src/modules/troubleshooting/procedure.js';
import { emptyState } from '../src/modules/troubleshooting/state.js';

function article(id: string, title: string, stepTitles: string[]): KnowledgeArticleContext {
  return {
    id,
    title,
    category: 'Software',
    priority: 'normal',
    issueDescription: '',
    troubleshootingSteps: '',
    symptoms: [],
    expectedResult: '',
    failureResult: '',
    nextStep: '',
    escalationInstructions: 'Escalate to IT.',
    notes: '',
    steps: stepTitles.map((stepTitle, index) => ({
      position: index + 1,
      title: stepTitle,
      instruction: `Do ${stepTitle}.`,
      expectedResult: '',
      failureResult: '',
      nextStep: '',
      escalationInstructions: '',
      requiresAdminApproval: false,
      isDestructive: false,
    })),
    images: [],
  };
}

const slack = article('a1', 'Slack Issues', ['Check status', 'Force reload', 'Switch version']);
const noSteps = article('a0', 'Free text only', []);

describe('planProcedure', () => {
  it('starts at step 1 of the best article that has steps', () => {
    const plan = planProcedure([noSteps, slack], emptyState(), null);
    expect(plan?.articleId).toBe('a1');
    expect(plan?.stepNumber).toBe(1);
    expect(plan?.step?.title).toBe('Check status');
    expect(plan?.previousStep).toBeNull();
  });

  it('continues with the next step of the article already being followed', () => {
    const state = { ...emptyState(), kbLastArticleTitle: 'Slack Issues', kbStepsCompleted: 1, kbTotalSteps: 3 };
    const plan = planProcedure([slack], state, null);
    expect(plan?.stepNumber).toBe(2);
    expect(plan?.step?.title).toBe('Force reload');
    expect(plan?.previousStep?.title).toBe('Check status');
  });

  it('reports no step once every step was given', () => {
    const state = { ...emptyState(), kbLastArticleTitle: 'Slack Issues', kbStepsCompleted: 3, kbTotalSteps: 3 };
    const plan = planProcedure([slack], state, null);
    expect(plan?.step).toBeNull();
    expect(formatProcedure(plan!)).toContain('do NOT invent new steps');
  });

  it('returns null when no article has structured steps', () => {
    expect(planProcedure([noSteps], emptyState(), null)).toBeNull();
  });
});

describe('advanceProcedure', () => {
  it('advances past the step that was given', () => {
    const plan = planProcedure([slack], emptyState(), null)!;
    expect(advanceProcedure(plan, 'Check status')).toMatchObject({ kbStepsCompleted: 1, kbTotalSteps: 3 });
  });

  it('does not advance when the model helped with the previous step again', () => {
    const state = { ...emptyState(), kbLastArticleTitle: 'Slack Issues', kbStepsCompleted: 1, kbTotalSteps: 3 };
    const plan = planProcedure([slack], state, null)!;
    expect(advanceProcedure(plan, 'check status')).toMatchObject({ kbStepsCompleted: 1 });
  });
});

describe('team notification steps', () => {
  it('detects a Slack handle in the instruction but not an email address', () => {
    expect(isTeamNotificationStep({ instruction: 'Post a summary for @be-team in this thread.' })).toBe(true);
    expect(isTeamNotificationStep({ instruction: 'Check "name@gmail.com." for an extra character.' })).toBe(false);
  });

  it('tells the model to post the message itself, with no buttons', () => {
    const notify = article('a2', 'Retool', ['Sign in again', 'Notify the BE team']);
    notify.steps[1]!.instruction = 'Post a message that mentions @be-team with a summary of the issue.';
    const state = { ...emptyState(), kbLastArticleTitle: 'Retool', kbStepsCompleted: 1, kbTotalSteps: 2 };
    const text = formatProcedure(planProcedure([notify], state, null)!);
    expect(text).toContain('message YOU post in this thread to @be-team');
    expect(text).toContain('"options" to []');
  });
});
