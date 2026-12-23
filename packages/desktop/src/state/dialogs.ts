/** Questions for the user, asked one after the other. */
import type { Plan, PromptParams, PromptResult } from '@sugarcoat.sh/macaron/rpc';
import { shallowReactive } from 'vue';

type Answer = PromptResult['value'];

export interface Question {
  key: number;
  prompt: Omit<PromptParams, 'id'>;
  /** What a confirmed action does. */
  effects?: string[];
  action?: string;
  destructive?: boolean;
  resolve(answer: Answer): void;
}

export const questions = shallowReactive<Question[]>([]);
let count = 0;

function enqueue(question: Omit<Question, 'key' | 'resolve'>): Promise<Answer> {
  return new Promise((resolve) => {
    const entry: Question = {
      ...question,
      key: ++count,
      resolve: (answer) => {
        questions.splice(questions.indexOf(entry), 1);
        resolve(answer);
      },
    };
    questions.push(entry);
  });
}

/** Answers a question of the backend. */
export function ask(prompt: PromptParams, signal?: AbortSignal): Promise<Answer> {
  const answer = enqueue({ prompt });
  const question = questions.at(-1);
  signal?.addEventListener('abort', () => question && questions.includes(question) && question.resolve(null));
  return answer;
}

export async function confirmPlan({ summary, effects }: Plan, action: string): Promise<boolean> {
  const answer = await enqueue({
    prompt: { kind: 'confirm', message: summary },
    effects,
    action,
    destructive: true,
  });
  return answer === true;
}

export async function askText(message: string, placeholder?: string): Promise<string | null> {
  const answer = await enqueue({ prompt: { kind: 'text', message, placeholder } });
  return typeof answer === 'string' ? answer : null;
}
